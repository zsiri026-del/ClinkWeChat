'use strict';

const { WebContentsView } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { PARTITION, TARGET_URL, RAIL_W, TITLE_H, isTrusted, dbg } = require('./config');
const { ctx, send, setTrackedTimeout, clearTrackedTimeout } = require('./state');
const { initSiteSession } = require('./session-setup');
const { cancelAutoFill } = require('./autofill');
const { cancelCookieCheck } = require('./cookies');
const { bindViewEvents } = require('./view-events');
const { discardCapture } = require('./image-diagnostics');

let hookSource = null;
let pasteHookSource = null;
let layoutTimer = null;

function loadHookSource() {
  if (hookSource !== null) return hookSource;
  try {
    hookSource = fs.readFileSync(path.join(__dirname, '..', 'inject', 'activity-hook.js'), 'utf8');
  } catch {
    hookSource = '';
  }
  return hookSource;
}

function loadPasteHookSource() {
  if (pasteHookSource !== null) return pasteHookSource;
  try {
    pasteHookSource = fs.readFileSync(path.join(__dirname, '..', 'inject', 'paste-files-hook.js'), 'utf8');
  } catch {
    pasteHookSource = '';
  }
  return pasteHookSource;
}

function injectActivityHook(wc) {
  if (!wc || wc.isDestroyed()) return;
  const code = loadHookSource();
  if (code) wc.executeJavaScript(code, true).catch((err) => dbg('inject-failed:' + err));
  const pasteCode = loadPasteHookSource();
  if (pasteCode) wc.executeJavaScript(pasteCode, true).catch((err) => dbg('paste-inject-failed:' + err));
}

function layoutView() {
  clearTrackedTimeout(layoutTimer);
  layoutTimer = null;
  if (!ctx.win || ctx.win.isDestroyed() || ctx.win.isMinimized() || !ctx.view || ctx.view.webContents.isDestroyed()) return;
  const { width, height } = ctx.win.getContentBounds();
  if (width <= RAIL_W || height <= TITLE_H) return;
  ctx.view.setBounds({
    x: RAIL_W,
    y: TITLE_H,
    width: Math.max(0, width - RAIL_W),
    height: Math.max(0, height - TITLE_H),
  });
}

function scheduleLayoutView() {
  if (layoutTimer) return;
  layoutTimer = setTrackedTimeout(layoutView, 16);
}

function destroySiteView() {
  cancelAutoFill();
  cancelCookieCheck();
  discardCapture();
  clearTrackedTimeout(layoutTimer);
  layoutTimer = null;
  if (ctx.view) {
    const oldView = ctx.view;
    ctx.view = null;
    try {
      if (ctx.win && !ctx.win.isDestroyed() && ctx.win.contentView && typeof ctx.win.contentView.removeChildView === 'function') {
        ctx.win.contentView.removeChildView(oldView);
      }
    } catch {
      /* ignore */
    }
    try {
      if (!oldView.webContents.isDestroyed()) oldView.webContents.destroy();
    } catch {
      /* ignore */
    }
  }
}

function createSiteView(win) {
  initSiteSession();
  const view = new WebContentsView({
    webPreferences: {
      partition: PARTITION,
      preload: path.join(__dirname, '..', 'site-preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  ctx.view = view;
  win.contentView.addChildView(view);
  layoutView();

  const wc = view.webContents;
  wc.setUserAgent(wc.getUserAgent().replace(/\sElectron\/[\d.]+/g, '').replace(/\sclink-wechat\/[\d.]+/g, ''));

  bindViewEvents(view, injectActivityHook);
  view.setVisible(false);
  return view;
}

function recycleSiteView() {
  if (!ctx.win || ctx.win.isDestroyed()) return false;
  let nextUrl = TARGET_URL;
  let zoomLevel = 0;
  if (ctx.view && !ctx.view.webContents.isDestroyed()) {
    try {
      const cur = ctx.view.webContents.getURL();
      if (isTrusted(cur)) nextUrl = cur;
    } catch {
      /* fallback to TARGET_URL */
    }
    try {
      zoomLevel = ctx.view.webContents.getZoomLevel() || 0;
    } catch {
      zoomLevel = 0;
    }
  }
  destroySiteView();
  const view = createSiteView(ctx.win);
  if (zoomLevel !== 0) {
    try { view.webContents.setZoomLevel(zoomLevel); } catch {}
  }
  send('site-status', { state: 'loading', url: nextUrl, forceOverlay: true });
  view.webContents.loadURL(nextUrl);
  return true;
}

module.exports = { createSiteView, layoutView, scheduleLayoutView, destroySiteView, recycleSiteView };
