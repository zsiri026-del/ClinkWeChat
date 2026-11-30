'use strict';

const { ipcRenderer, contextBridge } = require('electron');

const MIN_GAP_MS = 2500;
let lastPing = 0;
let pasteFilesHandler = null;
let pendingPasteFiles = null;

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

contextBridge.exposeInMainWorld('__cwPasteDiag', (tag, data) => {
  try {
    ipcRenderer.send('site:paste-diag', {
      tag: String(tag || 'hook').slice(0, 64),
      data,
    });
  } catch {
    /* ignore */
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
