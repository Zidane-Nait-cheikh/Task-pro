// ═══════════════════════════════════════════════════════════
//  Task Pro — Electron Main Process
//  Starts the Express server, then opens a native Mac window.
// ═══════════════════════════════════════════════════════════

const { app, BrowserWindow, shell, Menu } = require('electron');
const path   = require('path');
const http   = require('http');

// Point DB next to the Electron app's user data, not inside .asar
process.env.DB_PATH = path.join(app.getPath('userData'), 'taskpro.db');

// Start Express server
const { app: expressApp, PORT } = require('../server');
let server;

function startServer() {
  return new Promise((resolve, reject) => {
    server = expressApp.listen(PORT, '127.0.0.1', () => resolve());
    server.on('error', reject);
  });
}

// Poll until Express is responding
function waitForServer(retries = 20) {
  return new Promise((resolve, reject) => {
    const attempt = (n) => {
      http.get(`http://127.0.0.1:${PORT}/api/health`, res => {
        if (res.statusCode < 500) resolve();
        else if (n > 0) setTimeout(() => attempt(n-1), 300);
        else reject(new Error('Server did not start'));
      }).on('error', () => {
        if (n > 0) setTimeout(() => attempt(n-1), 300);
        else reject(new Error('Server unreachable'));
      });
    };
    attempt(retries);
  });
}

let mainWindow;

function createWindow() {
  mainWindow = new BrowserWindow({
    width:  1280,
    height: 820,
    minWidth:  800,
    minHeight: 600,
    titleBarStyle: 'hiddenInset',   // Mac traffic lights overlaid on app
    vibrancy: 'under-window',
    visualEffectState: 'active',
    backgroundColor: '#0f0f13',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
    },
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
  });

  mainWindow.loadURL(`http://127.0.0.1:${PORT}`);

  // Open external links in the default browser, not in Electron
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => { mainWindow = null; });
}

// ── App menu (Mac) ──────────────────────────────────────────
function buildMenu() {
  const template = [
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' }, { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' }, { role: 'zoom' },
        { type: 'separator' },
        { role: 'front' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ── Lifecycle ───────────────────────────────────────────────
app.whenReady().then(async () => {
  try {
    await startServer();
    await waitForServer();
  } catch (err) {
    console.error('Failed to start server:', err);
    app.quit();
    return;
  }
  buildMenu();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (server) server.close();
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  if (server) server.close();
});
