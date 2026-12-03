'use strict';

const { app, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { ROOT, APP_ID, LEGACY_APP_IDS, APP_DISPLAY_NAME, assetPath, dbg } = require('./config');
const {
  resolveExecutablePath,
  syncStableIcoPath,
  notifyShellIconChanged,
} = require('./window-icon');

const SHORTCUT_NAME = '技术chat';
const LEGACY_SHORTCUT_NAMES = ['客服在线平台', 'ClinkWeChat'];
const OWNED_EXE_NAMES = new Set(['客服在线平台.exe', '技术chat.exe', 'clinkwechat.exe']);
const OWNED_EXE_PATTERNS = [/^kefuonline-.*\.exe$/i, /^techchat-.*\.exe$/i];

function getDesktopDir() {
  try {
    const dir = app.getPath('desktop');
    if (dir) return dir;
  } catch {
    /* fallback below */
  }
  return path.join(app.getPath('home'), 'Desktop');
}

function getShortcutCandidateDirs() {
  const raw = [];
  try {
    const userDesktop = getDesktopDir();
    if (userDesktop) raw.push({ dir: userDesktop, kind: 'user-desktop' });
  } catch {
    /* ignore */
  }
  if (process.platform === 'win32') {
    const pub = process.env.PUBLIC || 'C:\\Users\\Public';
    raw.push({ dir: path.join(pub, 'Desktop'), kind: 'public-desktop' });
    if (process.env.APPDATA) {
      raw.push({
        dir: path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
        kind: 'user-start-menu',
      });
      raw.push({
        dir: path.join(
          process.env.APPDATA,
          'Microsoft',
          'Internet Explorer',
          'Quick Launch',
          'User Pinned',
          'TaskBar',
        ),
        kind: 'taskbar-pinned',
      });
    }
    const progData = process.env.ProgramData || 'C:\\ProgramData';
    raw.push({
      dir: path.join(progData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
      kind: 'common-start-menu',
    });
  }

  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (!item.dir) continue;
    const norm = path.resolve(item.dir).toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(item);
  }
  return out;
}

function isOwnedShortcut(details) {
  if (!details || typeof details !== 'object') return false;
  if (
    details.appUserModelId &&
    (details.appUserModelId === APP_ID || LEGACY_APP_IDS.includes(details.appUserModelId))
  ) {
    return true;
  }
  const target = String(details.target || '').trim();
  const args = String(details.args || '').toLowerCase();
  if (!target) return false;

  const targetLower = target.toLowerCase();
  const rootName = path.basename(ROOT).toLowerCase();
  const candidates = [resolveExecutablePath(), process.execPath].filter(Boolean);
  for (const cur of candidates) {
    if (path.resolve(targetLower) === path.resolve(String(cur).toLowerCase())) {
      if (!app || !app.isPackaged) return args.includes(rootName);
      return true;
    }
  }

  const base = path.basename(targetLower);
  if (OWNED_EXE_NAMES.has(base)) return true;
  if (OWNED_EXE_PATTERNS.some((re) => re.test(base))) return true;
  if (base === 'electron.exe' && args.includes(rootName)) return true;
  return false;
}

function resolveShortcutIcon(targetPath = '') {
  const exe = targetPath || resolveExecutablePath();
  if (exe && path.basename(exe).toLowerCase() === '技术chat.exe' && fs.existsSync(exe)) {
    return exe;
  }
  return syncStableIcoPath() || assetPath('icon-v2.ico');
}

function buildShortcutOptions(info, iconPath) {
  const exe = resolveExecutablePath();
  const infoTarget = info && info.target && fs.existsSync(info.target) ? info.target : '';
  const target = infoTarget || exe;
  const cwd = infoTarget && info && info.cwd && fs.existsSync(info.cwd)
    ? info.cwd
    : app && app.isPackaged ? path.dirname(target) : ROOT;
  return {
    target,
    cwd,
    args: infoTarget && info && typeof info.args === 'string' ? info.args : app && app.isPackaged ? '' : `"${ROOT}"`,
    description: `${APP_DISPLAY_NAME} · 在线客服桌面客户端`,
    icon: resolveShortcutIcon(target) || iconPath,
    iconIndex: 0,
    appUserModelId: APP_ID,
  };
}

function escapeDesktopExecArg(value, { isExecutable = false } = {}) {
  const s = String(value || '');
  if (!s || /[\r\n\0]/.test(s)) {
    throw new Error('Desktop Entry Exec 参数包含非法控制字符');
  }
  if (isExecutable && s.includes('=')) {
    throw new Error('Desktop Entry 规范禁止可执行文件路径包含 "="');
  }
  // Per Freedesktop Desktop Entry Spec 1.4:
  // 1) Literal '%' must be doubled ('%%') so it is not expanded as a field code.
  // 2) String unescaping runs before Exec quoting, so backslashes inside quoted Exec args
  //    must be doubled again: '\' -> '\\\\', and '"', '`', '$' -> '\\"', '\\`', '\\$'.
  const pctEscaped = s.replace(/%/g, '%%');
  if (!/[\s"'`$\\;&<>|()!*?~#=]/.test(s)) return pctEscaped;
  const quoted = pctEscaped.replace(/\\/g, '\\\\\\\\').replace(/(["`$])/g, '\\\\$1');
  return `"${quoted}"`;
}

function buildLinuxDesktopEntry({ execPath, iconPath, name = SHORTCUT_NAME, args = [] } = {}) {
  const execParts = [escapeDesktopExecArg(execPath || '/usr/bin/clink-wechat', { isExecutable: true })];
  for (const a of args) execParts.push(escapeDesktopExecArg(a));
  execParts.push('%U');
  return [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${name}`,
    `Name[zh_CN]=${name}`,
    `GenericName=${name}`,
    `Comment=${APP_DISPLAY_NAME} · 在线客服桌面客户端`,
    `Comment[zh_CN]=${APP_DISPLAY_NAME} · 在线客服桌面客户端`,
    `Exec=${execParts.join(' ')}`,
    `Icon=${iconPath || 'clink-wechat'}`,
    'Terminal=false',
    'Categories=Network;InstantMessaging;Chat;',
    'StartupNotify=true',
    'StartupWMClass=clink-wechat',
    '',
  ].join('\n');
}

function installLinuxDesktopShortcut() {
  const desktop = getDesktopDir();
  fs.mkdirSync(desktop, { recursive: true });
  const exe = resolveExecutablePath();
  const siblingLauncher = path.join(path.dirname(exe), 'clink-wechat-launcher.sh');
  const launchTarget = fs.existsSync(siblingLauncher) ? siblingLauncher : exe;
  const args = app && app.isPackaged ? [] : [ROOT];
  const systemIcon = '/usr/share/icons/hicolor/256x256/apps/clink-wechat.png';
  const iconPath = fs.existsSync(systemIcon) ? 'clink-wechat' : assetPath('icon-v2.png');

  const desktopFile = path.join(desktop, `${SHORTCUT_NAME}.desktop`);
  const content = buildLinuxDesktopEntry({ execPath: launchTarget, iconPath, name: SHORTCUT_NAME, args });
  fs.writeFileSync(desktopFile, content, { encoding: 'utf8', mode: 0o755 });
  try { fs.chmodSync(desktopFile, 0o755); } catch {}
  try {
    execFileSync('gio', ['set', desktopFile, 'metadata::trusted', 'true'], { stdio: 'ignore', timeout: 2000 });
  } catch {
    /* optional on minimal desktop environments */
  }
  console.log('shortcut:', true, desktopFile);
  return true;
}

function installDesktopShortcut() {
  if (process.platform === 'linux') {
    try {
      return installLinuxDesktopShortcut();
    } catch (err) {
      dbg('linux-shortcut-err:' + err);
      return false;
    }
  }
  const desktop = getDesktopDir();
  const lnk = path.join(desktop, `${SHORTCUT_NAME}.lnk`);
  const iconPath = resolveShortcutIcon();
  try {
    fs.rmSync(lnk, { force: true });
  } catch {
    /* ignore */
  }
  const ok = shell.writeShortcutLink(lnk, 'create', buildShortcutOptions(null, iconPath));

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
    notifyShellIconChanged();
  }
  console.log('shortcut:', ok, lnk);
  return ok;
}

function sameFilePath(a, b) {
  if (!a || !b) return false;
  return path.resolve(String(a)).toLowerCase() === path.resolve(String(b)).toLowerCase();
}

function migrateLegacyDesktopShortcut() {
  if (process.platform !== 'win32') return false;
  const iconPath = resolveShortcutIcon();
  const dirs = getShortcutCandidateDirs();
  const userDesktop = dirs.find((d) => d.kind === 'user-desktop')?.dir || '';
  let changed = false;

  for (const { dir, kind } of dirs) {
    if (!fs.existsSync(dir)) continue;
    const newLnk = path.join(dir, `${SHORTCUT_NAME}.lnk`);

    for (const oldName of LEGACY_SHORTCUT_NAMES) {
      const oldLnk = path.join(dir, `${oldName}.lnk`);
      if (!fs.existsSync(oldLnk)) continue;
      let info;
      try {
        info = shell.readShortcutLink(oldLnk);
      } catch {
        continue;
      }
      if (!isOwnedShortcut(info)) continue;

      let wroteNew = fs.existsSync(newLnk);
      if (!wroteNew) {
        try {
          wroteNew = shell.writeShortcutLink(newLnk, 'create', buildShortcutOptions(info, iconPath));
        } catch {
          wroteNew = false;
        }
      }
      if (!wroteNew && kind === 'public-desktop' && userDesktop && fs.existsSync(userDesktop)) {
        const fallbackLnk = path.join(userDesktop, `${SHORTCUT_NAME}.lnk`);
        if (!fs.existsSync(fallbackLnk)) {
          try {
            if (shell.writeShortcutLink(fallbackLnk, 'create', buildShortcutOptions(info, iconPath))) {
              changed = true;
              dbg(`shortcut-fallback-created:${fallbackLnk}`);
            }
          } catch {
            /* ignore */
          }
        }
      }

      if (wroteNew) {
        try {
          fs.rmSync(oldLnk, { force: true });
          changed = true;
          dbg(`shortcut-migrated:${kind}:${oldName}->${SHORTCUT_NAME}`);
        } catch {
          /* e.g. public desktop without elevation; keep new shortcut */
          changed = true;
        }
      }
    }

    // Refresh existing 技术chat.lnk icon & AppUserModelId so redesigned icons & new AppId apply immediately
    if (fs.existsSync(newLnk)) {
      try {
        const cur = shell.readShortcutLink(newLnk);
        if (isOwnedShortcut(cur)) {
          const desiredIcon = resolveShortcutIcon(cur.target) || iconPath;
          const needIcon = desiredIcon && !sameFilePath(cur.icon, desiredIcon);
          const needAppId = cur.appUserModelId !== APP_ID;
          if (needIcon || needAppId) {
            const updated = shell.writeShortcutLink(newLnk, 'update', {
              icon: desiredIcon,
              iconIndex: 0,
              appUserModelId: APP_ID,
              description: `${APP_DISPLAY_NAME} · 在线客服桌面客户端`,
            });
            if (updated) {
              changed = true;
              dbg(`shortcut-icon-refreshed:${kind}`);
            }
          }
        }
      } catch {
        /* ignore */
      }
    }
  }

  if (changed) notifyShellIconChanged();
  return changed;
}

module.exports = {
  SHORTCUT_NAME,
  LEGACY_SHORTCUT_NAMES,
  getShortcutCandidateDirs,
  isOwnedShortcut,
  buildLinuxDesktopEntry,
  installDesktopShortcut,
  migrateLegacyDesktopShortcut,
};
