'use strict';

const { app, BrowserWindow, ipcMain, shell } = require('electron');
const fs = require('fs');
const path = require('path');

const DEFAULT_CONFIG = {
  serverUrl: 'http://relay-host:8787',
  token: '',
  clientTag: 'desktop',
};

function getConfigPath() {
  return path.join(app.getPath('userData'), 'muse-link-config.json');
}

function readConfig() {
  try {
    const p = getConfigPath();
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      return {
        ...DEFAULT_CONFIG,
        ...parsed,
      };
    }
  } catch (err) {
    console.warn('[desktop] 读取配置失败:', err.message);
  }
  return { ...DEFAULT_CONFIG };
}

function writeConfig(cfg) {
  const safe = {
    serverUrl: typeof cfg.serverUrl === 'string' && cfg.serverUrl.trim() ? cfg.serverUrl.trim() : DEFAULT_CONFIG.serverUrl,
    token: typeof cfg.token === 'string' ? cfg.token.trim() : '',
    clientTag: typeof cfg.clientTag === 'string' && cfg.clientTag.trim() ? cfg.clientTag.trim() : 'desktop',
  };
  const p = getConfigPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(safe, null, 2) + '\n', 'utf8');
  return safe;
}

let mainWindow = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 780,
    minHeight: 540,
    title: 'Muse Tailchat',
    backgroundColor: '#090b10',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.loadFile(path.join(__dirname, 'www', 'index.html'));

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

ipcMain.handle('muse:get-config', () => {
  const cfg = readConfig();
  if (process.env.MUSE_SERVER_URL) cfg.serverUrl = process.env.MUSE_SERVER_URL;
  if (process.env.MUSE_TOKEN) cfg.token = process.env.MUSE_TOKEN;
  return cfg;
});

ipcMain.handle('muse:save-config', (_event, cfg) => {
  return writeConfig(cfg || {});
});

app.whenReady().then(() => {
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
