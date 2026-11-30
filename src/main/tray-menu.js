'use strict';

const { app, Menu } = require('electron');
const { APP_DISPLAY_NAME } = require('./config');
const { ctx, send } = require('./state');
const { optimizeMemory } = require('./memory');
const { checkForUpdates } = require('./updater');
const { syncStableIcoPath } = require('./window-icon');
const { openIconDiagLog } = require('./icon-diag');
const { openPasteDiagLog } = require('./paste-diag');

function buildTrayMenu({ showFn, refreshFn }) {
  const onTop = !!(ctx.win && !ctx.win.isDestroyed() && ctx.win.isAlwaysOnTop());
  return {
    onTop,
    menu: Menu.buildFromTemplate([
      { label: `打开${APP_DISPLAY_NAME}`, click: () => showFn() },
      {
        label: '窗口置顶',
        type: 'checkbox',
        checked: onTop,
        click: (item) => {
          if (!ctx.win || ctx.win.isDestroyed()) return;
          ctx.win.setAlwaysOnTop(item.checked, 'floating');
          send('app:state', { alwaysOnTop: item.checked });
          refreshFn(true);
        },
      },
      { label: '立即释放内存', click: () => optimizeMemory('tray').catch(() => {}) },
      { label: '检查更新', click: () => { showFn(); checkForUpdates(true).catch(() => {}); } },
      { label: '查看图标诊断日志', click: () => { openIconDiagLog(ctx.win, syncStableIcoPath()).catch(() => {}); } },
      { label: '查看粘贴诊断日志', click: () => { openPasteDiagLog(); } },
      { type: 'separator' },
      {
        label: '重启客户端',
        click: () => {
          ctx.quitting = true;
          app.relaunch();
          app.exit(0);
        },
      },
      {
        label: '退出',
        click: () => {
          ctx.quitting = true;
          app.quit();
        },
      },
    ]),
  };
}

module.exports = { buildTrayMenu };
