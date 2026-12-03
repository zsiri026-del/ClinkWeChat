import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { buildTarBuffer, buildTarGzBuffer, buildDebArBuffer } from '../scripts/linux-archive.mjs';
import {
  buildLauncherScript,
  buildDesktopEntryFile,
  buildControlFile,
  buildPostinstScript,
  buildPostrmScript,
} from '../scripts/build-linux-kylin.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');

const { parseUriList, parseGnomeCopiedFiles } = require('../src/main/clipboard-files.js');
const { buildLinuxDesktopEntry } = require('../src/main/shortcut.js');
const {
  canonicalManifestPayload,
  selectPlatformInstaller,
  verifyUpdateManifest,
} = require('../src/main/update-verify.js');
const { resolveInstallerFileName } = require('../src/main/update-download.js');

function parseArArchive(buf) {
  assert.equal(buf.subarray(0, 8).toString('ascii'), '!<arch>\n');
  const members = [];
  let off = 8;
  while (off < buf.length) {
    assert.ok(off + 60 <= buf.length, 'truncated ar member header');
    const name = buf.subarray(off, off + 16).toString('ascii').trim();
    const size = Number(buf.subarray(off + 48, off + 58).toString('ascii').trim());
    const fmag = buf.subarray(off + 58, off + 60).toString('ascii');
    assert.equal(fmag, '`\n');
    const dataStart = off + 60;
    const dataEnd = dataStart + size;
    assert.ok(dataEnd <= buf.length, `truncated ar payload for ${name}`);
    members.push({ name, size, data: buf.subarray(dataStart, dataEnd) });
    off = dataEnd + (size % 2);
  }
  return members;
}

function parseTarBuffer(tarBuf, { rejectPax = false } = {}) {
  const entries = [];
  let off = 0;
  let pendingPax = null;
  while (off + 512 <= tarBuf.length) {
    const hdr = tarBuf.subarray(off, off + 512);
    if (hdr.every((b) => b === 0)) break;

    const storedChk = parseInt(hdr.subarray(148, 156).toString('ascii').replace(/\0.*$/, '').trim(), 8);
    let calcChk = 0;
    for (let i = 0; i < 512; i++) {
      calcChk += i >= 148 && i < 156 ? 0x20 : hdr[i];
    }
    assert.equal(storedChk, calcChk, 'tar header checksum mismatch');

    const rawName = hdr.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = hdr.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const mode = parseInt(hdr.subarray(100, 108).toString('ascii').replace(/\0.*$/, '').trim(), 8);
    const size = parseInt(hdr.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim(), 8);
    const typeflag = hdr.subarray(156, 157).toString('ascii');
    const linkname = hdr.subarray(157, 257).toString('utf8').replace(/\0.*$/, '');
    const dataStart = off + 512;
    const data = tarBuf.subarray(dataStart, dataStart + size);
    const blocks = Math.ceil(size / 512);
    off = dataStart + blocks * 512;

    if (typeflag === 'x') {
      assert.equal(rejectPax, false, 'PAX header is forbidden in dpkg 1.19.7 .deb tar archives');
      pendingPax = {};
      const paxStr = data.toString('utf8');
      for (const line of paxStr.split('\n')) {
        const sp = line.indexOf(' ');
        if (sp < 0) continue;
        const eq = line.indexOf('=', sp + 1);
        if (eq < 0) continue;
        pendingPax[line.slice(sp + 1, eq)] = line.slice(eq + 1);
      }
      continue;
    }

    const name = (pendingPax && pendingPax.path) || (prefix ? `${prefix}/${rawName}` : rawName);
    const finalLink = (pendingPax && pendingPax.linkpath) || linkname;
    pendingPax = null;
    entries.push({ name, mode, size, typeflag, linkname: finalLink, data });
  }
  return entries;
}

test('Linux Peony clipboard parsers decode text/uri-list, gnome-copied-files, and isolate Electron clipboard errors', () => {
  const uris = parseUriList(
    '# Peony selection\nfile:///home/kylin/%E6%A1%8C%E9%9D%A2/%E6%8A%A5%E5%91%8A.pdf\nfile:///tmp/a%20b.txt\n',
    'linux',
  );
  assert.deepEqual(uris, ['/home/kylin/桌面/报告.pdf', '/tmp/a b.txt']);

  const gnomeCopy = parseGnomeCopiedFiles(
    'copy\nfile:///home/kylin/Downloads/%E6%96%B9%E6%A1%88.docx\nfile:///home/kylin/pic.png\n',
    'linux',
  );
  assert.deepEqual(gnomeCopy, ['/home/kylin/Downloads/方案.docx', '/home/kylin/pic.png']);

  const gnomeCut = parseGnomeCopiedFiles('cut\nfile:///var/tmp/demo.zip\n', 'linux');
  assert.deepEqual(gnomeCut, ['/var/tmp/demo.zip']);

  // Verify hasClipboardFiles isolates Electron API try/catch before Linux CLI fallback
  const clipSrc = fs.readFileSync(path.join(ROOT, 'src', 'main', 'clipboard-files.js'), 'utf8');
  const fnStart = clipSrc.indexOf('async function hasClipboardFiles()');
  const fnEnd = clipSrc.indexOf('function readDropListViaPowerShell()');
  const fnBody = clipSrc.slice(fnStart, fnEnd);
  assert.ok(fnBody.indexOf('/* fallback below */') > 0);
  assert.ok(fnBody.indexOf('readLinuxClipboardFilesViaCli()') > fnBody.indexOf('/* fallback below */'));
});

test('buildLinuxDesktopEntry follows Freedesktop Spec 1.4 escaping for spaces, %, backslash, quotes, and $', () => {
  const entry = buildLinuxDesktopEntry({
    execPath: '/home/kylin/My 100% "Apps"\\$bin/clink-wechat-launcher.sh',
    iconPath: 'clink-wechat',
  });
  assert.match(entry, /^\[Desktop Entry\]/m);
  assert.match(entry, /^Name=技术chat$/m);
  assert.match(entry, /^Name\[zh_CN\]=技术chat$/m);
  const execLine = entry.split('\n').find((l) => l.startsWith('Exec='));
  assert.equal(
    execLine,
    String.raw`Exec="/home/kylin/My 100%% \\"Apps\\"\\\\\\$bin/clink-wechat-launcher.sh" %U`,
  );
  assert.match(entry, /^StartupWMClass=clink-wechat$/m);
  assert.equal(entry.includes('\r'), false);

  const simplePct = buildLinuxDesktopEntry({ execPath: '/opt/100%safe/bin', iconPath: 'clink-wechat' });
  assert.match(simplePct, /^Exec=\/opt\/100%%safe\/bin %U$/m);

  // Desktop Entry Spec 1.4 rejects newlines and '=' inside executable path
  assert.throws(() => buildLinuxDesktopEntry({ execPath: '/opt/bad\nline/bin' }), /非法控制字符/);
  assert.throws(() => buildLinuxDesktopEntry({ execPath: '/opt/a=b/bin' }), /禁止可执行文件路径包含 "="/);
});

test('multi-platform update manifest validates linux-x64 deb & portable variants and never selects win32 exe on Linux', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' });

  const sign = (manifest) => {
    const payload = Buffer.from(canonicalManifestPayload(manifest), 'utf8');
    return {
      ...manifest,
      sigAlg: 'ed25519',
      signature: crypto.sign(null, payload, privPem).toString('base64'),
    };
  };

  const base = 'https://github.com/zsiri026-del/ClinkWeChat/releases/download/v2.3.2';
  const manifest = sign({
    version: '2.3.2',
    minShellVersion: '2.2.0',
    hotPatch: { url: `${base}/hot-patch-2.3.2.json.gz`, sha256: 'a'.repeat(64), size: 1000 },
    installer: { url: `${base}/KefuOnline-2.3.2-Setup-x64.exe`, sha256: 'b'.repeat(64), size: 2000 },
    installers: {
      'win32-x64': { url: `${base}/KefuOnline-2.3.2-Setup-x64.exe`, sha256: 'b'.repeat(64), size: 2000 },
      'linux-x64': { url: `${base}/KefuOnline-2.3.2-kylin-amd64.deb`, sha256: 'c'.repeat(64), size: 3000 },
      'linux-x64-portable': {
        url: `${base}/KefuOnline-2.3.2-kylin-amd64-portable.tar.gz`,
        sha256: 'd'.repeat(64),
        size: 3100,
      },
    },
  });

  assert.equal(verifyUpdateManifest(manifest, { publicKeyPem: pubPem }), true);
  assert.equal(selectPlatformInstaller(manifest, 'linux', 'x64')?.url.endsWith('.deb'), true);
  assert.equal(
    selectPlatformInstaller(manifest, 'linux', 'x64', { portable: true })?.url.endsWith('-portable.tar.gz'),
    true,
  );
  assert.equal(selectPlatformInstaller(manifest, 'win32', 'x64')?.url.endsWith('.exe'), true);

  // Portable Linux must not be handed a root-requiring .deb when portable tarball is absent
  const debOnlyLinux = sign({
    version: '2.3.2',
    installers: {
      'linux-x64': { url: `${base}/KefuOnline-2.3.2-kylin-amd64.deb`, sha256: 'c'.repeat(64), size: 3000 },
    },
  });
  assert.equal(selectPlatformInstaller(debOnlyLinux, 'linux', 'x64', { portable: true }), null);

  // Legacy manifest with only Windows installer must NOT match Linux
  const winOnly = sign({
    version: '2.3.2',
    installer: { url: `${base}/KefuOnline-2.3.2-Setup-x64.exe`, sha256: 'b'.repeat(64), size: 2000 },
  });
  assert.equal(verifyUpdateManifest(winOnly, { publicKeyPem: pubPem }), true);
  assert.equal(selectPlatformInstaller(winOnly, 'linux', 'x64'), null);
  assert.equal(selectPlatformInstaller(winOnly, 'win32', 'x64')?.url.endsWith('.exe'), true);

  assert.equal(
    resolveInstallerFileName(`${base}/KefuOnline-2.3.2-kylin-amd64.deb`, '2.3.2', 'c'.repeat(64), 'linux'),
    'KefuOnline-2.3.2-cccccccc-kylin-amd64.deb',
  );
  assert.equal(
    resolveInstallerFileName(`${base}/KefuOnline-2.3.2-kylin-amd64-portable.tar.gz`, '2.3.2', 'd'.repeat(64), 'linux'),
    'KefuOnline-2.3.2-dddddddd-kylin-amd64-portable.tar.gz',
  );
  assert.equal(
    resolveInstallerFileName(`${base}/KefuOnline-2.3.2-Setup-x64.exe`, '2.3.2', 'b'.repeat(64), 'win32'),
    'KefuOnline-2.3.2-bbbbbbbb-Setup-x64.exe',
  );

  // Verify detectLinuxPackageType distinguishes deb vs portable even under /usr/local
  const { detectLinuxPackageType } = require('../src/main/updater.js');
  const tmpRes = fs.mkdtempSync(path.join(os.tmpdir(), 'clink-pkgtype-'));
  try {
    fs.writeFileSync(path.join(tmpRes, 'package-type'), 'portable\n', 'utf8');
    assert.equal(detectLinuxPackageType(tmpRes, '/usr/local/clink-wechat/clink-wechat'), 'portable');
    fs.writeFileSync(path.join(tmpRes, 'package-type'), 'deb\n', 'utf8');
    assert.equal(detectLinuxPackageType(tmpRes, '/opt/clink-wechat/clink-wechat'), 'deb');
  } finally {
    fs.rmSync(tmpRes, { recursive: true, force: true });
  }
  assert.equal(detectLinuxPackageType('', '/usr/local/clink-wechat/clink-wechat'), 'portable');
  assert.equal(detectLinuxPackageType('', '/opt/clink-wechat/clink-wechat'), 'deb');

  // Verify Linux updates download to private userData/updates instead of shared /tmp
  const dlSrc = fs.readFileSync(path.join(ROOT, 'src', 'main', 'update-download.js'), 'utf8');
  assert.equal(dlSrc.includes("app.getPath('temp')"), false);
  assert.match(dlSrc, /app\.getPath\('userData'\),\s*'updates'/);
});

test('Debian .deb builder forbids PAX headers, drops privileges in postinst/postrm, and keeps sandbox enabled by default', () => {
  const launcher = buildLauncherScript();
  const postinst = buildPostinstScript();
  const postrm = buildPostrmScript();
  const desktop = buildDesktopEntryFile();
  const control = buildControlFile({ version: '2.3.2', installedSizeKB: 123456 });

  for (const text of [launcher, postinst, postrm, desktop, control]) {
    assert.equal(text.includes('\r'), false, 'Linux packaging scripts/metadata must use LF only');
  }
  assert.match(control, /^Architecture: amd64$/m);
  assert.match(control, /wl-clipboard/);
  assert.match(desktop, /^X-ClinkWeChat-Managed=true$/m);
  assert.match(postinst, /chmod 4755 "\/opt\/clink-wechat\/chrome-sandbox"/);
  assert.match(postinst, /PKEXEC_UID/);
  assert.match(postinst, /su -s \/bin\/sh "\$TARGET_USER" -c '/);
  assert.match(postinst, /X-ClinkWeChat-Managed=true/);
  assert.equal(postinst.includes('chown "$TARGET_UID'), false, 'postinst must not write/chown user desktop as root');
  assert.match(postrm, /su -s \/bin\/sh "\$TARGET_USER" -c '/);
  assert.match(postrm, /xdg-user-dir DESKTOP/);
  assert.match(postrm, /X-ClinkWeChat-Managed=true/);

  // Launcher must never silently auto-inject --no-sandbox when unprivileged userns is off or when root
  assert.equal(launcher.includes('NEED_NO_SANDBOX=1'), false);
  assert.match(launcher, /CLINK_NO_SANDBOX:-0/);
  assert.match(launcher, /CLINK_DISABLE_GPU/);

  const mtime = 1764720000;
  // Disallowing PAX must throw on non-ASCII filename
  assert.throws(
    () => buildTarBuffer([{ name: './opt/clink-wechat/启动技术chat.sh', type: 'file', data: 'ok' }], { mtime, allowPax: false }),
    /PAX/,
  );

  const controlTarGz = buildTarGzBuffer(
    [
      { name: './', type: 'dir', mode: 0o755, mtime },
      { name: './control', type: 'file', mode: 0o644, data: control, mtime },
      { name: './postinst', type: 'file', mode: 0o755, data: postinst, mtime },
      { name: './postrm', type: 'file', mode: 0o755, data: postrm, mtime },
    ],
    { mtime, allowPax: false },
  );
  const dataTarGz = buildTarGzBuffer(
    [
      { name: './', type: 'dir', mode: 0o755, mtime },
      { name: './opt/clink-wechat/chrome-sandbox', type: 'file', mode: 0o4755, data: Buffer.from('ELF'), mtime },
      { name: './opt/clink-wechat/clink-wechat-launcher.sh', type: 'file', mode: 0o755, data: launcher, mtime },
      {
        name: './usr/bin/clink-wechat',
        type: 'symlink',
        mode: 0o777,
        linkname: '/opt/clink-wechat/clink-wechat-launcher.sh',
        mtime,
      },
    ],
    { mtime, allowPax: false },
  );

  const deb = buildDebArBuffer({ controlTarGz, dataTarGz, mtime });
  const members = parseArArchive(deb);
  assert.deepEqual(
    members.map((m) => m.name),
    ['debian-binary', 'control.tar.gz', 'data.tar.gz'],
  );
  assert.equal(members[0].data.toString('ascii'), '2.0\n');

  const controlEntries = parseTarBuffer(zlib.gunzipSync(members[1].data), { rejectPax: true });
  const postinstEntry = controlEntries.find((e) => e.name === './postinst');
  assert.ok(postinstEntry);
  assert.equal(postinstEntry.mode, 0o755);

  const dataEntries = parseTarBuffer(zlib.gunzipSync(members[2].data), { rejectPax: true });
  const sandboxEntry = dataEntries.find((e) => e.name === './opt/clink-wechat/chrome-sandbox');
  assert.ok(sandboxEntry);
  assert.equal(sandboxEntry.mode, 0o4755);

  const symlinkEntry = dataEntries.find((e) => e.name === './usr/bin/clink-wechat');
  assert.ok(symlinkEntry);
  assert.equal(symlinkEntry.typeflag, '2');
  assert.equal(symlinkEntry.linkname, '/opt/clink-wechat/clink-wechat-launcher.sh');

  // Portable tar.gz allows PAX for Chinese launcher filenames
  const portableGz = buildTarGzBuffer(
    [
      { name: 'KefuOnline-2.3.2-kylin-amd64/', type: 'dir', mode: 0o755, mtime },
      { name: 'KefuOnline-2.3.2-kylin-amd64/启动技术chat.sh', type: 'file', mode: 0o755, data: launcher, mtime },
    ],
    { mtime, allowPax: true },
  );
  const portableEntries = parseTarBuffer(zlib.gunzipSync(portableGz));
  const utf8Entry = portableEntries.find((e) => e.name === 'KefuOnline-2.3.2-kylin-amd64/启动技术chat.sh');
  assert.ok(utf8Entry);
  assert.equal(utf8Entry.mode, 0o755);
});

test('package.json defines single authoritative build:linux script without duplicate electron-builder Linux config', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['build:linux'], 'node scripts/build-linux-kylin.mjs');
  assert.equal(pkg.scripts['build:linux:eb'], undefined);
  assert.equal(pkg.build.linux, undefined);
  assert.equal(pkg.build.deb, undefined);
});
