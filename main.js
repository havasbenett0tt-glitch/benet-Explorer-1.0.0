// main.js — Electron main process for a Brave-style browser
// Requires Electron 30+ (BaseWindow / WebContentsView).
// Run with: npx electron .

const { app, BaseWindow, WebContentsView, Menu, ipcMain, session, shell } = require('electron');
const path = require('path');

// ---------- Config ----------
const TOOLBAR_HEIGHT = 88;                      // tab strip (40) + address bar (48)
const HOME_URL = 'https://www.google.com';
const SEARCH_URL = 'https://www.google.com/?q=';
const NORMAL_PARTITION = 'persist:main';        // persisted cookies/storage
// Partitions WITHOUT the "persist:" prefix are kept in memory only (used for private tabs)

// Small starter blocklist. Real Brave uses large filter lists (EasyList, uBlock-style rules).
const AD_TRACKER_HOSTS = [
  'doubleclick.net',
  'googlesyndication.com',
  'googleadservices.com',
  'google-analytics.com',
  'googletagmanager.com',
  'adservice.google.com',
  'connect.facebook.net',
  'scorecardresearch.com',
  'taboola.com',
  'outbrain.com',
  'criteo.com',
  'hotjar.com',
  'adnxs.com',
];

// ---------- State ----------
let mainWindow = null;
let uiView = null;                 // toolbar (renders ui.html)
let tabs = [];                     // { id, view, isPrivate, title, url, loading }
let activeTabId = null;
let nextTabId = 1;
let shieldsEnabled = true;
let totalBlocked = 0;
const configuredSessions = new WeakSet();

// ---------- Helpers ----------
function isBlockedHost(hostname) {
  return AD_TRACKER_HOSTS.some(h => hostname === h || hostname.endsWith('.' + h));
}

// Turn what the user typed into a URL: either an address or a search query
function normalizeInput(input) {
  const s = String(input || '').trim();
  if (!s) return HOME_URL;
  if (/^(https?|about|data):/i.test(s)) return s;
  if (!/\s/.test(s) && (s.includes('.') || s.startsWith('localhost'))) return 'https://' + s;
  return SEARCH_URL + encodeURIComponent(s);
}

const canGoBack = wc => (wc.navigationHistory ? wc.navigationHistory.canGoBack() : wc.canGoBack());
const canGoForward = wc => (wc.navigationHistory ? wc.navigationHistory.canGoForward() : wc.canGoForward());
const goBack = wc => (wc.navigationHistory ? wc.navigationHistory.goBack() : wc.goBack());
const goForward = wc => (wc.navigationHistory ? wc.navigationHistory.goForward() : wc.goForward());

function activeTab() {
  return tabs.find(t => t.id === activeTabId) || null;
}

function activeWC() {
  const t = activeTab();
  return t && !t.view.webContents.isDestroyed() ? t.view.webContents : null;
}

// Only accept IPC from our own toolbar view
function onUI(channel, handler) {
  ipcMain.on(channel, (event, ...args) => {
    if (!uiView || event.sender.id !== uiView.webContents.id) return;
    handler(...args);
  });
}

// ---------- Session setup (ad blocking, HTTPS upgrade, permissions) ----------
function configureSession(ses) {
  if (configuredSessions.has(ses)) return;
  configuredSessions.add(ses);

  ses.webRequest.onBeforeRequest((details, callback) => {
    let url;
    try {
      url = new URL(details.url);
    } catch {
      return callback({});
    }

    if (shieldsEnabled) {
      // Upgrade top-level http:// navigations to https:// (except localhost)
      if (
        url.protocol === 'http:' &&
        details.resourceType === 'mainFrame' &&
        !['localhost', '127.0.0.1'].includes(url.hostname)
      ) {
        url.protocol = 'https:';
        return callback({ redirectURL: url.toString() });
      }

      // Block known ad/tracker hosts
      if (isBlockedHost(url.hostname)) {
        totalBlocked++;
        broadcastState();
        return callback({ cancel: true });
      }
    }

    callback({});
  });

  // Deny most permission prompts (camera, mic, location, notifications) by default
  ses.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(['fullscreen', 'clipboard-sanitized-write'].includes(permission));
  });
}

// ---------- Tabs ----------
function createTab({ url = HOME_URL, isPrivate = false } = {}) {
  const id = nextTabId++;
  const partition = isPrivate ? `private-${id}` : NORMAL_PARTITION;
  const ses = session.fromPartition(partition);
  configureSession(ses);

  const view = new WebContentsView({
    webPreferences: {
      session: ses,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });

  const wc = view.webContents;
  const tab = {
    id,
    view,
    isPrivate,
    title: isPrivate ? 'Private Tab' : 'New Tab',
    url: '',
    loading: false,
  };
  tabs.push(tab);

  // Links that open new windows become new tabs (only http/https allowed)
  wc.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:/i.test(target)) createTab({ url: target, isPrivate });
    return { action: 'deny' };
  });

  // Only allow safe schemes in-page; hand mailto/tel to the OS
  wc.on('will-navigate', (event, navUrl) => {
    if (/^(https?|about):/i.test(navUrl)) return;
    event.preventDefault();
    if (/^(mailto|tel):/i.test(navUrl)) shell.openExternal(navUrl).catch(() => {});
  });

  wc.on('page-title-updated', (_e, title) => {
    tab.title = title;
    broadcastState();
  });

  const onNavigate = (_e, navUrl) => {
    tab.url = navUrl;
    broadcastState();
  };
  wc.on('did-navigate', onNavigate);
  wc.on('did-navigate-in-page', onNavigate);

  wc.on('did-start-loading', () => {
    tab.loading = true;
    broadcastState();
  });
  wc.on('did-stop-loading', () => {
    tab.loading = false;
    broadcastState();
  });

  wc.loadURL(normalizeInput(url)).catch(() => {});
  switchTab(id);
  return tab;
}

function switchTab(id) {
  const tab = tabs.find(t => t.id === id);
  if (!tab || !mainWindow) return;

  const prev = activeTab();
  if (prev) mainWindow.contentView.removeChildView(prev.view);

  activeTabId = id;
  mainWindow.contentView.addChildView(tab.view);

  // Keep the toolbar on top of the page
  mainWindow.contentView.removeChildView(uiView);
  mainWindow.contentView.addChildView(uiView);

  layout();
  tab.view.webContents.focus();
  broadcastState();
}

function closeTab(id) {
  const idx = tabs.findIndex(t => t.id === id);
  if (idx === -1) return;

  const [tab] = tabs.splice(idx, 1);
  if (id === activeTabId) {
    mainWindow.contentView.removeChildView(tab.view);
    activeTabId = null;
  }
  if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();

  if (tabs.length === 0) {
    createTab({ url: HOME_URL });
    return;
  }
  if (activeTabId === null) {
    switchTab(tabs[Math.min(idx, tabs.length - 1)].id);
  } else {
    broadcastState();
  }
}

// ---------- Layout & state sync ----------
function layout() {
  if (!mainWindow || !uiView) return;
  const [w, h] = mainWindow.getContentSize();
  uiView.setBounds({ x: 0, y: 0, width: w, height: TOOLBAR_HEIGHT });

  const tab = activeTab();
  if (tab) {
    tab.view.setBounds({
      x: 0,
      y: TOOLBAR_HEIGHT,
      width: w,
      height: Math.max(0, h - TOOLBAR_HEIGHT),
    });
  }
}

function broadcastState() {
  if (!uiView || uiView.webContents.isDestroyed()) return;

  const tab = activeTab();
  const wc = activeWC();

  uiView.webContents.send('state', {
    tabs: tabs.map(t => ({
      id: t.id,
      title: t.title,
      url: t.url,
      isPrivate: t.isPrivate,
      loading: t.loading,
    })),
    activeTabId,
    url: tab ? tab.url : '',
    canGoBack: wc ? canGoBack(wc) : false,
    canGoForward: wc ? canGoForward(wc) : false,
    shieldsEnabled,
    totalBlocked,
  });
}

function toggleShields() {
  shieldsEnabled = !shieldsEnabled;
  broadcastState();
}

// ---------- Window ----------
function createWindow() {
  mainWindow = new BaseWindow({
    width: 1280,
    height: 860,
    minWidth: 600,
    minHeight: 400,
    title: 'Be-net Explorer',
    backgroundColor: '#202124',
  });

  uiView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
    },
  });
  mainWindow.contentView.addChildView(uiView);
  uiView.webContents.loadFile(path.join(__dirname, 'index.html'));

  mainWindow.on('resize', layout);
  mainWindow.on('closed', () => {
    mainWindow = null;
    uiView = null;
    tabs = [];
    activeTabId = null;
  });

  uiView.webContents.once('did-finish-load', () => {
    createTab({ url: HOME_URL });
  });
}

// ---------- IPC from toolbar ----------
onUI('nav:go', input => {
  const wc = activeWC();
  if (wc) wc.loadURL(normalizeInput(input)).catch(() => {});
});
onUI('nav:home', () => {
  const wc = activeWC();
  if (wc) wc.loadURL(HOME_URL).catch(() => {});
});
onUI('nav:back', () => {
  const wc = activeWC();
  if (wc && canGoBack(wc)) goBack(wc);
});
onUI('nav:forward', () => {
  const wc = activeWC();
  if (wc && canGoForward(wc)) goForward(wc);
});
onUI('nav:reload', () => activeWC()?.reload());
onUI('tab:new', () => createTab({ url: HOME_URL }));
onUI('tab:private', () => createTab({ url: HOME_URL, isPrivate: true }));
onUI('tab:switch', id => switchTab(id));
onUI('tab:close', id => closeTab(id));
onUI('shields:toggle', () => toggleShields());

// ---------- Menu & shortcuts ----------
function buildMenu() {
  const toUI = channel => () => uiView && uiView.webContents.send(channel);
  const nextTab = dir => () => {
    if (tabs.length < 2) return;
    const i = tabs.findIndex(t => t.id === activeTabId);
    const n = (i + dir + tabs.length) % tabs.length;
    switchTab(tabs[n].id);
  };

  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: 'File',
        submenu: [
          { label: 'New Tab', accelerator: 'CmdOrCtrl+T', click: () => createTab({ url: HOME_URL }) },
          {
            label: 'New Private Tab',
            accelerator: 'CmdOrCtrl+Shift+N',
            click: () => createTab({ url: HOME_URL, isPrivate: true }),
          },
          {
            label: 'Close Tab',
            accelerator: 'CmdOrCtrl+W',
            click: () => activeTabId !== null && closeTab(activeTabId),
          },
          { type: 'separator' },
          { role: 'quit' },
        ],
      },
      { role: 'editMenu' },
      {
        label: 'Navigate',
        submenu: [
          { label: 'Focus Address Bar', accelerator: 'CmdOrCtrl+L', click: toUI('focus-address') },
          {
            label: 'Back',
            accelerator: 'CmdOrCtrl+[',
            click: () => {
              const wc = activeWC();
              if (wc && canGoBack(wc)) goBack(wc);
            },
          },
          {
            label: 'Forward',
            accelerator: 'CmdOrCtrl+]',
            click: () => {
              const wc = activeWC();
              if (wc && canGoForward(wc)) goForward(wc);
            },
          },
          { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => activeWC()?.reload() },
          { type: 'separator' },
          { label: 'Next Tab', accelerator: 'Ctrl+Tab', click: nextTab(1) },
          { label: 'Previous Tab', accelerator: 'Ctrl+Shift+Tab', click: nextTab(-1) },
        ],
      },
      {
        label: 'Shields',
        submenu: [
          { label: 'Toggle Shields', accelerator: 'CmdOrCtrl+Shift+S', click: toggleShields },
        ],
      },
      {
        label: 'View',
        submenu: [
          { role: 'toggleDevTools' },
          { type: 'separator' },
          { role: 'zoomIn' },
          { role: 'zoomOut' },
          { role: 'resetZoom' },
        ],
      },
    ])
  );
}

// ---------- App lifecycle ----------
app.whenReady().then(() => {
  buildMenu();
  createWindow();

  app.on('activate', () => {
    if (!mainWindow) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
