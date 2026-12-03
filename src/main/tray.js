'use strict';

const { Tray, Notification, nativeImage } = require('electron');
const { execFile } = require('node:child_process');
const { APP_DISPLAY_NAME, assetPath, dbg } = require('./config');
const { ctx } = require('./state');
const { settings, saveSettings, saveWindowState } = require('./store');
const { clearAttention } = require('./attention');
const { buildTrayMenu } = require('./tray-menu');

let lastTrayTopState = null;
let linuxTrayBackendReady = process.platform !== 'linux';

function probeLinuxTrayBackend(createWinFn) {
  if (process.platform !== 'linux') return;
  if (process.env.CLINK_FORCE_TRAY === '1') {
    linuxTrayBackendReady = true;
    refreshTrayMenu(createWinFn, true);
    return;
  }
  const hasDisplay = Boolean(process.env.DISPLAY);
  const hasWayland = Boolean(process.env.WAYLAND_DISPLAY);
  if (!process.env.DBUS_SESSION_BUS_ADDRESS && !hasDisplay) {
    linuxTrayBackendReady = false;
    return;
  }
  execFile(
    'dbus-send',
    [
      '--session',
      '--dest=org.freedesktop.DBus',
      '--type=method_call',
      '--print-reply',
      '/org/freedesktop/DBus',
      'org.freedesktop.DBus.NameHasOwner',
      'string:org.kde.StatusNotifierWatcher',
    ],
    { timeout: 1500, encoding: 'utf8' },
    (err, stdout) => {
      if (err) {
        // Without dbus-send, allow tray only on X11 sessions where GTK status icon fallback exists
        linuxTrayBackendReady = Boolean(hasDisplay && process.env.XDG_CURRENT_DESKTOP);
        if (linuxTrayBackendReady) refreshTrayMenu(createWinFn, true);
        return;
      }
      const hasSni = /\bboolean\s+true\b/i.test(String(stdout || ''));
      // On X11, Electron falls back to GtkStatusIcon even when StatusNotifierWatcher is absent;
      // on pure Wayland (no DISPLAY), StatusNotifierWatcher is required.
      linuxTrayBackendReady = hasSni || (hasDisplay && !hasWayland && Boolean(process.env.XDG_CURRENT_DESKTOP));
      dbg(`linux-tray-probe:sni=${hasSni}:ready=${linuxTrayBackendReady}`);
      if (linuxTrayBackendReady) refreshTrayMenu(createWinFn, true);
    },
  );
}

function hasTray() {
  if (!ctx.tray) return false;
  if (typeof ctx.tray.isDestroyed === 'function' && ctx.tray.isDestroyed()) return false;
  if (process.platform === 'linux' && !linuxTrayBackendReady) return false;
  return true;
}

function buildTrayIcon() {
  try {
    const img = nativeImage.createFromPath(assetPath('icon-v2.png'));
    const size = process.platform === 'linux' ? 32 : 16;
    if (!img.isEmpty()) return img.resize({ width: size, height: size, quality: 'best' });
  } catch {
    /* ignore */
  }
  return nativeImage.createEmpty();
}

function showMainWindow(createWinFn) {
  if (!ctx.win || ctx.win.isDestroyed()) {
    if (typeof createWinFn === 'function') createWinFn();
    return;
  }
  ctx.hiddenAt = 0;
  if (ctx.win.isMinimized()) ctx.win.restore();
  ctx.win.show();
  ctx.win.focus();
  clearAttention();
  dbg('show-from-tray');
}

function hideToTray() {
  if (!ctx.win || ctx.win.isDestroyed()) return false;
  if (!hasTray()) {
    ctx.win.minimize();
    dbg('hide-to-tray-fallback-minimize');
    return false;
  }
  const b = ctx.win.getNormalBounds ? ctx.win.getNormalBounds() : ctx.win.getBounds();
  saveWindowState(b);
  ctx.hiddenAt = Date.now();
  ctx.win.hide();
  dbg('hide-to-tray');
  if (!settings.trayTipShown) {
    settings.trayTipShown = true;
    saveSettings();
    try {
      const body =
        process.platform === 'linux'
          ? `窗口已收起至系统托盘，新消息照常提醒，点击托盘图标并选择「打开${APP_DISPLAY_NAME}」即可唤回。`
          : '窗口已收起至右下角托盘，新消息照常提醒，单击托盘图标即可唤回。';
      new Notification({
        title: `${APP_DISPLAY_NAME} 已在后台运行`,
        body,
        icon: assetPath('icon-v2.png'),
        silent: true,
      }).show();
    } catch {
      /* ignore */
    }
  }
  return true;
}

function refreshTrayMenu(createWinFn, force = false) {
  if (!ctx.tray || (typeof ctx.tray.isDestroyed === 'function' && ctx.tray.isDestroyed())) return;
  const onTop = !!(ctx.win && !ctx.win.isDestroyed() && ctx.win.isAlwaysOnTop());
  if (!force && onTop === lastTrayTopState) return;
  try {
    const built = buildTrayMenu({
      showFn: () => showMainWindow(createWinFn),
      refreshFn: (f) => refreshTrayMenu(createWinFn, f),
    });
    lastTrayTopState = built.onTop;
    ctx.tray.setContextMenu(built.menu);
  } catch {
    /* ignore */
  }
}

function createTray(createWinFn) {
  if (ctx.tray && (typeof ctx.tray.isDestroyed !== 'function' || !ctx.tray.isDestroyed())) return;
  try {
    ctx.tray = new Tray(buildTrayIcon());
  } catch (err) {
    dbg('tray-failed:' + err);
    ctx.tray = null;
    return;
  }
  ctx.tray.setToolTip(APP_DISPLAY_NAME);
  refreshTrayMenu(createWinFn, true);
  if (process.platform === 'linux') {
    linuxTrayBackendReady = Boolean(process.env.XDG_CURRENT_DESKTOP && process.env.DISPLAY && !process.env.WAYLAND_DISPLAY);
    probeLinuxTrayBackend(createWinFn);
  }
  ctx.tray.on('click', () => showMainWindow(createWinFn));
  ctx.tray.on('double-click', () => showMainWindow(createWinFn));
  ctx.tray.on('right-click', () => refreshTrayMenu(createWinFn));
}

function destroyTray() {
  if (!ctx.tray) return;
  try { ctx.tray.destroy(); } catch {}
  ctx.tray = null;
  lastTrayTopState = null;
}

module.exports = { hasTray, createTray, destroyTray, refreshTrayMenu, hideToTray, showMainWindow };
