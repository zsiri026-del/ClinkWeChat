'use strict';

const { BrowserWindow, screen } = require('electron');
const path = require('node:path');
const { ROOT, TARGET_URL, APP_DISPLAY_NAME } = require('./config');
const { ctx, send, setTrackedTimeout, clearTrackedTimeout } = require('./state');
const { settings, readWindowState, saveWindowState } = require('./store');
const { sanitizeBounds } = require('./bounds');
const { clearAttention } = require('./attention');
const { loadWindowIcon, applyWindowIcon, watchWindowIconHealth } = require('./window-icon');
const { createSiteView, layoutView, scheduleLayoutView, destroySiteView } = require('./view');
const { createTray, hasTray, hideToTray, refreshTrayMenu } = require('./tray');
const { runDiagIfNeeded } = require('./diag');
const { readPkgVersion } = require('./semver');

function createWindow() {
  const saved = sanitizeBounds(readWindowState());
  const area = screen.getPrimaryDisplay().workAreaSize;
  const defW = Math.min(1280, Math.max(920, area.width - 120));
  const defH = Math.min(860, Math.max(600, area.height - 120));

  const win = new BrowserWindow({
    width: saved && saved.width ? Math.min(saved.width, area.width) : defW,
    height: saved && saved.height ? Math.min(saved.height, area.height) : defH,
    x: saved ? saved.x : undefined,
    y: saved ? saved.y : undefined,
    minWidth: 900,
    minHeight: 580,
    frame: false,
    show: false,
    backgroundColor: '#0f172a',
    title: APP_DISPLAY_NAME,
    icon: loadWindowIcon(),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: true,
      spellcheck: false,
    },
  });

  ctx.win = win;
  applyWindowIcon(win);
  watchWindowIconHealth(win);
  win.setMenu(null);
  win.loadFile(path.join(__dirname, '..', 'index.html'));
  const view = createSiteView(win);

  win.webContents.once('did-finish-load', () => {
    send('host-info', { version: readPkgVersion(ROOT), target: TARGET_URL });
    if (view && !view.webContents.isDestroyed()) view.webContents.loadURL(TARGET_URL);
  });

  let shown = false;
  let showFallbackTimer = null;
  const ensureShown = () => {
    if (shown || !ctx.win || ctx.win.isDestroyed()) return;
    shown = true;
    clearTrackedTimeout(showFallbackTimer);
    showFallbackTimer = null;
    ctx.win.show();
    applyWindowIcon(ctx.win);
    layoutView();
    createTray(createWindow);
  };
  win.once('ready-to-show', ensureShown);
  showFallbackTimer = setTrackedTimeout(ensureShown, 3500);

  win.on('focus', clearAttention);
  // A restored native window may change client size without a final resize event.
  let settleLayout = null;
  const refreshView = () => {
    if (ctx.win !== win || win.isDestroyed() || win.isMinimized()) return;
    layoutView();
    clearTrackedTimeout(settleLayout);
    settleLayout = setTrackedTimeout(() => {
      settleLayout = null;
      if (ctx.win === win) layoutView();
    }, 180);
  };
  win.on('restore', () => {
    clearAttention();
    refreshView();
  });
  win.on('show', refreshView);
  win.on('resize', scheduleLayoutView);
  win.on('maximize', layoutView);
  win.on('unmaximize', layoutView);
  win.on('enter-full-screen', layoutView);
  win.on('leave-full-screen', layoutView);

  win.on('close', (event) => {
    if (!ctx.quitting && settings.closeToTray && hasTray()) {
      event.preventDefault();
      hideToTray();
      return;
    }
    const b = win.getNormalBounds ? win.getNormalBounds() : win.getBounds();
    saveWindowState(b);
  });

  win.on('closed', () => {
    clearTrackedTimeout(settleLayout);
    clearTrackedTimeout(showFallbackTimer);
    showFallbackTimer = null;
    destroySiteView();
    ctx.win = null;
    refreshTrayMenu(createWindow);
  });

  runDiagIfNeeded(createWindow);
  return win;
}

module.exports = { createWindow };
