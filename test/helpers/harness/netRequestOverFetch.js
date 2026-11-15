// Electron's `net.request`, faked over a stub session's `fetch`, for suites
// that stub electron and drive ipcHandlers.js: main's batch speech-to-text
// sends through net.request (src/helpers/netRequestFetch.js), which writes
// the serialized form; this parses it back and hands the session's fetch a
// FormData body, so those suites keep reading `init.body` as a form. The
// upload reads as done once the body is written; an abort aborts the fetch.
const { EventEmitter } = require("node:events");

function headersObject(headers) {
  const out = {};
  if (!headers) return out;
  if (typeof headers.forEach === "function") {
    headers.forEach((value, name) => {
      out[name.toLowerCase()] = value;
    });
    return out;
  }
  for (const [name, value] of Object.entries(headers)) out[name.toLowerCase()] = String(value);
  return out;
}

function netRequestOverFetch() {
  return function request(options) {
    const req = new EventEmitter();
    const headers = {};
    const controller = new AbortController();
    let total = 0;
    let ended = false;
    let aborted = false;

    req.setHeader = (name, value) => {
      headers[name] = value;
    };
    req.getUploadProgress = () =>
      ended
        ? { active: true, started: true, current: total, total }
        : { active: false, started: false, current: 0, total: 0 };
    req.followRedirect = () => {};
    req.abort = () => {
      if (aborted) return;
      aborted = true;
      controller.abort();
      req.emit("abort");
    };
    req.end = (chunk) => {
      const bytes = chunk ? Buffer.from(chunk) : Buffer.alloc(0);
      total = bytes.length;
      ended = true;
      setImmediate(() => send(bytes));
      return req;
    };

    async function send(bytes) {
      const typeName = Object.keys(headers).find((name) => name.toLowerCase() === "content-type");
      const contentType = typeName ? headers[typeName] : null;
      let body = bytes;
      const sent = { ...headers };
      if (/^multipart\/form-data/i.test(contentType || "")) {
        body = await new Response(bytes, { headers: { "content-type": contentType } }).formData();
        delete sent[typeName];
      }
      let response;
      try {
        response = await options.session.fetch(options.url, {
          method: options.method,
          headers: sent,
          body,
          signal: controller.signal,
        });
      } catch (error) {
        if (!aborted) req.emit("error", error);
        return;
      }
      if (aborted) return;
      const message = new EventEmitter();
      message.statusCode = response.status;
      message.statusMessage = typeof response.statusText === "string" ? response.statusText : "";
      message.headers = headersObject(response.headers);
      req.emit("response", message);
      try {
        const reader = response.body?.getReader?.();
        if (reader) {
          while (!aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!aborted) message.emit("data", Buffer.from(value));
          }
        } else if (typeof response.text === "function") {
          const text = await response.text();
          if (text && !aborted) message.emit("data", Buffer.from(text));
        }
        if (aborted) return;
        message.emit("end");
        message.emit("close");
      } catch (error) {
        if (!aborted) message.emit("error", error);
      }
    }

    return req;
  };
}

module.exports = { netRequestOverFetch };
