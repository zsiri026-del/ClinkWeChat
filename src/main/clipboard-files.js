'use strict';

const { clipboard } = require('electron');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { isTrusted, dbg } = require('./config');

const MAX_FILES_PER_PASTE = 10;
const MAX_SINGLE_FILE_BYTES = 50 * 1024 * 1024;
const MAX_TOTAL_BYTES = 100 * 1024 * 1024;
const PS_TIMEOUT_MS = 2500;
const LINUX_CLIP_TIMEOUT_MS = 2000;
const LINUX_URI_FORMATS = Object.freeze([
  'text/uri-list',
  'electron application/osclipboard;format="text/uri-list"',
  'x-special/gnome-copied-files',
  'electron application/osclipboard;format="x-special/gnome-copied-files"',
]);

const MIME_MAP = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.log': 'text/plain',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.zip': 'application/zip',
  '.rar': 'application/vnd.rar',
  '.7z': 'application/x-7z-compressed',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
});

let pastingInFlight = false;

function guessMimeType(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return MIME_MAP[ext] || 'application/octet-stream';
}

function parseFileNameWBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 2) return '';
  const str = buf.toString('utf16le');
  const zeroIdx = str.indexOf('\0');
  const raw = (zeroIdx >= 0 ? str.slice(0, zeroIdx) : str).trim();
  return raw.replace(/[\r\n]/g, '');
}

function parseDropFilesBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) return [];
  const pFiles = buf.readUInt32LE(0);
  if (pFiles < 20 || pFiles >= buf.length) return [];
  const fWide = buf.readUInt32LE(16) !== 0;
  const body = buf.subarray(pFiles);
  const decoded = fWide ? body.toString('utf16le') : body.toString('utf8');
  const out = [];
  for (const part of decoded.split('\0')) {
    const trimmed = part.trim();
    if (!trimmed) {
      if (out.length > 0) break;
      continue;
    }
    out.push(trimmed);
  }
  return out;
}

function parseUriList(uriListText, platform = process.platform) {
  if (typeof uriListText !== 'string' || !uriListText.trim()) return [];
  const out = [];
  const isWin = platform === 'win32';
  for (const rawLine of uriListText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (/^file:\/\//i.test(line)) {
      try {
        out.push(fileURLToPath(line, { windows: isWin }));
      } catch {
        /* ignore malformed file URI */
      }
    }
  }
  return out;
}

function parseGnomeCopiedFiles(rawText, platform = process.platform) {
  if (typeof rawText !== 'string' || !rawText.trim()) return [];
  const lines = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return [];
  const start = /^(copy|cut)$/i.test(lines[0]) ? 1 : 0;
  return parseUriList(lines.slice(start).join('\n'), platform);
}

function runClipboardCli(cmd, args) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { timeout: LINUX_CLIP_TIMEOUT_MS, encoding: 'utf8', maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve('');
          return;
        }
        resolve(String(stdout));
      },
    );
  });
}

async function readLinuxClipboardFilesViaCli() {
  const candidates = [];
  if (process.env.WAYLAND_DISPLAY) {
    candidates.push(
      ['wl-paste', ['--no-newline', '--type', 'text/uri-list'], parseUriList],
      ['wl-paste', ['--no-newline', '--type', 'x-special/gnome-copied-files'], parseGnomeCopiedFiles],
    );
  }
  if (process.env.DISPLAY) {
    candidates.push(
      ['xclip', ['-o', '-selection', 'clipboard', '-t', 'text/uri-list'], parseUriList],
      ['xclip', ['-o', '-selection', 'clipboard', '-t', 'x-special/gnome-copied-files'], parseGnomeCopiedFiles],
    );
  }
  for (const [cmd, args, parser] of candidates) {
    const out = await runClipboardCli(cmd, args);
    const parsed = parser(out, 'linux');
    if (parsed.length > 0) return parsed;
  }
  return [];
}

async function hasClipboardFiles() {
  try {
    if (typeof clipboard.has === 'function') {
      const hasUriList = await Promise.resolve(clipboard.has('text/uri-list'));
      if (hasUriList) return true;
      if (process.platform === 'linux') {
        for (const fmt of LINUX_URI_FORMATS.slice(1)) {
          const ok = await Promise.resolve(clipboard.has(fmt)).catch(() => false);
          if (ok) return true;
        }
      }
    }
    if ((process.platform === 'win32' || process.platform === 'linux') && typeof clipboard.read === 'function') {
      const items = await clipboard.read();
      if (Array.isArray(items)) {
        for (const item of items) {
          const types = Array.isArray(item && item.types) ? item.types : [];
          if (types.includes('text/uri-list')) return true;
          if (process.platform === 'linux' && types.some((t) => LINUX_URI_FORMATS.includes(t))) {
            return true;
          }
        }
      }
    }
  } catch {
    /* fallback below */
  }

  if (process.platform === 'linux') {
    try {
      const cliPaths = await readLinuxClipboardFilesViaCli();
      if (cliPaths.length > 0) return true;
    } catch {
      return false;
    }
  }
  return false;
}

function readDropListViaPowerShell() {
  return new Promise((resolve) => {
    const script =
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ' +
      'Add-Type -AssemblyName System.Windows.Forms; ' +
      'if ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) { ' +
      '[System.Windows.Forms.Clipboard]::GetFileDropList() | ForEach-Object { $_ } ' +
      '}';
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-Command', script],
      { timeout: PS_TIMEOUT_MS, windowsHide: true, encoding: 'utf8', maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve([]);
          return;
        }
        const paths = String(stdout)
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        resolve(paths);
      },
    );
  });
}

async function readClipboardFilePaths() {
  try {
    if (typeof clipboard.read === 'function') {
      const items = await clipboard.read();
      if (Array.isArray(items)) {
        const wanted = process.platform === 'linux' ? LINUX_URI_FORMATS : ['text/uri-list'];
        for (const item of items) {
          const types = Array.isArray(item && item.types) ? item.types : [];
          for (const fmt of wanted) {
            if (!types.includes(fmt)) continue;
            try {
              const blob = await item.getType(fmt);
              const text = blob && typeof blob.text === 'function' ? await blob.text() : String(blob || '');
              const parsed = fmt.includes('gnome-copied-files')
                ? parseGnomeCopiedFiles(text)
                : parseUriList(text);
              if (parsed.length > 0) return parsed;
            } catch {
              /* try next format */
            }
          }
        }
      }
    }
  } catch {
    /* fallback below */
  }

  if (process.platform === 'win32') {
    const psPaths = await readDropListViaPowerShell();
    if (psPaths.length > 0) return psPaths;
  } else if (process.platform === 'linux') {
    const cliPaths = await readLinuxClipboardFilesViaCli();
    if (cliPaths.length > 0) return cliPaths;
  }
  return [];
}

function collectValidFiles(rawPaths, limits = {}) {
  const maxCount = limits.maxCount || MAX_FILES_PER_PASTE;
  const maxSingle = limits.maxSingleBytes || MAX_SINGLE_FILE_BYTES;
  const maxTotal = limits.maxTotalBytes || MAX_TOTAL_BYTES;

  const seen = new Set();
  const files = [];
  const skipped = [];
  let totalBytes = 0;

  for (const raw of rawPaths || []) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const full = path.resolve(raw.trim());
    const key = process.platform === 'win32' ? full.toLowerCase() : full;
    if (seen.has(key)) continue;
    seen.add(key);

    if (files.length >= maxCount) {
      skipped.push({ name: path.basename(full), reason: `单次最多粘贴 ${maxCount} 个文件` });
      continue;
    }

    let st;
    try {
      st = fs.statSync(full);
    } catch {
      skipped.push({ name: path.basename(full), reason: '文件不存在或无法读取' });
      continue;
    }

    if (st.isDirectory()) {
      skipped.push({ name: path.basename(full), reason: '暂不支持直接粘贴文件夹' });
      continue;
    }
    if (!st.isFile()) continue;

    if (st.size > maxSingle) {
      skipped.push({
        name: path.basename(full),
        reason: `超过单文件 ${Math.round(maxSingle / (1024 * 1024))}MB 限制`,
      });
      continue;
    }
    if (totalBytes + st.size > maxTotal) {
      skipped.push({
        name: path.basename(full),
        reason: `超过单次总大小 ${Math.round(maxTotal / (1024 * 1024))}MB 限制`,
      });
      continue;
    }

    try {
      const buf = fs.readFileSync(full);
      totalBytes += buf.length;
      files.push({
        name: path.basename(full),
        type: guessMimeType(full),
        lastModified: Math.round(st.mtimeMs || Date.now()),
        data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      });
    } catch {
      skipped.push({ name: path.basename(full), reason: '读取文件失败' });
    }
  }

  return { files, skipped };
}

async function pasteClipboardFilesToView(wc) {
  if (pastingInFlight) return { ok: false, reason: 'busy' };
  if (!wc || wc.isDestroyed()) return { ok: false, reason: 'destroyed' };
  if (!isTrusted(wc.getURL())) return { ok: false, reason: 'untrusted' };

  pastingInFlight = true;
  try {
    const rawPaths = await readClipboardFilePaths();
    if (!rawPaths.length) return { ok: false, reason: 'empty' };

    const { files, skipped } = collectValidFiles(rawPaths);
    let notice = '';
    if (!files.length && skipped.length) {
      notice = `${skipped[0].name}：${skipped[0].reason}`;
    } else if (skipped.length) {
      notice = `已跳过 ${skipped.length} 项（${skipped[0].reason}）`;
    }

    if (!wc.isDestroyed()) {
      wc.send('site:paste-files', { files, notice });
    }
    dbg(`paste-files sent=${files.length} skipped=${skipped.length}`);
    return { ok: files.length > 0, count: files.length, skipped: skipped.length };
  } finally {
    pastingInFlight = false;
  }
}

module.exports = {
  MAX_FILES_PER_PASTE,
  MAX_SINGLE_FILE_BYTES,
  MAX_TOTAL_BYTES,
  guessMimeType,
  parseFileNameWBuffer,
  parseDropFilesBuffer,
  parseUriList,
  parseGnomeCopiedFiles,
  hasClipboardFiles,
  readClipboardFilePaths,
  collectValidFiles,
  pasteClipboardFilesToView,
};
