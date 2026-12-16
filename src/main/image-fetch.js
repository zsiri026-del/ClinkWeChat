'use strict';

const { session } = require('electron');
const { PARTITION } = require('./config');
const { ctx } = require('./state');

const MAX_IMG_BYTES = 50 * 1024 * 1024;

function extFromUrl(url) {
  try {
    const base = decodeURIComponent((new URL(url).pathname.split('/').pop() || '').trim());
    const m = /\.(png|jpe?g|gif|webp|bmp|svg)$/i.exec(base);
    if (!m) return '';
    const ext = m[1].toLowerCase();
    return ext === 'jpeg' ? 'jpg' : ext;
  } catch {
    return '';
  }
}

function extOf(mime, url) {
  const t = String(mime || '').toLowerCase();
  if (t.includes('jpeg') || t.includes('jpg')) return 'jpg';
  if (t.includes('gif')) return 'gif';
  if (t.includes('webp')) return 'webp';
  if (t.includes('bmp')) return 'bmp';
  if (t.includes('svg')) return 'svg';
  if (t.includes('png')) return 'png';
  return (url && extFromUrl(url)) || 'png';
}

function stamp(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

function guessFileName(url, mime, date) {
  return `${stamp(date)}.${extOf(mime, url)}`;
}

async function readStreamLimited(body, maxBytes, onAbort) {
  const chunks = [];
  let total = 0;
  for await (const raw of body) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    total += chunk.length;
    if (total > maxBytes) {
      if (typeof onAbort === 'function') onAbort();
      throw new Error('图片体积超过 50MB 上限');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

async function fetchBytes(url) {
  const headers = {};
  let referer = '';
  if (ctx.view && !ctx.view.webContents.isDestroyed()) {
    referer = ctx.view.webContents.getURL() || '';
    const ua = ctx.view.webContents.getUserAgent();
    if (ua) headers['User-Agent'] = ua;
  }
  let ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('图片下载超时')), 30000);
  try {
    // Electron 45 Chromium URLLoader blocks manual `Referer` in session.fetch headers with ERR_BLOCKED_BY_CLIENT.
    let res = await session.fromPartition(PARTITION).fetch(url, {
      headers,
      credentials: 'include',
      signal: ac.signal,
    });
    if (res.status === 403 && !ac.signal.aborted && referer && /^https?:/i.test(url) && typeof globalThis.fetch === 'function') {
      // Electron can keep the 403 socket open after body.cancel(). Keep the same deadline.
      ac.abort();
      ac = new AbortController();
      try {
        const retry = await globalThis.fetch(url, {
          headers: { ...headers, Referer: referer },
          signal: ac.signal,
        });
        if (retry.ok) res = retry;
      } catch {
        /* keep original 403 response */
      }
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const len = Number(res.headers.get('content-length') || 0);
    if (len > MAX_IMG_BYTES) throw new Error('图片体积超过 50MB 上限');
    const mime = String(res.headers.get('content-type') || '').split(';')[0].trim();
    const buf = res.body
      ? await readStreamLimited(res.body, MAX_IMG_BYTES, () => ac.abort())
      : Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_IMG_BYTES) throw new Error('图片体积超过 50MB 上限');
    return { buf, mime };
  } catch (err) {
    // An HTTP error or a rejected Content-Length can leave an unread body.
    ac.abort();
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { MAX_IMG_BYTES, extOf, stamp, guessFileName, readStreamLimited, fetchBytes };
