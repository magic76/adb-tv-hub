import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { upgradeWebSocket, ScrcpyManager } from './scrcpy.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const execFileAsync = promisify(execFile);

const HOST = process.env.REMOTE_HOST || '0.0.0.0';
const PORT = Number(process.env.REMOTE_PORT || 8765);
const ADB_BIN = process.env.ADB_BIN || 'adb';
const DATA_DIR = process.env.ADB_REMOTE_DATA_DIR || __dirname;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DEVICES_FILE = path.join(DATA_DIR, 'devices.json');

const KNOWN_TV_APPS = [
  { pkg: 'com.google.android.youtube', label: 'YouTube', icon: '▶' },
  { pkg: 'com.netflix.mediaclient', label: 'Netflix', icon: '🎬' },
  { pkg: 'com.disney.disneyplus', label: 'Disney+', icon: '✨' },
  { pkg: 'com.spotify.music', label: 'Spotify', icon: '🎵' },
  { pkg: 'com.skysoft.kkbox.android', label: 'KKBOX', icon: '🎧' },
  { pkg: 'tv.twitch.android.app', label: 'Twitch', icon: '👾' },
  { pkg: 'com.bilibili.app.in', label: 'Bilibili', icon: '📺' },
  { pkg: 'tv.danmaku.bili', label: 'Bilibili', icon: '📺' },
  { pkg: 'com.chocotv.app', label: 'LINE TV', icon: '🍿' },
  { pkg: 'tw.com.gamer.android.animad', label: '動畫瘋', icon: '🎞' },
  { pkg: 'com.iqiyi.i18n', label: 'iQIYI', icon: '🎥' },
  { pkg: 'org.videolan.vlc', label: 'VLC', icon: '🔶' },
  { pkg: 'org.xbmc.kodi', label: 'Kodi', icon: '📡' },
  { pkg: 'com.android.chrome', label: 'Chrome', icon: '🌐' },
  { pkg: 'com.sec.android.app.sbrowser', label: 'Samsung 瀏覽器', icon: '🧭' },
  { pkg: 'com.android.settings', label: '系統設定', icon: '⚙' },
];

const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/qr.mjs': ['qr.mjs', 'application/javascript; charset=utf-8'],
  '/manifest.json': ['manifest.json', 'application/manifest+json; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/sw.js': ['sw.js', 'application/javascript; charset=utf-8'],
};

const DEFAULT_STORE = {
  active: 'tv-phone',
  pin: process.env.REMOTE_PIN || '',
  devices: [
    {
      id: 'tv-phone',
      name: 'TV Phone',
      lanIp: process.env.ADB_LAN_IP || '',
      tailscaleIp: '',
      port: 5555,
      model: '',
      usbSerial: '',
    },
  ],
};

function loadStore() {
  try {
    const raw = fs.readFileSync(DEVICES_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed.devices) && parsed.devices.length > 0) {
      if (typeof parsed.pin !== 'string') parsed.pin = process.env.REMOTE_PIN || '';
      return parsed;
    }
  } catch {}
  saveStore(DEFAULT_STORE);
  return structuredClone(DEFAULT_STORE);
}

function saveStore(store) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DEVICES_FILE, JSON.stringify(store, null, 2) + '\n', 'utf8');
}

function getLanIps() {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(nets)) {
    for (const ni of nets[name] || []) {
      if (ni.family === 'IPv4' && !ni.internal) {
        ips.push(ni.address);
      }
    }
  }
  // Prefer private RFC1918 LAN IPs (192.168.x.x, 10.x.x.x, 172.16-31.x.x) first
  return ips.sort((a, b) => {
    const isPriv = (ip) => /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
    return Number(isPriv(b)) - Number(isPriv(a));
  });
}

let store = loadStore();
let activeSerial = '';
let activeRoute = '';
let lastScreenBuf = null;
let screenInFlight = null;
const scrcpy = new ScrcpyManager();

function getActiveDevice() {
  return store.devices.find((d) => d.id === store.active) || store.devices[0] || null;
}

function initSerialFromActive() {
  const dev = getActiveDevice();
  if (!dev) {
    activeSerial = process.env.ADB_SERIAL || '';
    activeRoute = 'lan';
    return;
  }
  const port = dev.port || 5555;
  if (dev.usbSerial && !dev.lanIp && !dev.tailscaleIp) {
    activeSerial = dev.usbSerial;
    activeRoute = 'usb';
  } else if (dev.lanIp) {
    activeSerial = `${dev.lanIp}:${port}`;
    activeRoute = 'lan';
  } else if (dev.tailscaleIp) {
    activeSerial = `${dev.tailscaleIp}:${port}`;
    activeRoute = 'tailscale';
  } else if (dev.usbSerial) {
    activeSerial = dev.usbSerial;
    activeRoute = 'usb';
  } else {
    activeSerial = process.env.ADB_SERIAL || '';
    activeRoute = '';
  }
}

initSerialFromActive();

function adbRaw(args, opts = {}) {
  return execFileAsync(ADB_BIN, args, {
    timeout: opts.timeout ?? 10000,
    maxBuffer: opts.maxBuffer ?? 20 * 1024 * 1024,
    encoding: opts.encoding ?? 'utf8',
  });
}

function adbExec(args, opts = {}) {
  const serial = opts.serial || activeSerial;
  if (!serial) return Promise.reject(new Error('No target device configured'));
  return adbRaw(['-s', serial, ...args], opts);
}

function isValidHost(v) {
  return typeof v === 'string' && /^[0-9a-zA-Z.-]{1,64}$/.test(v.trim());
}

function isValidSerial(v) {
  return typeof v === 'string' && /^[0-9a-zA-Z.:_-]{1,80}$/.test(v.trim());
}

function toPort(v, fallback = 5555) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback;
}

function slugifyId(name) {
  const base = String(name || 'phone')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'phone';
  let id = base;
  let i = 2;
  while (store.devices.some((d) => d.id === id)) {
    id = `${base}-${i++}`;
  }
  return id;
}

function isAuthorized(req, url) {
  const pin = (store.pin || '').trim();
  if (!pin) return true;
  const hdrPin = String(req.headers['x-remote-pin'] || '').trim();
  const qPin = String(url.searchParams.get('pin') || '').trim();
  return hdrPin === pin || qPin === pin;
}

async function listAdbDevices() {
  const { stdout } = await adbRaw(['devices', '-l'], { timeout: 5000 });
  return stdout
    .split('\n')
    .slice(1)
    .map((l) => l.trim())
    .filter((l) => l && /\sdevice(\s|$)/.test(l))
    .map((l) => {
      const parts = l.split(/\s+/);
      const serial = parts[0];
      const modelMatch = l.match(/model:(\S+)/);
      const isTcp = serial.includes(':');
      const isLoopback = serial.startsWith('127.0.0.1:');
      const saved = store.devices.some(
        (d) =>
          d.usbSerial === serial ||
          `${d.lanIp}:${d.port || 5555}` === serial ||
          `${d.tailscaleIp}:${d.port || 5555}` === serial
      );
      return {
        serial,
        model: modelMatch ? modelMatch[1] : '',
        transport: isTcp ? (isLoopback ? 'local' : 'wifi') : 'usb',
        saved,
      };
    });
}

async function tryConnectSerial(serial, timeoutMs) {
  try {
    const { stdout } = await adbRaw(['connect', serial], { timeout: timeoutMs });
    const out = stdout.trim();
    const ok = /connected to|already connected/i.test(out);
    return { ok, output: out };
  } catch (err) {
    return { ok: false, output: err.message };
  }
}

async function smartConnect(dev) {
  if (!dev) return { ok: false, error: 'No device configured' };
  const port = dev.port || 5555;
  const attempts = [];

  // Check if USB serial is directly attached right now
  if (dev.usbSerial) {
    try {
      const live = await listAdbDevices();
      if (live.some((x) => x.serial === dev.usbSerial)) {
        activeSerial = dev.usbSerial;
        activeRoute = 'usb';
        return { ok: true, route: 'usb', serial: dev.usbSerial, attempts };
      }
    } catch {}
  }

  if (dev.lanIp) {
    const serial = `${dev.lanIp}:${port}`;
    const res = await tryConnectSerial(serial, 4500);
    attempts.push({ route: 'lan', serial, ...res });
    if (res.ok) {
      activeSerial = serial;
      activeRoute = 'lan';
      return { ok: true, route: 'lan', serial, attempts };
    }
  }

  if (dev.tailscaleIp) {
    const serial = `${dev.tailscaleIp}:${port}`;
    const res = await tryConnectSerial(serial, 4500);
    attempts.push({ route: 'tailscale', serial, ...res });
    if (res.ok) {
      activeSerial = serial;
      activeRoute = 'tailscale';
      return { ok: true, route: 'tailscale', serial, attempts };
    }
  }

  initSerialFromActive();
  return { ok: false, route: activeRoute, serial: activeSerial, attempts };
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Remote-Pin, X-File-Name, X-Mode',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 64 * 1024) {
        reject(new Error('Body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function writeReqToTempFile(req, ext = '.bin', maxBytes = 250 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const tmpPath = path.join(os.tmpdir(), `adb-tv-upload-${Date.now()}-${Math.random().toString(16).slice(2)}${ext}`);
    const ws = fs.createWriteStream(tmpPath);
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        ws.destroy();
        fs.unlink(tmpPath, () => {});
        reject(new Error('檔案超過 250MB 上限'));
        req.destroy();
      }
    });
    req.pipe(ws);
    ws.on('finish', () => resolve({ tmpPath, size }));
    ws.on('error', (err) => {
      fs.unlink(tmpPath, () => {});
      reject(err);
    });
    req.on('error', (err) => {
      ws.destroy();
      fs.unlink(tmpPath, () => {});
      reject(err);
    });
  });
}

async function captureScreen() {
  if (screenInFlight) return screenInFlight;
  screenInFlight = (async () => {
    try {
      const { stdout } = await adbExec(['exec-out', 'screencap', '-p'], {
        encoding: 'buffer',
        timeout: 8000,
      });
      if (stdout && stdout.length > 100 && stdout[0] === 0x89 && stdout[1] === 0x50) {
        lastScreenBuf = stdout;
        return stdout;
      }
      throw new Error('Invalid PNG from screencap');
    } finally {
      screenInFlight = null;
    }
  })();
  return screenInFlight;
}

async function getDisplays() {
  try {
    const { stdout } = await adbExec([
      'shell',
      'dumpsys display | grep -E "DisplayDeviceInfo\\{|mDisplayId=[0-9]+" | head -n 40',
    ], { timeout: 5000 });

    const displays = [];
    const seen = new Set();
    let lastId = 0;
    for (const line of stdout.split('\n')) {
      const idM = line.match(/mDisplayId=(\d+)/);
      if (idM) {
        lastId = Number(idM[1]);
      }
      const infoM = line.match(/DisplayDeviceInfo\{"([^"]+)"[^,]*,\s*(\d+)\s*x\s*(\d+)/);
      if (infoM) {
        const id = seen.has(lastId) ? displays.length : lastId;
        if (!seen.has(id)) {
          seen.add(id);
          displays.push({
            id,
            name: infoM[1],
            width: Number(infoM[2]),
            height: Number(infoM[3]),
          });
        }
      }
    }
    if (displays.length === 0) {
      displays.push({ id: 0, name: '內建畫面', width: 0, height: 0 });
    }
    return displays;
  } catch {
    return [{ id: 0, name: '內建畫面', width: 0, height: 0 }];
  }
}

async function getStatus() {
  const dev = getActiveDevice();
  let info = {
    connected: false,
    activeId: dev ? dev.id : null,
    activeName: dev ? dev.name : '',
    serial: activeSerial,
    route: activeRoute,
    pinEnabled: Boolean(store.pin),
    devices: store.devices,
  };
  if (!activeSerial) return info;
  try {
    const { stdout } = await adbExec([
      'shell',
      'echo "model=$(getprop ro.product.model)"; dumpsys battery | grep -E "level:|AC powered:|USB powered:|temperature:"; dumpsys power | grep -E "mWakefulness=|Display Power: state=" | head -n 2',
    ], { timeout: 7000 });
    const getVal = (re) => {
      const m = stdout.match(re);
      return m ? m[1].trim() : null;
    };
    const tempRaw = Number(getVal(/temperature:\s*(\d+)/));
    const model = getVal(/model=(.+)/) || (dev && dev.model) || '';
    if (dev && model && dev.model !== model) {
      dev.model = model;
      saveStore(store);
    }
    info = {
      ...info,
      connected: true,
      model,
      battery: Number(getVal(/level:\s*(\d+)/)),
      charging: /AC powered:\s*true|USB powered:\s*true/.test(stdout),
      tempC: Number.isFinite(tempRaw) && tempRaw > 0 ? (tempRaw / 10).toFixed(1) : null,
      awake: /mWakefulness=Awake|state=ON/.test(stdout),
    };
  } catch (err) {
    info.error = err.message;
  }
  return info;
}

async function getInstalledTvApps() {
  const { stdout } = await adbExec(['shell', 'pm list packages'], { timeout: 6000 });
  const installed = new Set(
    stdout.split('\n').map((l) => l.replace(/^package:/, '').trim()).filter(Boolean)
  );
  const featured = KNOWN_TV_APPS.filter((a) => installed.has(a.pkg));
  const { stdout: thirdOut } = await adbExec(['shell', 'pm list packages -3'], { timeout: 6000 });
  const thirdParty = thirdOut
    .split('\n')
    .map((l) => l.replace(/^package:/, '').trim())
    .filter(Boolean)
    .sort();
  return { featured, thirdParty };
}

function escapeAdbInputText(str) {
  return str
    .replace(/\\/g, '\\\\')
    .replace(/ /g, '%s')
    .replace(/([&|;<>()$`"'*?[\]#~=%])/g, '\\$1');
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const p = url.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Remote-Pin, X-File-Name, X-Mode',
    });
    return res.end();
  }

  try {
    // Serve static files from public/
    if (req.method === 'GET' && STATIC_FILES[p]) {
      const [fileName, contentType] = STATIC_FILES[p];
      const filePath = path.join(PUBLIC_DIR, fileName);
      const data = fs.readFileSync(filePath);
      res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
      return res.end(data);
    }

    if (p.startsWith('/api/') && !isAuthorized(req, url)) {
      return sendJson(res, 401, { ok: false, error: 'PIN required' });
    }

    if (req.method === 'GET' && p === '/api/status') {
      return sendJson(res, 200, await getStatus());
    }

    if (req.method === 'GET' && p === '/api/displays') {
      return sendJson(res, 200, { ok: true, displays: await getDisplays() });
    }

    if (req.method === 'GET' && p === '/api/share-info') {
      const urls = getLanIps().map((ip) => `http://${ip}:${PORT}`);
      return sendJson(res, 200, { ok: true, host: HOST, port: PORT, urls, pinEnabled: Boolean(store.pin) });
    }

    if (req.method === 'POST' && p === '/api/pin') {
      const { pin } = await readJsonBody(req);
      const clean = String(pin || '').trim();
      if (clean && !/^[0-9a-zA-Z]{4,16}$/.test(clean)) {
        return sendJson(res, 400, { ok: false, error: 'PIN 需為 4~16 位英數字' });
      }
      store.pin = clean;
      saveStore(store);
      return sendJson(res, 200, { ok: true, pinEnabled: Boolean(clean) });
    }

    if (req.method === 'GET' && p === '/api/apps') {
      return sendJson(res, 200, await getInstalledTvApps());
    }

    if (req.method === 'POST' && p === '/api/launch-app') {
      const { pkg } = await readJsonBody(req);
      if (typeof pkg !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(pkg)) {
        return sendJson(res, 400, { ok: false, error: 'Invalid package name' });
      }
      await adbExec(['shell', 'monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1'], { timeout: 6000 });
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/open-url') {
      const { url: targetUrl } = await readJsonBody(req);
      if (typeof targetUrl !== 'string' || !/^https?:\/\/\S+$/i.test(targetUrl.trim())) {
        return sendJson(res, 400, { ok: false, error: '請輸入 http:// 或 https:// 開頭的網址' });
      }
      await adbExec(['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', targetUrl.trim()], { timeout: 6000 });
      return sendJson(res, 200, { ok: true });
    }

    // Download full-res screenshot
    if (req.method === 'GET' && p === '/api/screenshot') {
      const buf = await captureScreen();
      const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Disposition': `attachment; filename="adb-tv-${ts}.png"`,
        'Cache-Control': 'no-store',
      });
      return res.end(buf);
    }

    // Upload APK (install) or File (push to /sdcard/Download/)
    if (req.method === 'POST' && p === '/api/upload') {
      const rawName = decodeURIComponent(String(req.headers['x-file-name'] || 'upload.bin'));
      const safeName = path.basename(rawName).replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff ]/g, '_') || 'upload.bin';
      const mode = String(req.headers['x-mode'] || '').toLowerCase();
      const isApk = mode === 'apk' || safeName.toLowerCase().endsWith('.apk');
      const ext = path.extname(safeName) || (isApk ? '.apk' : '.bin');
      const { tmpPath, size } = await writeReqToTempFile(req, ext);
      try {
        if (size === 0) return sendJson(res, 400, { ok: false, error: '空檔案' });
        if (isApk) {
          const { stdout, stderr } = await adbExec(['install', '-r', tmpPath], { timeout: 120000 });
          const out = `${stdout}\n${stderr}`.trim();
          const ok = /Success/i.test(out);
          return sendJson(res, ok ? 200 : 400, { ok, mode: 'apk', name: safeName, output: out });
        } else {
          const remotePath = `/sdcard/Download/${safeName}`;
          const { stdout, stderr } = await adbExec(['push', tmpPath, remotePath], { timeout: 120000 });
          return sendJson(res, 200, { ok: true, mode: 'file', name: safeName, remotePath, output: `${stdout}\n${stderr}`.trim() });
        }
      } finally {
        fs.unlink(tmpPath, () => {});
      }
    }

    // Scan live ADB devices (USB + Wi-Fi)
    if (req.method === 'GET' && p === '/api/devices/scan') {
      return sendJson(res, 200, { ok: true, found: await listAdbDevices() });
    }

    // Add an already-connected USB/Wi-Fi serial directly
    if (req.method === 'POST' && p === '/api/devices/add-direct') {
      const { serial, name } = await readJsonBody(req);
      if (!isValidSerial(serial)) return sendJson(res, 400, { ok: false, error: 'Invalid serial' });
      let model = '';
      try {
        const { stdout } = await adbExec(['shell', 'getprop', 'ro.product.model'], { serial, timeout: 4000 });
        model = stdout.trim();
      } catch {}
      const isTcp = serial.includes(':');
      const [ip, portStr] = isTcp ? serial.split(':') : ['', '5555'];
      const devName = String(name || model || serial).slice(0, 40);
      const newDev = {
        id: slugifyId(devName),
        name: devName,
        lanIp: isTcp ? ip : '',
        tailscaleIp: '',
        port: toPort(portStr, 5555),
        model,
        usbSerial: isTcp ? '' : serial,
      };
      await scrcpy.stop();
      store.devices.push(newDev);
      store.active = newDev.id;
      saveStore(store);
      activeSerial = serial;
      activeRoute = isTcp ? 'lan' : 'usb';
      lastScreenBuf = null;
      return sendJson(res, 200, { ok: true, device: newDev });
    }

    // Convert a USB-connected phone to Wireless TCP/IP 5555 automatically!
    if (req.method === 'POST' && p === '/api/devices/usb-to-wifi') {
      const { serial, name } = await readJsonBody(req);
      if (!isValidSerial(serial)) return sendJson(res, 400, { ok: false, error: 'Invalid USB serial' });
      const steps = [];
      const { stdout: ipOut } = await adbExec(['shell', 'ip -f inet addr show wlan0'], { serial, timeout: 5000 });
      const ipMatch = ipOut.match(/inet\s+(\d+\.\d+\.\d+\.\d+)/);
      if (!ipMatch) {
        return sendJson(res, 400, { ok: false, error: '找不到手機 Wi-Fi (wlan0) IP，請確認已連上 Wi-Fi', steps: ['❌ 找不到 wlan0 IP'] });
      }
      const lanIp = ipMatch[1];
      steps.push(`📡 偵測到手機 Wi-Fi IP: ${lanIp}`);

      await adbRaw(['-s', serial, 'tcpip', '5555'], { timeout: 8000 });
      steps.push('🔧 已開啟無線偵錯 Port 5555');
      await new Promise((r) => setTimeout(r, 1500));

      const targetSerial = `${lanIp}:5555`;
      const conn = await tryConnectSerial(targetSerial, 6000);
      if (!conn.ok) {
        steps.push(`❌ 連線 ${targetSerial} 失敗: ${conn.output}`);
        return sendJson(res, 400, { ok: false, error: conn.output, steps });
      }
      steps.push(`✅ 已連上無線 ${targetSerial}（現在可以拔掉 USB 線了！）`);

      let model = '';
      try {
        const { stdout } = await adbExec(['shell', 'getprop', 'ro.product.model'], { serial: targetSerial, timeout: 4000 });
        model = stdout.trim();
      } catch {}

      await scrcpy.stop();
      const devName = String(name || model || lanIp).slice(0, 40);
      const newDev = { id: slugifyId(devName), name: devName, lanIp, tailscaleIp: '', port: 5555, model, usbSerial: serial };
      store.devices.push(newDev);
      store.active = newDev.id;
      saveStore(store);
      activeSerial = targetSerial;
      activeRoute = 'lan';
      lastScreenBuf = null;
      steps.push(`💾 已存入裝置清單 (${newDev.id})`);
      return sendJson(res, 200, { ok: true, device: newDev, steps });
    }

    if (req.method === 'GET' && p === '/api/devices') {
      return sendJson(res, 200, { active: store.active, activeSerial, activeRoute, devices: store.devices });
    }

    if (req.method === 'POST' && p === '/api/devices/select') {
      const { id } = await readJsonBody(req);
      const dev = store.devices.find((d) => d.id === id);
      if (!dev) return sendJson(res, 404, { ok: false, error: 'Device not found' });
      await scrcpy.stop();
      store.active = dev.id;
      saveStore(store);
      lastScreenBuf = null;
      const conn = await smartConnect(dev);
      return sendJson(res, 200, { ...conn, active: store.active });
    }

    if (req.method === 'POST' && p === '/api/devices/update') {
      const { id, name, lanIp, tailscaleIp, port } = await readJsonBody(req);
      const dev = store.devices.find((d) => d.id === id);
      if (!dev) return sendJson(res, 404, { ok: false, error: 'Device not found' });
      if (name) dev.name = String(name).slice(0, 40);
      if (lanIp === '' || isValidHost(lanIp)) dev.lanIp = lanIp.trim();
      if (tailscaleIp === '' || isValidHost(tailscaleIp)) dev.tailscaleIp = tailscaleIp.trim();
      dev.port = toPort(port, dev.port || 5555);
      saveStore(store);
      initSerialFromActive();
      return sendJson(res, 200, { ok: true, device: dev });
    }

    if (req.method === 'POST' && p === '/api/devices/delete') {
      const { id } = await readJsonBody(req);
      if (store.devices.length <= 1) return sendJson(res, 400, { ok: false, error: 'Cannot delete last device' });
      await scrcpy.stop();
      store.devices = store.devices.filter((d) => d.id !== id);
      if (store.active === id) store.active = store.devices[0].id;
      saveStore(store);
      initSerialFromActive();
      return sendJson(res, 200, { ok: true, active: store.active });
    }

    if (req.method === 'POST' && p === '/api/devices/pair') {
      const body = await readJsonBody(req);
      const steps = [];
      const ip = String(body.ip || '').trim();
      const tsIp = String(body.tailscaleIp || '').trim();
      if (!isValidHost(ip)) return sendJson(res, 400, { ok: false, error: '請輸入正確的 IP 位址', steps: ['❌ IP 格式不正確'] });
      if (tsIp && !isValidHost(tsIp)) return sendJson(res, 400, { ok: false, error: 'Tailscale IP 格式不正確', steps: ['❌ Tailscale IP 格式不正確'] });

      const pairPort = body.pairPort ? toPort(body.pairPort, 0) : 0;
      const pairCode = String(body.pairCode || '').trim();
      if (pairPort && pairCode) {
        if (!/^\d{6}$/.test(pairCode)) return sendJson(res, 400, { ok: false, error: '配對碼需為 6 位數字', steps: ['❌ 配對碼需為 6 位數字'] });
        try {
          const { stdout } = await adbRaw(['pair', `${ip}:${pairPort}`, pairCode], { timeout: 10000 });
          steps.push(`✅ 配對成功: ${stdout.trim()}`);
        } catch (err) {
          steps.push(`❌ 配對失敗: ${err.message}`);
          return sendJson(res, 400, { ok: false, error: err.message, steps });
        }
      }

      const connPort = toPort(body.connectPort, 5555);
      let finalPort = connPort;
      let targetSerial = `${ip}:${connPort}`;
      const c1 = await tryConnectSerial(targetSerial, 6000);
      if (!c1.ok) {
        steps.push(`❌ 連線 ${targetSerial} 失敗: ${c1.output}`);
        return sendJson(res, 400, { ok: false, error: c1.output, steps });
      }
      steps.push(`✅ 已連線 ${targetSerial}`);

      if (body.pin5555 && connPort !== 5555) {
        try {
          await adbRaw(['-s', targetSerial, 'tcpip', '5555'], { timeout: 8000 });
          await adbRaw(['disconnect', targetSerial], { timeout: 4000 }).catch(() => {});
          await new Promise((r) => setTimeout(r, 1500));
          const c2 = await tryConnectSerial(`${ip}:5555`, 6000);
          if (c2.ok) { finalPort = 5555; targetSerial = `${ip}:5555`; steps.push(`✅ 已固定為 ${targetSerial}`); }
          else steps.push(`⚠️ 切 5555 未立即連上，保留原埠 ${connPort}`);
        } catch (err) { steps.push(`⚠️ 固定 5555 失敗: ${err.message}`); }
      }

      let model = '';
      try {
        const { stdout } = await adbExec(['shell', 'getprop', 'ro.product.model'], { serial: targetSerial, timeout: 4000 });
        model = stdout.trim();
        if (model) steps.push(`📱 機型: ${model}`);
      } catch {}

      if (body.protectBattery) {
        try {
          await adbExec(['shell', 'settings', 'put', 'global', 'protect_battery', '1'], { serial: targetSerial, timeout: 4000 });
          steps.push('🔋 已開啟三星保護電池上限 (85%)');
        } catch (err) { steps.push(`⚠️ 保護電池設定失敗: ${err.message}`); }
      }

      await scrcpy.stop();
      const devName = String(body.name || model || ip).slice(0, 40);
      const newDev = { id: slugifyId(devName), name: devName, lanIp: ip, tailscaleIp: tsIp, port: finalPort, model, usbSerial: '' };
      store.devices.push(newDev);
      store.active = newDev.id;
      saveStore(store);
      activeSerial = targetSerial;
      activeRoute = 'lan';
      lastScreenBuf = null;
      steps.push(`💾 已存入裝置清單 (${newDev.id})`);
      return sendJson(res, 200, { ok: true, device: newDev, steps });
    }

    if (req.method === 'GET' && p === '/api/screen') {
      try {
        const buf = await captureScreen();
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
        return res.end(buf);
      } catch (err) {
        if (lastScreenBuf) {
          res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
          return res.end(lastScreenBuf);
        }
        return sendJson(res, 502, { ok: false, error: err.message });
      }
    }

    if (req.method === 'POST' && p === '/api/tap') {
      const { x, y } = await readJsonBody(req);
      const ix = Math.round(Number(x)), iy = Math.round(Number(y));
      if (!Number.isFinite(ix) || !Number.isFinite(iy)) return sendJson(res, 400, { ok: false, error: 'Invalid coordinates' });
      await adbExec(['shell', 'input', 'tap', String(ix), String(iy)]);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/swipe') {
      const { x1, y1, x2, y2, duration } = await readJsonBody(req);
      const vals = [x1, y1, x2, y2].map((v) => Math.round(Number(v)));
      const dur = Math.max(50, Math.min(2000, Math.round(Number(duration) || 250)));
      if (vals.some((v) => !Number.isFinite(v))) return sendJson(res, 400, { ok: false, error: 'Invalid coordinates' });
      await adbExec(['shell', 'input', 'swipe', ...vals.map(String), String(dur)]);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/key') {
      const { keycode } = await readJsonBody(req);
      const kc = Math.round(Number(keycode));
      if (!Number.isFinite(kc) || kc < 0 || kc > 400) return sendJson(res, 400, { ok: false, error: 'Invalid keycode' });
      await adbExec(['shell', 'input', 'keyevent', String(kc)]);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/text') {
      const { text } = await readJsonBody(req);
      if (typeof text !== 'string' || !text.length) return sendJson(res, 400, { ok: false, error: 'Empty text' });
      await adbExec(['shell', 'input', 'text', escapeAdbInputText(text)]);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/action') {
      const { action } = await readJsonBody(req);
      if (action === 'notifications') {
        await adbExec(['shell', 'cmd', 'statusbar', 'expand-notifications']);
      } else if (action === 'unlock') {
        await adbExec(['shell', 'input', 'keyevent', '224']);
        await new Promise((r) => setTimeout(r, 700));
        await adbExec(['shell', 'wm', 'dismiss-keyguard']).catch(() => {});
        await adbExec(['shell', 'input', 'swipe', '540', '1950', '540', '700', '350']);
      } else {
        return sendJson(res, 400, { ok: false, error: 'Unknown action' });
      }
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/reconnect') {
      await scrcpy.stop();
      const dev = getActiveDevice();
      const conn = await smartConnect(dev);
      return sendJson(res, 200, conn);
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err.message });
  }
});

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (url.pathname !== '/ws/stream' || !isAuthorized(req, url)) {
    socket.destroy();
    return;
  }
  const ws = upgradeWebSocket(req, socket);
  if (!ws) return;
  const q = url.searchParams.get('q') || 'std';
  const d = Number(url.searchParams.get('d') || 0);
  scrcpy.attachClient(ws, activeSerial, q, d);
});

process.on('SIGTERM', async () => { await scrcpy.stop(); process.exit(0); });
process.on('SIGINT', async () => { await scrcpy.stop(); process.exit(0); });

server.listen(PORT, HOST, () => {
  const lan = getLanIps().map((ip) => `http://${ip}:${PORT}`).join(', ');
  console.log(`ADB TV Hub v1.2 listening on http://127.0.0.1:${PORT}${lan ? ' | LAN: ' + lan : ''} (active: ${store.active} -> ${activeSerial})`);
});
