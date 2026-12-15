const test = require("node:test");
const assert = require("node:assert/strict");

const { KDF, selectSecrets, sealKeys, openKeys } = require("../../../src/helpers/backup/keysBundle");

const SECRET_KEYS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "BEDROCK_ACCESS_KEY_ID",
  "BEDROCK_SECRET_ACCESS_KEY",
  "BEDROCK_SESSION_TOKEN",
  "GITHUB_COPILOT_TOKEN",
];
const PASS = "correct horse battery";

const code = (c) => (e) => {
  assert.equal(e.code, c, e.message);
  return true;
};

test("values round-trip and the file holds no plaintext", async () => {
  const values = { OPENAI_API_KEY: "sk-test-123", GITHUB_COPILOT_TOKEN: "gho_abc", GITHUB_COPILOT_LOGIN: "octo" };
  const sealed = await sealKeys(values, PASS);
  const text = sealed.toString("utf8");
  for (const v of Object.values(values)) assert.ok(!text.includes(v));
  assert.ok(!text.includes(PASS));
  const doc = JSON.parse(text);
  assert.deepEqual({ N: doc.kdf.N, r: doc.kdf.r, p: doc.kdf.p }, { N: KDF.N, r: KDF.r, p: KDF.p });
  assert.deepEqual(await openKeys(sealed, PASS), values);
  // Same passphrase typed in another Unicode form opens it.
  const accented = "pässwörd-über";
  const sealed2 = await sealKeys(values, accented.normalize("NFD"));
  assert.deepEqual(await openKeys(sealed2, accented.normalize("NFC")), values);
});

test("a wrong passphrase or a changed byte is refused", async () => {
  const sealed = await sealKeys({ OPENAI_API_KEY: "sk-test" }, PASS);
  await assert.rejects(openKeys(sealed, PASS + "!"), code("KEYS_WRONG_PASSPHRASE"));
  const doc = JSON.parse(sealed.toString("utf8"));
  const data = Buffer.from(doc.data, "base64");
  data[0] ^= 1;
  const tampered = Buffer.from(JSON.stringify({ ...doc, data: data.toString("base64") }));
  await assert.rejects(openKeys(tampered, PASS), code("KEYS_WRONG_PASSPHRASE"));
  // The schema is the additional data: a bundle relabelled as another schema is refused outright.
  const relabelled = Buffer.from(JSON.stringify({ ...doc, schema: "openwhispr-backup/v2 keys" }));
  await assert.rejects(openKeys(relabelled, PASS), code("KEYS_INVALID"));
});

test("only the v1 parameters are accepted, before any key derivation", async () => {
  const doc = JSON.parse((await sealKeys({ OPENAI_API_KEY: "sk" }, PASS)).toString("utf8"));
  for (const kdf of [
    { ...doc.kdf, N: 2 ** 22 },
    { ...doc.kdf, r: 64 },
    { ...doc.kdf, p: 16 },
    { ...doc.kdf, name: "pbkdf2" },
    { ...doc.kdf, salt: "AAAA" },
  ]) {
    const started = Date.now();
    await assert.rejects(openKeys(Buffer.from(JSON.stringify({ ...doc, kdf })), PASS), code("KEYS_INVALID"));
    assert.ok(Date.now() - started < 200, "refused without running scrypt");
  }
  await assert.rejects(openKeys(Buffer.from("not json"), PASS), code("KEYS_INVALID"));
  await assert.rejects(openKeys(Buffer.alloc(2 * 1024 * 1024), PASS), code("KEYS_INVALID"));
});

test("passphrases and values are checked", async () => {
  await assert.rejects(sealKeys({ OPENAI_API_KEY: "sk" }, "short"), code("KEYS_PASSPHRASE_TOO_SHORT"));
  await assert.rejects(sealKeys({ OPENAI_API_KEY: "sk" }, undefined), code("KEYS_PASSPHRASE_REQUIRED"));
  await assert.rejects(sealKeys({}, PASS), code("KEYS_INVALID"));
  await assert.rejects(sealKeys({ "bad name": "x" }, PASS), code("KEYS_INVALID"));
  await assert.rejects(sealKeys({ OPENAI_API_KEY: "" }, PASS), code("KEYS_INVALID"));
});

test("temporary Bedrock credentials are left out as a set; the Copilot login rides with its token", () => {
  const env = {
    OPENAI_API_KEY: "sk",
    ANTHROPIC_API_KEY: "",
    BEDROCK_ACCESS_KEY_ID: "AKIA",
    BEDROCK_SECRET_ACCESS_KEY: "s",
    BEDROCK_SESSION_TOKEN: "t",
    GITHUB_COPILOT_TOKEN: "gho",
    GITHUB_COPILOT_LOGIN: "octo",
    UI_LANGUAGE: "en",
  };
  const temporary = selectSecrets(env, SECRET_KEYS);
  assert.deepEqual(temporary.values, { OPENAI_API_KEY: "sk", GITHUB_COPILOT_TOKEN: "gho", GITHUB_COPILOT_LOGIN: "octo" });
  assert.deepEqual(temporary.omitted, [
    { names: ["BEDROCK_ACCESS_KEY_ID", "BEDROCK_SECRET_ACCESS_KEY", "BEDROCK_SESSION_TOKEN"], reason: "temporary-credentials" },
  ]);

  const lasting = selectSecrets({ ...env, BEDROCK_SESSION_TOKEN: "", GITHUB_COPILOT_TOKEN: "" }, SECRET_KEYS);
  assert.deepEqual(lasting.values, { OPENAI_API_KEY: "sk", BEDROCK_ACCESS_KEY_ID: "AKIA", BEDROCK_SECRET_ACCESS_KEY: "s" });
  assert.deepEqual(lasting.omitted, []);
});
