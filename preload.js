// preload.js — exposes a whitelisted IPC bridge to the toolbar (ui.html)
const { contextBridge, ipcRenderer } = require('electron');

const SEND_CHANNELS = [
  'nav:go',
  'nav:home',
  'nav:back',
  'nav:forward',
  'nav:reload',
  'tab:new',
  'tab:private',
  'tab:switch',
  'tab:close',
  'shields:toggle',
];

const RECEIVE_CHANNELS = ['state', 'focus-address'];

contextBridge.exposeInMainWorld('browserAPI', {
  send: (channel, ...args) => {
    if (SEND_CHANNELS.includes(channel)) ipcRenderer.send(channel, ...args);
  },
  on: (channel, callback) => {
    if (RECEIVE_CHANNELS.includes(channel)) {
      ipcRenderer.on(channel, (_event, ...args) => callback(...args));
    }
  },
});
