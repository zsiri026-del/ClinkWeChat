'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ICO_SIZES = [256, 128, 64, 48, 32, 24, 16];

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodeRgbaPng(pngBuf) {
  if (!Buffer.isBuffer(pngBuf) || pngBuf.length < 33) throw new Error('Invalid PNG buffer');
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!pngBuf.subarray(0, 8).equals(sig)) throw new Error('Not a PNG file');

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];

  let off = 8;
  while (off + 12 <= pngBuf.length) {
    const len = pngBuf.readUInt32BE(off);
    const type = pngBuf.toString('ascii', off + 4, off + 8);
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > pngBuf.length) break;
    if (type === 'IHDR') {
      width = pngBuf.readUInt32BE(dataStart);
      height = pngBuf.readUInt32BE(dataStart + 4);
      bitDepth = pngBuf[dataStart + 8];
      colorType = pngBuf[dataStart + 9];
    } else if (type === 'IDAT') {
      idatChunks.push(pngBuf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    off = dataEnd + 4;
  }

  if (!width || !height || bitDepth !== 8 || colorType !== 6) {
    throw new Error(`Unsupported PNG format: ${width}x${height} depth=${bitDepth} color=${colorType}`);
  }

  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const bpp = 4;
  const stride = width * bpp;
  const rgba = Buffer.alloc(height * stride);

  let inOff = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[inOff++];
    const rowOut = y * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[inOff++];
      const a = x >= bpp ? rgba[rowOut + x - bpp] : 0;
      const b = y > 0 ? rgba[rowOut - stride + x] : 0;
      const c = x >= bpp && y > 0 ? rgba[rowOut - stride + x - bpp] : 0;
      let recon = val;
      if (filter === 1) recon = (val + a) & 0xff;
      else if (filter === 2) recon = (val + b) & 0xff;
      else if (filter === 3) recon = (val + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) recon = (val + paethPredictor(a, b, c)) & 0xff;
      rgba[rowOut + x] = recon;
    }
  }
  return { width, height, rgba };
}

function resizeRgbaArea(srcRgba, srcW, srcH, dstW, dstH) {
  if (srcW === dstW && srcH === dstH) return Buffer.from(srcRgba);
  const out = Buffer.alloc(dstW * dstH * 4);
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;

  for (let dy = 0; dy < dstH; dy++) {
    const sy0 = dy * scaleY;
    const sy1 = (dy + 1) * scaleY;
    const iy0 = Math.floor(sy0);
    const iy1 = Math.min(srcH - 1, Math.ceil(sy1) - 1);

    for (let dx = 0; dx < dstW; dx++) {
      const sx0 = dx * scaleX;
      const sx1 = (dx + 1) * scaleX;
      const ix0 = Math.floor(sx0);
      const ix1 = Math.min(srcW - 1, Math.ceil(sx1) - 1);

      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let aSum = 0;
      let wSum = 0;

      for (let sy = iy0; sy <= iy1; sy++) {
        const wy = Math.min(sy + 1, sy1) - Math.max(sy, sy0);
        if (wy <= 0) continue;
        for (let sx = ix0; sx <= ix1; sx++) {
          const wx = Math.min(sx + 1, sx1) - Math.max(sx, sx0);
          if (wx <= 0) continue;
          const weight = wx * wy;
          const idx = (sy * srcW + sx) * 4;
          const a = srcRgba[idx + 3] / 255;
          rSum += srcRgba[idx] * a * weight;
          gSum += srcRgba[idx + 1] * a * weight;
          bSum += srcRgba[idx + 2] * a * weight;
          aSum += a * weight;
          wSum += weight;
        }
      }

      const outIdx = (dy * dstW + dx) * 4;
      const outA = wSum > 0 ? aSum / wSum : 0;
      if (outA > 1e-6) {
        out[outIdx] = Math.min(255, Math.round(rSum / aSum));
        out[outIdx + 1] = Math.min(255, Math.round(gSum / aSum));
        out[outIdx + 2] = Math.min(255, Math.round(bSum / aSum));
        out[outIdx + 3] = Math.min(255, Math.round(outA * 255));
      }
    }
  }
  return out;
}

function encodeBmpDibEntry(rgba, width, height) {
  const header = Buffer.alloc(40);
  const xorBytes = width * height * 4;
  const maskStride = Math.ceil(width / 32) * 4;
  const maskBytes = maskStride * height;

  header.writeUInt32LE(40, 0);
  header.writeInt32LE(width, 4);
  header.writeInt32LE(height * 2, 8);
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  header.writeUInt32LE(0, 16);
  header.writeUInt32LE(xorBytes + maskBytes, 20);

  const xorBuf = Buffer.alloc(xorBytes);
  const maskBuf = Buffer.alloc(maskBytes);

  for (let y = 0; y < height; y++) {
    const srcRow = (height - 1 - y) * width * 4;
    const dstRow = y * width * 4;
    const maskRow = y * maskStride;
    for (let x = 0; x < width; x++) {
      const s = srcRow + x * 4;
      const d = dstRow + x * 4;
      const a = rgba[s + 3];
      xorBuf[d] = rgba[s + 2];     // B
      xorBuf[d + 1] = rgba[s + 1]; // G
      xorBuf[d + 2] = rgba[s];     // R
      xorBuf[d + 3] = a;           // A
      if (a === 0) {
        maskBuf[maskRow + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
  }

  return Buffer.concat([header, xorBuf, maskBuf]);
}

function buildStandardIcoFromPngBuffer(png256Buf, sizes = ICO_SIZES) {
  const { width, height, rgba } = decodeRgbaPng(png256Buf);
  const entries = sizes.map((size) => {
    if (size >= 256 && width === 256 && height === 256) {
      return { size, data: png256Buf };
    }
    const scaled = resizeRgbaArea(rgba, width, height, size, size);
    return { size, data: encodeBmpDibEntry(scaled, size, size) };
  });

  const icoHeader = Buffer.alloc(6);
  icoHeader.writeUInt16LE(0, 0);
  icoHeader.writeUInt16LE(1, 2);
  icoHeader.writeUInt16LE(entries.length, 4);

  const dir = Buffer.alloc(entries.length * 16);
  let offset = icoHeader.length + dir.length;
  entries.forEach(({ size, data }, idx) => {
    const base = idx * 16;
    dir[base] = size >= 256 ? 0 : size;
    dir[base + 1] = size >= 256 ? 0 : size;
    dir[base + 2] = 0;
    dir[base + 3] = 0;
    dir.writeUInt16LE(1, base + 4);
    dir.writeUInt16LE(32, base + 6);
    dir.writeUInt32LE(data.length, base + 8);
    dir.writeUInt32LE(offset, base + 12);
    offset += data.length;
  });

  return Buffer.concat([icoHeader, dir, ...entries.map((e) => e.data)]);
}

if (require.main === module) {
  const root = path.resolve(__dirname, '..');
  const inPng = path.join(root, 'assets', 'icon-v2.png');
  const outIco = path.join(root, 'assets', 'icon-v2.ico');
  const ico = buildStandardIcoFromPngBuffer(fs.readFileSync(inPng));
  fs.writeFileSync(outIco, ico);
  console.log(`Rebuilt standard multi-size ICO (${ICO_SIZES.join('/')}) -> ${outIco} (${ico.length} bytes)`);
}

module.exports = {
  ICO_SIZES,
  decodeRgbaPng,
  resizeRgbaArea,
  encodeBmpDibEntry,
  buildStandardIcoFromPngBuffer,
};
