'use strict';

const { app, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const LOG_NAME = 'paste-diag.log';
const MAX_LOG_BYTES = 200 * 1024;
const KEEP_LOG_BYTES = 48 * 1024;
const MAX_LINE_CHARS = 8192;
let rotated = false;

function getPasteDiagLogPath() {
  try {
    if (app && typeof app.getPath === 'function') {
      return path.join(app.getPath('userData'), LOG_NAME);
    }
  } catch {
    /* fallback below */
  }
  return path.join(os.tmpdir(), LOG_NAME);
}

function rotateIfNeeded(logPath) {
  if (rotated) return;
  rotated = true;
  try {
    if (!fs.existsSync(logPath)) return;
    const st = fs.statSync(logPath);
    if (st.size <= MAX_LOG_BYTES) return;
    const buf = fs.readFileSync(logPath);
    const tail = buf.subarray(Math.max(0, buf.length - KEEP_LOG_BYTES));
    fs.writeFileSync(logPath, Buffer.concat([Buffer.from('--- truncated older paste logs ---\n'), tail]));
  } catch {
    /* ignore */
  }
}

function logPasteEvent(tag, data) {
  try {
    const logPath = getPasteDiagLogPath();
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    rotateIfNeeded(logPath);
    const ts = new Date().toISOString();
    const safeTag = String(tag || 'event').slice(0, 64);
    let body = '';
    if (data !== undefined) {
      body = typeof data === 'string' ? data : JSON.stringify(data);
    }
    if (body.length > MAX_LINE_CHARS) {
      body = body.slice(0, MAX_LINE_CHARS) + '...(truncated)';
    }
    fs.appendFileSync(logPath, `[${ts}] [${safeTag}] ${body}\n`, 'utf8');
  } catch {
    /* never fail app flow for diagnostics */
  }
}

function openPasteDiagLog() {
  const logPath = getPasteDiagLogPath();
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    if (!fs.existsSync(logPath)) {
      logPasteEvent('log-opened', { note: '尚未采集到粘贴事件，请先在聊天窗口执行 Ctrl+V 复制粘贴文件后再查看' });
    }
    shell.showItemInFolder(logPath);
    return { ok: true, logPath };
  } catch (err) {
    return { ok: false, logPath, error: String((err && err.message) || err) };
  }
}

module.exports = {
  getPasteDiagLogPath,
  logPasteEvent,
  openPasteDiagLog,
};
