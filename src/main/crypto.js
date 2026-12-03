'use strict';

const { safeStorage } = require('electron');

function isEncryptionAvailable() {
  try {
    if (!safeStorage || !safeStorage.isEncryptionAvailable()) return false;
    if (process.platform === 'linux' && typeof safeStorage.getSelectedStorageBackend === 'function') {
      const backend = safeStorage.getSelectedStorageBackend();
      if (backend === 'basic_text' || backend === 'unknown') return false;
    }
    return true;
  } catch {
    return false;
  }
}

function encSecret(plain) {
  if (!isEncryptionAvailable()) {
    const msg =
      process.platform === 'linux'
        ? '系统密钥环未就绪，已拒绝明文保存密码（请确认已启用 gnome-keyring 等密钥环服务）'
        : '系统安全加密不可用，已拒绝明文保存密码';
    throw new Error(msg);
  }
  try {
    return { enc: true, v: safeStorage.encryptString(String(plain)).toString('base64') };
  } catch (err) {
    throw new Error('密码加密失败：' + String((err && err.message) || err));
  }
}

function isLegacyPlain(obj) {
  return Boolean(obj && obj.enc === false && typeof obj.v === 'string' && obj.v.length > 0);
}

function decSecret(obj) {
  try {
    if (!obj || !obj.v) return '';
    if (obj.enc) return safeStorage.decryptString(Buffer.from(obj.v, 'base64'));
    return Buffer.from(obj.v, 'base64').toString('utf8');
  } catch {
    return '';
  }
}

module.exports = { isEncryptionAvailable, encSecret, isLegacyPlain, decSecret };
