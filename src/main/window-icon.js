'use strict';

const { app, screen, nativeImage } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { APP_ID, assetPath, dbg } = require('./config');
const { setTrackedTimeout, clearTrackedTimeout } = require('./state');

let cachedIcon = null;
let cachedStableIcoPath = '';

function loadWindowIcon() {
  if (cachedIcon && !cachedIcon.isEmpty()) return cachedIcon;
  for (const name of ['icon-v2.png', 'icon-v2.ico']) {
    try {
      const p = assetPath(name);
      if (!p || !fs.existsSync(p)) continue;
      const img = nativeImage.createFromPath(p);
      if (img && !img.isEmpty()) {
        cachedIcon = img;
        return cachedIcon;
      }
    } catch {
      /* fallback to next candidate */
    }
  }
  return undefined;
}

function syncStableIcoPath() {
  if (cachedStableIcoPath && fs.existsSync(cachedStableIcoPath)) return cachedStableIcoPath;
  const srcIco = assetPath('icon-v2.ico');
  try {
    if (srcIco && fs.existsSync(srcIco) && app && typeof app.getPath === 'function') {
      const userData = app.getPath('userData');
      const stablePath = path.join(userData, 'app-icon.ico');
      const srcBuf = fs.readFileSync(srcIco);
      let needWrite = true;
      if (fs.existsSync(stablePath)) {
        try {
          const curBuf = fs.readFileSync(stablePath);
          if (curBuf.equals(srcBuf)) needWrite = false;
        } catch {
          needWrite = true;
        }
      }
      if (needWrite) {
        fs.mkdirSync(userData, { recursive: true });
        const tmp = `${stablePath}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, srcBuf);
        fs.renameSync(tmp, stablePath);
      }
      cachedStableIcoPath = stablePath;
      return cachedStableIcoPath;
    }
  } catch (err) {
    dbg('stable-ico-sync-err:' + err);
  }
  if (srcIco && fs.existsSync(srcIco)) return srcIco;
  return app && app.isPackaged ? process.execPath : '';
}

function applyWindowIcon(win) {
  if (!win || win.isDestroyed()) return false;
  let applied = false;
  const img = loadWindowIcon();
  if (img && !img.isEmpty()) {
    try {
      win.setIcon(img);
      applied = true;
    } catch (err) {
      dbg('set-icon-err:' + err);
    }
  }
  if (process.platform === 'win32' && typeof win.setAppDetails === 'function') {
    const iconPath = syncStableIcoPath();
    if (iconPath) {
      try {
        win.setAppDetails({
          appId: APP_ID,
          appIconPath: iconPath,
          appIconIndex: 0,
        });
        applied = true;
      } catch (err) {
        dbg('set-app-details-err:' + err);
      }
    }
  }
  return applied;
}

function watchWindowIconHealth(win) {
  if (!win || win.isDestroyed()) return () => {};
  let timer = null;

  const scheduleRefresh = (reason) => {
    clearTrackedTimeout(timer);
    timer = setTrackedTimeout(() => {
      timer = null;
      if (!win || win.isDestroyed()) return;
      cachedIcon = null;
      applyWindowIcon(win);
      dbg('icon-refreshed:' + reason);
    }, 250);
  };

  const onShow = () => scheduleRefresh('show');
  const onRestore = () => scheduleRefresh('restore');
  const onDisplayMetrics = () => scheduleRefresh('display-metrics');
  const onDisplayAdded = () => scheduleRefresh('display-added');
  const onDisplayRemoved = () => scheduleRefresh('display-removed');
  const onChildGone = (_event, details) => {
    if (details && details.type === 'GPU') scheduleRefresh('gpu-restart');
  };

  win.on('show', onShow);
  win.on('restore', onRestore);
  screen.on('display-metrics-changed', onDisplayMetrics);
  screen.on('display-added', onDisplayAdded);
  screen.on('display-removed', onDisplayRemoved);
  app.on('child-process-gone', onChildGone);

  const cleanup = () => {
    clearTrackedTimeout(timer);
    timer = null;
    try {
      screen.removeListener('display-metrics-changed', onDisplayMetrics);
      screen.removeListener('display-added', onDisplayAdded);
      screen.removeListener('display-removed', onDisplayRemoved);
      app.removeListener('child-process-gone', onChildGone);
    } catch {
      /* ignore */
    }
  };

  win.once('closed', cleanup);
  return cleanup;
}

function releaseWindowIconCache() {
  cachedIcon = null;
  cachedStableIcoPath = '';
}

module.exports = {
  loadWindowIcon,
  syncStableIcoPath,
  applyWindowIcon,
  watchWindowIconHealth,
  releaseWindowIconCache,
};
