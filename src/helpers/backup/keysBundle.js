// keys/keys.enc: the API keys and the GitHub Copilot sign-in, locked with a passphrase the user
// chooses (this computer's secret store's master key isn't portable). AES-256-GCM under a key
// from scrypt with fixed v1 parameters; opening accepts only those parameters, so a crafted file
// can't make restore spend unbounded memory or time. The schema is the GCM additional data.
// Passphrases and values are never logged.

const crypto = require("crypto");

const SCHEMA = "openwhispr-backup/v1 keys";
const AAD = Buffer.from(SCHEMA, "utf8");
// N 2^17, r 8: 128 MiB of scrypt memory. Node's default maxmem (32 MiB) refuses it, so maxmem is
// explicit (measured on Electron 41.10.7).
const KDF = Object.freeze({
  name: "scrypt",
  N: 131072,
  r: 8,
  p: 1,
  saltBytes: 16,
  maxmem: 192 * 1024 * 1024,
});
const NONCE_BYTES = 12;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_ENTRIES = 100;
const MAX_VALUE_LENGTH = 16 * 1024;
const MIN_PASSPHRASE_LENGTH = 8;
const NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

// AWS credentials with a session token are temporary: they'd have expired by the time a backup is
// restored, and half a set is worse than none, so the set is left out as a unit.
const BEDROCK_SET = ["BEDROCK_ACCESS_KEY_ID", "BEDROCK_SECRET_ACCESS_KEY", "BEDROCK_SESSION_TOKEN"];
// Not a secret, but meaningless without the token; travels only beside it.
const COPILOT_LOGIN = "GITHUB_COPILOT_LOGIN";
const COPILOT_TOKEN = "GITHUB_COPILOT_TOKEN";

class KeysBundleError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "KeysBundleError";
    this.code = code;
  }
}

/**
 * The secrets to put in a bundle, from `env` (a name → value map) and the names that are secrets
 * (environment.js SECRET_KEYS). Returns `{ values, omitted }`; `omitted` names why something with
 * a value was left out.
 */
function selectSecrets(env, secretKeys) {
  const values = {};
  const omitted = [];
  const has = (name) => typeof env[name] === "string" && env[name].length > 0;
  const temporaryBedrock = has("BEDROCK_SESSION_TOKEN");
  for (const name of secretKeys) {
    if (!has(name)) continue;
    if (temporaryBedrock && BEDROCK_SET.includes(name)) continue;
    values[name] = env[name];
  }
  if (temporaryBedrock)
    omitted.push({ names: BEDROCK_SET.filter(has), reason: "temporary-credentials" });
  if (values[COPILOT_TOKEN] && has(COPILOT_LOGIN)) values[COPILOT_LOGIN] = env[COPILOT_LOGIN];
  return { values, omitted };
}

function checkValues(values) {
  if (values === null || typeof values !== "object" || Array.isArray(values)) {
    throw new KeysBundleError("keys: not an object", "KEYS_INVALID");
  }
  const entries = Object.entries(values);
  if (entries.length === 0 || entries.length > MAX_ENTRIES)
    throw new KeysBundleError("keys: count", "KEYS_INVALID");
  for (const [name, value] of entries) {
    if (!NAME_PATTERN.test(name)) throw new KeysBundleError("keys: bad name", "KEYS_INVALID");
    if (typeof value !== "string" || value.length === 0 || value.length > MAX_VALUE_LENGTH) {
      throw new KeysBundleError(`keys: bad value for ${name}`, "KEYS_INVALID");
    }
  }
}

function normalizePassphrase(passphrase) {
  if (typeof passphrase !== "string")
    throw new KeysBundleError("no passphrase", "KEYS_PASSPHRASE_REQUIRED");
  const p = passphrase.normalize("NFC");
  if ([...p].length < MIN_PASSPHRASE_LENGTH) {
    throw new KeysBundleError(
      `passphrase shorter than ${MIN_PASSPHRASE_LENGTH} characters`,
      "KEYS_PASSPHRASE_TOO_SHORT"
    );
  }
  return Buffer.from(p, "utf8");
}

function deriveKey(passphrase, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(
      passphrase,
      salt,
      32,
      { N: KDF.N, r: KDF.r, p: KDF.p, maxmem: KDF.maxmem },
      (err, key) => (err ? reject(err) : resolve(key))
    );
  });
}

/** Seal `values` (name → value) with `passphrase`. Resolves the keys.enc bytes. */
async function sealKeys(values, passphrase) {
  checkValues(values);
  const pass = normalizePassphrase(passphrase);
  const salt = crypto.randomBytes(KDF.saltBytes);
  const nonce = crypto.randomBytes(NONCE_BYTES);
  const key = await deriveKey(pass, salt);
  try {
    const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(AAD);
    const plaintext = Buffer.from(JSON.stringify({ values }), "utf8");
    const data = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    plaintext.fill(0);
    return Buffer.from(
      JSON.stringify({
        schema: SCHEMA,
        kdf: { name: KDF.name, N: KDF.N, r: KDF.r, p: KDF.p, salt: salt.toString("base64") },
        cipher: {
          name: "aes-256-gcm",
          nonce: nonce.toString("base64"),
          tag: cipher.getAuthTag().toString("base64"),
        },
        data: data.toString("base64"),
      }),
      "utf8"
    );
  } finally {
    key.fill(0);
    pass.fill(0);
  }
}

function b64(value, bytes, what) {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new KeysBundleError(`keys.enc: bad ${what}`, "KEYS_INVALID");
  }
  const buf = Buffer.from(value, "base64");
  if (bytes !== undefined && buf.length !== bytes)
    throw new KeysBundleError(`keys.enc: bad ${what}`, "KEYS_INVALID");
  return buf;
}

/**
 * Open keys.enc bytes with `passphrase`. Resolves name → value. Rejects with code KEYS_INVALID
 * (not a v1 bundle, other parameters, malformed) or KEYS_WRONG_PASSPHRASE (the passphrase is
 * wrong or the file was changed: GCM can't tell them apart).
 */
async function openKeys(bytes, passphrase) {
  if (!Buffer.isBuffer(bytes) || bytes.length > MAX_FILE_BYTES)
    throw new KeysBundleError("keys.enc: size", "KEYS_INVALID");
  let doc;
  try {
    doc = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new KeysBundleError("keys.enc: not JSON", "KEYS_INVALID");
  }
  if (doc?.schema !== SCHEMA)
    throw new KeysBundleError("keys.enc: unsupported schema", "KEYS_INVALID");
  const k = doc.kdf;
  if (!k || k.name !== KDF.name || k.N !== KDF.N || k.r !== KDF.r || k.p !== KDF.p) {
    throw new KeysBundleError("keys.enc: unsupported key derivation parameters", "KEYS_INVALID");
  }
  if (doc.cipher?.name !== "aes-256-gcm")
    throw new KeysBundleError("keys.enc: unsupported cipher", "KEYS_INVALID");
  const salt = b64(k.salt, KDF.saltBytes, "salt");
  const nonce = b64(doc.cipher.nonce, NONCE_BYTES, "nonce");
  const tag = b64(doc.cipher.tag, 16, "tag");
  const data = b64(doc.data, undefined, "data");

  const pass = normalizePassphrase(passphrase);
  const key = await deriveKey(pass, salt);
  let plaintext;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(AAD);
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(data), decipher.final()]);
  } catch {
    throw new KeysBundleError(
      "wrong passphrase, or the keys file was changed",
      "KEYS_WRONG_PASSPHRASE"
    );
  } finally {
    key.fill(0);
    pass.fill(0);
  }
  let values;
  try {
    values = JSON.parse(plaintext.toString("utf8")).values;
  } catch {
    throw new KeysBundleError("keys.enc: bad contents", "KEYS_INVALID");
  } finally {
    plaintext.fill(0);
  }
  checkValues(values);
  return values;
}

module.exports = {
  SCHEMA,
  KDF,
  MIN_PASSPHRASE_LENGTH,
  KeysBundleError,
  selectSecrets,
  sealKeys,
  openKeys,
};
