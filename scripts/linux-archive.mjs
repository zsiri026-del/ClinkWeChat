import zlib from 'node:zlib';

const AR_MAGIC = Buffer.from('!<arch>\n', 'ascii');
const BLOCK_SIZE = 512;

function assertSafeTarPath(rawName) {
  const name = String(rawName || '').replace(/\\/g, '/');
  if (!name || name.includes('\0')) throw new Error(`Invalid tar path: ${name}`);
  const parts = name.split('/');
  if (parts.some((p) => p === '..')) throw new Error(`Tar path traversal not allowed: ${name}`);
  return name;
}

function writeOctal(buf, offset, length, value) {
  const maxVal = 8 ** (length - 1) - 1;
  if (!Number.isFinite(value) || value < 0 || value > maxVal) {
    throw new Error(`Tar numeric field overflow: ${value} (len=${length})`);
  }
  const str = Math.floor(value).toString(8).padStart(length - 1, '0');
  buf.write(str, offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function splitUstarName(name) {
  const nameBytes = Buffer.from(name, 'utf8');
  if (nameBytes.length <= 100) return { prefix: '', base: name, needsPax: false };
  // Try splitting on a '/' boundary so prefix <= 155 bytes and base <= 100 bytes
  let idx = name.indexOf('/');
  while (idx !== -1) {
    const prefix = name.slice(0, idx);
    const base = name.slice(idx + 1);
    if (
      prefix.length > 0 &&
      base.length > 0 &&
      Buffer.byteLength(prefix, 'utf8') <= 155 &&
      Buffer.byteLength(base, 'utf8') <= 100
    ) {
      return { prefix, base, needsPax: false };
    }
    idx = name.indexOf('/', idx + 1);
  }
  return {
    prefix: '',
    base: name.replace(/[^\x20-\x7e]/g, '_').slice(0, 100),
    needsPax: true,
  };
}

function makePaxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  const bodyLen = Buffer.byteLength(body, 'utf8');
  let totalLen = bodyLen + String(bodyLen).length;
  while (String(totalLen).length + bodyLen !== totalLen) {
    totalLen = String(totalLen).length + bodyLen;
  }
  return Buffer.from(`${totalLen}${body}`, 'utf8');
}

function createUstarHeader({ name, prefix = '', typeflag, mode, size, mtime, linkname = '' }) {
  const header = Buffer.alloc(BLOCK_SIZE, 0);
  header.write(name, 0, 100, 'utf8');
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0); // uid = 0 (root)
  writeOctal(header, 116, 8, 0); // gid = 0 (root)
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, mtime);
  header.fill(0x20, 148, 156); // checksum placeholder
  header.write(typeflag, 156, 1, 'ascii');
  if (linkname) header.write(linkname, 157, 100, 'utf8');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  header.write('root', 265, 32, 'ascii');
  header.write('root', 297, 32, 'ascii');
  writeOctal(header, 329, 8, 0); // devmajor
  writeOctal(header, 337, 8, 0); // devminor
  if (prefix) header.write(prefix, 345, 155, 'utf8');

  let sum = 0;
  for (let i = 0; i < BLOCK_SIZE; i++) sum += header[i];
  const chk = sum.toString(8).padStart(6, '0');
  header.write(chk, 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function padBlock(buf) {
  const rem = buf.length % BLOCK_SIZE;
  if (rem === 0) return buf;
  return Buffer.concat([buf, Buffer.alloc(BLOCK_SIZE - rem, 0)]);
}

/**
 * Build a POSIX ustar (with PAX fallback for long/UTF-8 names) tar buffer.
 * @param {Array<{name:string,type?:'file'|'dir'|'symlink',mode?:number,data?:Buffer|string,linkname?:string,mtime?:number}>} entries
 */
export function buildTarBuffer(entries, defaultMtimeOrOpts = Math.floor(Date.now() / 1000)) {
  const opts =
    typeof defaultMtimeOrOpts === 'object' && defaultMtimeOrOpts !== null
      ? defaultMtimeOrOpts
      : { mtime: defaultMtimeOrOpts };
  const defaultMtime = Number.isInteger(opts.mtime) ? opts.mtime : Math.floor(Date.now() / 1000);
  const allowPax = opts.allowPax !== false;
  const chunks = [];
  for (const raw of entries) {
    const type = raw.type || 'file';
    let fullName = assertSafeTarPath(raw.name);
    if (type === 'dir' && !fullName.endsWith('/')) fullName += '/';

    const mtime = Number.isInteger(raw.mtime) ? raw.mtime : defaultMtime;
    const mode =
      raw.mode !== undefined
        ? raw.mode
        : type === 'dir'
          ? 0o755
          : type === 'symlink'
            ? 0o777
            : 0o644;
    const data =
      type === 'file'
        ? Buffer.isBuffer(raw.data)
          ? raw.data
          : Buffer.from(raw.data || '', 'utf8')
        : Buffer.alloc(0);
    const linkname = type === 'symlink' ? String(raw.linkname || '') : '';
    if (type === 'symlink' && !linkname) throw new Error(`Symlink missing linkname: ${fullName}`);

    const split = splitUstarName(fullName);
    const linkTooLong = Buffer.byteLength(linkname, 'utf8') > 100;
    const hasNonAscii = /[^\x20-\x7e]/.test(fullName) || /[^\x20-\x7e]/.test(linkname);

    if (split.needsPax || linkTooLong || hasNonAscii) {
      if (!allowPax) {
        throw new Error(`Tar entry requires PAX header (disallowed for dpkg ustar): ${fullName}`);
      }
      const paxParts = [];
      if (split.needsPax || hasNonAscii) paxParts.push(makePaxRecord('path', fullName));
      if (linkname && (linkTooLong || hasNonAscii)) paxParts.push(makePaxRecord('linkpath', linkname));
      const paxData = Buffer.concat(paxParts);
      const paxName = `PaxHeader/${split.base.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60)}`;
      chunks.push(
        createUstarHeader({
          name: paxName,
          typeflag: 'x',
          mode: 0o644,
          size: paxData.length,
          mtime,
        }),
      );
      chunks.push(padBlock(paxData));
    }

    const typeflag = type === 'dir' ? '5' : type === 'symlink' ? '2' : '0';
    const headerBase =
      split.needsPax || hasNonAscii ? fullName.replace(/[^\x20-\x7e]/g, '_').slice(0, 100) : split.base;
    const headerPrefix = split.needsPax || hasNonAscii ? '' : split.prefix;
    const headerLink =
      linkTooLong || /[^\x20-\x7e]/.test(linkname)
        ? linkname.replace(/[^\x20-\x7e]/g, '_').slice(0, 100)
        : linkname;
    chunks.push(
      createUstarHeader({
        name: headerBase,
        prefix: headerPrefix,
        typeflag,
        mode,
        size: data.length,
        mtime,
        linkname: headerLink,
      }),
    );
    if (data.length > 0) chunks.push(padBlock(data));
  }

  chunks.push(Buffer.alloc(BLOCK_SIZE * 2, 0));
  return Buffer.concat(chunks);
}

export function buildTarGzBuffer(entries, opts = {}) {
  const mtime = Number.isInteger(opts.mtime) ? opts.mtime : Math.floor(Date.now() / 1000);
  const level = Number.isInteger(opts.level) ? opts.level : 6;
  const allowPax = opts.allowPax !== false;
  const tarBuf = buildTarBuffer(entries, { mtime, allowPax });
  return zlib.gzipSync(tarBuf, { level });
}

function makeArMember(name, data, mtime) {
  if (!/^[A-Za-z0-9._-]{1,16}$/.test(name)) {
    throw new Error(`Invalid Debian ar member name: ${name}`);
  }
  const header = Buffer.alloc(60, 0x20);
  header.write(name.padEnd(16, ' '), 0, 16, 'ascii');
  header.write(String(mtime).slice(0, 12).padEnd(12, ' '), 16, 12, 'ascii');
  header.write('0'.padEnd(6, ' '), 28, 6, 'ascii');
  header.write('0'.padEnd(6, ' '), 34, 6, 'ascii');
  header.write('100644'.padEnd(8, ' '), 40, 8, 'ascii');
  header.write(String(data.length).padEnd(10, ' '), 48, 10, 'ascii');
  header.write('`\n', 58, 2, 'ascii');
  if (data.length % 2 === 1) {
    return Buffer.concat([header, data, Buffer.from('\n', 'ascii')]);
  }
  return Buffer.concat([header, data]);
}

/**
 * Assemble a Debian binary package (.deb) archive in standard 2.0 format.
 */
export function buildDebArBuffer({ controlTarGz, dataTarGz, mtime = Math.floor(Date.now() / 1000) }) {
  if (!Buffer.isBuffer(controlTarGz) || controlTarGz.length === 0) {
    throw new Error('control.tar.gz buffer is required');
  }
  if (!Buffer.isBuffer(dataTarGz) || dataTarGz.length === 0) {
    throw new Error('data.tar.gz buffer is required');
  }
  const debianBinary = Buffer.from('2.0\n', 'ascii');
  return Buffer.concat([
    AR_MAGIC,
    makeArMember('debian-binary', debianBinary, mtime),
    makeArMember('control.tar.gz', controlTarGz, mtime),
    makeArMember('data.tar.gz', dataTarGz, mtime),
  ]);
}
