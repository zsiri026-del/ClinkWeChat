'use strict';

const { ipcRenderer, contextBridge, webFrame } = require('electron');

const MIN_GAP_MS = 2500;
let lastPing = 0;
let pasteFilesHandler = null;
let pendingPasteFiles = null;

ipcRenderer.on('app:clear-webframe-cache', () => {
  try {
    if (webFrame && typeof webFrame.clearCache === 'function') webFrame.clearCache();
  } catch {
    /* ignore */
  }
});

ipcRenderer.on('site:paste-files', (_event, payload) => {
  if (typeof pasteFilesHandler === 'function') {
    try {
      pasteFilesHandler(payload);
    } catch {
      /* ignore */
    }
  } else {
    pendingPasteFiles = payload;
  }
});

contextBridge.exposeInMainWorld('__cwOnPasteFiles', (cb) => {
  if (typeof cb !== 'function' || pasteFilesHandler !== null) return;
  pasteFilesHandler = cb;
  if (pendingPasteFiles) {
    const queued = pendingPasteFiles;
    pendingPasteFiles = null;
    try {
      pasteFilesHandler(queued);
    } catch {
      /* ignore */
    }
  }
});

contextBridge.exposeInMainWorld('__cwRememberLogin', (payload) => {
  try {
    if (!payload || !payload.password || !payload.account) return;
    ipcRenderer.send('site:login-capture', {
      cno: String(payload.cno || ''),
      account: String(payload.account || ''),
      password: String(payload.password || ''),
    });
  } catch {
    /* ignore */
  }
});

contextBridge.exposeInMainWorld('__cwPing', (reason) => {
  const now = Date.now();
  if (now - lastPing < MIN_GAP_MS) return;
  lastPing = now;
  try {
    ipcRenderer.send('site:activity', String(reason || 'unknown'));
  } catch {
    /* ignore */
  }
});

// Set the hint before Chromium schedules src; a DOM observer runs too late.
function installImageHints() {
  const proto = HTMLImageElement.prototype;
  const src = Object.getOwnPropertyDescriptor(proto, 'src');
  const setAttribute = proto.setAttribute;
  if (!src?.configurable || !src.set) return;

  const pending = new Set();
  function prioritizeVisible() {
    // Read the whole batch before changing loading hints, avoiding per-image layout.
    const ready = [];
    const nearby = [];
    try {
      const mayWarm = !navigator.connection?.saveData && !/^(slow-)?2g$/.test(navigator.connection?.effectiveType || '');
      for (const img of pending) {
        if (img.loading !== 'lazy') continue;
        if (!img.isConnected) {
          ready.push(img); // Detached new Image() preloaders still need load events.
          continue;
        }
        const rect = img.getBoundingClientRect();
        if (rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth) {
          ready.push(img);
        } else if (mayWarm && rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.left < innerWidth) {
          const distance = Math.max(-rect.bottom, rect.top - innerHeight);
          if (distance <= 2000) nearby.push({ img, distance });
        }
      }
    } finally {
      pending.clear();
    }
    for (const img of ready) {
      if (img.isConnected && !img.hasAttribute('fetchpriority')) img.fetchPriority = 'high';
      img.loading = 'eager';
    }
    // Warm the two closest off-screen images per insertion batch using their own native requests.
    for (const { img } of nearby.sort((a, b) => a.distance - b.distance).slice(0, 2)) {
      if (img.complete || img.hasAttribute('fetchpriority') || img.hasAttribute('srcset')) continue;
      img.fetchPriority = 'low';
      img.loading = 'eager';
    }
  }

  function hint(img, value) {
    if (typeof value !== 'string' || !value || !(img instanceof HTMLImageElement)) return;
    if (/^\s*(?!https?:)[a-z][\w+.-]*:/i.test(value)) return;
    if (img.hasAttribute('loading') || img.hasAttribute('fetchpriority') || img.hasAttribute('srcset')) return;
    // Unsized pictures may need load to establish the message layout.
    if (!(Number(img.getAttribute('height')) > 0 || parseFloat(img.style.height) > 0)) return;
    img.loading = 'lazy';
    if (!pending.size) queueMicrotask(prioritizeVisible);
    pending.add(img);
  }

  Object.defineProperty(proto, 'src', {
    ...src,
    set(value) {
      hint(this, value);
      src.set.call(this, value);
    },
  });
  Object.defineProperty(proto, 'setAttribute', {
    configurable: true, writable: true,
    value(name, value) {
      if (typeof name === 'string' && name.toLowerCase() === 'src') hint(this, value);
      return setAttribute.apply(this, arguments);
    },
  });
}

if (location.protocol === 'https:' || location.protocol === 'http:') {
  try { contextBridge.executeInMainWorld({ func: installImageHints }); } catch { /* native loading */ }
}
