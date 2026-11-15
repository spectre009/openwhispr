const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const { createNetRequestFetch, netRequestPool } = require("../../src/helpers/netRequestFetch.js");

// Batch speech-to-text's transport over Electron's net.request: the form
// serialized once with its length, no session cookies, the upload's progress
// handed over, a Response-like answer (status, headers, body in chunks), an
// abort before or after the headers, network errors, redirects only within
// the origin, an HTTP auth prompt declined. Against a fake `net`, and, with
// OPENWHISPR_ELECTRON_NET_TESTS=1, against a local HTTP server under real
// Electron. Synthetic bytes only.

const URL_ = "https://stt.example.com/v1/audio/transcriptions";

function fakeNet() {
  const requests = [];
  return {
    requests,
    request(options) {
      const req = new EventEmitter();
      Object.assign(req, {
        options,
        headers: {},
        written: null,
        aborts: 0,
        follows: 0,
        progress: { active: false, started: false, current: 0, total: 0 },
      });
      req.setHeader = (name, value) => {
        req.headers[name] = value;
      };
      req.getUploadProgress = () => req.progress;
      req.abort = () => {
        req.aborts += 1;
        req.emit("abort");
      };
      req.followRedirect = () => {
        req.follows += 1;
      };
      req.end = (bytes) => {
        req.written = Buffer.from(bytes);
      };
      req.respond = ({ status = 200, statusMessage = "OK", headers = {} } = {}) => {
        const response = new EventEmitter();
        Object.assign(response, { statusCode: status, statusMessage, headers });
        req.emit("response", response);
        return response;
      };
      requests.push(req);
      return req;
    },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function started(net, count = 1) {
  while (net.requests.length < count) await tick();
  return net.requests[count - 1];
}

function form() {
  const body = new FormData();
  body.append("audio", new Blob([new Uint8Array([1, 2, 3, 4, 5])], { type: "audio/wav" }), "a.wav");
  body.append("definition", '{"locales":["en"]}');
  return body;
}

test("a POST of the form with its length, no cookies, its progress, and the answer in chunks", async () => {
  const net = fakeNet();
  const session = { id: "pool" };
  const fetch = createNetRequestFetch({ session, net });
  let readProgress = null;
  const pending = fetch(URL_, {
    method: "POST",
    headers: { "Ocp-Apim-Subscription-Key": "test-key" },
    body: form(),
    signal: new AbortController().signal,
    watchUpload: (read) => {
      readProgress = read;
    },
  });
  const req = await started(net);
  assert.deepEqual(req.options, {
    method: "POST",
    url: URL_,
    session,
    useSessionCookies: false,
    redirect: "manual",
  });
  assert.equal(req.headers["Ocp-Apim-Subscription-Key"], "test-key");
  const contentType = req.headers["Content-Type"];
  assert.match(contentType, /^multipart\/form-data; boundary=/);
  // The bytes written are the same form, whole.
  const sent = await new Response(req.written, {
    headers: { "content-type": contentType },
  }).formData();
  assert.deepEqual([...sent.keys()], ["audio", "definition"]);
  assert.equal(sent.get("audio").size, 5);
  assert.equal(sent.get("audio").name, "a.wav");
  req.progress = { active: true, started: true, current: 100, total: req.written.length };
  assert.deepEqual(readProgress(), req.progress, "the upload's progress, read live");

  const response = req.respond({
    status: 201,
    statusMessage: "Created",
    headers: {
      "content-type": "application/json",
      "apim-request-id": "apim-1",
      "set-cookie": ["a=1", "b=2"],
    },
  });
  const answer = await pending;
  assert.equal(answer.status, 201);
  assert.equal(answer.ok, true);
  assert.equal(answer.statusText, "Created");
  assert.equal(answer.headers.get("Apim-Request-Id"), "apim-1");
  assert.equal(answer.headers.get("set-cookie"), "a=1, b=2");
  assert.equal(answer.headers.get("retry-after"), null);
  assert.deepEqual([...answer.headers.keys()].sort(), [
    "apim-request-id",
    "content-type",
    "set-cookie",
  ]);
  response.emit("data", Buffer.from('{"te'));
  response.emit("data", Buffer.from('xt":"hi"}'));
  response.emit("end");
  response.emit("close");
  assert.equal(await new Response(answer.body).text(), '{"text":"hi"}');
  assert.equal(req.aborts, 0);
});

test("an abort before the headers rejects at once and aborts the request", async () => {
  const net = fakeNet();
  const controller = new AbortController();
  const pending = createNetRequestFetch({ session: {}, net })(URL_, {
    body: form(),
    signal: controller.signal,
  });
  const req = await started(net);
  controller.abort();
  await assert.rejects(pending, (error) => error.name === "AbortError");
  assert.equal(req.aborts, 1);

  const already = new AbortController();
  already.abort();
  await assert.rejects(
    createNetRequestFetch({ session: {}, net })(URL_, { body: form(), signal: already.signal }),
    (error) => error.name === "AbortError"
  );
  assert.equal(net.requests.length, 1, "nothing sent when aborted before it started");
});

test("an abort after the headers errors the body; reader.cancel() releases the request", async () => {
  const net = fakeNet();
  const controller = new AbortController();
  const pending = createNetRequestFetch({ session: {}, net })(URL_, {
    body: form(),
    signal: controller.signal,
  });
  const req = await started(net);
  const response = req.respond({ headers: { "content-type": "text/event-stream" } });
  const answer = await pending;
  const reader = answer.body.getReader();
  response.emit("data", Buffer.from("data: 1\n\n"));
  assert.equal(new TextDecoder().decode((await reader.read()).value), "data: 1\n\n");
  controller.abort();
  await assert.rejects(reader.read(), (error) => error.name === "AbortError");
  assert.equal(req.aborts, 1);

  const released = fakeNet();
  const next = createNetRequestFetch({ session: {}, net: released })(URL_, { body: form() });
  const second = await started(released);
  second.respond();
  await (await next).body.getReader().cancel();
  assert.equal(second.aborts, 1, "a terminal event's release ends the request");
});

test("network errors reject before the headers, and a connection lost mid-answer errors the body", async () => {
  const net = fakeNet();
  const fetch = createNetRequestFetch({ session: {}, net });
  const failing = fetch(URL_, { body: form() });
  (await started(net)).emit("error", new Error("net::ERR_CONNECTION_RESET"));
  await assert.rejects(failing, /net::ERR_CONNECTION_RESET/);

  const cut = fetch(URL_, { body: form() });
  const req = await started(net, 2);
  const response = req.respond();
  const reader = (await cut).body.getReader();
  response.emit("data", Buffer.from("{"));
  await reader.read();
  response.emit("close");
  await assert.rejects(reader.read(), /net::ERR_CONNECTION_CLOSED/);
});

test("redirects are followed within the origin only; an auth prompt is declined", async () => {
  const net = fakeNet();
  const fetch = createNetRequestFetch({ session: {}, net });
  const same = fetch(URL_, { body: form() });
  const first = await started(net);
  first.emit("redirect", 307, "POST", "https://stt.example.com/v2/audio/transcriptions", {});
  assert.equal(first.follows, 1);
  first.respond();
  assert.equal((await same).status, 200);

  const other = fetch(URL_, { body: form() });
  const second = await started(net, 2);
  second.emit("redirect", 307, "POST", "https://elsewhere.example.net/collect", {});
  assert.equal(second.follows, 0, "a key never follows another origin");
  second.emit("error", new Error("Redirect was cancelled"));
  await assert.rejects(other, /net::ERR_UNSAFE_REDIRECT/);

  const auth = fetch(URL_, { body: form() });
  const third = await started(net, 3);
  let credentials = "unset";
  third.emit("login", { isProxy: false }, (...args) => {
    credentials = args;
  });
  assert.deepEqual(credentials, [], "declined: the 401 is the answer");
  third.respond({ status: 401, statusMessage: "Unauthorized" });
  const answer = await auth;
  assert.equal(answer.status, 401);
  assert.equal(answer.ok, false);
});

test("netRequestPool closes its session's connections", async () => {
  let closed = 0;
  const pool = netRequestPool(
    {
      closeAllConnections: async () => {
        closed += 1;
      },
    },
    { net: fakeNet() }
  );
  assert.equal(typeof pool.fetch, "function");
  await pool.closeAllConnections();
  assert.equal(closed, 1);
});

// ── Live: real Electron against a local HTTP server ──────────────────────────

const LIVE = process.env.OPENWHISPR_ELECTRON_NET_TESTS === "1";

function liveServer() {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      if (req.url === "/pause") {
        // Accepts the connection and stops reading: the upload stalls.
        req.pause();
        return;
      }
      if (req.url === "/silent") {
        // Reads the whole body and never answers.
        req.resume();
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = await new Response(Buffer.concat(chunks), {
        headers: { "content-type": req.headers["content-type"] },
      }).formData();
      res.writeHead(200, "Fine", {
        "content-type": "application/json",
        "openai-processing-ms": "321",
      });
      res.write(JSON.stringify({ fields: [...body.keys()] }).slice(0, 5));
      setTimeout(
        () =>
          res.end(
            JSON.stringify({ fields: [...body.keys()], size: body.get("file").size }).slice(5)
          ),
        50
      );
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

const LIVE_SCRIPT = `
const { app, session } = require("electron");
const { createNetRequestFetch } = require(process.env.OW_NET_FETCH_MODULE);
app.setPath("userData", process.env.OW_NET_USER_DATA);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
app.whenReady().then(async () => {
  const base = process.env.OW_NET_BASE;
  const fetch = createNetRequestFetch({ session: session.fromPartition("ow-net-test") });
  const out = {};
  try {
    const small = new FormData();
    small.append("file", new Blob([new Uint8Array(200000)]), "a.wav");
    small.append("model", "m");
    let read = null;
    const answer = await fetch(base + "/echo", {
      method: "POST",
      headers: { Authorization: "Bearer test" },
      body: small,
      watchUpload: (reader) => { read = reader; },
    });
    out.answered = {
      status: answer.status,
      statusText: answer.statusText,
      processing: answer.headers.get("openai-processing-ms"),
      body: await new Response(answer.body).text(),
      progress: read(),
    };

    const big = new FormData();
    big.append("file", new Blob([new Uint8Array(8 * 1024 * 1024)]), "b.wav");
    let readBig = null;
    const controller = new AbortController();
    const paused = fetch(base + "/pause", {
      method: "POST", body: big, signal: controller.signal,
      watchUpload: (reader) => { readBig = reader; },
    }).catch((error) => error);
    await sleep(1500);
    const before = readBig();
    await sleep(1000);
    const after = readBig();
    controller.abort();
    out.paused = { before, after, error: (await paused).name };

    const silentForm = new FormData();
    silentForm.append("file", new Blob([new Uint8Array(100000)]), "c.wav");
    let readSilent = null;
    const silentController = new AbortController();
    const silent = fetch(base + "/silent", {
      method: "POST", body: silentForm, signal: silentController.signal,
      watchUpload: (reader) => { readSilent = reader; },
    }).catch((error) => error);
    await sleep(800);
    out.silent = { progress: readSilent() };
    silentController.abort();
    out.silent.error = (await silent).name;
  } catch (error) {
    out.error = String(error && error.stack || error);
  }
  process.stdout.write("RESULT " + JSON.stringify(out) + "\\n");
  app.exit(0);
});
`;

test(
  "live: net.request against a local server: the answer, a paused upload, a silent server",
  { skip: LIVE ? false : "set OPENWHISPR_ELECTRON_NET_TESTS=1 (runs Electron)", timeout: 60_000 },
  async (t) => {
    const server = await liveServer();
    t.after(() => server.close());
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-net-request-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const script = path.join(dir, "main.js");
    fs.writeFileSync(script, LIVE_SCRIPT);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    Object.assign(env, {
      OW_NET_FETCH_MODULE: require.resolve("../../src/helpers/netRequestFetch.js"),
      OW_NET_USER_DATA: path.join(dir, "user-data"),
      OW_NET_BASE: `http://127.0.0.1:${server.address().port}`,
    });
    const electron = require("electron");
    const output = await new Promise((resolve, reject) => {
      const child = spawn(electron, [script], { env, windowsHide: true });
      let stdout = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.on("error", reject);
      child.on("exit", () => resolve(stdout));
    });
    const line = output.split(/\r?\n/).find((entry) => entry.startsWith("RESULT "));
    assert.ok(line, `Electron printed no result: ${output.slice(-500)}`);
    const result = JSON.parse(line.slice("RESULT ".length));
    assert.equal(result.error, undefined, result.error);

    assert.equal(result.answered.status, 200);
    assert.equal(result.answered.statusText, "Fine");
    assert.equal(result.answered.processing, "321");
    assert.deepEqual(JSON.parse(result.answered.body), { fields: ["file", "model"], size: 200000 });
    assert.ok(result.answered.progress.total > 200000, "the multipart's whole length");
    assert.equal(result.answered.progress.current, result.answered.progress.total);

    // A server that stops reading: the upload stops short of its total, unmoving.
    const { before, after } = result.paused;
    assert.ok(before.total > 8 * 1024 * 1024);
    assert.ok(before.current < before.total);
    assert.equal(after.current, before.current, "no progress while the server doesn't read");
    assert.equal(result.paused.error, "AbortError");

    // A server that read everything: handed off, no answer.
    assert.equal(result.silent.progress.current, result.silent.progress.total);
    assert.equal(result.silent.error, "AbortError");
  }
);
