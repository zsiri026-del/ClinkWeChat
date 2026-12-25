import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');

function loadMemoryWithMocks({ metricsSeq, debuggerAttached = false, devToolsOpened = false, recycleOk = true }) {
  const calls = [];
  let metricIdx = 0;

  const mockSession = {
    clearCache: async () => { calls.push('sess.clearCache'); },
    clearCodeCaches: async () => { calls.push('sess.clearCodeCaches'); },
    clearHostResolverCache: async () => { calls.push('sess.clearHostResolverCache'); },
  };

  const mockElectron = {
    app: {
      commandLine: {
        getSwitchValue: () => '',
        appendSwitch: () => {},
      },
      getAppMetrics: () => {
        const idx = Math.min(metricIdx, metricsSeq.length - 1);
        metricIdx += 1;
        return metricsSeq[idx];
      },
    },
    session: {
      fromPartition: () => mockSession,
    },
  };

  function makeWc(tag) {
    let attached = debuggerAttached;
    return {
      isDestroyed: () => false,
      isDevToolsOpened: () => devToolsOpened,
      send: (ch) => { calls.push(`${tag}.send:${ch}`); },
      navigationHistory: {
        length: () => 40,
        clear: () => { calls.push(`${tag}.nav.clear`); },
      },
      debugger: {
        isAttached: () => attached,
        attach: () => { attached = true; calls.push(`${tag}.dbg.attach`); },
        detach: () => { attached = false; calls.push(`${tag}.dbg.detach`); },
        sendCommand: async (cmd, params) => {
          calls.push(`${tag}.dbg.${cmd}${params && params.level ? ':' + params.level : ''}`);
        },
      },
    };
  }

  const mockState = {
    ctx: {
      win: { isDestroyed: () => false, webContents: makeWc('win') },
      view: { webContents: makeWc('view') },
      quitting: false,
      hiddenAt: 0,
    },
    send: (ch, payload) => { calls.push(`ipc:${ch}:${payload && payload.afterMB}`); },
    setTrackedInterval: () => 1,
    clearTrackedInterval: () => {},
  };

  const mockView = {
    recycleSiteView: () => {
      calls.push('view.recycleSiteView');
      return recycleOk;
    },
  };

  const Module = require('node:module');
  const origLoad = Module._load;
  const memoryPath = require.resolve('../src/main/memory.js');
  const viewPath = require.resolve('../src/main/view.js');
  const prevViewCache = require.cache[viewPath];
  delete require.cache[memoryPath];
  require.cache[viewPath] = { id: viewPath, filename: viewPath, loaded: true, exports: mockView };

  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return mockElectron;
    if (parent && parent.filename === memoryPath) {
      if (request === './state') return mockState;
      if (request === './store') return { settings: { autoOptimizeMem: true } };
    }
    return origLoad.apply(this, arguments);
  };

  try {
    const mod = require('../src/main/memory.js');
    const restore = () => {
      if (prevViewCache) require.cache[viewPath] = prevViewCache;
      else delete require.cache[viewPath];
    };
    return { mod, calls, mockState, restore };
  } finally {
    Module._load = origLoad;
  }
}

test('memory stats account for Browser, Tab, GPU, and Utility/Other processes', () => {
  const { mod } = loadMemoryWithMocks({
    metricsSeq: [[
      { type: 'Browser', memory: { privateBytes: 80 * 1024 } },
      { type: 'Tab', memory: { privateBytes: 600 * 1024 } },
      { type: 'GPU', memory: { privateBytes: 200 * 1024 } },
      { type: 'Utility', memory: { privateBytes: 69 * 1024 } },
    ]],
  });
  const s = mod.getMemoryStats();
  assert.equal(s.totalMB, 949);
  assert.equal(s.mainMB, 80);
  assert.equal(s.rendererMB, 600);
  assert.equal(s.gpuMB, 200);
  assert.equal(s.otherMB, 69);
  assert.equal(s.processCount, 4);
});

test('optimizeMemory purges webFrame cache, triggers CDP GC + critical pressure, and suggests deep recycle when high memory persists', async () => {
  const stuckHigh = [
    { type: 'Browser', memory: { privateBytes: 90 * 1024 } },
    { type: 'Tab', memory: { privateBytes: 700 * 1024 } },
    { type: 'GPU', memory: { privateBytes: 159 * 1024 } },
  ];
  const { mod, calls } = loadMemoryWithMocks({
    metricsSeq: [stuckHigh, stuckHigh],
  });

  const res = await mod.optimizeMemory('manual');
  assert.equal(res.ok, true);
  assert.equal(res.beforeMB, 949);
  assert.equal(res.afterMB, 949);
  assert.equal(res.suggestDeepRecycle, true);

  assert.ok(calls.includes('sess.clearCache'));
  assert.ok(calls.includes('view.send:app:clear-webframe-cache'));
  assert.ok(calls.includes('view.dbg.HeapProfiler.collectGarbage'));
  assert.ok(calls.includes('view.dbg.Memory.simulatePressureNotification:critical'));
  assert.equal(calls.some((c) => c.includes('forciblyPurgeJavaScriptMemory')), false);
  assert.ok(calls.includes('view.dbg.detach'));
  assert.ok(calls.includes('win.send:app:clear-webframe-cache'));
});

test('purgeWebContentsMemory never attaches debugger when DevTools or diagnostics debugger is already attached', async () => {
  const high = [{ type: 'Tab', memory: { privateBytes: 300 * 1024 } }];
  const { mod, calls } = loadMemoryWithMocks({
    metricsSeq: [high, high],
    debuggerAttached: true,
  });

  const res = await mod.optimizeMemory('manual');
  assert.equal(res.ok, true);
  assert.ok(calls.includes('view.send:app:clear-webframe-cache'));
  assert.equal(calls.some((c) => c.includes('.dbg.attach')), false);
});

test('deepRecycleMemory destroys and recreates site view and coalesces concurrent deep requests', async () => {
  const before = [{ type: 'Tab', memory: { privateBytes: 949 * 1024 } }];
  const after = [{ type: 'Tab', memory: { privateBytes: 210 * 1024 } }];
  const { mod, calls, restore } = loadMemoryWithMocks({
    metricsSeq: [before, after],
  });

  try {
    const [r1, r2] = await Promise.all([
      mod.deepRecycleMemory('manual-deep'),
      mod.deepRecycleMemory('tray-deep'),
    ]);
    assert.equal(r1, r2);
    assert.equal(r1.ok, true);
    assert.equal(r1.deep, true);
    assert.equal(r1.freedMB, 739);
    assert.equal(r1.suggestDeepRecycle, false);
    assert.equal(calls.filter((c) => c === 'view.recycleSiteView').length, 1);
  } finally {
    restore();
  }
});

test('memory-ui prompts for second click within 10s when soft cleanup hits SPA retention ceiling, then triggers deep recycle', async () => {
  const uiSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'memory-ui.js'), 'utf8');
  const toasts = [];
  let optimizeCount = 0;
  let deepCount = 0;

  const pillEl = {
    title: '',
    listeners: {},
    classList: { toggle: () => {} },
    addEventListener(type, fn) { this.listeners[type] = fn; },
    removeEventListener() {},
  };
  const textEl = { textContent: '' };

  const sandbox = {
    window: {},
    document: {
      visibilityState: 'hidden',
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: (fn) => { void fn; return 1; },
    clearTimeout: () => {},
    Date,
  };
  sandbox.window = sandbox;
  sandbox.Shell = {
    $: (id) => (id === 'memPill' ? pillEl : id === 'memText' ? textEl : null),
    onCleanup: () => {},
    flashToast: (msg) => toasts.push(msg),
  };
  sandbox.app = {
    memoryStats: async () => ({ totalMB: 949, mainMB: 80, rendererMB: 650, gpuMB: 170, otherMB: 49 }),
    memoryOptimize: async () => {
      optimizeCount += 1;
      return {
        ok: true,
        partial: false,
        beforeMB: 949,
        afterMB: 940,
        freedMB: 9,
        suggestDeepRecycle: true,
        stats: { totalMB: 940, mainMB: 80, rendererMB: 641, gpuMB: 170, otherMB: 49 },
      };
    },
    memoryDeepRecycle: async () => {
      deepCount += 1;
      return {
        ok: true,
        partial: false,
        deep: true,
        beforeMB: 940,
        afterMB: 215,
        freedMB: 725,
        suggestDeepRecycle: false,
        stats: { totalMB: 215, mainMB: 75, rendererMB: 75, gpuMB: 45, otherMB: 20 },
      };
    },
    onMemoryOptimized: () => () => {},
  };

  vm.runInNewContext(uiSrc, sandbox);
  sandbox.Shell.memory.init();

  // First click: soft cleanup suggests deep recycle
  await pillEl.listeners.click();
  assert.equal(optimizeCount, 1);
  assert.equal(deepCount, 0);
  assert.match(toasts[toasts.length - 1], /10 秒内再点一次可重载工作台彻底释放/);

  // Second click within 10s: triggers deep recycle
  await pillEl.listeners.click();
  assert.equal(optimizeCount, 1);
  assert.equal(deepCount, 1);
  assert.equal(textEl.textContent, '215 MB');
  assert.match(toasts[toasts.length - 1], /释放约 725 MB/);
});
