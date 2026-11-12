// An Electron main script run.js starts once, before the app's first launch, to
// write the harness's base settings into the throwaway profile's localStorage for
// the dev server's origin, so the app never starts on default settings (sounds,
// meeting prompts, onboarding). Every request is answered locally with a blank
// page; nothing reaches the dev server or the network.
//
// Env: OW_E2E_USER_DATA (the profile), OW_E2E_ORIGIN ("http://localhost:5183"),
// OW_E2E_SETTINGS (a JSON object of string values).

const { app, BrowserWindow, session } = require("electron");

app.setPath("userData", process.env.OW_E2E_USER_DATA);
app.disableHardwareAcceleration();

async function seed() {
  const origin = process.env.OW_E2E_ORIGIN;
  const settings = JSON.parse(process.env.OW_E2E_SETTINGS || "{}");
  const ses = session.defaultSession;
  ses.protocol.handle(
    "http",
    () =>
      new Response("<!doctype html><title>seed</title>", {
        headers: { "content-type": "text/html" },
      })
  );
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
  await win.loadURL(`${origin}/`);
  const written = await win.webContents.executeJavaScript(
    `(() => { const s = ${JSON.stringify(settings)}; for (const k of Object.keys(s)) localStorage.setItem(k, s[k]); return Object.keys(s).filter((k) => localStorage.getItem(k) === s[k]).length; })()`
  );
  ses.flushStorageData();
  win.destroy();
  if (written !== Object.keys(settings).length) throw new Error("not every setting was written");
}

// A normal quit, so the storage service writes everything to disk before exiting.
app
  .whenReady()
  .then(seed)
  .then(
    () => app.quit(),
    (error) => {
      console.error(error?.message || error);
      app.exit(1);
    }
  );
