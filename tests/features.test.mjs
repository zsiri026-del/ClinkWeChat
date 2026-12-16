import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');

test('assets/icon-v2.ico contains Windows-standard BMP DIB small frames and 256px PNG frame', () => {
  const buf = fs.readFileSync(path.join(ROOT, 'assets', 'icon-v2.ico'));
  assert.equal(buf.readUInt16LE(0), 0);
  assert.equal(buf.readUInt16LE(2), 1);
  const count = buf.readUInt16LE(4);
  assert.equal(count, 7);

  const expectedSizes = [256, 128, 64, 48, 32, 24, 16];
  const pngSig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  for (let i = 0; i < count; i++) {
    const base = 6 + i * 16;
    const w = buf[base] || 256;
    const h = buf[base + 1] || 256;
    const sz = buf.readUInt32LE(base + 8);
    const off = buf.readUInt32LE(base + 12);
    assert.equal(w, expectedSizes[i]);
    assert.equal(h, expectedSizes[i]);
    assert.ok(off + sz <= buf.length);

    if (w === 256) {
      assert.equal(buf.subarray(off, off + 8).equals(pngSig), true);
    } else {
      assert.equal(buf.readUInt32LE(off), 40);
      assert.equal(buf.readInt32LE(off + 4), w);
      assert.equal(buf.readInt32LE(off + 8), h * 2);
      assert.equal(buf.readUInt16LE(off + 14), 32);
    }
  }
});

test('app branding & shortcut migration use 技术chat across desktop, public desktop, start menu, and UI while preserving clink-wechat userData', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const cfg = require('../src/main/config.js');
  assert.equal(pkg.name, 'clink-wechat');
  assert.equal(pkg.build.appId, 'com.local.techchat');
  assert.equal(cfg.APP_ID, 'com.local.techchat');
  assert.equal(cfg.LEGACY_APP_IDS.includes('com.local.clinkwechat'), true);
  assert.equal(pkg.build.productName, '技术chat');
  assert.equal(pkg.build.nsis.shortcutName, '技术chat');

  const shortcutSrc = fs.readFileSync(path.join(ROOT, 'src', 'main', 'shortcut.js'), 'utf8');
  assert.match(shortcutSrc, /const SHORTCUT_NAME = '技术chat';/);
  assert.match(shortcutSrc, /public-desktop/);
  assert.match(shortcutSrc, /user-start-menu/);
  assert.match(shortcutSrc, /taskbar-pinned/);
  assert.match(shortcutSrc, /kefuonline-/i);

  const iconSrc = fs.readFileSync(path.join(ROOT, 'src', 'main', 'window-icon.js'), 'utf8');
  assert.match(iconSrc, /app-icon-\$\{hash8\}\.ico/);
  assert.match(iconSrc, /relaunchDisplayName:\s*APP_DISPLAY_NAME/);
  assert.match(iconSrc, /addRepresentation/);

  for (const rel of ['src/index.html', 'src/main/window.js', 'src/main/tray.js', 'src/main/tray-menu.js', 'src/renderer/core.js']) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(content.includes('客服在线平台'), false, `${rel} 不应再包含旧名称「客服在线平台」`);
  }
});

test('clipboard-files parses FileNameW, CF_HDROP, MIME types, and enforces limits', () => {
  const {
    parseFileNameWBuffer,
    parseDropFilesBuffer,
    parseUriList,
    guessMimeType,
    collectValidFiles,
  } = require('../src/main/clipboard-files.js');

  const fileNameW = Buffer.from('C:\\Users\\测试\\报告.pdf\0trailing', 'utf16le');
  assert.equal(parseFileNameWBuffer(fileNameW), 'C:\\Users\\测试\\报告.pdf');

  const uriPaths = parseUriList('# comment\r\nfile:///E:/Antigravity/%E6%B5%8B%E8%AF%95.pdf\r\nfile:///C:/a/b%20c.txt\r\n');
  assert.equal(uriPaths.length, 2);
  assert.ok(uriPaths[0].endsWith('测试.pdf'));
  assert.ok(uriPaths[1].endsWith('b c.txt'));

  const viewEventsSrc = fs.readFileSync(path.join(ROOT, 'src', 'main', 'view-events.js'), 'utf8');
  assert.equal(viewEventsSrc.includes('hasClipboardFiles'), false, 'before-input-event 不应同步拦截 Ctrl+V');
  const ctxMenuSrc = fs.readFileSync(path.join(ROOT, 'src', 'main', 'context-menu.js'), 'utf8');
  assert.match(ctxMenuSrc, /await hasClipboardFiles\(\)/);
  assert.match(ctxMenuSrc, /wc\.copy\(\)/);
  assert.match(ctxMenuSrc, /wc\.paste\(\)/);

  const header = Buffer.alloc(20);
  header.writeUInt32LE(20, 0);
  header.writeUInt32LE(1, 16);
  const body = Buffer.from('C:\\a\\一.txt\0C:\\b\\二.docx\0\0', 'utf16le');
  assert.deepEqual(parseDropFilesBuffer(Buffer.concat([header, body])), [
    'C:\\a\\一.txt',
    'C:\\b\\二.docx',
  ]);

  assert.equal(guessMimeType('demo.PDF'), 'application/pdf');
  assert.equal(guessMimeType('sheet.xlsx'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.equal(guessMimeType('photo.png'), 'image/png');
  assert.equal(guessMimeType('unknown.xyz'), 'application/octet-stream');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clink-clip-'));
  try {
    const f1 = path.join(tmp, 'hello.txt');
    const f2 = path.join(tmp, 'big.bin');
    const dir = path.join(tmp, 'sub');
    fs.writeFileSync(f1, 'hello world');
    fs.writeFileSync(f2, Buffer.alloc(2048));
    fs.mkdirSync(dir);

    const res = collectValidFiles([f1, f1, dir, f2, path.join(tmp, 'missing.txt')], {
      maxSingleBytes: 1024,
      maxTotalBytes: 4096,
      maxCount: 5,
    });
    assert.equal(res.files.length, 1);
    assert.equal(res.files[0].name, 'hello.txt');
    assert.equal(res.files[0].type, 'text/plain');
    assert.equal(Buffer.from(res.files[0].data).toString('utf8'), 'hello world');
    assert.equal(res.skipped.length, 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('paste-files-hook contains zero setInterval/innerText and routes PDF vs PNG to matching file inputs', () => {
  const hookSrc = fs.readFileSync(path.join(ROOT, 'src', 'inject', 'paste-files-hook.js'), 'utf8');
  const cleanSrc = hookSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.equal(/\bsetInterval\b/.test(cleanSrc), false);
  assert.equal(/\binnerText\b/.test(cleanSrc), false);

  let registeredCb = null;
  const eventsLog = [];

  class FakeFile {
    constructor(parts, name, opts = {}) {
      this.parts = parts;
      this.name = name;
      this.type = opts.type || '';
      this.lastModified = opts.lastModified || 0;
    }
  }
  class FakeDataTransfer {
    constructor() {
      this._files = [];
      this.items = { add: (f) => this._files.push(f) };
    }
    get files() {
      return this._files;
    }
  }
  class FakeEvent {
    constructor(type, opts = {}) {
      this.type = type;
      this.bubbles = !!opts.bubbles;
      this.cancelable = !!opts.cancelable;
      this.defaultPrevented = false;
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
  }

  function makeInput(id, accept) {
    const parent = {
      nodeType: 1,
      className: 'chat-toolbar',
      title: '',
      parentElement: null,
      getBoundingClientRect: () => ({ width: 32, height: 32 }),
    };
    return {
      nodeType: 1,
      tagName: 'INPUT',
      id,
      name: id,
      className: 'upload-input',
      disabled: false,
      multiple: true,
      value: '',
      files: [],
      parentElement: parent,
      getAttribute: (k) => (k === 'accept' ? accept : ''),
      dispatchEvent: (ev) => {
        eventsLog.push({ id, type: ev.type, names: [] });
        return true;
      },
    };
  }

  const imgInput = makeInput('img-upload', 'image/*');
  const fileInput = makeInput('file-upload', '.pdf,.doc,.docx,.zip');
  const origImgDispatch = imgInput.dispatchEvent;
  imgInput.dispatchEvent = (ev) => {
    eventsLog.push({ id: 'img-upload', type: ev.type, names: imgInput.files.map((f) => f.name) });
    return true;
  };
  fileInput.dispatchEvent = (ev) => {
    eventsLog.push({ id: 'file-upload', type: ev.type, names: fileInput.files.map((f) => f.name) });
    return true;
  };
  void origImgDispatch;

  const pasteListeners = [];
  const fakeDoc = {
    activeElement: null,
    body: { appendChild: () => {} },
    addEventListener: (type, fn, capture) => {
      if (type === 'paste' && capture) pasteListeners.push(fn);
    },
    createElement: () => ({
      setAttribute: () => {},
      style: {},
      textContent: '',
      isConnected: true,
    }),
    querySelectorAll: (sel) => {
      if (sel === 'input[type="file"]') return [imgInput, fileInput];
      return [];
    },
  };

  const sandbox = {
    window: {},
    document: fakeDoc,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    File: FakeFile,
    DataTransfer: FakeDataTransfer,
    Event: FakeEvent,
    ClipboardEvent: FakeEvent,
    DragEvent: FakeEvent,
    setTimeout: (fn, ms) => {
      const t = setTimeout(fn, ms);
      if (t && typeof t.unref === 'function') t.unref();
      return t;
    },
    clearTimeout,
  };
  sandbox.window = sandbox;
  sandbox.__cwOnPasteFiles = (cb) => { registeredCb = cb; };

  vm.runInNewContext(hookSrc, sandbox);
  assert.equal(typeof registeredCb, 'function');

  registeredCb({
    files: [{ name: '方案.pdf', type: 'application/pdf', lastModified: 1, data: new Uint8Array([1, 2, 3]) }],
    notice: '',
  });
  assert.equal(fileInput.files.length, 1);
  assert.equal(fileInput.files[0].name, '方案.pdf');
  assert.equal(imgInput.files.length, 0);
  assert.ok(eventsLog.some((e) => e.id === 'file-upload' && e.type === 'change'));

  eventsLog.length = 0;
  registeredCb({
    files: [{ name: '截图.png', type: 'image/png', lastModified: 2, data: new Uint8Array([4, 5]) }],
    notice: '',
  });
  assert.equal(imgInput.files.length, 1);
  assert.equal(imgInput.files[0].name, '截图.png');
  assert.ok(eventsLog.some((e) => e.id === 'img-upload' && e.type === 'change'));

  // 登录页存在可见密码框时，绝不触发文件投递
  eventsLog.length = 0;
  const origQuery = fakeDoc.querySelectorAll;
  fakeDoc.querySelectorAll = (sel) => {
    if (sel === 'input[type="password"]') {
      return [{ nodeType: 1, getBoundingClientRect: () => ({ width: 200, height: 32 }) }];
    }
    return origQuery(sel);
  };
  registeredCb({
    files: [{ name: 'secret.pdf', type: 'application/pdf', lastModified: 3, data: new Uint8Array([9]) }],
    notice: '',
  });
  assert.equal(eventsLog.length, 0);

  // 页面无 <input type="file"> 时，回退向聊天输入框派发 paste / drop 事件
  const fallbackEvents = [];
  const fakeTextarea = {
    nodeType: 1,
    tagName: 'TEXTAREA',
    disabled: false,
    readOnly: false,
    getBoundingClientRect: () => ({ width: 500, height: 120 }),
    dispatchEvent: (ev) => {
      fallbackEvents.push(ev.type);
      return true;
    },
  };
  fakeDoc.activeElement = fakeTextarea;
  fakeDoc.querySelectorAll = (sel) => {
    if (sel.includes('textarea')) return [fakeTextarea];
    return [];
  };
  registeredCb({
    files: [{ name: 'note.txt', type: 'text/plain', lastModified: 4, data: new Uint8Array([65]) }],
    notice: '',
  });
  // 验证原生 paste 事件：纯文本与纯图片完全放行，仅非图片本地文件路由到文件上传框
  assert.equal(pasteListeners.length, 1);
  const onPaste = pasteListeners[0];
  fakeDoc.querySelectorAll = (sel) => (sel === 'input[type="file"]' ? [imgInput, fileInput] : []);

  // 1) 纯文本粘贴：不阻止默认行为、不触发文件上传
  eventsLog.length = 0;
  let prevented = false;
  onPaste({
    defaultPrevented: false,
    preventDefault: () => { prevented = true; },
    clipboardData: { items: [{ kind: 'string', type: 'text/plain' }], files: [] },
  });
  assert.equal(prevented, false);
  assert.equal(eventsLog.length, 0);

  // 2) 纯图片粘贴：完全交由页面原生图片粘贴处理，不拦截
  eventsLog.length = 0;
  prevented = false;
  const nativePng = { name: 'snap.png', type: 'image/png', size: 128 };
  onPaste({
    defaultPrevented: false,
    preventDefault: () => { prevented = true; },
    clipboardData: {
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => nativePng }],
      files: [nativePng],
    },
  });
  assert.equal(prevented, false);
  assert.equal(eventsLog.length, 0);

  // 3) 非图片本地文件粘贴（捕获阶段，优先写入文件上传 <input type="file">，避免被 #editArea 的空 drop.preventDefault 截胡）：
  // 3a) 页面存在 file-upload <input type="file"> 时，即使 #editArea 拦截了 drop，仍优先写入 <input type="file">（支持宽松后缀如 .exe）
  eventsLog.length = 0;
  prevented = false;
  let stopped = false;
  let dropReceived = null;
  const editArea = {
    nodeType: 1,
    tagName: 'PRE',
    id: 'editArea',
    className: 'edit-area',
    isContentEditable: true,
    dispatchEvent: (ev) => {
      if (ev.type === 'drop') {
        ev.preventDefault();
        dropReceived = ev;
      }
      return true;
    },
  };
  const nativeExe = { name: 'tool.exe', type: 'application/x-msdownload', size: 4096 };
  onPaste({
    target: editArea,
    defaultPrevented: false,
    preventDefault: () => { prevented = true; },
    stopPropagation: () => { stopped = true; },
    clipboardData: {
      items: [{ kind: 'file', type: 'application/x-msdownload', getAsFile: () => nativeExe }],
      files: [nativeExe],
    },
  });
  assert.equal(prevented, true);
  assert.equal(stopped, true);
  assert.equal(dropReceived, null);
  assert.equal(fileInput.files.length, 1);
  assert.equal(fileInput.files[0].name, 'tool.exe');
  assert.ok(eventsLog.some((e) => e.id === 'file-upload' && e.type === 'change'));

  // 3b) 页面无 <input type="file"> 时，回退向 #editArea 派发原生 drop 事件
  eventsLog.length = 0;
  prevented = false;
  stopped = false;
  fakeDoc.querySelectorAll = () => [];
  const nativePdf = { name: '手册.pdf', type: 'application/pdf', size: 2048 };
  onPaste({
    target: editArea,
    defaultPrevented: false,
    preventDefault: () => { prevented = true; },
    stopPropagation: () => { stopped = true; },
    clipboardData: {
      items: [{ kind: 'file', type: 'application/pdf', getAsFile: () => nativePdf }],
      files: [nativePdf],
    },
  });
  assert.equal(prevented, true);
  assert.equal(stopped, true);
  assert.ok(dropReceived && dropReceived.type === 'drop');
});

test('image-fetch does not pass forbidden Referer header to Electron session.fetch', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'main', 'image-fetch.js'), 'utf8');
  assert.equal(/headers\.Referer\s*=/.test(src), false, '不应向 session.fetch headers 写入禁用 Referer 头');
  assert.match(src, /credentials:\s*'include'/);
});

test('image save-as default filename uses Windows-safe timestamp format YYYY-MM-DD_HH-mm-ss.<ext>', () => {
  const { stamp, guessFileName } = require('../src/main/image-fetch.js');
  const fixed = new Date(2026, 11, 2, 22, 22, 21);
  assert.equal(stamp(fixed), '2026-12-02_22-22-21');
  assert.equal(guessFileName('https://oss.example.com/random-hash.jpg?sig=1', 'image/jpeg', fixed), '2026-12-02_22-22-21.jpg');
  assert.equal(guessFileName('https://oss.example.com/media/123456', 'image/png', fixed), '2026-12-02_22-22-21.png');
  assert.equal(guessFileName('https://oss.example.com/raw/pic.webp?token=abc', 'application/octet-stream', fixed), '2026-12-02_22-22-21.webp');
  assert.equal(guessFileName('https://oss.example.com/raw/pic.jpeg', '', fixed), '2026-12-02_22-22-21.jpg');
  assert.equal(/[\\/:*?"<>|]/.test(guessFileName('https://oss.example.com/a:b.png', 'image/png', fixed)), false);

  const ctxMenuSrc = fs.readFileSync(path.join(ROOT, 'src', 'main', 'context-menu.js'), 'utf8');
  assert.match(ctxMenuSrc, /saveImageFromUrl\(imgUrl\)/);
});

test('paste-files-hook waits for slow /api/media/upload-url XHR loadend before dispatching change', async () => {
  const hookSrc = fs.readFileSync(path.join(ROOT, 'src', 'inject', 'paste-files-hook.js'), 'utf8');
  const eventsLog = [];
  let activeXhr = null;

  class FakeXHR {
    constructor() {
      this.readyState = 0;
      this._listeners = {};
    }
    open(method, url) {
      this._method = method;
      this._url = url;
      this.readyState = 1;
    }
    addEventListener(type, fn) {
      if (!this._listeners[type]) this._listeners[type] = [];
      this._listeners[type].push(fn);
    }
    finishLoad() {
      this.readyState = 4;
      for (const fn of this._listeners.loadend || []) fn();
    }
  }
  const origOpen = FakeXHR.prototype.open;

  class FakeFile {
    constructor(parts, name, opts = {}) {
      this.parts = parts;
      this.name = name;
      this.type = opts.type || '';
      this.size = opts.size || 0;
    }
  }
  class FakeDataTransfer {
    constructor() {
      this._files = [];
      this.items = { add: (f) => this._files.push(f) };
    }
    get files() {
      return this._files;
    }
  }
  class FakeEvent {
    constructor(type, opts = {}) {
      this.type = type;
      this.bubbles = !!opts.bubbles;
      this.cancelable = !!opts.cancelable;
      this.defaultPrevented = false;
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
  }

  const clickListeners = [];
  const fileInput = {
    nodeType: 1,
    tagName: 'INPUT',
    id: 'tinetFileLoader',
    name: 'tinetFileLoader',
    className: '',
    disabled: false,
    multiple: true,
    value: '',
    files: [],
    ownerDocument: null,
    parentElement: {
      nodeType: 1,
      className: 'feature-btn',
      title: '',
      parentElement: null,
      getBoundingClientRect: () => ({ width: 24, height: 24 }),
    },
    getAttribute: () => '',
    addEventListener: (type, fn) => {
      if (type === 'click') clickListeners.push(fn);
    },
    removeEventListener: (type, fn) => {
      const i = clickListeners.indexOf(fn);
      if (i >= 0) clickListeners.splice(i, 1);
    },
    dispatchEvent: (ev) => {
      eventsLog.push(ev.type);
      if (ev.type === 'click') {
        for (const fn of clickListeners.slice()) fn(ev);
        activeXhr = new FakeXHR();
        activeXhr.open('GET', 'https://chat-ws-bj.clink.cn/api/media/upload-url?t=123', true);
      }
      return true;
    },
  };

  let onPaste = null;
  const fakeDoc = {
    activeElement: null,
    body: { appendChild: () => {} },
    addEventListener: (type, fn, capture) => {
      if (type === 'paste' && capture) onPaste = fn;
    },
    createElement: () => ({ setAttribute: () => {}, style: {}, textContent: '', isConnected: true }),
    querySelectorAll: (sel) => (sel === 'input[type="file"]' ? [fileInput] : []),
  };

  const sandbox = {
    window: {},
    document: fakeDoc,
    XMLHttpRequest: FakeXHR,
    MouseEvent: FakeEvent,
    Event: FakeEvent,
    ClipboardEvent: FakeEvent,
    DragEvent: FakeEvent,
    File: FakeFile,
    DataTransfer: FakeDataTransfer,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    setTimeout,
    clearTimeout,
  };
  sandbox.window = sandbox;
  fakeDoc.defaultView = sandbox;
  fileInput.ownerDocument = fakeDoc;

  vm.runInNewContext(hookSrc, sandbox);
  assert.equal(typeof onPaste, 'function');

  const bigZip = { name: 'installer-55mb.zip', type: 'application/zip', size: 55 * 1024 * 1024 };
  onPaste({
    defaultPrevented: false,
    preventDefault: () => {},
    stopPropagation: () => {},
    clipboardData: {
      items: [{ kind: 'file', type: 'application/zip', getAsFile: () => bigZip }],
      files: [bigZip],
    },
  });

  // XMLHttpRequest.prototype.open must be restored immediately after primeFileInputClick
  assert.equal(FakeXHR.prototype.open, origOpen);
  assert.ok(activeXhr, 'click 预热应捕获到 /api/media/upload-url 请求');
  assert.equal(eventsLog.includes('change'), false);

  // Even after 280ms (> legacy 220ms), change must NOT fire while upload-url is still pending
  await new Promise((r) => setTimeout(r, 280));
  assert.equal(eventsLog.includes('change'), false, 'upload-url 未返回前不应提前触发 change 降级走 chat_media');

  // Once upload-url completes, change fires after settle delay
  activeXhr.finishLoad();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(eventsLog.includes('change'), true, 'upload-url 返回后应立即触发 change 走 OSS 直传');
  assert.equal(fileInput.files.length, 1);
  assert.equal(fileInput.files[0].name, 'installer-55mb.zip');
});
