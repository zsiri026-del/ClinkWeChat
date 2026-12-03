import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { buildTarGzBuffer, buildDebArBuffer } from './linux-archive.mjs';

const require = createRequire(import.meta.url);
const asar = require('@electron/asar');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = path.join(ROOT, 'dist');
const PKG_NAME = 'clink-wechat';
const APP_DISPLAY_NAME = '技术chat';
const INSTALL_ROOT = `/opt/${PKG_NAME}`;
const EXEC_BIN_NAME = PKG_NAME;
const LAUNCHER_NAME = `${PKG_NAME}-launcher.sh`;
const KNOWN_ELECTRON_SHA256 = Object.freeze({
  '45.2.3': 'a87fe741f6d121285117e574da6c9a2e65210d410123bbc04713b099add0263b',
});

export function readProjectMeta(rootDir = ROOT) {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const rawElectron = String((pkg.devDependencies && pkg.devDependencies.electron) || '').trim();
  const electronVersion = rawElectron.replace(/^[^\d]*/, '');
  if (!electronVersion) throw new Error('package.json 缺少有效的 devDependencies.electron 版本');
  return { pkg, electronVersion };
}

export function buildLauncherScript() {
  return [
    '#!/bin/sh',
    'set -eu',
    '',
    'SCRIPT_PATH="$0"',
    'if command -v readlink >/dev/null 2>&1; then',
    '  RESOLVED="$(readlink -f "$SCRIPT_PATH" 2>/dev/null || printf \'%s\' "$SCRIPT_PATH")"',
    'else',
    '  RESOLVED="$SCRIPT_PATH"',
    'fi',
    'APP_DIR="$(CDPATH= cd -- "$(dirname -- "$RESOLVED")" && pwd)"',
    `APP_BIN="$APP_DIR/${EXEC_BIN_NAME}"`,
    'SANDBOX_BIN="$APP_DIR/chrome-sandbox"',
    '',
    'HAS_EXPLICIT_NO_SANDBOX=0',
    'for arg in "$@"; do',
    '  if [ "$arg" = "--no-sandbox" ]; then',
    '    HAS_EXPLICIT_NO_SANDBOX=1',
    '    break',
    '  fi',
    'done',
    '',
    '# Never silently disable the Chromium sandbox; require explicit opt-in via CLINK_NO_SANDBOX=1 or --no-sandbox',
    'if [ "$(id -u)" -eq 0 ] && [ "${CLINK_NO_SANDBOX:-0}" != "1" ] && [ "$HAS_EXPLICIT_NO_SANDBOX" -eq 0 ]; then',
    `  printf '%s\\n' "错误：请勿直接以 root 身份运行${APP_DISPLAY_NAME}。如确需临时禁用沙箱，请显式设置 CLINK_NO_SANDBOX=1。" >&2`,
    '  exit 1',
    'fi',
    '',
    'if [ "${CLINK_NO_SANDBOX:-0}" != "1" ] && [ "$HAS_EXPLICIT_NO_SANDBOX" -eq 0 ]; then',
    '  USERNS_OK=1',
    '  if [ -r /proc/sys/kernel/unprivileged_userns_clone ]; then',
    '    if [ "$(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null || echo 1)" = "0" ]; then',
    '      USERNS_OK=0',
    '    fi',
    '  fi',
    '  if [ -r /proc/sys/user/max_user_namespaces ]; then',
    '    if [ "$(cat /proc/sys/user/max_user_namespaces 2>/dev/null || echo 1)" = "0" ]; then',
    '      USERNS_OK=0',
    '    fi',
    '  fi',
    '  if [ "$USERNS_OK" -eq 0 ]; then',
    '    if [ ! -f "$SANDBOX_BIN" ] || [ ! -u "$SANDBOX_BIN" ] || [ "$(stat -c \'%u\' "$SANDBOX_BIN" 2>/dev/null || echo 1)" != "0" ]; then',
    '      printf \'%s\\n\' "提示：当前系统禁用了非特权 user namespace，且 chrome-sandbox 未配置 root:4755 SUID 权限。建议安装 .deb 包，或执行 sudo chown root:root \\"$SANDBOX_BIN\\" && sudo chmod 4755 \\"$SANDBOX_BIN\\"；如仅临时排查可显式设置 CLINK_NO_SANDBOX=1。" >&2',
    '    fi',
    '  fi',
    'fi',
    '',
    `set -- "--class=${PKG_NAME}" "$@"`,
    '',
    'if [ "${CLINK_NO_SANDBOX:-0}" = "1" ] && [ "$HAS_EXPLICIT_NO_SANDBOX" -eq 0 ]; then',
    '  set -- "--no-sandbox" "$@"',
    'fi',
    '',
    '# Protect against undersized or read-only /dev/shm',
    'if [ "${CLINK_DISABLE_DEV_SHM:-0}" = "1" ] || [ ! -w /dev/shm ]; then',
    '  set -- "--disable-dev-shm-usage" "$@"',
    'else',
    '  SHM_KB="$(df -Pk /dev/shm 2>/dev/null | awk \'NR==2 {print $4}\')"',
    '  case "$SHM_KB" in',
    '    \'\'|*[!0-9]*) ;;',
    '    *)',
    '      if [ "$SHM_KB" -lt 65536 ]; then',
    '        set -- "--disable-dev-shm-usage" "$@"',
    '      fi',
    '      ;;',
    '  esac',
    'fi',
    '',
    '# Optional software GPU fallback for specific Zhaoxin KX-7000 integrated GPU driver setups',
    'if [ "${CLINK_DISABLE_GPU:-0}" = "1" ]; then',
    '  set -- "--disable-gpu" "$@"',
    'fi',
    '',
    'if [ -n "${CLINK_OZONE_PLATFORM:-}" ]; then',
    '  set -- "--ozone-platform=${CLINK_OZONE_PLATFORM}" "$@"',
    'fi',
    '',
    'exec "$APP_BIN" "$@"',
    '',
  ].join('\n');
}

export function buildDesktopEntryFile() {
  return [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${APP_DISPLAY_NAME}`,
    `Name[zh_CN]=${APP_DISPLAY_NAME}`,
    `GenericName=${APP_DISPLAY_NAME}`,
    `Comment=${APP_DISPLAY_NAME} · 在线客服桌面客户端`,
    `Comment[zh_CN]=${APP_DISPLAY_NAME} · 在线客服桌面客户端`,
    `Exec=/usr/bin/${PKG_NAME} %U`,
    `Icon=${PKG_NAME}`,
    'Terminal=false',
    'Categories=Network;InstantMessaging;Chat;',
    'StartupNotify=true',
    `StartupWMClass=${PKG_NAME}`,
    'X-ClinkWeChat-Managed=true',
    '',
  ].join('\n');
}

export function buildControlFile({ version, installedSizeKB }) {
  return [
    `Package: ${PKG_NAME}`,
    `Version: ${version}`,
    'Architecture: amd64',
    'Maintainer: zsiri026-del <zsiri026-del@users.noreply.github.com>',
    `Installed-Size: ${installedSizeKB}`,
    'Section: net',
    'Priority: optional',
    'Homepage: https://github.com/zsiri026-del/ClinkWeChat',
    'Depends: libgtk-3-0, libnotify4, libnss3, libxss1, libxtst6, xdg-utils, libatspi2.0-0, libuuid1, libsecret-1-0, libasound2 | libasound2t64, libgbm1, libdrm2, libxkbcommon0',
    'Recommends: libappindicator3-1 | libayatana-appindicator3-1, gnome-keyring, xclip, wl-clipboard',
    `Description: ${APP_DISPLAY_NAME} - 在线客服桌面客户端（银河麒麟 V10 SP1 2403 / 兆芯 x86_64 适配版）`,
    ' 基于 Electron 45 构建的在线客服桌面客户端（封装 agent-bj.clink.cn），',
    ' 提供 4 套渐变美学主题、多账号系统密钥环加密保存与自动填表、剪贴板文件粘贴、',
    ' 右键图片按时间戳另存为、低内存防泄漏守护及 Ed25519 签名热更新。',
    '',
  ].join('\n');
}

export function buildPostinstScript() {
  return [
    '#!/bin/sh',
    'set -e',
    '',
    'if [ "$1" = "configure" ]; then',
    `  if [ -f "${INSTALL_ROOT}/chrome-sandbox" ]; then`,
    `    chown root:root "${INSTALL_ROOT}/chrome-sandbox"`,
    `    chmod 4755 "${INSTALL_ROOT}/chrome-sandbox"`,
    '  fi',
    '',
    '  if command -v update-desktop-database >/dev/null 2>&1; then',
    '    update-desktop-database -q /usr/share/applications || true',
    '  fi',
    '  if command -v gtk-update-icon-cache >/dev/null 2>&1; then',
    '    gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true',
    '  fi',
    '',
    '  TARGET_ENTRY=""',
    '  if [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != "root" ]; then',
    '    TARGET_ENTRY="$(getent passwd "$SUDO_USER" 2>/dev/null || true)"',
    '  elif [ -n "${PKEXEC_UID:-}" ] && [ "$PKEXEC_UID" != "0" ]; then',
    '    TARGET_ENTRY="$(getent passwd "$PKEXEC_UID" 2>/dev/null || true)"',
    '  fi',
    '',
    '  if [ -n "$TARGET_ENTRY" ]; then',
    '    TARGET_USER="$(printf \'%s\' "$TARGET_ENTRY" | cut -d: -f1)"',
    '    # Drop privileges to TARGET_USER before touching user-owned paths to prevent symlink attacks',
    '    su -s /bin/sh "$TARGET_USER" -c \'',
    '      DESKTOP_DIR=""',
    '      if command -v xdg-user-dir >/dev/null 2>&1; then',
    '        DESKTOP_DIR="$(xdg-user-dir DESKTOP 2>/dev/null || true)"',
    '      fi',
    '      if [ -z "$DESKTOP_DIR" ] || [ ! -d "$DESKTOP_DIR" ]; then',
    '        if [ -d "$HOME/桌面" ]; then',
    '          DESKTOP_DIR="$HOME/桌面"',
    '        elif [ -d "$HOME/Desktop" ]; then',
    '          DESKTOP_DIR="$HOME/Desktop"',
    '        fi',
    '      fi',
      '      if [ -n "$DESKTOP_DIR" ] && [ -d "$DESKTOP_DIR" ] && [ ! -L "$DESKTOP_DIR" ]; then',
      `        SHORTCUT_FILE="$DESKTOP_DIR/${APP_DISPLAY_NAME}.desktop"`,
      '        if [ ! -e "$SHORTCUT_FILE" ] || { [ -f "$SHORTCUT_FILE" ] && [ ! -L "$SHORTCUT_FILE" ] && grep -q "^X-ClinkWeChat-Managed=true$" "$SHORTCUT_FILE" 2>/dev/null; }; then',
      `          install -m 0755 "/usr/share/applications/${PKG_NAME}.desktop" "$SHORTCUT_FILE"`,
      '        fi',
      '      fi',
    '    \' || true',
    '  fi',
    'fi',
    '',
    'exit 0',
    '',
  ].join('\n');
}

export function buildPostrmScript() {
  return [
    '#!/bin/sh',
    'set -e',
    '',
    'if [ "$1" = "remove" ] || [ "$1" = "purge" ]; then',
    '  if command -v update-desktop-database >/dev/null 2>&1; then',
    '    update-desktop-database -q /usr/share/applications || true',
    '  fi',
    '  if command -v gtk-update-icon-cache >/dev/null 2>&1; then',
    '    gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true',
    '  fi',
    '',
    '  TARGET_ENTRY=""',
    '  if [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != "root" ]; then',
    '    TARGET_ENTRY="$(getent passwd "$SUDO_USER" 2>/dev/null || true)"',
    '  elif [ -n "${PKEXEC_UID:-}" ] && [ "$PKEXEC_UID" != "0" ]; then',
    '    TARGET_ENTRY="$(getent passwd "$PKEXEC_UID" 2>/dev/null || true)"',
    '  fi',
    '',
    '  if [ -n "$TARGET_ENTRY" ]; then',
    '    TARGET_USER="$(printf \'%s\' "$TARGET_ENTRY" | cut -d: -f1)"',
    '    su -s /bin/sh "$TARGET_USER" -c \'',
    '      XDG_DESKTOP=""',
    '      if command -v xdg-user-dir >/dev/null 2>&1; then',
    '        XDG_DESKTOP="$(xdg-user-dir DESKTOP 2>/dev/null || true)"',
    '      fi',
    '      for d in "$XDG_DESKTOP" "$HOME/桌面" "$HOME/Desktop"; do',
    '        [ -n "$d" ] && [ -d "$d" ] && [ ! -L "$d" ] || continue',
    `        f="$d/${APP_DISPLAY_NAME}.desktop"`,
    `        if [ -f "$f" ] && [ ! -L "$f" ] && grep -q "^X-ClinkWeChat-Managed=true$" "$f" 2>/dev/null && grep -q "^Exec=/usr/bin/${PKG_NAME}" "$f" 2>/dev/null; then`,
    '          rm -f "$f" || true',
    '        fi',
    '      done',
    '    \' || true',
    '  fi',
    'fi',
    '',
    'exit 0',
    '',
  ].join('\n');
}

export function buildCopyrightFile(version) {
  return [
    `Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/`,
    `Upstream-Name: ${PKG_NAME}`,
    `Source: https://github.com/zsiri026-del/ClinkWeChat`,
    '',
    'Files: *',
    `Copyright: 2026 zsiri026-del (${APP_DISPLAY_NAME} v${version})`,
    'License: MIT',
    '',
  ].join('\n');
}

export function buildPortableReadme(version) {
  return [
    `# ${APP_DISPLAY_NAME} v${version} — 银河麒麟 V10 SP1 2403（兆芯 KX-7000 / x86_64）使用说明`,
    '',
    '## 一、安装与启动',
    '',
    '### 方式 A：标准安装包（推荐）',
    `- 双击 \`KefuOnline-${version}-kylin-amd64.deb\` 使用「麒麟软件安装器」一键安装；`,
    `- 或在终端执行：\`sudo apt install ./KefuOnline-${version}-kylin-amd64.deb\`（离线环境可执行 \`sudo dpkg -i KefuOnline-${version}-kylin-amd64.deb\`）。`,
    '- 安装完成后将自动在开始菜单及当前用户桌面生成「技术chat」快捷方式。',
    '',
    '### 方式 B：绿色便携包（免 root 权限）',
    `- 解压 \`KefuOnline-${version}-kylin-amd64-portable.tar.gz\`；`,
    '- 进入解压目录运行 `./启动技术chat.sh` 即可启动；',
    '- 如需创建桌面快捷方式，运行 `./创建桌面快捷方式.sh`。',
    '',
    '## 二、环境变量排查选项',
    '- 若兆芯集显驱动环境下出现窗口黑屏，可尝试：`CLINK_DISABLE_GPU=1 clink-wechat`',
    '- 若受限环境或特殊安全策略下沙箱启动异常，可尝试：`CLINK_NO_SANDBOX=1 clink-wechat`',
    '- 本地用户数据目录：`~/.config/clink-wechat`（与 Windows `%APPDATA%\\clink-wechat` 功能一致）',
    '',
  ].join('\n');
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let n = 0;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, n));
    }
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

function md5Buf(buf) {
  return crypto.createHash('md5').update(buf).digest('hex');
}

function find7zaBinary() {
  if (process.platform !== 'win32') return '';
  const localAppData = process.env.LOCALAPPDATA || '';
  if (!localAppData) return '';
  const cacheRoot = path.join(localAppData, 'electron-builder', 'Cache');
  if (!fs.existsSync(cacheRoot)) return '';
  try {
    for (const entry of fs.readdirSync(cacheRoot)) {
      if (!entry.startsWith('7zip')) continue;
      const sub = path.join(cacheRoot, entry);
      for (const child of fs.readdirSync(sub)) {
        const cand = path.join(sub, child, 'bin', '7za.exe');
        if (fs.existsSync(cand)) return cand;
      }
    }
  } catch {
    /* ignore */
  }
  return '';
}

function extractZip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const sevenZip = find7zaBinary();
  if (sevenZip) {
    execFileSync(sevenZip, ['x', '-y', `-o${destDir}`, zipPath], { stdio: 'pipe' });
    return;
  }
  if (process.platform === 'win32') {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
      ],
      { stdio: 'pipe' },
    );
    return;
  }
  execFileSync('unzip', ['-q', '-o', zipPath, '-d', destDir], { stdio: 'pipe' });
}

async function downloadToFile(url, destPath) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`下载失败 (${res.status}): ${url}`);
  const tmp = `${destPath}.${process.pid}.tmp`;
  try {
    const ab = await res.arrayBuffer();
    fs.writeFileSync(tmp, Buffer.from(ab));
    fs.renameSync(tmp, destPath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

async function fetchExpectedElectronSha256(version, fileName) {
  // Always fetch authoritative checksums only from official GitHub releases, never from a third-party mirror
  const sumsUrl = `https://github.com/electron/electron/releases/download/v${version}/SHASUMS256.txt`;
  try {
    const res = await fetch(sumsUrl, { redirect: 'follow' });
    if (!res.ok) return '';
    const text = await res.text();
    for (const line of text.split(/\r?\n/)) {
      const m = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
      if (m && m[2].trim() === fileName) return m[1].toLowerCase();
    }
  } catch {
    /* caller enforces failure when no authoritative checksum is available */
  }
  return '';
}

function assertElfX86_64(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`运行时缺少必需二进制文件: ${label}`);
  }
  const st = fs.statSync(filePath);
  if (!st.isFile() || st.size < 64) {
    throw new Error(`${label} 文件过短，非有效 64 位 ELF 二进制`);
  }
  const fd = fs.openSync(filePath, 'r');
  try {
    const hdr = Buffer.alloc(64);
    const n = fs.readSync(fd, hdr, 0, hdr.length, 0);
    if (n < 64) throw new Error(`${label} ELF 头不完整`);
    if (!hdr.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) {
      throw new Error(`${label} 不是有效的 ELF 二进制文件`);
    }
    if (hdr[4] !== 2 || hdr[5] !== 1) {
      throw new Error(`${label} 不是 64 位小端序 ELF (ELFCLASS64/ELFDATA2LSB)`);
    }
    const eType = hdr.readUInt16LE(16);
    if (eType !== 2 && eType !== 3) {
      throw new Error(`${label} 不是可执行或 PIE ELF 文件 (e_type=${eType})`);
    }
    const machine = hdr.readUInt16LE(18);
    if (machine !== 0x3e) {
      throw new Error(`${label} 架构不是 x86_64/amd64 (e_machine=0x${machine.toString(16)})`);
    }
    const phoff = Number(hdr.readBigUInt64LE(32));
    const phentsize = hdr.readUInt16LE(54);
    const phnum = hdr.readUInt16LE(56);
    if (phoff < 64 || phentsize < 56 || phnum < 1 || phoff + phentsize * phnum > st.size) {
      throw new Error(`${label} ELF 程序头表损坏或文件被截断`);
    }
  } finally {
    fs.closeSync(fd);
  }
}

async function resolveExpectedElectronSha256(version, fileName) {
  const envSha = String(process.env.CLINK_ELECTRON_LINUX_SHA256 || '').trim().toLowerCase();
  if (envSha) {
    if (!/^[0-9a-f]{64}$/.test(envSha)) {
      throw new Error('CLINK_ELECTRON_LINUX_SHA256 不是有效的 64 位十六进制摘要');
    }
    return envSha;
  }
  if (KNOWN_ELECTRON_SHA256[version]) {
    return KNOWN_ELECTRON_SHA256[version];
  }
  return fetchExpectedElectronSha256(version, fileName);
}

async function ensureElectronLinuxZip(version, opts = {}) {
  const fileName = `electron-v${version}-linux-x64.zip`;
  const allowUnverified = Boolean(opts.allowUnverified || process.argv.includes('--allow-unverified'));
  const expectedSha = await resolveExpectedElectronSha256(version, fileName);

  if (!expectedSha && !allowUnverified) {
    throw new Error(
      `无法获取 ${fileName} 的可信 SHA-256 摘要（可配置 CLINK_ELECTRON_LINUX_SHA256），已拒绝未校验的运行时`,
    );
  }

  const verifyOrThrow = (zipFile, sourceLabel) => {
    if (!expectedSha) return;
    const actual = sha256File(zipFile);
    if (actual !== expectedSha) {
      throw new Error(`${sourceLabel} SHA-256 校验失败: expected ${expectedSha}, got ${actual}`);
    }
  };

  const override = opts.electronZipPath || process.env.CLINK_ELECTRON_LINUX_ZIP;
  if (override && fs.existsSync(override)) {
    verifyOrThrow(override, `自定义 Electron Linux 包 (${override})`);
    return override;
  }

  const cacheDir = process.env.CLINK_ELECTRON_CACHE || path.join(os.homedir(), '.cache', 'clink-wechat-electron');
  fs.mkdirSync(cacheDir, { recursive: true });
  const cachedZip = path.join(cacheDir, fileName);

  if (fs.existsSync(cachedZip)) {
    try {
      verifyOrThrow(cachedZip, `本地缓存 (${cachedZip})`);
      return cachedZip;
    } catch {
      fs.rmSync(cachedZip, { force: true });
    }
  }

  const urls = [
    process.env.CLINK_ELECTRON_MIRROR
      ? `${process.env.CLINK_ELECTRON_MIRROR.replace(/\/+$/, '')}/${version}/${fileName}`
      : '',
    `https://cdn.npmmirror.com/binaries/electron/${version}/${fileName}`,
    `https://github.com/electron/electron/releases/download/v${version}/${fileName}`,
  ].filter(Boolean);

  let lastErr = null;
  for (const url of urls) {
    try {
      console.log(`Downloading ${fileName} from ${url} ...`);
      await downloadToFile(url, cachedZip);
      try {
        verifyOrThrow(cachedZip, `下载的 ${fileName}`);
      } catch (verifyErr) {
        fs.rmSync(cachedZip, { force: true });
        throw verifyErr;
      }
      return cachedZip;
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`无法获取 ${fileName}: ${lastErr ? lastErr.message : 'unknown error'}`);
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirRecursive(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

function collectFilesRecursive(baseDir, relPrefix = '', out = []) {
  for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
    const full = path.join(baseDir, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push({ kind: 'dir', rel });
      collectFilesRecursive(full, rel, out);
    } else if (entry.isFile()) {
      out.push({ kind: 'file', rel, full });
    }
  }
  return out;
}

function resolveFileMode(relPath) {
  const base = path.posix.basename(relPath);
  if (base === 'chrome-sandbox') return 0o4755;
  if (
    base === EXEC_BIN_NAME ||
    base === 'chrome_crashpad_handler' ||
    base.endsWith('.sh')
  ) {
    return 0o755;
  }
  return 0o644;
}

function addParentDirs(dirSet, entries, posixPath, mtime) {
  const parts = posixPath.split('/').filter(Boolean);
  let acc = '.';
  for (let i = 0; i < parts.length - 1; i++) {
    acc += `/${parts[i]}`;
    if (!dirSet.has(acc)) {
      dirSet.add(acc);
      entries.push({ name: `${acc}/`, type: 'dir', mode: 0o755, mtime });
    }
  }
}

export async function buildLinuxKylinPackages(opts = {}) {
  const rootDir = opts.rootDir || ROOT;
  const distDir = opts.distDir || DIST_DIR;
  const { pkg, electronVersion } = readProjectMeta(rootDir);
  const version = pkg.version;
  const mtime = Math.floor(Date.now() / 1000);

  const zipPath = await ensureElectronLinuxZip(electronVersion, opts);
  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'clink-kylin-build-'));

  try {
    const runtimeDir = path.join(stageRoot, 'runtime');
    console.log(`Extracting Electron v${electronVersion} Linux x64 runtime...`);
    extractZip(zipPath, runtimeDir);

    const electronBin = path.join(runtimeDir, 'electron');
    assertElfX86_64(electronBin, 'electron');
    assertElfX86_64(path.join(runtimeDir, 'chrome-sandbox'), 'chrome-sandbox');
    assertElfX86_64(path.join(runtimeDir, 'chrome_crashpad_handler'), 'chrome_crashpad_handler');

    // Rename binary to clink-wechat so process list & relaunch match package branding
    fs.renameSync(electronBin, path.join(runtimeDir, EXEC_BIN_NAME));
    const defaultAsar = path.join(runtimeDir, 'resources', 'default_app.asar');
    if (fs.existsSync(defaultAsar)) fs.rmSync(defaultAsar, { force: true });

    // Assemble app source staging directory & pack resources/app.asar
    const appStage = path.join(stageRoot, 'app-src');
    copyDirRecursive(path.join(rootDir, 'src'), path.join(appStage, 'src'));
    const runtimePkg = {
      name: pkg.name,
      version: pkg.version,
      description: pkg.description,
      main: pkg.main,
      author: pkg.author,
      license: pkg.license,
    };
    fs.writeFileSync(path.join(appStage, 'package.json'), JSON.stringify(runtimePkg, null, 2) + '\n', 'utf8');

    const resourcesDir = path.join(runtimeDir, 'resources');
    fs.mkdirSync(resourcesDir, { recursive: true });
    await asar.createPackage(appStage, path.join(resourcesDir, 'app.asar'));
    copyDirRecursive(path.join(rootDir, 'assets'), path.join(resourcesDir, 'assets'));
    fs.writeFileSync(path.join(runtimeDir, LAUNCHER_NAME), buildLauncherScript(), 'utf8');

    // Collect runtime tree for both .deb and portable .tar.gz
    const runtimeItems = collectFilesRecursive(runtimeDir);
    const dataEntries = [{ name: './', type: 'dir', mode: 0o755, mtime }];
    const seenDirs = new Set(['.']);
    const md5Lines = [];
    let installedBytes = 0;

    const addDataFile = (debRelNoLead, dataBuf, mode = 0o644) => {
      const tarPath = `./${debRelNoLead}`;
      addParentDirs(seenDirs, dataEntries, debRelNoLead, mtime);
      dataEntries.push({ name: tarPath, type: 'file', mode, data: dataBuf, mtime });
      md5Lines.push(`${md5Buf(dataBuf)}  ${debRelNoLead}`);
      installedBytes += dataBuf.length;
    };

    for (const item of runtimeItems) {
      const debRel = `opt/${PKG_NAME}/${item.rel}`;
      if (item.kind === 'dir') {
        const key = `./${debRel}`;
        addParentDirs(seenDirs, dataEntries, `${debRel}/placeholder`, mtime);
        if (!seenDirs.has(key)) {
          seenDirs.add(key);
          dataEntries.push({ name: `${key}/`, type: 'dir', mode: 0o755, mtime });
        }
      } else {
        const buf = fs.readFileSync(item.full);
        addDataFile(debRel, buf, resolveFileMode(item.rel));
      }
    }

    // Explicit install-type marker so client reliably distinguishes deb vs portable (even under /usr/local)
    addDataFile(`opt/${PKG_NAME}/resources/package-type`, Buffer.from('deb\n', 'utf8'), 0o644);

    // /usr/bin/clink-wechat -> /opt/clink-wechat/clink-wechat-launcher.sh
    addParentDirs(seenDirs, dataEntries, `usr/bin/${PKG_NAME}`, mtime);
    dataEntries.push({
      name: `./usr/bin/${PKG_NAME}`,
      type: 'symlink',
      mode: 0o777,
      linkname: `${INSTALL_ROOT}/${LAUNCHER_NAME}`,
      mtime,
    });

    // Desktop entry, icons, and copyright
    addDataFile(
      `usr/share/applications/${PKG_NAME}.desktop`,
      Buffer.from(buildDesktopEntryFile(), 'utf8'),
      0o644,
    );
    const iconPng = fs.readFileSync(path.join(rootDir, 'assets', 'icon-v2.png'));
    addDataFile(`usr/share/icons/hicolor/256x256/apps/${PKG_NAME}.png`, iconPng, 0o644);
    addDataFile(`usr/share/pixmaps/${PKG_NAME}.png`, iconPng, 0o644);
    const iconSvgPath = path.join(rootDir, 'assets', 'icon-master.svg');
    if (fs.existsSync(iconSvgPath)) {
      addDataFile(
        `usr/share/icons/hicolor/scalable/apps/${PKG_NAME}.svg`,
        fs.readFileSync(iconSvgPath),
        0o644,
      );
    }
    addDataFile(
      `usr/share/doc/${PKG_NAME}/copyright`,
      Buffer.from(buildCopyrightFile(version), 'utf8'),
      0o644,
    );

    const installedSizeKB = Math.max(1, Math.ceil(installedBytes / 1024));
    const controlEntries = [
      { name: './', type: 'dir', mode: 0o755, mtime },
      { name: './control', type: 'file', mode: 0o644, data: Buffer.from(buildControlFile({ version, installedSizeKB }), 'utf8'), mtime },
      { name: './md5sums', type: 'file', mode: 0o644, data: Buffer.from(md5Lines.join('\n') + '\n', 'utf8'), mtime },
      { name: './postinst', type: 'file', mode: 0o755, data: Buffer.from(buildPostinstScript(), 'utf8'), mtime },
      { name: './postrm', type: 'file', mode: 0o755, data: Buffer.from(buildPostrmScript(), 'utf8'), mtime },
    ];

    console.log('Packing Debian control.tar.gz and data.tar.gz ...');
    // dpkg 1.19.7 (Kylin V10 SP1 2403) rejects PAX ('x') tar headers; enforce pure POSIX ustar for .deb
    const controlTarGz = buildTarGzBuffer(controlEntries, { mtime, level: 9, allowPax: false });
    const dataTarGz = buildTarGzBuffer(dataEntries, { mtime, level: 6, allowPax: false });
    const debBuf = buildDebArBuffer({ controlTarGz, dataTarGz, mtime });

    fs.mkdirSync(distDir, { recursive: true });
    const debName = `KefuOnline-${version}-kylin-amd64.deb`;
    const debPath = path.join(distDir, debName);
    fs.writeFileSync(debPath, debBuf);

    // Build portable .tar.gz (green package, no root required)
    const portableRoot = `KefuOnline-${version}-kylin-amd64`;
    const portableEntries = [{ name: `${portableRoot}/`, type: 'dir', mode: 0o755, mtime }];
    const portableDirs = new Set([portableRoot]);

    for (const item of runtimeItems) {
      const pRel = `${portableRoot}/${item.rel}`;
      if (item.kind === 'dir') {
        if (!portableDirs.has(pRel)) {
          portableDirs.add(pRel);
          portableEntries.push({ name: `${pRel}/`, type: 'dir', mode: 0o755, mtime });
        }
      } else {
        const mode = path.posix.basename(item.rel) === 'chrome-sandbox' ? 0o755 : resolveFileMode(item.rel);
        portableEntries.push({
          name: pRel,
          type: 'file',
          mode,
          data: fs.readFileSync(item.full),
          mtime,
        });
      }
    }

    const startSh = [
      '#!/bin/sh',
      'set -eu',
      'DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"',
      `exec "$DIR/${LAUNCHER_NAME}" "$@"`,
      '',
    ].join('\n');
    const shortcutSh = [
      '#!/bin/sh',
      'set -eu',
      'DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"',
      `exec "$DIR/${LAUNCHER_NAME}" --install-shortcut`,
      '',
    ].join('\n');

    portableEntries.push(
      { name: `${portableRoot}/resources/package-type`, type: 'file', mode: 0o644, data: Buffer.from('portable\n', 'utf8'), mtime },
      { name: `${portableRoot}/启动技术chat.sh`, type: 'file', mode: 0o755, data: Buffer.from(startSh, 'utf8'), mtime },
      { name: `${portableRoot}/创建桌面快捷方式.sh`, type: 'file', mode: 0o755, data: Buffer.from(shortcutSh, 'utf8'), mtime },
      { name: `${portableRoot}/使用说明.txt`, type: 'file', mode: 0o644, data: Buffer.from(buildPortableReadme(version), 'utf8'), mtime },
    );

    console.log('Packing Kylin portable tar.gz ...');
    const portableName = `KefuOnline-${version}-kylin-amd64-portable.tar.gz`;
    const portablePath = path.join(distDir, portableName);
    const portableBuf = buildTarGzBuffer(portableEntries, { mtime, level: 6 });
    fs.writeFileSync(portablePath, portableBuf);

    const debSha = crypto.createHash('sha256').update(debBuf).digest('hex');
    const portableSha = crypto.createHash('sha256').update(portableBuf).digest('hex');
    console.log(`Built ${debName} (${(debBuf.length / (1024 * 1024)).toFixed(2)} MB) sha256=${debSha}`);
    console.log(`Built ${portableName} (${(portableBuf.length / (1024 * 1024)).toFixed(2)} MB) sha256=${portableSha}`);

    return {
      version,
      electronVersion,
      debPath,
      debName,
      debSha,
      debSize: debBuf.length,
      portablePath,
      portableName,
      portableSha,
      portableSize: portableBuf.length,
    };
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  buildLinuxKylinPackages().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
