'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('museDesktop', {
  platform: process.platform,
  getConfig: () => ipcRenderer.invoke('muse:get-config'),
  saveConfig: (cfg) => ipcRenderer.invoke('muse:save-config', cfg),
});
