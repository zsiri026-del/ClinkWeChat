'use strict';

const { app, session } = require('electron');
const path = require('node:path');
const { PARTITION, isTrusted, dbg } = require('./config');
const { ctx } = require('./state');
const { notifySaved } = require('./image-save');

const ALLOW_REQ = new Set([
  'media',
  'audioCapture',
  'videoCapture',
  'notifications',
  'clipboard-sanitized-write',
  'fullscreen',
]);
const ALLOW_CHECK = new Set([
  'media',
  'audioCapture',
  'videoCapture',
  'clipboard-sanitized-write',
]);
const ALLOWED_MEDIA_TYPES = new Set(['audio', 'video']);

let initialized = false;

function isTrustedPermissionSource(wc, originOrUrl, details) {
  if (!ctx.view || ctx.view.webContents.isDestroyed()) return false;
  if (wc && wc !== ctx.view.webContents) return false;
  const candidate =
    (details && details.requestingUrl) ||
    originOrUrl ||
    (wc && !wc.isDestroyed() ? wc.getURL() : '');
  return isTrusted(candidate);
}

function isAllowedMediaDetails(permission, details) {
  if (permission !== 'media' || !details || !Array.isArray(details.mediaTypes)) return true;
  return details.mediaTypes.length > 0 && details.mediaTypes.every((t) => ALLOWED_MEDIA_TYPES.has(t));
}

// A healthy preflight is short even when the application uses long polling.
// Retire the affected origin's connections after use; never cancel or replay a request.
function installPreflightRecovery(webRequest) {
  const filter = { urls: ['https://*/*'], types: ['xhr'] };
  const pending = new Map();
  const until = new Map();
  webRequest.onBeforeSendHeaders(filter, (r, done) => {
    if (!isTrusted(r.initiatorOrigin) && !isTrusted(r.url)) return done({});
    const origin = new URL(r.url).origin;
    const recovering = r.timestamp < (until.get(origin) || 0);
    if (!recovering) {
      until.delete(origin);
      if (r.method === 'OPTIONS') {
        if (pending.size >= 200) {
          for (const [id, ts] of pending) {
            if (r.timestamp - ts > 120000 || pending.size >= 200) pending.delete(id);
          }
        }
        pending.set(r.id, r.timestamp);
      }
      return done({});
    }
    const headers = r.requestHeaders;
    const key = Object.keys(headers).find(k => k.toLowerCase() === 'connection') || 'Connection';
    headers[key] = 'close';
    done({ requestHeaders: headers });
  });
  webRequest.onResponseStarted(filter, r => {
    const start = pending.get(r.id);
    if (start == null) return;
    pending.delete(r.id);
    if (r.timestamp - start < 5000 || r.fromCache || !/^HTTP\/1\.1 2\d\d\b/.test(r.statusLine)) return;
    for (const [origin, end] of until) if (end <= r.timestamp) until.delete(origin);
    until.set(new URL(r.url).origin, r.timestamp + 90000);
  });
  if (typeof webRequest.onCompleted === 'function') {
    webRequest.onCompleted(filter, r => pending.delete(r.id));
  }
  webRequest.onErrorOccurred(filter, r => pending.delete(r.id));
}

function initSiteSession() {
  if (initialized) return session.fromPartition(PARTITION);
  initialized = true;

  const viewSession = session.fromPartition(PARTITION);
  installPreflightRecovery(viewSession.webRequest);

  viewSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    const ok =
      ALLOW_REQ.has(permission) &&
      isTrustedPermissionSource(wc, '', details) &&
      isAllowedMediaDetails(permission, details);
    callback(ok);
  });

  viewSession.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
    return (
      ALLOW_CHECK.has(permission) &&
      isTrustedPermissionSource(wc, requestingOrigin, details) &&
      isAllowedMediaDetails(permission, details)
    );
  });

  viewSession.on('will-download', (_event, item) => {
    let name = 'download';
    try {
      name = item.getFilename() || name;
    } catch {
      /* ignore */
    }
    try {
      item.setSaveDialogOptions({
        title: '保存文件',
        defaultPath: path.join(app.getPath('downloads'), name),
      });
    } catch {
      /* fallback */
    }
    item.once('done', (_e, state) => {
      if (state === 'completed') {
        try {
          notifySaved(item.getSavePath());
        } catch {
          /* ignore */
        }
      } else if (state === 'interrupted') {
        dbg('download-interrupted ' + name);
      }
    });
  });

  return viewSession;
}

module.exports = { initSiteSession, isTrustedPermissionSource, isAllowedMediaDetails };
