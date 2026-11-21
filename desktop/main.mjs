// GazeLearn desktop app: runs the same server in-process and shows it in a native window
// with camera permission granted for eye tracking.
import { app, BrowserWindow, session, shell } from 'electron';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = app.isPackaged ? app.getAppPath() : path.join(here, '..');
// Packaged apps are read-only, so the database lives in the user's app-data folder.
if (app.isPackaged && !process.env.DB_PATH) process.env.DB_PATH = path.join(app.getPath('userData'), 'gazelearn.db');
process.env.QUIET ??= '1';

const { start } = await import(pathToFileURL(path.join(root, 'server', 'index.js')).href);
let server, url;

// Note: no top-level `await app.whenReady()` - Electron only fires "ready" after the ESM entry finishes.
app.whenReady().then(async () => {
  // Fixed port keeps logins/calibration (stored per origin) across launches; fall back to any free port.
  server = await start(Number(process.env.DESKTOP_PORT || 47321)).catch(() => start(0));
  url = `http://localhost:${server.address().port}`;
  const allow = new Set(['media', 'fullscreen', 'clipboard-sanitized-write']);
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(allow.has(permission)));
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => allow.has(permission));
  createWindow();
});

function createWindow() {
  const win = new BrowserWindow({
    width: 1320, height: 880, minWidth: 380, minHeight: 600,
    title: 'GazeLearn', backgroundColor: '#ffffff', autoHideMenuBar: true, show: !process.env.SMOKE,
    icon: path.join(here, 'icon.png'),
    webPreferences: { contextIsolation: true, sandbox: true },
  });
  // Our pages open in-app; external links (meeting rooms, docs) open in the system browser.
  win.webContents.setWindowOpenHandler(({ url: target }) => {
    if (target.startsWith(url)) return { action: 'allow' };
    shell.openExternal(target);
    return { action: 'deny' };
  });
  win.loadURL(url);
  if (process.env.SMOKE) { // `SMOKE=result.txt npm start`: load hidden, write the page title to the file, exit
    win.webContents.once('did-finish-load', async () => {
      const { writeFileSync } = await import('node:fs');
      writeFileSync(process.env.SMOKE, `SMOKE OK ${url} - ${await win.webContents.executeJavaScript('document.title')}`);
      app.quit();
    });
  }
}

app.on('activate', () => url && !BrowserWindow.getAllWindows().length && createWindow());
app.on('window-all-closed', () => { server?.close(); app.quit(); });
