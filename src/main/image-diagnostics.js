'use strict';

const { app, dialog } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const { ctx } = require('./state');
const { ROOT, isTrusted } = require('./config');
const { readPkgVersion } = require('./semver');

const LIMIT = 500;
const DURATION = 5 * 60 * 1000;
let capture = null;
let busy = false;

const ms = (n) => Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
const span = (start, end) => start >= 0 && end >= start ? ms(end - start) : null;

// Retain only allowlisted numeric metrics. Never serialize a CDP event or request URL.
function createCapture(debug) {
  const pending = new Map();
  const origins = new Map();
  const rows = [];
  const report = {
    schema: 1, version: readPkgVersion(ROOT), platform: process.platform,
    electron: process.versions.electron, chromium: process.versions.chrome, rows,
  };
  let first, timer, ownsDebugger = false;

  function finish(id, timestamp, outcome) {
    const item = pending.get(id);
    if (!item) return;
    pending.delete(id);
    item.row.outcome = outcome;
    item.row.totalMs = ms((timestamp - item.start) * 1000);
    if (item.headers != null && item.row.totalMs != null) {
      // Small responses can finish before the responseReceived event is dispatched.
      item.row.headersMs = Math.min(item.row.totalMs, item.row.headersMs);
      item.row.downloadMs = item.row.totalMs - item.row.headersMs;
    }
  }

  function message(_event, method, p, sessionId) {
    if (sessionId || report.stopped) return;
    const id = p.requestId;
    if (method === 'Network.requestWillBeSent') {
      if (pending.has(id)) finish(id, p.timestamp, 'redirect');
      if (p.type !== 'Image' || !/^https?:\/\//i.test(p.request.url)) return;
      if (rows.length >= LIMIT) return stop('limit');
      let origin;
      try { origin = new URL(p.request.url).origin; } catch { return; }
      if (!origins.has(origin)) origins.set(origin, origins.size + 1);
      first ??= p.timestamp;
      const row = {
        originId: origins.get(origin), startMs: ms((p.timestamp - first) * 1000),
        outcome: 'pending', cache: false,
      };
      rows.push(row);
      pending.set(id, { row, start: p.timestamp });
      return;
    }
    const item = pending.get(id);
    if (!item) return;
    const row = item.row;
    if (method === 'Network.requestServedFromCache') row.cache = true;
    if (method === 'Network.responseReceived') {
      const r = p.response;
      item.headers = p.timestamp;
      row.status = ms(r.status);
      row.protocol = ['http/1.0', 'http/1.1', 'h2', 'h3'].includes(r.protocol) ? r.protocol : 'other';
      row.connectionId = ms(r.connectionId);
      row.reused = !!r.connectionReused;
      row.cache ||= !!(r.fromDiskCache || r.fromPrefetchCache);
      row.serviceWorker = !!r.fromServiceWorker;
      row.headersMs = ms(Math.max(0, (p.timestamp - item.start) * 1000));
      const t = r.timing;
      if (t) {
        if (t.receiveHeadersEnd >= 0) row.headersMs = ms(Math.max(0, (t.requestTime - item.start) * 1000 + t.receiveHeadersEnd));
        row.beforeSendMs = t.sendStart >= 0 ? ms((t.requestTime - item.start) * 1000 + t.sendStart) : null;
        row.dnsMs = span(t.dnsStart, t.dnsEnd);
        row.connectMs = span(t.connectStart, t.connectEnd);
        row.tlsMs = span(t.sslStart, t.sslEnd);
        row.waitMs = span(t.sendEnd, t.receiveHeadersStart);
      }
    } else if (method === 'Network.loadingFinished') {
      row.encodedBytes = ms(p.encodedDataLength);
      finish(id, p.timestamp, 'finished');
    } else if (method === 'Network.loadingFailed') {
      row.error = /^net::ERR_[A-Z_0-9]{1,64}$/.test(p.errorText) ? p.errorText : 'other';
      finish(id, p.timestamp, p.canceled ? 'canceled' : 'failed');
    }
  }

  function detached() { ownsDebugger = false; stop('detached'); }
  function stop(reason) {
    if (report.stopped) return;
    report.stopped = reason;
    clearTimeout(timer);
    debug.removeListener('message', message);
    debug.removeListener('detach', detached);
    pending.clear();
    origins.clear();
    try { if (ownsDebugger && debug.isAttached()) debug.detach(); } catch { /* closed view */ }
    ownsDebugger = false;
  }

  async function start() {
    if (debug.isAttached()) throw new Error('busy');
    debug.attach();
    ownsDebugger = true;
    debug.once('detach', detached);
    debug.on('message', message);
    timer = setTimeout(() => stop('timeout'), DURATION);
    try {
      await debug.sendCommand('Network.enable', { maxPostDataSize: 0, maxTotalBufferSize: 1, maxResourceBufferSize: 1 });
      if (report.stopped) throw new Error('closed');
    } catch (err) {
      stop('failed');
      throw err;
    }
  }
  return { report, start, stop };
}

function discardCapture() {
  capture?.stop('discard');
  capture = null;
}

async function diagnostics() {
  if (busy) return '';
  busy = true;
  try {
    const prev = capture;
    const running = prev && !prev.report.stopped;
    const response = await dialog.showMessageBox(ctx.win, {
      type: 'info', title: '图片网络诊断',
      message: prev ? (running ? '正在采集图片网络日志' : '采集已停止') + '（' + prev.report.rows.length + ' 条）' : '开始采集图片网络日志？',
      detail: prev ? '仅手动导出脱敏 JSON，不会自动上传。取消保存后可再次导出。' :
        '开始后请复现图片加载缓慢，再回到这里停止并导出。最多 5 分钟、500 条。只记录匿名来源编号、协议、连接、缓存、状态和耗时等，不保存网址、账号、聊天内容或图片。',
      buttons: prev ? [running ? '停止并导出' : '导出日志', '丢弃日志', '取消'] : ['开始采集', '取消'],
      cancelId: prev ? 2 : 1, defaultId: 0,
    });
    if (prev !== capture) return '';
    if (prev && response.response === 1) { discardCapture(); return '日志已丢弃'; }
    if (response.response !== 0) return '';
    if (!prev) {
      const wc = ctx.view?.webContents;
      if (!wc || wc.isDestroyed() || !isTrusted(wc.getURL())) return '请等待工作台加载完成后重试';
      const next = createCapture(wc.debugger);
      capture = next;
      try { await next.start(); } catch {
        if (capture === next) capture = null;
        return '采集未启动，请关闭开发者工具后重试';
      }
      return '采集中，请复现慢图，再到设置 → 图片网络诊断停止并导出';
    }
    prev.stop('manual');
    const name = 'ClinkWeChat-network-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
    const { filePath, canceled } = await dialog.showSaveDialog(ctx.win, {
      title: '保存图片网络日志', defaultPath: path.join(app.getPath('downloads'), name),
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (canceled || !filePath || capture !== prev) return '';
    await fs.writeFile(filePath, JSON.stringify(prev.report, null, 2), { mode: 0o600 });
    if (capture === prev) capture = null;
    return '已导出图片网络日志（' + prev.report.rows.length + ' 条）';
  } catch {
    return '诊断操作失败，请重试';
  } finally {
    busy = false;
  }
}

module.exports = { diagnostics, discardCapture, createCapture };
