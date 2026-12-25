'use strict';

const { app, session } = require('electron');
const v8 = require('node:v8');
const vm = require('node:vm');
const { PARTITION, dbg } = require('./config');
const { ctx, send, setTrackedInterval, clearTrackedInterval } = require('./state');
const { settings } = require('./store');

const GUARD_INTERVAL_MS = 10 * 60 * 1000;
const HIDDEN_TRIM_MS = 5 * 60 * 1000;
const AUTO_TRIM_MB = 420;
const HIGH_MEM_MB = 520;
const SETTLE_DELAY_MS = 400;
const CDP_CMD_TIMEOUT_MS = 3000;
let guardTimer = null;
let inFlightOptimize = null;
let inFlightDeep = false;
let mainGcFn = null;
let mainGcInit = false;

function runMainProcessGc() {
  if (!mainGcInit) {
    mainGcInit = true;
    try {
      // Expose GC only inside an isolated Node vm context in the main process,
      // never to the remote web page renderer.
      v8.setFlagsFromString('--expose_gc');
      const fn = vm.runInNewContext('gc');
      if (typeof fn === 'function') mainGcFn = fn;
    } catch {
      mainGcFn = null;
    }
  }
  if (typeof mainGcFn === 'function') mainGcFn();
}

function applyChromiumFlags() {
  // Chromium stream-pool ceiling, not a preconnect. Respect explicit feature overrides.
  const enabled = app.commandLine.getSwitchValue('enable-features');
  const disabled = app.commandLine.getSwitchValue('disable-features');
  if (!enabled.includes('HappyEyeballsV3') && !disabled.includes('HappyEyeballsV3')) {
    const pool = 'HappyEyeballsV3:max_stream_per_group/12';
    app.commandLine.appendSwitch('enable-features', enabled ? enabled + ',' + pool : pool);
  }

  app.commandLine.appendSwitch('disk-cache-size', String(100 * 1024 * 1024));
  app.commandLine.appendSwitch('media-cache-size', String(50 * 1024 * 1024));
  app.commandLine.appendSwitch('js-flags', '--max-old-space-size=512');
}

function getMemoryStats() {
  let totalKB = 0;
  let mainKB = 0;
  let rendererKB = 0;
  let gpuKB = 0;
  let otherKB = 0;
  const metrics = app.getAppMetrics();
  for (const m of metrics) {
    const kb = (m.memory && (m.memory.privateBytes || m.memory.workingSetSize)) || 0;
    totalKB += kb;
    if (m.type === 'Browser') mainKB += kb;
    else if (m.type === 'Tab') rendererKB += kb;
    else if (m.type === 'GPU') gpuKB += kb;
    else otherKB += kb;
  }
  return {
    totalMB: Math.round(totalKB / 1024),
    mainMB: Math.round(mainKB / 1024),
    rendererMB: Math.round(rendererKB / 1024),
    gpuMB: Math.round(gpuKB / 1024),
    otherMB: Math.round(otherKB / 1024),
    processCount: metrics.length,
  };
}

function isAutoTrim(reason) {
  return reason === 'idle-tray' || reason === 'threshold';
}

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (t && typeof t.unref === 'function') t.unref();
  });
}

function withTimeout(promise, ms) {
  let timer = null;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((resolve) => {
      timer = setTimeout(resolve, ms);
      if (timer && typeof timer.unref === 'function') timer.unref();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function purgeWebContentsMemory(wc, includePressure) {
  if (!wc || wc.isDestroyed()) return false;
  try {
    wc.send('app:clear-webframe-cache');
  } catch {
    /* ignore */
  }
  const debug = wc.debugger;
  if (!debug || typeof debug.isAttached !== 'function') return true;
  // Never disturb an active DevTools or image-diagnostics debugger session.
  if (debug.isAttached() || (typeof wc.isDevToolsOpened === 'function' && wc.isDevToolsOpened())) {
    return true;
  }

  let attached = false;
  try {
    debug.attach('1.3');
    attached = true;
    await withTimeout(debug.sendCommand('HeapProfiler.collectGarbage').catch(() => {}), CDP_CMD_TIMEOUT_MS);
    if (includePressure) {
      await withTimeout(
        debug.sendCommand('Memory.simulatePressureNotification', { level: 'critical' }).catch(() => {}),
        CDP_CMD_TIMEOUT_MS,
      );
    }
    return true;
  } finally {
    if (attached) {
      try {
        if (!wc.isDestroyed() && debug.isAttached()) debug.detach();
      } catch {
        /* ignore */
      }
    }
  }
}

async function runOptimizeOnce(reason) {
  const before = getMemoryStats();
  const errors = [];
  let succeeded = 0;

  const tryStep = async (label, fn) => {
    try {
      await fn();
      succeeded += 1;
    } catch (err) {
      errors.push(`${label}: ${String((err && err.message) || err)}`);
    }
  };

  const sess = session.fromPartition(PARTITION);
  // Keep reusable images and DNS entries warm across automatic trims.
  const automatic = isAutoTrim(reason);
  if (!automatic) await tryStep('clearCache', () => sess.clearCache());
  if (typeof sess.clearCodeCaches === 'function') {
    await tryStep('clearCodeCaches', () => sess.clearCodeCaches({}));
  }
  if (!automatic && typeof sess.clearHostResolverCache === 'function') {
    await tryStep('clearHostResolverCache', () => sess.clearHostResolverCache());
  }

  if (ctx.view && !ctx.view.webContents.isDestroyed()) {
    await tryStep('siteMemoryPurge', () => purgeWebContentsMemory(ctx.view.webContents, true));
    await tryStep('navigationHistory', () => {
      const nav = ctx.view.webContents.navigationHistory;
      if (nav && typeof nav.length === 'function' && nav.length() > 30) nav.clear();
    });
  }
  if (ctx.win && !ctx.win.isDestroyed()) {
    await tryStep('shellMemoryPurge', () => purgeWebContentsMemory(ctx.win.webContents, !automatic));
  }
  await tryStep('mainProcessGc', () => runMainProcessGc());

  // Give Chromium renderer/V8/PartitionAlloc a brief window to commit deallocations before sampling.
  await sleep(SETTLE_DELAY_MS);

  const after = getMemoryStats();
  const freedMB = Math.max(0, before.totalMB - after.totalMB);
  const ok = errors.length === 0;
  const partial = errors.length > 0 && succeeded > 0;
  const suggestDeepRecycle = !automatic && after.totalMB >= HIGH_MEM_MB && freedMB < 30;
  dbg(`mem-opt:${reason} ok=${ok} ${before.totalMB}MB->${after.totalMB}MB`);
  const result = {
    ok,
    partial,
    errors,
    reason,
    beforeMB: before.totalMB,
    afterMB: after.totalMB,
    freedMB,
    suggestDeepRecycle,
    stats: after,
  };
  send('app:memory-optimized', result);
  return result;
}

async function runDeepRecycleOnce(reason) {
  const before = getMemoryStats();
  const errors = [];
  let succeeded = 0;

  const tryStep = async (label, fn) => {
    try {
      await fn();
      succeeded += 1;
    } catch (err) {
      errors.push(`${label}: ${String((err && err.message) || err)}`);
    }
  };

  const sess = session.fromPartition(PARTITION);
  await tryStep('clearCache', () => sess.clearCache());
  if (typeof sess.clearCodeCaches === 'function') {
    await tryStep('clearCodeCaches', () => sess.clearCodeCaches({}));
  }
  if (typeof sess.clearHostResolverCache === 'function') {
    await tryStep('clearHostResolverCache', () => sess.clearHostResolverCache());
  }

  // Lazy-require to avoid circular dependency between view.js and memory.js.
  const { recycleSiteView } = require('./view');
  await tryStep('recycleSiteView', () => {
    const recycled = recycleSiteView();
    if (!recycled) throw new Error('工作台视图不可用');
  });

  if (ctx.win && !ctx.win.isDestroyed()) {
    await tryStep('shellMemoryPurge', () => purgeWebContentsMemory(ctx.win.webContents, true));
  }
  await tryStep('mainProcessGc', () => runMainProcessGc());

  await sleep(600);

  const after = getMemoryStats();
  const freedMB = Math.max(0, before.totalMB - after.totalMB);
  const ok = errors.length === 0;
  const partial = errors.length > 0 && succeeded > 0;
  dbg(`mem-deep:${reason} ok=${ok} ${before.totalMB}MB->${after.totalMB}MB`);
  const result = {
    ok,
    partial,
    deep: true,
    errors,
    reason,
    beforeMB: before.totalMB,
    afterMB: after.totalMB,
    freedMB,
    suggestDeepRecycle: false,
    stats: after,
  };
  send('app:memory-optimized', result);
  return result;
}

function optimizeMemory(reason = 'manual') {
  if (inFlightOptimize) {
    if (inFlightDeep || isAutoTrim(reason)) return inFlightOptimize;
    // A manual clear must not be swallowed by a lighter background trim.
    return inFlightOptimize.then((result) => (result && isAutoTrim(result.reason) ? optimizeMemory(reason) : result));
  }
  inFlightDeep = false;
  inFlightOptimize = runOptimizeOnce(reason).finally(() => {
    inFlightOptimize = null;
    inFlightDeep = false;
  });
  return inFlightOptimize;
}

function deepRecycleMemory(reason = 'manual-deep') {
  if (inFlightOptimize) {
    if (inFlightDeep) return inFlightOptimize;
    return inFlightOptimize.then(() => deepRecycleMemory(reason));
  }
  inFlightDeep = true;
  inFlightOptimize = runDeepRecycleOnce(reason).finally(() => {
    inFlightOptimize = null;
    inFlightDeep = false;
  });
  return inFlightOptimize;
}

function startMemoryGuard() {
  stopMemoryGuard();
  guardTimer = setTrackedInterval(() => {
    if (!settings.autoOptimizeMem || ctx.quitting) return;
    const stats = getMemoryStats();
    const hiddenLong = ctx.hiddenAt > 0 && Date.now() - ctx.hiddenAt >= HIDDEN_TRIM_MS;
    if (hiddenLong || stats.totalMB >= AUTO_TRIM_MB) {
      optimizeMemory(hiddenLong ? 'idle-tray' : 'threshold').catch(() => {});
    }
  }, GUARD_INTERVAL_MS);
}

function stopMemoryGuard() {
  clearTrackedInterval(guardTimer);
  guardTimer = null;
}

module.exports = {
  HIGH_MEM_MB,
  applyChromiumFlags,
  getMemoryStats,
  optimizeMemory,
  deepRecycleMemory,
  purgeWebContentsMemory,
  startMemoryGuard,
  stopMemoryGuard,
};
