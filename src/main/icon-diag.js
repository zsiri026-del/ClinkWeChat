'use strict';

const { app, screen, shell, nativeImage } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { ROOT, APP_ID, APP_DISPLAY_NAME, assetPath } = require('./config');
const { readPkgVersion } = require('./semver');

const LOG_NAME = 'icon-diag.log';
const MAX_LOG_BYTES = 200 * 1024;
const KEEP_LOG_BYTES = 48 * 1024;
let logRotated = false;
let probeInFlight = null;

function getIconDiagLogPath() {
  try {
    if (app && typeof app.getPath === 'function') {
      return path.join(app.getPath('userData'), LOG_NAME);
    }
  } catch {
    /* fallback below */
  }
  return path.join(os.tmpdir(), LOG_NAME);
}

function rotateLogIfNeeded(logPath) {
  if (logRotated) return;
  logRotated = true;
  try {
    if (!fs.existsSync(logPath)) return;
    const st = fs.statSync(logPath);
    if (st.size <= MAX_LOG_BYTES) return;
    const buf = fs.readFileSync(logPath);
    const tail = buf.subarray(Math.max(0, buf.length - KEEP_LOG_BYTES));
    fs.writeFileSync(logPath, Buffer.concat([Buffer.from('--- truncated older logs ---\n'), tail]));
  } catch {
    /* ignore */
  }
}

function logIconEvent(tag, data) {
  try {
    const logPath = getIconDiagLogPath();
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    rotateLogIfNeeded(logPath);
    const ts = new Date().toISOString();
    let detail = '';
    if (data !== undefined) {
      detail = typeof data === 'string' ? data : JSON.stringify(data);
    }
    fs.appendFileSync(logPath, `[${ts}] [${tag}] ${detail}\n`, 'utf8');
  } catch {
    /* never fail app flow for diagnostics */
  }
}

function inspectIcoFile(filePath) {
  const out = { path: filePath, exists: false };
  if (!filePath || !fs.existsSync(filePath)) return out;
  try {
    const buf = fs.readFileSync(filePath);
    out.exists = true;
    out.size = buf.length;
    out.sha256_8 = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8);
    if (buf.length >= 6) {
      const count = buf.readUInt16LE(4);
      out.frameCount = count;
      out.frames = [];
      const pngSig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
      for (let i = 0; i < Math.min(count, 16); i++) {
        const base = 6 + i * 16;
        if (base + 16 > buf.length) break;
        const w = buf[base] || 256;
        const h = buf[base + 1] || 256;
        const bytes = buf.readUInt32LE(base + 8);
        const off = buf.readUInt32LE(base + 12);
        const isPng = off + 8 <= buf.length && buf.subarray(off, off + 8).equals(pngSig);
        const dibHdr = !isPng && off + 16 <= buf.length ? buf.readUInt32LE(off) : 0;
        out.frames.push(`${w}x${h}:${isPng ? 'PNG' : `BMP(hdr=${dibHdr})`}:${bytes}B`);
      }
    }
    const img = nativeImage.createFromPath(filePath);
    out.nativeImageEmpty = !img || img.isEmpty();
    out.nativeImageSize = img && !img.isEmpty() ? img.getSize() : null;
  } catch (err) {
    out.error = String((err && err.message) || err);
  }
  return out;
}

function inspectPngFile(filePath) {
  const out = { path: filePath, exists: false };
  if (!filePath || !fs.existsSync(filePath)) return out;
  try {
    const buf = fs.readFileSync(filePath);
    out.exists = true;
    out.size = buf.length;
    out.sha256_8 = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8);
    const img = nativeImage.createFromPath(filePath);
    out.nativeImageEmpty = !img || img.isEmpty();
    out.nativeImageSize = img && !img.isEmpty() ? img.getSize() : null;
  } catch (err) {
    out.error = String((err && err.message) || err);
  }
  return out;
}

function inspectShortcuts() {
  if (process.platform !== 'win32') return [];
  const dirs = [];
  try { dirs.push({ kind: 'user-desktop', dir: app.getPath('desktop') }); } catch {}
  dirs.push({ kind: 'public-desktop', dir: path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop') });
  if (process.env.APPDATA) {
    dirs.push({ kind: 'user-start-menu', dir: path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs') });
    dirs.push({ kind: 'taskbar-pinned', dir: path.join(process.env.APPDATA, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar') });
  }
  dirs.push({ kind: 'common-start-menu', dir: path.join(process.env.ProgramData || 'C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs') });

  const found = [];
  const nameRe = /客服|技术|chat|clink|kefu/i;
  for (const { kind, dir } of dirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.lnk')) continue;
        if (!nameRe.test(entry.name)) continue;
        const full = path.join(dir, entry.name);
        try {
          const info = shell.readShortcutLink(full);
          found.push({ kind, file: full, ...info });
        } catch (err) {
          found.push({ kind, file: full, readError: String((err && err.message) || err) });
        }
      }
    } catch (err) {
      found.push({ kind, dir, listError: String((err && err.message) || err) });
    }
  }
  return found;
}

function getHwndString(win) {
  try {
    if (!win || win.isDestroyed()) return '0';
    const buf = win.getNativeWindowHandle();
    if (!Buffer.isBuffer(buf)) return '0';
    return buf.length === 8 ? buf.readBigUInt64LE(0).toString() : buf.readUInt32LE(0).toString();
  } catch {
    return '0';
  }
}

function escapePsSingle(str) {
  return String(str || '').replace(/'/g, "''");
}

function runWin32IconProbe(hwndStr, icoPath, exePath) {
  if (process.platform !== 'win32') return Promise.resolve('non-win32');
  const safeIco = escapePsSingle(icoPath);
  const safeExe = escapePsSingle(exePath);

  const ps = `
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Drawing @"
using System;
using System.Drawing;
using System.Runtime.InteropServices;

public class ClinkWin32Diag {
  [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out IntPtr lpdwResult);
  [DllImport("user32.dll", EntryPoint="GetClassLongPtrW")] public static extern IntPtr GetClassLongPtr(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern int GetWindowLongW(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetIconInfo(IntPtr hIcon, out ICONINFO piconinfo);
  [DllImport("gdi32.dll")] public static extern int GetObject(IntPtr hObject, int nCount, out BITMAP lpObject);
  [DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr hObject);
  [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern IntPtr LoadImageW(IntPtr hInst, string lpszName, uint uType, int cx, int cy, uint fuLoad);
  [DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr hIcon);
  [DllImport("shell32.dll", CharSet=CharSet.Unicode)] public static extern uint ExtractIconExW(string lpszFile, int nIconIndex, IntPtr[] phiconLarge, IntPtr[] phiconSmall, uint nIcons);

  [StructLayout(LayoutKind.Sequential)] public struct ICONINFO { public bool fIcon; public int xHotspot; public int yHotspot; public IntPtr hbmMask; public IntPtr hbmColor; }
  [StructLayout(LayoutKind.Sequential)] public struct BITMAP { public int bmType; public int bmWidth; public int bmHeight; public int bmWidthBytes; public ushort bmPlanes; public ushort bmBitsPixel; public IntPtr bmBits; }

  [StructLayout(LayoutKind.Sequential, Pack=4)]
  public struct PROPERTYKEY { public Guid fmtid; public uint pid; }

  [StructLayout(LayoutKind.Explicit)]
  public struct PROPVARIANT {
    [FieldOffset(0)] public ushort vt;
    [FieldOffset(8)] public IntPtr pwszVal;
  }

  [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IPropertyStore {
    int GetCount(out uint cProps);
    int GetAt(uint iProp, out PROPERTYKEY pkey);
    int GetValue(ref PROPERTYKEY key, out PROPVARIANT pv);
    int SetValue(ref PROPERTYKEY key, ref PROPVARIANT pv);
    int Commit();
  }

  [DllImport("shell32.dll")] public static extern int SHGetPropertyStoreForWindow(IntPtr hwnd, ref Guid iid, out IPropertyStore propertyStore);
  [DllImport("ole32.dll")] public static extern int PropVariantClear(ref PROPVARIANT pvar);

  public static IntPtr GetIcon(IntPtr hWnd, int kind) {
    IntPtr res;
    SendMessageTimeout(hWnd, 0x007F, (IntPtr)kind, IntPtr.Zero, 2, 1200, out res);
    return res;
  }

  public static string DescIcon(IntPtr h) {
    if (h == IntPtr.Zero) return "NULL";
    ICONINFO ii;
    if (!GetIconInfo(h, out ii)) return "h=" + h + " GetIconInfo=FAIL";
    BITMAP bm;
    string info = "h=" + h;
    if (ii.hbmColor != IntPtr.Zero && GetObject(ii.hbmColor, Marshal.SizeOf(typeof(BITMAP)), out bm) > 0) {
      info += " color=" + bm.bmWidth + "x" + bm.bmHeight + "x" + bm.bmBitsPixel;
    } else {
      info += " color=NULL";
    }
    if (ii.hbmMask != IntPtr.Zero && GetObject(ii.hbmMask, Marshal.SizeOf(typeof(BITMAP)), out bm) > 0) {
      info += " mask=" + bm.bmWidth + "x" + bm.bmHeight;
    }
    if (ii.hbmMask != IntPtr.Zero) DeleteObject(ii.hbmMask);
    if (ii.hbmColor != IntPtr.Zero) DeleteObject(ii.hbmColor);
    try {
      using (Bitmap bmp = Bitmap.FromHicon(h)) {
        int opaque = 0;
        int total = bmp.Width * bmp.Height;
        for (int y = 0; y < bmp.Height; y++) {
          for (int x = 0; x < bmp.Width; x++) {
            if (bmp.GetPixel(x, y).A > 10) opaque++;
          }
        }
        Color c = bmp.GetPixel(bmp.Width / 2, bmp.Height / 2);
        info += " bmp=" + bmp.Width + "x" + bmp.Height + " opaque=" + opaque + "/" + total + " centerARGB=" + c.A + "," + c.R + "," + c.G + "," + c.B;
      }
    } catch (Exception ex) {
      info += " bmpErr=" + ex.Message;
    }
    return info;
  }

  public static string ReadWindowProp(IntPtr hWnd, uint pid) {
    try {
      Guid iid = new Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99");
      IPropertyStore store;
      int hr = SHGetPropertyStoreForWindow(hWnd, ref iid, out store);
      if (hr != 0 || store == null) return "HR=" + hr;
      PROPERTYKEY key = new PROPERTYKEY { fmtid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), pid = pid };
      PROPVARIANT pv;
      hr = store.GetValue(ref key, out pv);
      string val = "(empty)";
      if (hr == 0 && pv.vt == 31 && pv.pwszVal != IntPtr.Zero) {
        val = Marshal.PtrToStringUni(pv.pwszVal);
      } else if (hr == 0) {
        val = "(vt=" + pv.vt + ")";
      } else {
        val = "(GetValueHR=" + hr + ")";
      }
      PropVariantClear(ref pv);
      Marshal.ReleaseComObject(store);
      return val;
    } catch (Exception ex) {
      return "ERR:" + ex.Message;
    }
  }
}
"@
$h = [IntPtr]::new(${hwndStr})
Write-Output "HWND=${hwndStr} Visible=$([ClinkWin32Diag]::IsWindowVisible($h))"
Write-Output ("GWL_STYLE=0x{0:X8} GWL_EXSTYLE=0x{1:X8}" -f [ClinkWin32Diag]::GetWindowLongW($h, -16), [ClinkWin32Diag]::GetWindowLongW($h, -20))
Write-Output "WM_GETICON_BIG=$([ClinkWin32Diag]::DescIcon([ClinkWin32Diag]::GetIcon($h, 1)))"
Write-Output "WM_GETICON_SMALL=$([ClinkWin32Diag]::DescIcon([ClinkWin32Diag]::GetIcon($h, 0)))"
Write-Output "WM_GETICON_SMALL2=$([ClinkWin32Diag]::DescIcon([ClinkWin32Diag]::GetIcon($h, 2)))"
Write-Output "GCLP_HICON=$([ClinkWin32Diag]::DescIcon([ClinkWin32Diag]::GetClassLongPtr($h, -14)))"
Write-Output "GCLP_HICONSM=$([ClinkWin32Diag]::DescIcon([ClinkWin32Diag]::GetClassLongPtr($h, -34)))"
Write-Output "PROP_AppUserModelID=$([ClinkWin32Diag]::ReadWindowProp($h, 5))"
Write-Output "PROP_RelaunchCommand=$([ClinkWin32Diag]::ReadWindowProp($h, 2))"
Write-Output "PROP_RelaunchIcon=$([ClinkWin32Diag]::ReadWindowProp($h, 3))"
Write-Output "PROP_RelaunchDisplayName=$([ClinkWin32Diag]::ReadWindowProp($h, 4))"

$ico = '${safeIco}'
if ($ico -and (Test-Path $ico)) {
  foreach ($sz in @(16, 24, 32, 48, 64)) {
    $hi = [ClinkWin32Diag]::LoadImageW([IntPtr]::Zero, $ico, 1, $sz, $sz, 0x10)
    $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    Write-Output "LoadImageW($sz)=$([ClinkWin32Diag]::DescIcon($hi)) err=$err"
    if ($hi -ne [IntPtr]::Zero) { [ClinkWin32Diag]::DestroyIcon($hi) | Out-Null }
  }
} else {
  Write-Output "LoadImageW=MISSING_ICO($ico)"
}

$exe = '${safeExe}'
if ($exe -and (Test-Path $exe)) {
  $lg = New-Object IntPtr[] 1
  $sm = New-Object IntPtr[] 1
  $cnt = [ClinkWin32Diag]::ExtractIconExW($exe, 0, $lg, $sm, 1)
  Write-Output "ExtractIconExW(exe): count=$cnt large=$([ClinkWin32Diag]::DescIcon($lg[0])) small=$([ClinkWin32Diag]::DescIcon($sm[0]))"
  if ($lg[0] -ne [IntPtr]::Zero) { [ClinkWin32Diag]::DestroyIcon($lg[0]) | Out-Null }
  if ($sm[0] -ne [IntPtr]::Zero) { [ClinkWin32Diag]::DestroyIcon($sm[0]) | Out-Null }
}

try {
  Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue | ForEach-Object {
    Write-Output "GPU=$($_.Name) | Driver=$($_.DriverVersion) | Status=$($_.Status)"
  }
} catch {}

try {
  $cacheDir = Join-Path $env:LOCALAPPDATA 'Microsoft\Windows\Explorer'
  if (Test-Path $cacheDir) {
    Get-ChildItem -Path $cacheDir -Filter 'iconcache_*.db' -ErrorAction SilentlyContinue | ForEach-Object {
      Write-Output "IconCache=$($_.Name) size=$($_.Length) mtime=$($_.LastWriteTime.ToString('s'))"
    }
  }
} catch {}
`;

  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', ps],
      { encoding: 'utf8', timeout: 10000, windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          resolve(`PROBE_ERR: ${err.message} | stderr=${String(stderr || '').trim()}`);
          return;
        }
        resolve(String(stdout || '').trim());
      },
    );
  });
}

async function captureIconDiagSnapshot(win, reason, stableIcoPath = '') {
  if (probeInFlight) return probeInFlight;
  probeInFlight = (async () => {
    try {
      const userData = app && typeof app.getPath === 'function' ? app.getPath('userData') : '';
      let activeHot = null;
      try {
        const p = path.join(userData, 'hot-update', 'active.json');
        if (fs.existsSync(p)) activeHot = JSON.parse(fs.readFileSync(p, 'utf8'));
      } catch {}

      let userDataIcons = [];
      try {
        if (userData && fs.existsSync(userData)) {
          userDataIcons = fs
            .readdirSync(userData)
            .filter((n) => /^app-icon.*\.ico$/i.test(n))
            .map((n) => {
              const full = path.join(userData, n);
              const st = fs.statSync(full);
              return `${n}(${st.size}B)`;
            });
        }
      } catch {}

      const displays = (() => {
        try {
          return screen.getAllDisplays().map((d) => ({
            id: d.id,
            scale: d.scaleFactor,
            size: `${d.size.width}x${d.size.height}`,
            workArea: `${d.workAreaSize.width}x${d.workAreaSize.height}`,
          }));
        } catch {
          return [];
        }
      })();

      logIconEvent('snapshot-begin', {
        reason,
        appVersion: app && typeof app.getVersion === 'function' ? app.getVersion() : '',
        pkgVersion: readPkgVersion(ROOT),
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        osRelease: os.release(),
        osVersion: typeof os.version === 'function' ? os.version() : '',
        isPackaged: Boolean(app && app.isPackaged),
        ROOT,
        resourcesPath: process.resourcesPath || '',
        execPath: process.execPath,
        portableExe: process.env.PORTABLE_EXECUTABLE_FILE || '',
        userData,
        APP_ID,
        APP_DISPLAY_NAME,
        activeHot,
        userDataIcons,
        displays,
      });

      logIconEvent('asset-png', inspectPngFile(assetPath('icon-v2.png')));
      logIconEvent('asset-ico', inspectIcoFile(assetPath('icon-v2.ico')));
      if (stableIcoPath) {
        logIconEvent('stable-ico', inspectIcoFile(stableIcoPath));
      }
      logIconEvent('shortcuts', inspectShortcuts());

      const hwndStr = getHwndString(win);
      if (hwndStr !== '0') {
        const probeOut = await runWin32IconProbe(hwndStr, stableIcoPath || assetPath('icon-v2.ico'), process.execPath);
        for (const line of String(probeOut || '').split(/\r?\n/)) {
          if (line.trim()) logIconEvent('win32', line.trim());
        }
      } else {
        logIconEvent('win32', 'skipped: no valid HWND');
      }
      logIconEvent('snapshot-end', { reason, logPath: getIconDiagLogPath() });
      return getIconDiagLogPath();
    } catch (err) {
      logIconEvent('snapshot-err', String((err && err.stack) || err));
      return getIconDiagLogPath();
    } finally {
      probeInFlight = null;
    }
  })();
  return probeInFlight;
}

async function openIconDiagLog(win, stableIcoPath = '') {
  const logPath = await captureIconDiagSnapshot(win, 'manual-open', stableIcoPath);
  try {
    if (logPath && fs.existsSync(logPath)) {
      shell.showItemInFolder(logPath);
      return { ok: true, logPath };
    }
  } catch (err) {
    logIconEvent('open-log-err', String((err && err.message) || err));
  }
  return { ok: false, logPath };
}

module.exports = {
  getIconDiagLogPath,
  logIconEvent,
  inspectIcoFile,
  captureIconDiagSnapshot,
  openIconDiagLog,
};
