'use strict';

const { app } = require('electron');
const { APP_ID } = require('./config');
const { ctx, clearAllTimers, setTrackedTimeout } = require('./state');
const { loadSettings } = require('./store');
const { applyChromiumFlags, startMemoryGuard, stopMemoryGuard } = require('./memory');
const { startUpdateScheduler, stopUpdateScheduler } = require('./updater');
const { releaseAttentionResources } = require('./attention');
const { releaseWindowIconCache } = require('./window-icon');
const { destroySiteView } = require('./view');
const { destroyTray, showMainWindow } = require('./tray');
const { createWindow } = require('./window');
const { registerIpc } = require('./ipc');
const { installDesktopShortcut, migrateLegacyDesktopShortcut } = require('./shortcut');

applyChromiumFlags();
if (process.platform === 'win32') app.setAppUserModelId(APP_ID);

function cleanupAll() {
  ctx.quitting = true;
  stopUpdateScheduler();
  stopMemoryGuard();
  clearAllTimers();
  destroySiteView();
  destroyTray();
  releaseAttentionResources();
  releaseWindowIconCache();
}

if (process.argv.includes('--install-shortcut')) {
  app.whenReady().then(() => {
    const ok = installDesktopShortcut();
    app.exit(ok ? 0 : 1);
  });
} else {
  const gotLock = global.__clinkGotLock || app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
  } else {
    global.__clinkGotLock = true;
    app.on('second-instance', () => showMainWindow(createWindow));

    app.whenReady().then(() => {
      loadSettings();
      registerIpc(createWindow);
      createWindow();
      startMemoryGuard();
      startUpdateScheduler();
      setTrackedTimeout(() => {
        try { migrateLegacyDesktopShortcut(); } catch {}
      }, 1500);
      app.on('activate', () => showMainWindow(createWindow));
    });

    app.on('before-quit', cleanupAll);

    app.on('window-all-closed', () => {
      cleanupAll();
      app.exit(0);
    });
  }
}
