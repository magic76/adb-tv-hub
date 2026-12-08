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
  return ips;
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
  if (dev.lanIp) {
    activeSerial = `${dev.lanIp}:${port}`;
    activeRoute = 'lan';
  } else if (dev.tailscaleIp) {
    activeSerial = `${dev.tailscaleIp}:${port}`;
    activeRoute = 'tailscale';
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
  return adbRaw(['-s', serial, ...args], opts);
}

function isValidHost(v) {
  return typeof v === 'string' && /^[0-9a-zA-Z.-]{1,64}$/.test(v.trim());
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
    'Access-Control-Allow-Headers': 'Content-Type, X-Remote-Pin',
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
      try {
        resolve(JSON.parse(data));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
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
    stdout
      .split('\n')
      .map((l) => l.replace(/^package:/, '').trim())
      .filter(Boolean)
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

const HTML_UI = `<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<title>家用電視主機遙控中心 (ADB)</title>
<style>
  :root {
    --bg: #0b0e14;
    --panel: #141923;
    --card: #1d2433;
    --border: #2a3347;
    --text: #eef2f8;
    --muted: #8b96ab;
    --accent: #3b82f6;
    --ok: #22c55e;
    --err: #ef4444;
  }
  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
  html, body {
    margin: 0; padding: 0; height: 100%;
    background: var(--bg); color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    overflow: hidden;
  }
  .app {
    display: flex; flex-direction: column; height: 100dvh; max-width: 560px; margin: 0 auto;
  }
  header {
    display: flex; flex-direction: column; gap: 6px;
    padding: 8px 10px; background: var(--panel); border-bottom: 1px solid var(--border);
    font-size: 12px; flex-shrink: 0;
  }
  .hdr-top, .hdr-sub {
    display: flex; align-items: center; justify-content: space-between; gap: 6px; min-width: 0;
  }
  .status-left { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--muted); flex-shrink: 0; }
  .dot.ok { background: var(--ok); }
  .dot.err { background: var(--err); }
  .meta { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--muted); font-size: 12px; }
  .meta b { color: var(--text); }
  .badge {
    display: inline-block; padding: 1px 5px; border-radius: 4px; font-size: 10px;
    background: #24324a; color: #93c5fd; margin-left: 4px; vertical-align: middle;
  }
  .hdr-btns { display: flex; gap: 5px; flex-shrink: 0; align-items: center; }
  button, select, input {
    background: #222836; color: var(--text); border: 1px solid var(--border);
    border-radius: 9px; padding: 0 10px; font-size: 12px;
    white-space: nowrap; flex-shrink: 0;
  }
  button, select { height: 34px; display: inline-flex; align-items: center; justify-content: center; gap: 4px; }
  button.icon-btn { width: 34px; padding: 0; font-size: 15px; }
  .hdr-sub button, .hdr-sub select { height: 28px; font-size: 11px; padding: 0 8px; border-radius: 7px; }
  .hdr-sub button.icon-btn { width: 28px; padding: 0; font-size: 13px; }
  button { cursor: pointer; }
  button:active { background: #313a4f; transform: scale(0.97); }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 600; }
  button.danger { background: #3f1d24; border-color: #7f1d1d; color: #fca5a5; }
  #devSelect { flex: 1; min-width: 0; font-weight: 600; text-overflow: ellipsis; }

  /* Tabs */
  .tabs {
    display: flex; gap: 6px; padding: 6px 10px; background: var(--panel);
    border-bottom: 1px solid var(--border); flex-shrink: 0;
  }
  .tab {
    flex: 1; height: 32px; border-radius: 8px; font-size: 12px; font-weight: 600;
    background: transparent; border: 1px solid transparent; color: var(--muted);
  }
  .tab.active {
    background: #24324a; border-color: #3b5998; color: #fff;
  }

  /* Panels */
  .pane { flex: 1; min-height: 0; display: none; flex-direction: column; overflow: hidden; }
  .pane.active { display: flex; }

  /* Stream Pane */
  .stage {
    flex: 1; min-height: 0; display: flex; align-items: center; justify-content: center;
    position: relative; background: #07090e; padding: 8px; overflow: hidden;
    touch-action: none; user-select: none;
  }
  .screen-wrap {
    position: relative; width: 100%; height: 100%;
    display: flex; align-items: center; justify-content: center;
  }
  #streamCanvas, #screenImg {
    max-height: 100%; max-width: 100%;
    width: auto; height: auto; display: block;
    border-radius: 14px; border: 1px solid #2b3447;
    box-shadow: 0 8px 28px rgba(0,0,0,0.55);
    background: #111; touch-action: none;
  }
  .app.fs { max-width: none; width: 100vw; height: 100dvh; }
  .app.fs header, .app.fs .tabs, .app.fs .controls { display: none; }
  .app.fs .stage { padding: 0; background: #000; }
  .app.fs #streamCanvas, .app.fs #screenImg {
    max-height: 100dvh; max-width: 100vw; border: none; border-radius: 0; box-shadow: none;
  }
  .fs-bar {
    position: fixed; top: 10px; right: 10px; z-index: 45;
    display: none; align-items: center; gap: 4px; padding: 4px 6px;
    background: rgba(15,17,23,0.62); border: 1px solid rgba(255,255,255,0.18);
    border-radius: 999px; backdrop-filter: blur(6px);
  }
  .app.fs .fs-bar { display: flex; }
  .fs-bar.collapsed .fs-item { display: none; }
  .fs-bar button {
    background: transparent; border: none; color: #fff;
    padding: 4px 7px; height: auto; font-size: 13px; border-radius: 999px;
  }
  .fs-text-bar {
    position: fixed; left: 10px; right: 10px; bottom: calc(12px + env(safe-area-inset-bottom));
    z-index: 46; display: none; gap: 6px; padding: 6px 8px;
    background: rgba(24,28,37,0.92); border: 1px solid var(--border);
    border-radius: 12px; backdrop-filter: blur(8px);
  }
  .app.fs .fs-text-bar.open { display: flex; }
  .fs-text-bar input { flex: 1; min-width: 0; height: 36px; background: #10131b; padding: 0 10px; font-size: 13px; }
  .hidden { display: none !important; }

  .controls {
    background: var(--panel); border-top: 1px solid var(--border);
    padding: 8px 10px calc(8px + env(safe-area-inset-bottom));
    display: flex; flex-direction: column; gap: 6px; flex-shrink: 0;
  }
  .row { display: flex; gap: 6px; align-items: center; }
  .row button { flex: 1; height: 36px; padding: 0 4px; font-size: 12px; }
  .text-row input {
    flex: 1; min-width: 0; height: 36px; background: #10131b; padding: 0 10px; font-size: 13px;
  }
  .text-row button { flex: 0 0 auto; height: 36px; padding: 0 12px; }
  .text-row button.icon-btn { width: 36px; padding: 0; }

  /* Couch TV Remote Pane */
  .remote-scroll {
    flex: 1; overflow-y: auto; padding: 14px 12px calc(16px + env(safe-area-inset-bottom));
    display: flex; flex-direction: column; gap: 14px; align-items: center;
  }
  .url-card {
    width: 100%; background: var(--card); border: 1px solid var(--border);
    border-radius: 14px; padding: 10px; display: flex; flex-direction: column; gap: 8px;
  }
  .card-title { font-size: 12px; color: var(--muted); font-weight: 600; }
  .dpad-wrap {
    width: 230px; height: 230px; position: relative;
    background: var(--card); border: 1px solid var(--border);
    border-radius: 50%; display: flex; align-items: center; justify-content: center;
    box-shadow: 0 10px 30px rgba(0,0,0,0.45); flex-shrink: 0;
  }
  .dpad-btn {
    position: absolute; width: 64px; height: 64px; border-radius: 50%;
    background: transparent; border: none; font-size: 22px; color: var(--text);
  }
  .dpad-btn:active { background: rgba(59,130,246,0.28); }
  .dpad-up { top: 8px; left: 50%; transform: translateX(-50%); }
  .dpad-down { bottom: 8px; left: 50%; transform: translateX(-50%); }
  .dpad-left { left: 8px; top: 50%; transform: translateY(-50%); }
  .dpad-right { right: 8px; top: 50%; transform: translateY(-50%); }
  .dpad-ok {
    width: 82px; height: 82px; border-radius: 50%;
    background: var(--accent); border: 2px solid #60a5fa;
    color: #fff; font-size: 16px; font-weight: 700;
  }
  .remote-grid { width: 100%; display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
  .remote-grid button { height: 46px; font-size: 13px; border-radius: 12px; background: var(--card); }
  .remote-grid-4 { width: 100%; display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; }
  .remote-grid-4 button { height: 44px; font-size: 13px; border-radius: 12px; background: var(--card); }

  /* Apps Launcher Pane */
  .apps-scroll {
    flex: 1; overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 12px;
  }
  .apps-grid {
    display: grid; grid-template-columns: repeat(2, 1fr); gap: 10px;
  }
  .app-tile {
    height: 56px; border-radius: 12px; background: var(--card); border: 1px solid var(--border);
    justify-content: flex-start; padding: 0 14px; font-size: 14px; font-weight: 600; gap: 10px;
  }
  .app-tile span.ico { font-size: 20px; }
  .pkg-list { display: flex; flex-direction: column; gap: 6px; }
  .pkg-item {
    height: 38px; justify-content: space-between; padding: 0 12px;
    background: #141923; font-size: 12px; color: var(--muted);
  }

  .toast {
    position: fixed; top: 84px; left: 50%; transform: translateX(-50%);
    background: rgba(24,28,37,0.95); border: 1px solid var(--border);
    padding: 6px 13px; border-radius: 999px; font-size: 12px;
    opacity: 0; transition: opacity 0.2s; pointer-events: none; z-index: 60;
  }
  .toast.show { opacity: 1; }
  .modal-bg {
    position: fixed; inset: 0; background: rgba(0,0,0,0.75);
    display: none; align-items: center; justify-content: center;
    padding: 16px; z-index: 50;
  }
  .modal-bg.open { display: flex; }
  .modal {
    width: 100%; max-width: 420px; max-height: 90dvh; overflow-y: auto;
    background: var(--panel); border: 1px solid var(--border);
    border-radius: 14px; padding: 14px; display: flex; flex-direction: column; gap: 10px;
  }
  .modal h3 { margin: 0; font-size: 15px; display: flex; justify-content: space-between; align-items: center; }
  .field { display: flex; flex-direction: column; gap: 4px; }
  .field label { font-size: 11px; color: var(--muted); }
  .field input { width: 100%; height: 36px; background: #10131b; padding: 0 10px; font-size: 13px; }
  .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  .chk { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--text); }
  .chk input { width: auto; height: auto; }
  .logbox {
    background: #0b0e14; border: 1px solid var(--border); border-radius: 8px;
    padding: 8px; font-size: 11px; color: #93c5fd; white-space: pre-wrap;
    display: none; max-height: 120px; overflow-y: auto;
  }
  .logbox.show { display: block; }
  .share-url {
    background: #0b0e14; border: 1px solid var(--border); border-radius: 10px;
    padding: 10px; font-family: monospace; font-size: 14px; color: #86efac;
    word-break: break-all; text-align: center;
  }
</style>
</head>
<body>
<div class="app">
  <header>
    <div class="hdr-top">
      <select id="devSelect" title="切換手機"></select>
      <div class="hdr-btns">
        <button id="btnAdd" class="primary" title="新增配對手機">＋新機</button>
        <button id="btnShare" class="icon-btn" title="分享給家人 / PIN 安全">📡</button>
        <button id="btnEdit" class="icon-btn" title="編輯目前手機設定">⚙</button>
        <button id="btnFs" class="icon-btn" title="全螢幕模式">⛶</button>
      </div>
    </div>
    <div class="hdr-sub">
      <div class="status-left">
        <span id="dot" class="dot"></span>
        <div class="meta" id="meta">連線中...</div>
      </div>
      <div class="hdr-btns">
        <span id="fpsLabel" style="font-size:11px;color:#86efac;font-weight:600;"></span>
        <select id="modeSel" title="畫質與模式">
          <option value="hd">1080p</option>
          <option value="std" selected>960p</option>
          <option value="eco">720p</option>
          <option value="png">截圖</option>
        </select>
        <button id="btnReconnect" class="icon-btn" title="重新連線">↻</button>
      </div>
    </div>
  </header>

  <nav class="tabs">
    <button class="tab active" data-tab="stream">📺 串流畫面</button>
    <button class="tab" data-tab="remote">🎮 沙發遙控</button>
    <button class="tab" data-tab="apps">🚀 影音捷徑</button>
  </nav>

  <!-- Tab 1: Live Stream -->
  <section id="pane-stream" class="pane active">
    <div class="stage" id="stage">
      <div id="fsBar" class="fs-bar">
        <button class="fs-item" data-key="4" title="返回">◀</button>
        <button class="fs-item" data-key="3" title="主畫面">●</button>
        <button class="fs-item" data-key="187" title="多工">▢</button>
        <button class="fs-item" id="btnFsScreenOff" title="熄屏/亮屏">🌙</button>
        <button class="fs-item" id="btnFsText" title="快速輸入">⌨</button>
        <button class="fs-item" id="btnExitFs" title="退出全螢幕">✕</button>
        <button id="btnFsToggle" title="收合/展開工具列">☰</button>
      </div>
      <div id="fsTextBar" class="fs-text-bar">
        <input id="fsTxtInput" type="text" placeholder="全螢幕輸入中文/英文..." autocomplete="off" />
        <button id="fsBtnSend" class="primary">送出</button>
        <button id="fsBtnEnter" class="icon-btn">↵</button>
        <button id="fsBtnClose" class="icon-btn">✕</button>
      </div>
      <div class="screen-wrap">
        <canvas id="streamCanvas"></canvas>
        <img id="screenImg" class="hidden" alt="遠端手機畫面" draggable="false" />
      </div>
    </div>
    <div class="controls">
      <div class="row text-row">
        <input id="txtInput" type="text" placeholder="輸入中文/英文並傳送..." autocomplete="off" />
        <button id="btnSend" class="primary">送出</button>
        <button id="btnBs" class="icon-btn" title="退格">⌫</button>
        <button id="btnEnter" class="icon-btn" title="Enter">↵</button>
      </div>
      <div class="row">
        <button data-key="4">◀ 返回</button>
        <button data-key="3">● 主畫面</button>
        <button data-key="187">▢ 多工</button>
        <button id="btnNotif">▾ 通知欄</button>
      </div>
      <div class="row">
        <button data-key="26">⚡ 電源</button>
        <button id="btnScreenOff" title="關閉實體螢幕省電">🌙 熄屏</button>
        <button id="btnUnlock">🔓 解鎖</button>
        <button data-key="25" title="音量-">🔉</button>
        <button data-key="24" title="音量+">🔊</button>
      </div>
    </div>
  </section>

  <!-- Tab 2: Couch TV Remote (No Video Stream Overhead!) -->
  <section id="pane-remote" class="pane">
    <div class="remote-scroll">
      <div class="url-card">
        <div class="card-title">🔗 一鍵投網址 / YouTube 到電視主機</div>
        <div class="row text-row">
          <input id="castUrlInput" type="url" placeholder="貼上 YouTube 或網頁連結..." />
          <button id="btnCastUrl" class="primary">開啟</button>
        </div>
      </div>

      <div class="dpad-wrap">
        <button class="dpad-btn dpad-up" data-key="19" title="上">▲</button>
        <button class="dpad-btn dpad-down" data-key="20" title="下">▼</button>
        <button class="dpad-btn dpad-left" data-key="21" title="左">◀</button>
        <button class="dpad-btn dpad-right" data-key="22" title="右">▶</button>
        <button class="dpad-ok" data-key="23" title="確認">OK</button>
      </div>

      <div class="remote-grid">
        <button data-key="89">⏪ 倒退</button>
        <button data-key="85" class="primary">⏯ 播放/暫停</button>
        <button data-key="90">⏩ 快轉</button>
      </div>

      <div class="remote-grid-4">
        <button data-key="4">◀ 返回</button>
        <button data-key="3">● 首頁</button>
        <button data-key="187">▢ 多工</button>
        <button data-key="26">⚡ 電源</button>
      </div>

      <div class="remote-grid">
        <button data-key="25">🔉 音量-</button>
        <button data-key="164">🔇 靜音</button>
        <button data-key="24">🔊 音量+</button>
      </div>
    </div>
  </section>

  <!-- Tab 3: Media App Launcher Wall -->
  <section id="pane-apps" class="pane">
    <div class="apps-scroll">
      <div class="row">
        <input id="appSearch" style="flex:1;height:36px;background:#10131b;" placeholder="搜尋已安裝 App 套件..." />
        <button id="btnReloadApps">刷新清單</button>
      </div>
      <div class="card-title">常用影音與電視 App</div>
      <div id="featuredApps" class="apps-grid"></div>
      <div class="card-title">其他已安裝第三方 App</div>
      <div id="otherApps" class="pkg-list"></div>
    </div>
  </section>
</div>

<!-- Share / PIN Modal -->
<div id="shareModal" class="modal-bg">
  <div class="modal">
    <h3>📡 家人區網共用 & 安全 PIN <button id="closeShare" style="height:28px;padding:0 8px;">✕</button></h3>
    <div class="field">
      <label>家裡其他手機連同 Wi-Fi，瀏覽器打開以下網址即可遙控：</label>
      <div id="shareUrls" class="share-url">讀取中...</div>
    </div>
    <div class="field">
      <label>設定區網存取 PIN 碼（留空 = 不設密碼，建議 4–6 位數）</label>
      <input id="sharePinInput" inputmode="numeric" placeholder="例如 1234（留空則關閉）" />
    </div>
    <div class="row">
      <button id="btnSavePin" class="primary">儲存 PIN 設定</button>
    </div>
  </div>
</div>

<!-- PIN Gate Modal -->
<div id="pinGate" class="modal-bg">
  <div class="modal">
    <h3>🔒 請輸入區網遙控 PIN 碼</h3>
    <div class="field">
      <input id="pinGateInput" type="password" inputmode="numeric" placeholder="輸入 PIN 碼" />
    </div>
    <div class="row">
      <button id="btnPinUnlock" class="primary">解鎖進入</button>
    </div>
  </div>
</div>

<!-- Add / Pair New Phone Modal -->
<div id="addModal" class="modal-bg">
  <div class="modal">
    <h3>＋ 新增並配對新手機 <button id="closeAdd" style="height:28px;padding:0 8px;">✕</button></h3>
    <div class="field"><label>裝置別名（例如：客廳電視機、備用機2）</label><input id="addName" placeholder="新手機" /></div>
    <div class="field"><label>區網 IP（必填）</label><input id="addIp" placeholder="例如 192.168.0.123" /></div>
    <div class="grid2">
      <div class="field"><label>配對 Port（首次配對填）</label><input id="addPairPort" inputmode="numeric" placeholder="例 45295" /></div>
      <div class="field"><label>6 位數配對碼</label><input id="addPairCode" inputmode="numeric" placeholder="例 902435" /></div>
    </div>
    <div class="grid2">
      <div class="field"><label>無線偵錯連線 Port</label><input id="addConnPort" inputmode="numeric" placeholder="例 39323 或 5555" /></div>
      <div class="field"><label>Tailscale IP（選填）</label><input id="addTsIp" placeholder="例 100.x.y.z" /></div>
    </div>
    <label class="chk"><input id="addPin5555" type="checkbox" checked /> 自動切換並固定成 Port 5555</label>
    <label class="chk"><input id="addProtectBatt" type="checkbox" /> 同時開啟三星保護電池上限（85%）</label>
    <div id="addLog" class="logbox"></div>
    <div class="row"><button id="submitAdd" class="primary">開始一鍵配對並連線</button></div>
  </div>
</div>

<!-- Edit Current Phone Modal -->
<div id="editModal" class="modal-bg">
  <div class="modal">
    <h3>⚙ 編輯裝置設定 <button id="closeEdit" style="height:28px;padding:0 8px;">✕</button></h3>
    <div class="field"><label>裝置別名</label><input id="editName" /></div>
    <div class="field"><label>區網 IP（在家優先連線）</label><input id="editLanIp" /></div>
    <div class="field"><label>Tailscale IP（選填）</label><input id="editTsIp" placeholder="例如 100.x.y.z" /></div>
    <div class="field"><label>ADB Port</label><input id="editPort" inputmode="numeric" /></div>
    <div class="row">
      <button id="submitEdit" class="primary">儲存並重連</button>
      <button id="deleteDev" class="danger">移除此機</button>
    </div>
  </div>
</div>

<div id="toast" class="toast"></div>

<script>
const canvas = document.getElementById('streamCanvas');
const ctx = canvas.getContext('2d');
const img = document.getElementById('screenImg');
const dot = document.getElementById('dot');
const meta = document.getElementById('meta');
const fpsLabel = document.getElementById('fpsLabel');
const devSelect = document.getElementById('devSelect');
const modeSel = document.getElementById('modeSel');
const toastEl = document.getElementById('toast');
const txtInput = document.getElementById('txtInput');

let devicesCache = [];
let activeId = null;
let statusMisses = 0;
let screenOff = false;
let currentTab = 'stream';
let savedPin = localStorage.getItem('remote_pin') || '';
let thirdPartyApps = [];

let ws = null, decoder = null, spsPps = null, gotFirstKey = false;
let frameCounter = 0, fpsFrames = 0, streamW = 0, streamH = 0, wsReconnectTimer = null;
let pngTimer = null, pngFetching = false, lastBlobUrl = null;

function toast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastEl._t);
  toastEl._t = setTimeout(() => toastEl.classList.remove('show'), 1800);
}

function authHeaders(extra = {}) {
  const h = { ...extra };
  if (savedPin) h['X-Remote-Pin'] = savedPin;
  return h;
}

async function apiGet(path) {
  const r = await fetch(path, { headers: authHeaders() });
  if (r.status === 401) {
    document.getElementById('pinGate').classList.add('open');
    throw new Error('PIN required');
  }
  return r.json();
}

async function apiPost(path, body = {}) {
  const r = await fetch(path, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
  });
  if (r.status === 401) {
    document.getElementById('pinGate').classList.add('open');
    throw new Error('PIN required');
  }
  return r.json();
}

// PIN Gate
document.getElementById('btnPinUnlock').addEventListener('click', async () => {
  savedPin = document.getElementById('pinGateInput').value.trim();
  localStorage.setItem('remote_pin', savedPin);
  try {
    await apiGet('/api/status');
    document.getElementById('pinGate').classList.remove('open');
    refreshStatus().then(applyMode);
  } catch {
    toast('PIN 碼不正確');
  }
});

// Tabs switching (automatically pauses H.264 stream when on Couch Remote or Apps tab!)
document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    currentTab = btn.dataset.tab;
    document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.pane').forEach((p) => p.classList.toggle('active', p.id === 'pane-' + currentTab));
    if (currentTab === 'stream') {
      applyMode();
    } else {
      stopStream();
      stopPng();
      if (currentTab === 'apps' && !thirdPartyApps.length) loadApps();
    }
  });
});

function parseAvcCodec(buf) {
  for (let i = 0; i < buf.length - 6; i++) {
    if (buf[i] === 0 && buf[i+1] === 0 && buf[i+2] === 0 && buf[i+3] === 1 && (buf[i+4] & 0x1f) === 7) {
      const hex = (n) => n.toString(16).padStart(2, '0');
      return 'avc1.' + hex(buf[i+5]) + hex(buf[i+6]) + hex(buf[i+7]);
    }
  }
  return 'avc1.42E01F';
}

function setupDecoder(codecStr) {
  if (decoder) { try { decoder.close(); } catch {} }
  gotFirstKey = false;
  decoder = new VideoDecoder({
    output: (frame) => {
      if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
        canvas.width = frame.displayWidth;
        canvas.height = frame.displayHeight;
        streamW = frame.displayWidth;
        streamH = frame.displayHeight;
      }
      ctx.drawImage(frame, 0, 0);
      frame.close();
      fpsFrames++;
    },
    error: () => { gotFirstKey = false; },
  });
  decoder.configure({ codec: codecStr, optimizeForLatency: true });
}

function stopStream() {
  clearTimeout(wsReconnectTimer);
  if (ws) { try { ws.onclose = null; ws.close(); } catch {} ws = null; }
  if (decoder) { try { decoder.close(); } catch {} decoder = null; }
  spsPps = null;
  gotFirstKey = false;
  fpsLabel.textContent = '';
}

function startStream() {
  if (currentTab !== 'stream') return;
  if (typeof VideoDecoder === 'undefined') {
    toast('瀏覽器不支援 WebCodecs，切換截圖模式');
    modeSel.value = 'png';
    applyMode();
    return;
  }
  stopStream();
  const q = modeSel.value || 'std';
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const pinQ = savedPin ? '&pin=' + encodeURIComponent(savedPin) : '';
  ws = new WebSocket(proto + '//' + location.host + '/ws/stream?q=' + encodeURIComponent(q) + pinQ);
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => { fpsLabel.textContent = 'LIVE'; };
  ws.onmessage = (ev) => {
    if (typeof ev.data === 'string') {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'meta') { streamW = msg.width; streamH = msg.height; }
        else if (msg.type === 'error') toast('串流錯誤: ' + msg.message);
      } catch {}
      return;
    }
    const raw = new Uint8Array(ev.data);
    if (raw.length < 2) return;
    const flags = raw[0], payload = raw.subarray(1);
    const isConfig = (flags & 1) !== 0, isKey = (flags & 2) !== 0;
    if (isConfig) {
      spsPps = new Uint8Array(payload);
      setupDecoder(parseAvcCodec(spsPps));
      return;
    }
    if (!decoder || decoder.state !== 'configured') return;
    if (isKey) {
      let data = payload;
      if (spsPps) {
        data = new Uint8Array(spsPps.length + payload.length);
        data.set(spsPps, 0);
        data.set(payload, spsPps.length);
      }
      gotFirstKey = true;
      try { decoder.decode(new EncodedVideoChunk({ type: 'key', timestamp: (frameCounter++) * 33333, data })); } catch {}
    } else if (gotFirstKey) {
      if (decoder.decodeQueueSize > 3) return;
      try { decoder.decode(new EncodedVideoChunk({ type: 'delta', timestamp: (frameCounter++) * 33333, data: payload })); } catch {}
    }
  };
  ws.onclose = () => {
    fpsLabel.textContent = '';
    if (currentTab === 'stream' && modeSel.value !== 'png') {
      wsReconnectTimer = setTimeout(startStream, 1800);
    }
  };
}

setInterval(() => {
  if (currentTab === 'stream' && modeSel.value !== 'png' && ws && ws.readyState === 1) {
    fpsLabel.textContent = fpsFrames > 0 ? fpsFrames + ' FPS' : 'LIVE';
    fpsFrames = 0;
  }
}, 1000);

function stopPng() { clearTimeout(pngTimer); pngTimer = null; }
async function refreshPng() {
  if (pngFetching || currentTab !== 'stream' || modeSel.value !== 'png') return;
  pngFetching = true;
  try {
    const r = await fetch('/api/screen?t=' + Date.now(), { cache: 'no-store', headers: authHeaders() });
    if (r.ok) {
      const blob = await r.blob();
      const url = URL.createObjectURL(blob);
      img.onload = () => { if (lastBlobUrl) URL.revokeObjectURL(lastBlobUrl); lastBlobUrl = url; };
      img.src = url;
    }
  } catch {}
  pngFetching = false;
  if (currentTab === 'stream' && modeSel.value === 'png') pngTimer = setTimeout(refreshPng, 600);
}

function applyMode() {
  if (currentTab !== 'stream') return;
  if (modeSel.value !== 'png') {
    stopPng(); img.classList.add('hidden'); canvas.classList.remove('hidden'); startStream();
  } else {
    stopStream(); canvas.classList.add('hidden'); img.classList.remove('hidden'); refreshPng();
  }
}
modeSel.addEventListener('change', applyMode);

// Touch on Canvas
function mapCanvasCoords(clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  const w = streamW || canvas.width, h = streamH || canvas.height;
  if (!rect.width || !rect.height || !w || !h) return null;
  const rx = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  const ry = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
  return { x: Math.round(rx * w), y: Math.round(ry * h), w, h };
}
let pointerActive = false, lastMoveTs = 0;
function sendWsControl(obj) {
  if (ws && ws.readyState === 1) { ws.send(JSON.stringify(obj)); return true; }
  return false;
}
canvas.addEventListener('pointerdown', (e) => {
  e.preventDefault(); canvas.setPointerCapture(e.pointerId);
  const pt = mapCanvasCoords(e.clientX, e.clientY);
  if (!pt) return;
  pointerActive = true;
  sendWsControl({ t: 'touch', a: 0, ...pt });
});
canvas.addEventListener('pointermove', (e) => {
  if (!pointerActive) return;
  const now = performance.now();
  if (now - lastMoveTs < 14) return;
  lastMoveTs = now;
  const pt = mapCanvasCoords(e.clientX, e.clientY);
  if (pt) sendWsControl({ t: 'touch', a: 2, ...pt });
});
const endCanvasPointer = (e) => {
  if (!pointerActive) return;
  pointerActive = false;
  const pt = mapCanvasCoords(e.clientX, e.clientY);
  if (pt) sendWsControl({ t: 'touch', a: 1, ...pt });
};
canvas.addEventListener('pointerup', endCanvasPointer);
canvas.addEventListener('pointercancel', endCanvasPointer);

// PNG touch fallback
let imgDown = null;
img.addEventListener('pointerdown', (e) => {
  e.preventDefault(); img.setPointerCapture(e.pointerId);
  const rect = img.getBoundingClientRect();
  if (!rect.width || !img.naturalWidth) return;
  imgDown = {
    x: Math.round(((e.clientX - rect.left) / rect.width) * img.naturalWidth),
    y: Math.round(((e.clientY - rect.top) / rect.height) * img.naturalHeight),
    cx: e.clientX, cy: e.clientY,
  };
});
img.addEventListener('pointerup', async (e) => {
  if (!imgDown) return;
  const start = imgDown; imgDown = null;
  const rect = img.getBoundingClientRect();
  const ex = Math.round(((e.clientX - rect.left) / rect.width) * img.naturalWidth);
  const ey = Math.round(((e.clientY - rect.top) / rect.height) * img.naturalHeight);
  if (Math.hypot(e.clientX - start.cx, e.clientY - start.cy) < 12) {
    await apiPost('/api/tap', { x: start.x, y: start.y });
  } else {
    await apiPost('/api/swipe', { x1: start.x, y1: start.y, x2: ex, y2: ey, duration: 250 });
  }
  refreshPng();
});

// Status & devices
function renderDeviceSelect(devices, currentId) {
  devicesCache = devices || [];
  activeId = currentId;
  devSelect.innerHTML = '';
  for (const d of devicesCache) {
    const opt = document.createElement('option');
    opt.value = d.id;
    opt.textContent = d.name + (d.model ? ' (' + d.model + ')' : '');
    if (d.id === currentId) opt.selected = true;
    devSelect.appendChild(opt);
  }
}

async function refreshStatus() {
  try {
    const s = await apiGet('/api/status');
    if (Array.isArray(s.devices)) renderDeviceSelect(s.devices, s.activeId);
    if (s.connected) {
      statusMisses = 0;
      dot.className = 'dot ok';
      const chg = s.charging ? '⚡' : '';
      const temp = s.tempC ? ' ' + s.tempC + '°C' : '';
      const badge = s.route ? '<span class="badge">' + s.route.toUpperCase() + '</span>' : '';
      meta.innerHTML = '<b>' + (s.model || s.serial) + '</b> ' + chg + s.battery + '%' + temp + badge;
    } else {
      statusMisses++;
      if (statusMisses >= 2) { dot.className = 'dot err'; meta.textContent = '離線 (' + (s.serial || '') + ')'; }
    }
  } catch (e) {
    if (e.message === 'PIN required') return;
    statusMisses++;
    if (statusMisses >= 2) { dot.className = 'dot err'; meta.textContent = '伺服器離線'; }
  }
}

devSelect.addEventListener('change', async () => {
  toast('切換裝置中...');
  stopStream();
  thirdPartyApps = [];
  const res = await apiPost('/api/devices/select', { id: devSelect.value });
  toast(res.ok ? '已連線 (' + (res.route || '').toUpperCase() + ')' : '已切換（目前離線）');
  await refreshStatus();
  if (currentTab === 'stream') applyMode();
  if (currentTab === 'apps') loadApps();
});

document.querySelectorAll('button[data-key]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const code = Number(btn.dataset.key);
    if (!sendWsControl({ t: 'key', code })) {
      await apiPost('/api/key', { keycode: code });
    }
  });
});

document.getElementById('btnNotif').addEventListener('click', () => apiPost('/api/action', { action: 'notifications' }));
document.getElementById('btnUnlock').addEventListener('click', async () => {
  await apiPost('/api/action', { action: 'unlock' });
  toast('已喚醒並上滑');
});

document.getElementById('btnSend').addEventListener('click', async () => {
  const text = txtInput.value;
  if (!text) return;
  if (!sendWsControl({ t: 'text', text })) await apiPost('/api/text', { text });
  txtInput.value = '';
});
txtInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') document.getElementById('btnSend').click(); });
document.getElementById('btnBs').addEventListener('click', () => { if (!sendWsControl({ t: 'key', code: 67 })) apiPost('/api/key', { keycode: 67 }); });
document.getElementById('btnEnter').addEventListener('click', () => { if (!sendWsControl({ t: 'key', code: 66 })) apiPost('/api/key', { keycode: 66 }); });

document.getElementById('btnReconnect').addEventListener('click', async () => {
  toast('重連中...');
  stopStream();
  const res = await apiPost('/api/reconnect');
  toast(res.ok ? '已連線 (' + (res.route || '').toUpperCase() + ')' : '連線失敗');
  await refreshStatus();
  if (currentTab === 'stream') applyMode();
});

// Cast URL to TV
document.getElementById('btnCastUrl').addEventListener('click', async () => {
  const url = document.getElementById('castUrlInput').value.trim();
  if (!url) return;
  const res = await apiPost('/api/open-url', { url });
  if (res.ok) {
    toast('已傳送到電視主機開啟！');
    document.getElementById('castUrlInput').value = '';
  } else {
    toast(res.error || '開啟失敗');
  }
});

// Media App Launcher
async function loadApps() {
  const fEl = document.getElementById('featuredApps');
  fEl.innerHTML = '<div style="color:var(--muted);font-size:12px;">讀取中...</div>';
  try {
    const res = await apiGet('/api/apps');
    fEl.innerHTML = '';
    for (const a of res.featured || []) {
      const b = document.createElement('button');
      b.className = 'app-tile';
      b.innerHTML = '<span class="ico">' + a.icon + '</span><span>' + a.label + '</span>';
      b.onclick = async () => {
        await apiPost('/api/launch-app', { pkg: a.pkg });
        toast('已啟動 ' + a.label);
      };
      fEl.appendChild(b);
    }
    thirdPartyApps = res.thirdParty || [];
    renderOtherApps('');
  } catch {
    fEl.innerHTML = '<div style="color:var(--err);font-size:12px;">讀取失敗（裝置可能離線）</div>';
  }
}

function renderOtherApps(filter) {
  const q = filter.toLowerCase();
  const list = document.getElementById('otherApps');
  list.innerHTML = '';
  const matched = thirdPartyApps.filter((p) => !q || p.toLowerCase().includes(q)).slice(0, 40);
  for (const pkg of matched) {
    const b = document.createElement('button');
    b.className = 'pkg-item';
    b.innerHTML = '<span>' + pkg + '</span><span style="color:#60a5fa;">開啟 ▶</span>';
    b.onclick = async () => {
      await apiPost('/api/launch-app', { pkg });
      toast('已啟動 ' + pkg);
    };
    list.appendChild(b);
  }
}
document.getElementById('btnReloadApps').addEventListener('click', loadApps);
document.getElementById('appSearch').addEventListener('input', (e) => renderOtherApps(e.target.value));

// Share & PIN Modal
const shareModal = document.getElementById('shareModal');
document.getElementById('btnShare').addEventListener('click', async () => {
  shareModal.classList.add('open');
  try {
    const info = await apiGet('/api/share-info');
    document.getElementById('shareUrls').textContent = (info.urls || []).join('\\n') || location.origin;
    document.getElementById('sharePinInput').value = info.pinEnabled ? savedPin : '';
  } catch {}
});
document.getElementById('closeShare').addEventListener('click', () => shareModal.classList.remove('open'));
document.getElementById('btnSavePin').addEventListener('click', async () => {
  const pin = document.getElementById('sharePinInput').value.trim();
  const res = await apiPost('/api/pin', { pin });
  if (res.ok) {
    savedPin = pin;
    localStorage.setItem('remote_pin', pin);
    toast(pin ? '已啟用 PIN 碼保護' : '已關閉 PIN 碼保護');
    shareModal.classList.remove('open');
  } else {
    toast(res.error || '設定失敗');
  }
});

// Physical screen power toggle
const btnScreenOff = document.getElementById('btnScreenOff');
const btnFsScreenOff = document.getElementById('btnFsScreenOff');
function togglePhysicalScreen() {
  if (!ws || ws.readyState !== 1) { toast('需在串流模式下才能熄屏操控'); return; }
  screenOff = !screenOff;
  sendWsControl({ t: 'screen_power', on: !screenOff });
  btnScreenOff.textContent = screenOff ? '☀ 亮屏' : '🌙 熄屏';
  btnFsScreenOff.textContent = screenOff ? '☀' : '🌙';
  toast(screenOff ? '已關閉實體螢幕（省電防烙印）' : '已恢復實體螢幕');
}
btnScreenOff.addEventListener('click', togglePhysicalScreen);
btnFsScreenOff.addEventListener('click', togglePhysicalScreen);

// Fullscreen mode
const appEl = document.querySelector('.app');
const fsBar = document.getElementById('fsBar');
const fsTextBar = document.getElementById('fsTextBar');
const fsTxtInput = document.getElementById('fsTxtInput');
function setFs(on) {
  if (on && currentTab !== 'stream') {
    document.querySelector('.tab[data-tab="stream"]').click();
  }
  appEl.classList.toggle('fs', on);
  if (!on) fsTextBar.classList.remove('open');
  if (on) document.documentElement.requestFullscreen?.().catch(() => {});
  else if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
}
document.getElementById('btnFs').addEventListener('click', () => setFs(true));
document.getElementById('btnExitFs').addEventListener('click', () => setFs(false));
document.getElementById('btnFsToggle').addEventListener('click', () => fsBar.classList.toggle('collapsed'));
document.getElementById('btnFsText').addEventListener('click', () => {
  fsTextBar.classList.toggle('open');
  if (fsTextBar.classList.contains('open')) fsTxtInput.focus();
});
document.getElementById('fsBtnClose').addEventListener('click', () => fsTextBar.classList.remove('open'));
document.getElementById('fsBtnSend').addEventListener('click', async () => {
  const text = fsTxtInput.value;
  if (!text) return;
  if (!sendWsControl({ t: 'text', text })) await apiPost('/api/text', { text });
  fsTxtInput.value = '';
});
fsTxtInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') document.getElementById('fsBtnSend').click(); });
document.getElementById('fsBtnEnter').addEventListener('click', () => {
  if (!sendWsControl({ t: 'key', code: 66 })) apiPost('/api/key', { keycode: 66 });
});
document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement) { appEl.classList.remove('fs'); fsTextBar.classList.remove('open'); }
});

// Add / Edit modals
const addModal = document.getElementById('addModal');
const addLog = document.getElementById('addLog');
document.getElementById('btnAdd').addEventListener('click', () => {
  addLog.classList.remove('show'); addLog.textContent = ''; addModal.classList.add('open');
});
document.getElementById('closeAdd').addEventListener('click', () => addModal.classList.remove('open'));
document.getElementById('submitAdd').addEventListener('click', async () => {
  const payload = {
    name: document.getElementById('addName').value.trim(),
    ip: document.getElementById('addIp').value.trim(),
    pairPort: document.getElementById('addPairPort').value.trim(),
    pairCode: document.getElementById('addPairCode').value.trim(),
    connectPort: document.getElementById('addConnPort').value.trim(),
    tailscaleIp: document.getElementById('addTsIp').value.trim(),
    pin5555: document.getElementById('addPin5555').checked,
    protectBattery: document.getElementById('addProtectBatt').checked,
  };
  addLog.textContent = '執行配對與設定中，請稍候...'; addLog.classList.add('show');
  const res = await apiPost('/api/devices/pair', payload);
  addLog.textContent = (res.steps || [res.error || '完成']).join('\\n');
  if (res.ok) {
    toast('新增並連線成功！');
    await refreshStatus();
    if (currentTab === 'stream') applyMode();
    setTimeout(() => addModal.classList.remove('open'), 1000);
  }
});

const editModal = document.getElementById('editModal');
document.getElementById('btnEdit').addEventListener('click', () => {
  const cur = devicesCache.find((d) => d.id === activeId);
  if (!cur) return;
  document.getElementById('editName').value = cur.name || '';
  document.getElementById('editLanIp').value = cur.lanIp || '';
  document.getElementById('editTsIp').value = cur.tailscaleIp || '';
  document.getElementById('editPort').value = cur.port || 5555;
  editModal.classList.add('open');
});
document.getElementById('closeEdit').addEventListener('click', () => editModal.classList.remove('open'));
document.getElementById('submitEdit').addEventListener('click', async () => {
  const res = await apiPost('/api/devices/update', {
    id: activeId,
    name: document.getElementById('editName').value.trim(),
    lanIp: document.getElementById('editLanIp').value.trim(),
    tailscaleIp: document.getElementById('editTsIp').value.trim(),
    port: Number(document.getElementById('editPort').value) || 5555,
  });
  if (res.ok) {
    toast('已儲存設定'); editModal.classList.remove('open');
    await apiPost('/api/reconnect'); await refreshStatus();
    if (currentTab === 'stream') applyMode();
  } else toast(res.error || '儲存失敗');
});
document.getElementById('deleteDev').addEventListener('click', async () => {
  if (devicesCache.length <= 1) { toast('至少須保留一台裝置'); return; }
  const res = await apiPost('/api/devices/delete', { id: activeId });
  if (res.ok) { toast('已移除裝置'); editModal.classList.remove('open'); await refreshStatus(); applyMode(); }
});

refreshStatus().then(applyMode);
setInterval(refreshStatus, 8000);
</script>
</body>
</html>`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const p = url.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Remote-Pin',
    });
    return res.end();
  }

  try {
    if (req.method === 'GET' && p === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(HTML_UI);
    }

    if (p.startsWith('/api/') && !isAuthorized(req, url)) {
      return sendJson(res, 401, { ok: false, error: 'PIN required' });
    }

    if (req.method === 'GET' && p === '/api/status') {
      return sendJson(res, 200, await getStatus());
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
        } catch (err) {
          steps.push(`⚠️ 固定 5555 失敗: ${err.message}`);
        }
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
      const newDev = { id: slugifyId(devName), name: devName, lanIp: ip, tailscaleIp: tsIp, port: finalPort, model };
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
  scrcpy.attachClient(ws, activeSerial, q);
});

process.on('SIGTERM', async () => { await scrcpy.stop(); process.exit(0); });
process.on('SIGINT', async () => { await scrcpy.stop(); process.exit(0); });

server.listen(PORT, HOST, () => {
  const lan = getLanIps().map((ip) => `http://${ip}:${PORT}`).join(', ');
  console.log(`TV Box Remote Hub listening on http://127.0.0.1:${PORT}${lan ? ' | LAN: ' + lan : ''} (active: ${store.active} -> ${activeSerial})`);
});
