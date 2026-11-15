// Batch speech-to-text's transport (dictationTranscriptionRequest.js): a
// fetch-like POST over Electron's net.request on a pool's session. Unlike
// fetch, net.request says how much of the body has gone out
// (getUploadProgress), which the stall watch reads; `init.watchUpload(read)`
// hands that reader over as soon as the request exists.
//
// - The body is serialized once and sent with its length (no chunked
//   encoding), so the upload's total is known.
// - No session cookies, and no HTTP authentication prompt: a 401 is the
//   answer. Redirects are followed within the same origin only, so a key
//   never travels to another origin.
// - The answer is Response-like: `status`, `ok`, `statusText`, `headers.get`
//   and `body` (a ReadableStream). An abort rejects with an AbortError before
//   the headers, and errors the body after them.

const abortError = () => new DOMException("The operation was aborted.", "AbortError");

function headerValues(raw) {
  const values = new Map();
  for (const [name, value] of Object.entries(raw || {})) {
    if (Array.isArray(value)) values.set(name.toLowerCase(), value.map(String).join(", "));
    else if (value !== undefined && value !== null) values.set(name.toLowerCase(), String(value));
  }
  return {
    get: (name) => values.get(String(name).toLowerCase()) ?? null,
    has: (name) => values.has(String(name).toLowerCase()),
    keys: () => values.keys(),
  };
}

function hasHeader(headers, wanted) {
  return Object.keys(headers || {}).some((name) => name.toLowerCase() === wanted);
}

// FormData, bytes or text, as fetch would encode it (a form gets its boundary).
async function serializeBody(url, body) {
  if (body === undefined || body === null) return { bytes: Buffer.alloc(0), contentType: null };
  const encoded = new Request(url, { method: "POST", body });
  return {
    bytes: Buffer.from(await encoded.arrayBuffer()),
    contentType: encoded.headers.get("content-type"),
  };
}

function sameOrigin(location, url) {
  try {
    return new URL(location, url).origin === new URL(url).origin;
  } catch {
    return false;
  }
}

/**
 * `fetch(url, init)` over `net.request` on `session`. `init`: `method`,
 * `headers` (a plain object), `body`, `signal`, `watchUpload(read)` where
 * `read()` returns Electron's `{ active, started, current, total }`.
 * `net` is Electron's module (injected by tests).
 */
function createNetRequestFetch({ session, net = null }) {
  return async function netRequestFetch(url, init = {}) {
    const signal = init.signal;
    if (signal?.aborted) throw abortError();
    const { bytes, contentType } = await serializeBody(url, init.body);
    if (signal?.aborted) throw abortError();

    const request = (net ?? require("electron").net).request({
      method: init.method || "POST",
      url,
      session,
      useSessionCookies: false,
      redirect: "manual",
    });
    for (const [name, value] of Object.entries(init.headers || {})) {
      request.setHeader(name, value);
    }
    if (contentType && !hasHeader(init.headers, "content-type")) {
      request.setHeader("Content-Type", contentType);
    }
    init.watchUpload?.(() => request.getUploadProgress());

    return new Promise((resolve, reject) => {
      let answered = false;
      let finished = false;
      let bodyController = null;
      let refusedRedirect = false;

      const finish = (settle) => {
        if (finished) return;
        finished = true;
        signal?.removeEventListener("abort", onAbort);
        settle();
      };
      const fail = (error) => {
        if (!answered) finish(() => reject(error));
        else finish(() => bodyController?.error(error));
      };
      function onAbort() {
        request.abort();
        fail(abortError());
      }
      signal?.addEventListener("abort", onAbort, { once: true });

      request.on("login", (_authInfo, callback) => callback());
      request.on("redirect", (_status, _method, location) => {
        if (sameOrigin(location, url)) request.followRedirect();
        else refusedRedirect = true;
      });
      request.on("error", (error) => {
        fail(refusedRedirect ? new Error("net::ERR_UNSAFE_REDIRECT (another origin)") : error);
      });
      request.on("response", (response) => {
        if (finished) return;
        const body = new ReadableStream({
          start(controller) {
            bodyController = controller;
            response.on("data", (chunk) => {
              if (!finished) controller.enqueue(new Uint8Array(chunk));
            });
            response.on("end", () => finish(() => controller.close()));
            response.on("error", (error) => fail(error));
            response.on("aborted", () => fail(abortError()));
            // A connection that closed before the end of the answer.
            response.on("close", () => fail(new Error("net::ERR_CONNECTION_CLOSED")));
          },
          cancel() {
            finish(() => request.abort());
          },
        });
        answered = true;
        const status = response.statusCode;
        resolve({
          status,
          ok: status >= 200 && status < 300,
          statusText: typeof response.statusMessage === "string" ? response.statusMessage : "",
          headers: headerValues(response.headers),
          body,
        });
      });

      try {
        request.end(bytes);
      } catch (error) {
        fail(error);
      }
    });
  };
}

/** A pool for the transcription runner: net.request on `session`, and its reset. */
function netRequestPool(session, { net = null } = {}) {
  return {
    fetch: createNetRequestFetch({ session, net }),
    closeAllConnections: () => session.closeAllConnections(),
  };
}

module.exports = { createNetRequestFetch, netRequestPool };
