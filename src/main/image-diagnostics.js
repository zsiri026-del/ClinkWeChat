'use strict';

const { app, dialog } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const { ctx } = require('./state');
const { ROOT, isTrusted } = require('./config');
const { readPkgVersion } = require('./semver');

const LIMIT = 3000;
const DURATION = 10 * 60 * 1000;
let capture = null;
let busy = false;

const ms = (n) => Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
const span = (start, end) => start >= 0 && end >= start ? ms(end - start) : null;

// Retain only allowlisted numeric metrics. Never serialize a CDP event or request URL.
function summarize(rows) {
  const images = rows.filter(r => r.image);
  const measured = images.filter(r => r.outcome === 'finished' && r.status >= 200 && r.status < 300 && !r.cache && !r.serviceWorker);
  const timed = measured.filter(r => [r.totalMs, r.waitMs, r.downloadMs].every(Number.isFinite));
  const sum = key => timed.reduce((n, r) => n + r[key], 0);
  const percentile = (key, p) => {
    const values = timed.map(r => r[key]).sort((a, b) => a - b);
    return values[Math.ceil(values.length * p) - 1] ?? null;
  };
  const total = sum('totalMs');
  const share = key => total ? Math.round(1000 * sum(key) / total) / 10 : null;
  const waitPct = share('waitMs');
  const downloadPct = share('downloadMs');
  const byOrigin = {};
  for (const r of images) {
    const group = byOrigin[r.originId] ??= { images: 0, hits: 0, repeatGets: 0, waitingOver500ms: 0 };
    group.images++;
    if (r.cache) group.hits++;
    if (r.repeatOf) group.repeatGets++;
    if (r.waitMs >= 500) group.waitingOver500ms++;
  }
  const repeats = images.filter(r => r.repeatOf);
  const api = rows.filter(r => (r.method === 'OPTIONS' || r.kind === 'XHR') &&
    r.protocol === 'http/1.1' && !r.cache && !r.serviceWorker && Number.isFinite(r.waitMs));
  const slow = api.filter(r => r.waitMs >= 5000);
  const http11 = {
    measured: api.length, reused: api.filter(r => r.reused).length,
    slowPreflight: slow.filter(r => r.method === 'OPTIONS').length,
    slowXhr: slow.filter(r => r.method !== 'OPTIONS').length,
    slowReused: slow.filter(r => r.reused).length,
  };
  const diagnosis = !total ? '无完整的非缓存成功图片计时' :
    waitPct >= 60 ? '耗时主要在请求发完至响应头开始返回，不能单凭此项区分网络与服务端' :
    downloadPct >= 60 ? '耗时主要在接收响应体，检查图片体积和传输速度' :
    '阶段分散，请对照慢请求及页面事件';
  return {
    requests: rows.length, images: images.length, measuredImages: timed.length, byOrigin, http11,
    cacheHits: images.filter(r => r.cache).length,
    repeatGets: repeats.length, repeatNetwork: repeats.filter(r => !r.cache && !r.serviceWorker && r.encodedBytes > 0).length,
    errors: rows.filter(r => r.outcome === 'failed' || r.status >= 400).length,
    pending: rows.filter(r => r.outcome === 'pending').length,
    cancelled: rows.filter(r => r.outcome === 'canceled').length,
    redirects: rows.filter(r => r.outcome === 'redirect').length,
    waitPct, downloadPct, p50Ms: percentile('totalMs', .5), p95Ms: percentile('totalMs', .95),
    medianWaitMs: percentile('waitMs', .5), medianDownloadMs: percentile('downloadMs', .5),
    slowestImageIds: measured.slice().sort((a, b) => b.totalMs - a.totalMs).slice(0, 10).map(r => r.id),
    diagnosis,
  };
}

// Only a bounded timeline of event types and relative times in a separate renderer world.
function monitorPage(started, duration) {
  globalThis.stopImageMonitor?.();
  const events = [];
  const controller = new AbortController();
  const options = { capture: true, passive: true, signal: controller.signal };
  let dropped = 0, lastScroll = -500;
  function add(type, at = performance.now(), durationMs) {
    if (events.length >= 1500) { dropped++; return; }
    events.push({ type, atMs: Math.round(performance.timeOrigin + at - started), durationMs });
  }
  addEventListener('click', () => add('click'), options);
  addEventListener('scroll', () => {
    const now = performance.now();
    if (now - lastScroll > 250) { lastScroll = now; add('scroll', now); }
  }, options);
  for (const type of ['load', 'error']) {
    document.addEventListener(type, e => {
      if (e.target?.tagName !== 'IMG') return;
      add(type === 'load' ? 'imgLoad' : 'imgError');
    }, options);
  }
  let observer;
  if (PerformanceObserver.supportedEntryTypes.includes('longtask')) {
    observer = new PerformanceObserver(list => {
      for (const e of list.getEntries()) add('longTask', e.startTime, Math.round(e.duration));
    });
    observer.observe({ type: 'longtask' });
  }
  const timer = setTimeout(() => globalThis.stopImageMonitor?.(), duration + 5000);
  globalThis.stopImageMonitor = () => {
    clearTimeout(timer);
    controller.abort();
    observer?.disconnect();
    delete globalThis.stopImageMonitor;
    return { events, dropped };
  };
  return true;
}

function cachePolicy(headers) {
  const keys = Object.keys(headers || {});
  const get = name => headers?.[keys.find(key => key.toLowerCase() === name)] || '';
  const cc = get('cache-control');
  const age = String(cc).match(/(?:^|,)\s*max-age\s*=\s*"?(\d{1,10})"?(?:\s*,|\s*$)/i);
  return {
    noStore: /\bno-store\b/i.test(cc), revalidate: /\b(?:no-cache|must-revalidate)\b/i.test(cc),
    maxAgeSec: age ? Number(age[1]) : null, hasValidator: !!(get('etag') || get('last-modified')),
    varies: !!get('vary'), hasExpiry: !!get('expires'),
  };
}

function createCapture(debug, wc) {
  const pending = new Map();
  const startedAtMs = Date.now();
  const rows = [];
  const report = {
    schema: 2, startedAtMs, limit: LIMIT, version: readPkgVersion(ROOT), platform: process.platform,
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

  const key = require('node:crypto').randomBytes(32);
  const ids = new Map(), previous = new Map();
  function number(value) {
    const digest = require('node:crypto').createHmac('sha256', key).update(value).digest('hex');
    if (!ids.has(digest)) ids.set(digest, ids.size + 1);
    return ids.get(digest);
  }
  const page = code => wc.executeJavaScriptInIsolatedWorld(235, [{ code }]);
  let drained;
  function response(item, r, timestamp) {
    const row = item.row;
    item.headers = timestamp;
    row.status = ms(r.status);
    row.image ||= /^image\//i.test(r.mimeType || '');
    row.protocol = ['http/1.0', 'http/1.1', 'h2', 'h3'].includes(r.protocol) ? r.protocol : 'other';
    row.connectionId = ms(r.connectionId);
    row.reused = !!r.connectionReused;
    row.cache ||= !!(r.fromDiskCache || r.fromPrefetchCache);
    row.cacheSource = r.fromDiskCache ? 'disk' : r.fromPrefetchCache ? 'prefetch' : row.cache ? 'local' : 'unconfirmed';
    row.serviceWorker = !!r.fromServiceWorker;
    row.cachePolicy = cachePolicy(r.headers);
    row.headersMs = ms(Math.max(0, (timestamp - item.start) * 1000));
    const t = r.timing;
    if (t && Number.isFinite(t.requestTime)) {
      const offset = (t.requestTime - item.start) * 1000;
      if (t.receiveHeadersEnd >= 0) row.headersMs = ms(Math.max(0, offset + t.receiveHeadersEnd));
      row.beforeSendMs = t.sendStart >= 0 ? ms(offset + t.sendStart) : null;
      row.proxyMs = span(t.proxyStart, t.proxyEnd);
      row.dnsMs = span(t.dnsStart, t.dnsEnd);
      row.connectMs = span(t.connectStart, t.connectEnd);
      row.tlsMs = span(t.sslStart, t.sslEnd);
      row.sendMs = span(t.sendStart, t.sendEnd);
      row.waitMs = span(t.sendEnd, t.receiveHeadersStart);
      row.receiveHeadersMs = span(t.receiveHeadersStart, t.receiveHeadersEnd);
    }
  }

  function message(_event, method, p, sessionId) {
    if (sessionId || report.stopped) return;
    const id = p.requestId;
    if (method === 'Network.requestWillBeSent') {
      if (!Number.isFinite(p.timestamp)) return;
      const prior = pending.get(id);
      if (prior) {
        if (p.redirectResponse) response(prior, p.redirectResponse, p.timestamp);
        finish(id, p.timestamp, 'redirect');
      }
      if (!/^https?:\/\//i.test(p.request.url)) return;
      if (rows.length >= LIMIT) return stop('limit');
      const verb = p.request.method;
      let url;
      try { url = new URL(p.request.url); } catch { return; }
      url.hash = '';
      first ??= p.timestamp;
      const kind = ['Image','Fetch','XHR','Document','Media','Script','Stylesheet','Font','Preflight','EventSource','Ping','Manifest','TextTrack'].includes(p.type) ? p.type : 'Other';
      const row = {
        id: rows.length + 1, kind, image: kind === 'Image',
        method: ['GET','HEAD','POST','PUT','OPTIONS','PATCH','DELETE'].includes(verb) ? verb : 'other',
        originId: number('host:' + url.origin), pathId: number('path:' + url.origin + url.pathname),
        resourceId: number('resource:' + url.href), hasQuery: !!url.search,
        startMs: ms((p.timestamp - first) * 1000),
        atMs: Number.isFinite(p.wallTime) ? ms(p.wallTime * 1000 - report.startedAtMs) : null,
        outcome: 'pending', cache: false, inFlight: pending.size + 1,
      };
      if (prior) row.redirectFrom = prior.row.id;
      if (verb === 'GET') {
        row.repeatOf = previous.get(row.resourceId);
        previous.set(row.resourceId, row.id);
      }
      rows.push(row);
      pending.set(id, { row, start: p.timestamp });
      return;
    }
    const item = pending.get(id);
    if (!item) return;
    const row = item.row;
    if (method === 'Network.requestServedFromCache') {
      row.cache = true;
      row.cacheSource = 'local';
    } else if (method === 'Network.responseReceived') {
      response(item, p.response, p.timestamp);
    } else if (method === 'Network.dataReceived') {
      row.firstChunkMs ??= ms((p.timestamp - item.start) * 1000);
      row.bodyBytes = (row.bodyBytes || 0) + (ms(p.dataLength) || 0);
    } else if (method === 'Network.loadingFinished') {
      row.encodedBytes = ms(p.encodedDataLength);
      finish(id, p.timestamp, 'finished');
    } else if (method === 'Network.loadingFailed') {
      row.error = /^net::ERR_[A-Z_0-9]{1,64}$/.test(p.errorText) ? p.errorText : 'other';
      row.blocked = !!p.blockedReason;
      row.cors = !!p.corsErrorStatus;
      finish(id, p.timestamp, p.canceled ? 'canceled' : 'failed');
    }
  }

  function detached() { ownsDebugger = false; stop('detached'); }
  function stop(reason) {
    if (report.stopped) return drained;
    report.stopped = reason;
    report.elapsedMs = Date.now() - startedAtMs;
    report.summary = summarize(rows);
    clearTimeout(timer);
    debug.removeListener('message', message);
    debug.removeListener('detach', detached);
    pending.clear();
    ids.clear();
    previous.clear();
    key.fill(0);
    try { if (ownsDebugger && debug.isAttached()) debug.detach(); } catch { /* closed view */ }
    ownsDebugger = false;
    drained = (async () => {
      report.page = null;
      if (!wc || wc.isDestroyed()) return;
      try {
        const data = await page('globalThis.stopImageMonitor?.()');
        if (reason !== 'discard' && data) report.page = data;
      } catch { /* a navigation can replace the captured document */ }
    })();
    return drained;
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
      if (wc && !report.stopped) {
        try { await page('(' + monitorPage.toString() + ')(' + startedAtMs + ',' + DURATION + ')'); }
        catch { /* network metadata remains available */ }
      }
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
      message: prev ? (running ? '正在采集图片网络日志' : '采集已停止') + '（' + prev.report.rows.length + ' 条）' : '开始采集工作台网络诊断？',
      detail: prev ? '仅手动导出脱敏 JSON，不会自动上传。取消保存后可再次导出。' :
        '请复现慢图后停止并导出。最多 10 分钟、3000 条工作台 HTTP(S) 请求。记录匿名资源编号、耗时、缓存、失败、点击和滚动时间、图片加载事件和长任务。不保存网址、请求正文、聊天、图片或凭据，不自动上传。',
      buttons: prev ? [running ? '停止并导出' : '导出日志', '丢弃日志', '取消'] : ['开始采集', '取消'],
      cancelId: prev ? 2 : 1, defaultId: 0,
    });
    if (prev !== capture) return '';
    if (prev && response.response === 1) { discardCapture(); return '日志已丢弃'; }
    if (response.response !== 0) return '';
    if (!prev) {
      const wc = ctx.view?.webContents;
      if (!wc || wc.isDestroyed() || !isTrusted(wc.getURL())) return '请等待工作台加载完成后重试';
      const next = createCapture(wc.debugger, wc);
      capture = next;
      try { await next.start(); } catch {
        if (capture === next) capture = null;
        return '采集未启动，请关闭开发者工具后重试';
      }
      return '采集中，请复现慢图，再到设置 → 图片网络诊断停止并导出';
    }
    await prev.stop('manual');
    if (capture !== prev) return '';
    const a = prev.report.summary;
    const name = 'ClinkWeChat-network-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
    const { filePath, canceled } = await dialog.showSaveDialog(ctx.win, {
      title: '保存图片网络日志', defaultPath: path.join(app.getPath('downloads'), name),
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (canceled || !filePath || capture !== prev) return '';
    await fs.writeFile(filePath, JSON.stringify(prev.report, null, 2), { mode: 0o600 });
    if (capture === prev) capture = null;
    const timing = a.waitPct != null ? '图片耗时中位数 ' + a.p50Ms + ' ms，等待响应占 ' + a.waitPct + '%。' : '';
    await dialog.showMessageBox(ctx.win, {
      type: 'info', title: '诊断分析', message: a.diagnosis,
      detail: '已导出 ' + a.requests + ' 条请求，含 ' + a.images + ' 条图片请求。' + timing +
        '\nHTTP/1.1 等待响应至少 5 秒：预检 ' + a.http11.slowPreflight + '，XHR ' + a.http11.slowXhr +
        '，其中复用连接 ' + a.http11.slowReused + '。' +
        '\n图片缓存命中 ' + a.cacheHits + '，重复 GET ' + a.repeatGets + '，全部请求异常 ' + a.errors + '，未完成 ' + a.pending + '。' +
        (prev.report.stopped === 'manual' ? '' : '\n采集自动停止：' + prev.report.stopped),
      buttons: ['知道了'],
    });
    return '诊断报告已保存';
  } catch {
    return '诊断操作失败，请重试';
  } finally {
    busy = false;
  }
}

module.exports = { diagnostics, discardCapture, createCapture, summarize };
