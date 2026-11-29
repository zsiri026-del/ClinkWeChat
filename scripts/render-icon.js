'use strict';

const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const { buildStandardIcoFromPngBuffer } = require('./build-ico');

const ROOT = path.resolve(__dirname, '..');
const SVG_PATH = path.join(ROOT, 'assets', 'icon-master.svg');
const OUT_PNG = path.join(ROOT, 'assets', 'icon-v2.png');
const OUT_ICO = path.join(ROOT, 'assets', 'icon-v2.ico');

app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  try {
    const svg = fs.readFileSync(SVG_PATH, 'utf8');
    const html = `<!doctype html><html><body style="margin:0;background:transparent;overflow:hidden;">${svg}</body></html>`;

    const win = new BrowserWindow({
      width: 512,
      height: 512,
      show: false,
      frame: false,
      transparent: true,
      webPreferences: { offscreen: true, contextIsolation: true },
    });

    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    await new Promise((r) => setTimeout(r, 200));

    const master = await win.webContents.capturePage();
    const png256 = master.resize({ width: 256, height: 256, quality: 'best' }).toPNG();

    fs.writeFileSync(OUT_PNG, png256);
    fs.writeFileSync(OUT_ICO, buildStandardIcoFromPngBuffer(png256));
    win.destroy();
    console.log('Generated icon-v2.png and Windows-compatible multi-size icon-v2.ico successfully.');
    app.exit(0);
  } catch (err) {
    console.error(err);
    app.exit(1);
  }
});
