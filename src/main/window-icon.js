'use strict';

const { app, screen, nativeImage } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { ROOT, APP_ID, APP_DISPLAY_NAME, assetPath, dbg } = require('./config');
const { setTrackedTimeout, clearTrackedTimeout } = require('./state');
const { logIconEvent, captureIconDiagSnapshot } = require('./icon-diag');

let cachedIcon = null;
let cachedStableIcoPath = '';

function computeIconHash8(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8);
}

function resolveExecutablePath() {
  if (process.env.PORTABLE_EXECUTABLE_FILE && fs.existsSync(process.env.PORTABLE_EXECUTABLE_FILE)) {
    return process.env.PORTABLE_EXECUTABLE_FILE;
  }
  return process.execPath;
}

function resolveRelaunchCommand() {
  const exe = resolveExecutablePath();
  if (app && app.isPackaged) return `"${exe}"`;
  return `"${exe}" "${ROOT}"`;
}

function buildMultiDpiWindowImage(basePngPath) {
  const src = nativeImage.createFromPath(basePngPath);
  if (!src || src.isEmpty()) return null;

  if (typeof nativeImage.createEmpty === 'function') {
    try {
      const multi = nativeImage.createEmpty();
      const specs = [
        { scaleFactor: 1.0, size: 32 },
        { scaleFactor: 1.25, size: 40 },
        { scaleFactor: 1.5, size: 48 },
        { scaleFactor: 2.0, size: 64 },
        { scaleFactor: 4.0, size: 128 },
      ];
      for (const { scaleFactor, size } of specs) {
        const resized = src.resize({ width: size, height: size, quality: 'best' });
        multi.addRepresentation({
          scaleFactor,
          width: size,
          height: size,
          buffer: resized.toPNG(),
        });
      }
      if (!multi.isEmpty()) return multi;
    } catch (err) {
      dbg('multi-dpi-icon-err:' + err);
      logIconEvent('multi-dpi-err', String((err && err.message) || err));
    }
  }
  return src;
}

function loadWindowIcon() {
  if (cachedIcon && !cachedIcon.isEmpty()) return cachedIcon;
  try {
    const pngPath = assetPath('icon-v2.png');
    if (pngPath && fs.existsSync(pngPath)) {
      const multi = buildMultiDpiWindowImage(pngPath);
      if (multi && !multi.isEmpty()) {
        cachedIcon = multi;
        return cachedIcon;
      }
    }
  } catch (err) {
    dbg('load-png-icon-err:' + err);
    logIconEvent('load-png-err', String((err && err.message) || err));
  }
  try {
    const icoPath = syncStableIcoPath() || assetPath('icon-v2.ico');
    if (icoPath && fs.existsSync(icoPath)) {
      const img = nativeImage.createFromPath(icoPath);
      if (img && !img.isEmpty()) {
        cachedIcon = img;
        return cachedIcon;
      }
    }
  } catch (err) {
    dbg('load-ico-icon-err:' + err);
    logIconEvent('load-ico-err', String((err && err.message) || err));
  }
  logIconEvent('load-icon-empty', 'both png and ico failed');
  return undefined;
}

function pruneStaleIcons(userData, keepName) {
  try {
    for (const entry of fs.readdirSync(userData, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const name = entry.name;
      if (name === keepName) continue;
      if (name === 'app-icon.ico' || /^app-icon-[0-9a-f]{8}\.ico$/i.test(name)) {
        try {
          fs.rmSync(path.join(userData, name), { force: true });
        } catch {
          /* file may still be held by Shell cache; safe to ignore */
        }
      }
    }
  } catch {
    /* ignore */
  }
}

function syncStableIcoPath() {
  if (cachedStableIcoPath && fs.existsSync(cachedStableIcoPath)) return cachedStableIcoPath;
  const srcIco = assetPath('icon-v2.ico');
  try {
    if (srcIco && fs.existsSync(srcIco) && app && typeof app.getPath === 'function') {
      const userData = app.getPath('userData');
      const srcBuf = fs.readFileSync(srcIco);
      const hash8 = computeIconHash8(srcBuf);
      // Content-hashed filename guarantees Windows Shell IconCache never serves stale blank/old icon bytes.
      const fileName = `app-icon-${hash8}.ico`;
      const stablePath = path.join(userData, fileName);
      let needWrite = true;
      if (fs.existsSync(stablePath)) {
        try {
          if (fs.readFileSync(stablePath).equals(srcBuf)) needWrite = false;
        } catch {
          needWrite = true;
        }
      }
      if (needWrite) {
        fs.mkdirSync(userData, { recursive: true });
        const tmp = `${stablePath}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, srcBuf);
        fs.renameSync(tmp, stablePath);
        pruneStaleIcons(userData, fileName);
      }
      cachedStableIcoPath = stablePath;
      logIconEvent('sync-stable-ico', { srcIco, stablePath, size: srcBuf.length, wrote: needWrite });
      return cachedStableIcoPath;
    }
  } catch (err) {
    dbg('stable-ico-sync-err:' + err);
    logIconEvent('sync-stable-ico-err', String((err && err.message) || err));
  }
  if (srcIco && fs.existsSync(srcIco)) return srcIco;
  return app && app.isPackaged ? resolveExecutablePath() : '';
}

function notifyShellIconChanged() {
  if (process.platform !== 'win32') return;
  try {
    const ps = [
      'Add-Type -MemberDefinition \'[DllImport("shell32.dll")] public static extern void SHChangeNotify(int wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2);\' -Name ShellNotify -Namespace ClinkUtil',
      '[ClinkUtil.ShellNotify]::SHChangeNotify(0x08000000, 0x0000, [IntPtr]::Zero, [IntPtr]::Zero)',
    ].join('; ');
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps],
      { detached: true, stdio: 'ignore', windowsHide: true },
    );
    child.unref();
    logIconEvent('shell-notify', 'dispatched SHCNE_ASSOCCHANGED');
  } catch (err) {
    dbg('shell-notify-err:' + err);
    logIconEvent('shell-notify-err', String((err && err.message) || err));
  }
}

function applyWindowIcon(win, reason = 'manual') {
  if (!win || win.isDestroyed()) return false;
  let applied = false;
  let method = 'none';
  const iconPath = process.platform === 'win32' ? syncStableIcoPath() : '';

  // On Windows, passing the multi-size .ico file path directly to win.setIcon()
  // lets Electron load exact DPI-matched ICON_BIG (e.g. 40x40@125%) and ICON_SMALL (20x20@125%).
  if (process.platform === 'win32' && iconPath && fs.existsSync(iconPath)) {
    try {
      win.setIcon(iconPath);
      applied = true;
      method = 'ico-path';
    } catch (err) {
      dbg('set-icon-ico-err:' + err);
      logIconEvent('set-icon-ico-err', { reason, iconPath, err: String((err && err.message) || err) });
    }
  }

  if (!applied) {
    const img = loadWindowIcon();
    if (img && !img.isEmpty()) {
      try {
        win.setIcon(img);
        applied = true;
        method = 'native-image';
      } catch (err) {
        dbg('set-icon-err:' + err);
        logIconEvent('set-icon-img-err', { reason, err: String((err && err.message) || err) });
      }
    }
  }

  let appDetailsOk = false;
  let relaunchCmd = '';
  let detailsIconPath = iconPath;
  if (process.platform === 'win32' && typeof win.setAppDetails === 'function') {
    const exe = resolveExecutablePath();
    if (app && app.isPackaged && exe && path.basename(exe).toLowerCase() === '技术chat.exe' && fs.existsSync(exe)) {
      detailsIconPath = exe;
    }
    if (detailsIconPath) {
      relaunchCmd = resolveRelaunchCommand();
      try {
        win.setAppDetails({
          appId: APP_ID,
          appIconPath: detailsIconPath,
          appIconIndex: 0,
          relaunchCommand: relaunchCmd,
          relaunchDisplayName: APP_DISPLAY_NAME,
        });
        applied = true;
        appDetailsOk = true;
      } catch (err) {
        dbg('set-app-details-err:' + err);
        logIconEvent('set-app-details-err', { reason, iconPath: detailsIconPath, err: String((err && err.message) || err) });
      }
    }
  }
  logIconEvent('apply-window-icon', { reason, applied, method, iconPath, detailsIconPath, appId: APP_ID, appDetailsOk, relaunchCmd });
  return applied;
}

function watchWindowIconHealth(win) {
  if (!win || win.isDestroyed()) return () => {};
  let timer = null;
  let postShowTimer = null;
  let diagTimer = null;
  let startupDiagDone = false;

  const scheduleRefresh = (reason, delayMs = 250) => {
    clearTrackedTimeout(timer);
    timer = setTrackedTimeout(() => {
      timer = null;
      if (!win || win.isDestroyed()) return;
      cachedIcon = null;
      applyWindowIcon(win, reason);
      dbg('icon-refreshed:' + reason);
    }, delayMs);
  };

  const onShow = () => {
    scheduleRefresh('show', 200);
    clearTrackedTimeout(postShowTimer);
    postShowTimer = setTrackedTimeout(() => {
      postShowTimer = null;
      if (!win || win.isDestroyed()) return;
      applyWindowIcon(win, 'post-show');
      dbg('icon-refreshed:post-show');
    }, 1000);
    if (!startupDiagDone) {
      startupDiagDone = true;
      clearTrackedTimeout(diagTimer);
      diagTimer = setTrackedTimeout(() => {
        diagTimer = null;
        if (!win || win.isDestroyed()) return;
        captureIconDiagSnapshot(win, 'startup-post-show', syncStableIcoPath()).catch(() => {});
      }, 1800);
    }
  };
  const onRestore = () => scheduleRefresh('restore');
  const onDisplayMetrics = () => scheduleRefresh('display-metrics');
  const onDisplayAdded = () => scheduleRefresh('display-added');
  const onDisplayRemoved = () => scheduleRefresh('display-removed');
  const onChildGone = (_event, details) => {
    if (details && details.type === 'GPU') scheduleRefresh('gpu-restart', 400);
  };

  win.on('show', onShow);
  win.on('restore', onRestore);
  screen.on('display-metrics-changed', onDisplayMetrics);
  screen.on('display-added', onDisplayAdded);
  screen.on('display-removed', onDisplayRemoved);
  app.on('child-process-gone', onChildGone);

  const cleanup = () => {
    clearTrackedTimeout(timer);
    clearTrackedTimeout(postShowTimer);
    clearTrackedTimeout(diagTimer);
    timer = null;
    postShowTimer = null;
    diagTimer = null;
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
  computeIconHash8,
  resolveExecutablePath,
  resolveRelaunchCommand,
  loadWindowIcon,
  syncStableIcoPath,
  notifyShellIconChanged,
  applyWindowIcon,
  watchWindowIconHealth,
  releaseWindowIconCache,
};
