'use strict';

const { app, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { ROOT, APP_ID, assetPath, dbg } = require('./config');
const { syncStableIcoPath } = require('./window-icon');

const SHORTCUT_NAME = '技术chat';
const LEGACY_SHORTCUT_NAMES = ['客服在线平台'];

function getDesktopDir() {
  try {
    const dir = app.getPath('desktop');
    if (dir) return dir;
  } catch {
    /* fallback below */
  }
  return path.join(app.getPath('home'), 'Desktop');
}

function isOwnedShortcut(details) {
  if (!details || typeof details !== 'object') return false;
  if (details.appUserModelId && details.appUserModelId === APP_ID) return true;
  const target = String(details.target || '').toLowerCase();
  const args = String(details.args || '').toLowerCase();
  const curExec = String(process.execPath || '').toLowerCase();
  if (target && curExec && path.resolve(target) === path.resolve(curExec)) {
    if (!app.isPackaged) return args.includes(path.basename(ROOT).toLowerCase());
    return true;
  }
  const base = path.basename(target);
  return base === '客服在线平台.exe' || base === 'clinkwechat.exe';
}

function resolveShortcutIcon() {
  return syncStableIcoPath() || assetPath('icon-v2.ico');
}

function installDesktopShortcut() {
  const desktop = getDesktopDir();
  const lnk = path.join(desktop, `${SHORTCUT_NAME}.lnk`);
  try {
    fs.rmSync(lnk, { force: true });
  } catch {
    /* ignore */
  }
  const ok = shell.writeShortcutLink(lnk, 'create', {
    target: process.execPath,
    cwd: app.isPackaged ? path.dirname(process.execPath) : ROOT,
    args: app.isPackaged ? '' : `"${ROOT}"`,
    description: `${SHORTCUT_NAME} · 在线客服桌面客户端`,
    icon: resolveShortcutIcon(),
    iconIndex: 0,
    appUserModelId: APP_ID,
  });

  if (ok) {
    for (const oldName of LEGACY_SHORTCUT_NAMES) {
      const oldLnk = path.join(desktop, `${oldName}.lnk`);
      if (!fs.existsSync(oldLnk)) continue;
      try {
        const info = shell.readShortcutLink(oldLnk);
        if (isOwnedShortcut(info)) fs.rmSync(oldLnk, { force: true });
      } catch {
        /* ignore */
      }
    }
  }
  console.log('shortcut:', ok, lnk);
  return ok;
}

function migrateLegacyDesktopShortcut() {
  if (process.platform !== 'win32') return false;
  let desktop;
  try {
    desktop = getDesktopDir();
  } catch {
    return false;
  }
  if (!desktop || !fs.existsSync(desktop)) return false;

  const newLnk = path.join(desktop, `${SHORTCUT_NAME}.lnk`);
  let migrated = false;

  for (const oldName of LEGACY_SHORTCUT_NAMES) {
    const oldLnk = path.join(desktop, `${oldName}.lnk`);
    if (!fs.existsSync(oldLnk)) continue;
    let info;
    try {
      info = shell.readShortcutLink(oldLnk);
    } catch {
      continue;
    }
    if (!isOwnedShortcut(info)) continue;

    if (!fs.existsSync(newLnk)) {
      const created = shell.writeShortcutLink(newLnk, 'create', {
        target: info.target || process.execPath,
        cwd: info.cwd || (app.isPackaged ? path.dirname(process.execPath) : ROOT),
        args: typeof info.args === 'string' ? info.args : '',
        description: `${SHORTCUT_NAME} · 在线客服桌面客户端`,
        icon: resolveShortcutIcon(),
        iconIndex: 0,
        appUserModelId: APP_ID,
      });
      if (!created) continue;
    }

    try {
      fs.rmSync(oldLnk, { force: true });
      migrated = true;
      dbg(`shortcut-migrated:${oldName}->${SHORTCUT_NAME}`);
    } catch {
      /* ignore */
    }
  }

  return migrated;
}

module.exports = {
  SHORTCUT_NAME,
  LEGACY_SHORTCUT_NAMES,
  isOwnedShortcut,
  installDesktopShortcut,
  migrateLegacyDesktopShortcut,
};
