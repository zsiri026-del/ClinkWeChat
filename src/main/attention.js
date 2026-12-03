'use strict';

const { nativeImage, Notification } = require('electron');
const { APP_DISPLAY_NAME, assetPath, TITLE_UNREAD_RE, dbg } = require('./config');
const { ctx, send } = require('./state');
const { settings } = require('./store');

const MIN_NOTIFY_GAP_MS = 2500;
const LINUX_HIDDEN_NOTIFY_GAP_MS = 10000;
let badgeCache = null;
let lastNotifyAt = 0;
let lastLinuxHiddenNotifyAt = 0;
let lastTitle = '';

function setTrayUnreadState(unread) {
  if (!ctx.tray) return;
  if (typeof ctx.tray.isDestroyed === 'function' && ctx.tray.isDestroyed()) return;
  try {
    ctx.tray.setToolTip(unread ? `${APP_DISPLAY_NAME}（有新消息）` : APP_DISPLAY_NAME);
  } catch {
    /* ignore */
  }
}

function badgeImage() {
  if (badgeCache !== null) return badgeCache;
  try {
    badgeCache = nativeImage.createFromPath(assetPath('badge.png'));
  } catch {
    badgeCache = null;
  }
  return badgeCache;
}

function clearAttention() {
  setTrayUnreadState(false);
  if (!ctx.win || ctx.win.isDestroyed()) return;
  try {
    ctx.win.flashFrame(false);
  } catch {
    /* ignore */
  }
  if (process.platform === 'win32') {
    try {
      ctx.win.setOverlayIcon(null, '');
    } catch {
      /* ignore */
    }
  }
}

function notifyNewMessage(reason) {
  if (!settings.flashOnMessage) return;
  if (!ctx.win || ctx.win.isDestroyed()) return;
  if (ctx.win.isFocused() && !ctx.win.isMinimized() && ctx.win.isVisible()) return;

  const now = Date.now();
  if (now - lastNotifyAt < MIN_NOTIFY_GAP_MS) return;
  lastNotifyAt = now;

  dbg('activity:' + reason);
  try {
    ctx.win.flashFrame(true);
  } catch {
    /* ignore */
  }
  if (process.platform === 'win32') {
    const img = badgeImage();
    if (img && !img.isEmpty()) {
      try {
        ctx.win.setOverlayIcon(img, '有新消息');
      } catch {
        /* ignore */
      }
    }
  } else if (process.platform === 'linux') {
    setTrayUnreadState(true);
    if (!ctx.win.isVisible() && now - lastLinuxHiddenNotifyAt >= LINUX_HIDDEN_NOTIFY_GAP_MS) {
      lastLinuxHiddenNotifyAt = now;
      try {
        const n = new Notification({
          title: `${APP_DISPLAY_NAME} 有新消息`,
          body: '收到新的客服消息，请点击打开窗口查看。',
          icon: assetPath('icon-v2.png'),
        });
        n.on('click', () => {
          if (ctx.win && !ctx.win.isDestroyed()) {
            ctx.hiddenAt = 0;
            if (ctx.win.isMinimized()) ctx.win.restore();
            ctx.win.show();
            ctx.win.focus();
            clearAttention();
          }
        });
        n.show();
      } catch {
        /* ignore */
      }
    }
  }
  send('app:new-message', { reason, at: now });
}

function checkTitleUnread(title) {
  const t = String(title || '');
  if (t === lastTitle) return;
  lastTitle = t;
  if (TITLE_UNREAD_RE.test(t)) notifyNewMessage('title');
}

function releaseAttentionResources() {
  badgeCache = null;
  lastTitle = '';
}

module.exports = {
  clearAttention,
  notifyNewMessage,
  checkTitleUnread,
  releaseAttentionResources,
};
