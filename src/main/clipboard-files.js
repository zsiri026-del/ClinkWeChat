'use strict';

const { clipboard } = require('electron');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { isTrusted, dbg } = require('./config');
const { logPasteEvent } = require('./paste-diag');

const MAX_FILES_PER_PASTE = 10;
const MAX_SINGLE_FILE_BYTES = 50 * 1024 * 1024;
const MAX_TOTAL_BYTES = 100 * 1024 * 1024;
const PS_TIMEOUT_MS = 2500;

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

function parseUriList(uriListText) {
  if (typeof uriListText !== 'string' || !uriListText.trim()) return [];
  const out = [];
  for (const rawLine of uriListText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (/^file:\/\//i.test(line)) {
      try {
        out.push(fileURLToPath(line));
      } catch {
        /* ignore malformed file URI */
      }
    }
  }
  return out;
}

async function hasClipboardFiles() {
  try {
    if (typeof clipboard.has === 'function') {
      const hasUriList = await Promise.resolve(clipboard.has('text/uri-list'));
      if (hasUriList) return true;
    }
    if (process.platform === 'win32' && typeof clipboard.read === 'function') {
      const items = await clipboard.read();
      if (Array.isArray(items)) {
        for (const item of items) {
          const types = Array.isArray(item && item.types) ? item.types : [];
          if (types.includes('text/uri-list')) return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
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
        for (const item of items) {
          const types = Array.isArray(item && item.types) ? item.types : [];
          if (!types.includes('text/uri-list')) continue;
          const blob = await item.getType('text/uri-list');
          const text = blob && typeof blob.text === 'function' ? await blob.text() : String(blob || '');
          const parsed = parseUriList(text);
          if (parsed.length > 0) return parsed;
        }
      }
    }
  } catch {
    /* fallback below */
  }

  if (process.platform === 'win32') {
    const psPaths = await readDropListViaPowerShell();
    if (psPaths.length > 0) return psPaths;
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

async function inspectClipboardSnapshot() {
  const snap = { itemTypes: [], hasUriList: false, hasText: false, hasPng: false, paths: [] };
  try {
    if (typeof clipboard.has === 'function') {
      snap.hasUriList = Boolean(await Promise.resolve(clipboard.has('text/uri-list')));
      snap.hasText = Boolean(await Promise.resolve(clipboard.has('text/plain')));
      snap.hasPng = Boolean(await Promise.resolve(clipboard.has('image/png')));
    }
    if (typeof clipboard.read === 'function') {
      const items = await clipboard.read();
      if (Array.isArray(items)) {
        snap.itemTypes = items.map((it) => (Array.isArray(it && it.types) ? it.types : []));
      }
    }
    if (snap.hasUriList) {
      snap.paths = await readClipboardFilePaths();
    }
  } catch (err) {
    snap.error = String((err && err.message) || err);
  }
  return snap;
}

async function pasteClipboardFilesToView(wc) {
  if (pastingInFlight) return { ok: false, reason: 'busy' };
  if (!wc || wc.isDestroyed()) return { ok: false, reason: 'destroyed' };
  if (!isTrusted(wc.getURL())) return { ok: false, reason: 'untrusted' };

  pastingInFlight = true;
  try {
    const rawPaths = await readClipboardFilePaths();
    logPasteEvent('main-menu-paste', { url: wc.getURL(), rawPaths });
    if (!rawPaths.length) return { ok: false, reason: 'empty' };

    const { files, skipped } = collectValidFiles(rawPaths);
    let notice = '';
    if (!files.length && skipped.length) {
      notice = `${skipped[0].name}：${skipped[0].reason}`;
    } else if (skipped.length) {
      notice = `已跳过 ${skipped.length} 项（${skipped[0].reason}）`;
    }

    logPasteEvent('main-menu-send', {
      files: files.map((f) => ({ name: f.name, type: f.type, bytes: f.data ? f.data.length : 0 })),
      skipped,
      notice,
    });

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
  hasClipboardFiles,
  readClipboardFilePaths,
  inspectClipboardSnapshot,
  collectValidFiles,
  pasteClipboardFilesToView,
};
