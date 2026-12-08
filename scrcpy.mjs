import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const execFileAsync = promisify(execFile);
const ADB_BIN = process.env.ADB_BIN || 'adb';
const SCRCPY_JAR = process.env.SCRCPY_JAR || path.join(__dirname, 'scrcpy-server.jar');
const SCRCPY_VER = '2.7';

// --- Minimal zero-dependency RFC 6455 WebSocket wrapper ---
export function upgradeWebSocket(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return null;
  }
  const accept = crypto
    .createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');

  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  socket.setNoDelay(true);

  const handlers = { message: [], close: [] };
  let buf = Buffer.alloc(0);
  let closed = false;

  function sendFrame(opcode, payloadBuf) {
    if (closed || socket.destroyed) return;
    const len = payloadBuf.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | opcode;
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    socket.write(Buffer.concat([header, payloadBuf]));
  }

  const ws = {
    sendText(str) {
      sendFrame(0x1, Buffer.from(str, 'utf8'));
    },
    sendBinary(b) {
      sendFrame(0x2, b);
    },
    close() {
      if (closed) return;
      closed = true;
      try { sendFrame(0x8, Buffer.alloc(0)); } catch {}
      socket.end();
    },
    on(ev, fn) {
      if (handlers[ev]) handlers[ev].push(fn);
    },
    get isClosed() { return closed || socket.destroyed; },
  };

  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;
      if (payloadLen === 126) {
        if (buf.length < 4) break;
        payloadLen = buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buf.length < 10) break;
        payloadLen = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const totalLen = offset + (masked ? 4 : 0) + payloadLen;
      if (buf.length < totalLen) break;

      let maskKey = null;
      if (masked) {
        maskKey = buf.subarray(offset, offset + 4);
        offset += 4;
      }
      const payload = Buffer.from(buf.subarray(offset, offset + payloadLen));
      buf = buf.subarray(totalLen);

      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      if (opcode === 0x8) {
        ws.close();
        break;
      } else if (opcode === 0x9) {
        sendFrame(0xa, payload); // pong
      } else if (opcode === 0x1 || opcode === 0x2) {
        const msg = opcode === 0x1 ? payload.toString('utf8') : payload;
        for (const fn of handlers.message) fn(msg);
      }
    }
  });

  const onEnd = () => {
    if (closed) return;
    closed = true;
    for (const fn of handlers.close) fn();
  };
  socket.on('close', onEnd);
  socket.on('error', onEnd);

  return ws;
}

const PRESETS = {
  eco: { maxSize: 720, maxFps: 30, bitRate: 1500000 },
  std: { maxSize: 960, maxFps: 45, bitRate: 2500000 },
  hd:  { maxSize: 1080, maxFps: 60, bitRate: 4000000 },
};

// --- Scrcpy H.264 Stream + Control Manager ---
export class ScrcpyManager {
  constructor() {
    this.serial = null;
    this.presetKey = 'std';
    this.displayId = 0;
    this.proc = null;
    this.vSock = null;
    this.cSock = null;
    this.localPort = 27183;
    this.scid = null;
    this.clients = new Set();
    this.width = 0;
    this.height = 0;
    this.spsPps = null;
    this.lastKeyframe = null;
    this.stopTimer = null;
    this.starting = null;
  }

  async attachClient(ws, serial, presetKey = 'std', displayId = 0) {
    const q = PRESETS[presetKey] ? presetKey : 'std';
    const dId = Number.isInteger(Number(displayId)) && Number(displayId) >= 0 ? Number(displayId) : 0;
    clearTimeout(this.stopTimer);
    this.stopTimer = null;

    if ((this.serial && this.serial !== serial) || (this.proc && (this.presetKey !== q || this.displayId !== dId))) {
      await this.stop();
    }
    this.presetKey = q;
    this.displayId = dId;

    this.clients.add(ws);
    ws.on('close', () => {
      this.clients.delete(ws);
      if (this.clients.size === 0) {
        clearTimeout(this.stopTimer);
        this.stopTimer = setTimeout(() => {
          if (this.clients.size === 0) this.stop();
        }, 3000);
      }
    });

    ws.on('message', (raw) => {
      if (typeof raw !== 'string') return;
      try {
        const msg = JSON.parse(raw);
        this.handleControl(msg);
      } catch {}
    });

    try {
      await this.ensureStarted(serial, q, dId);
      if (this.width && this.height) {
        ws.sendText(JSON.stringify({ type: 'meta', width: this.width, height: this.height }));
      }
      if (this.spsPps) {
        ws.sendBinary(this.wrapFrame(1, this.spsPps));
      }
      if (this.lastKeyframe) {
        ws.sendBinary(this.wrapFrame(2, this.lastKeyframe));
      }
    } catch (err) {
      ws.sendText(JSON.stringify({ type: 'error', message: err.message }));
      ws.close();
    }
  }

  wrapFrame(flags, payload) {
    // 1-byte header: bit0 = config(SPS/PPS), bit1 = keyframe
    const out = Buffer.allocUnsafe(1 + payload.length);
    out[0] = flags;
    payload.copy(out, 1);
    return out;
  }

  broadcastText(obj) {
    const str = JSON.stringify(obj);
    for (const c of this.clients) {
      if (!c.isClosed) c.sendText(str);
    }
  }

  broadcastBinary(buf) {
    for (const c of this.clients) {
      if (!c.isClosed) c.sendBinary(buf);
    }
  }

  async ensureStarted(serial, presetKey = 'std', displayId = 0) {
    const q = PRESETS[presetKey] ? presetKey : 'std';
    const dId = Number.isInteger(Number(displayId)) && Number(displayId) >= 0 ? Number(displayId) : 0;
    if (this.proc && this.vSock && !this.vSock.destroyed && this.serial === serial && this.presetKey === q && this.displayId === dId) {
      return;
    }
    if (this.starting) return this.starting;

    this.starting = (async () => {
      try {
        await this.stop();
        this.serial = serial;
        this.presetKey = q;
        this.displayId = dId;
        const p = PRESETS[q];
        this.scid = crypto.randomBytes(4).toString('hex').replace(/^[89a-f]/, '1');
        this.localPort = 27183;

        if (!fs.existsSync(SCRCPY_JAR)) {
          throw new Error('Missing scrcpy-server.jar — run "npm run setup" first');
        }
        await execFileAsync(ADB_BIN, ['-s', serial, 'push', SCRCPY_JAR, '/data/local/tmp/scrcpy-server.jar'], {
          timeout: 8000,
        });
        await execFileAsync(ADB_BIN, ['-s', serial, 'forward', `tcp:${this.localPort}`, `localabstract:scrcpy_${this.scid}`], {
          timeout: 5000,
        });

        const serverArgs = [
          '-s', serial, 'shell',
          `CLASSPATH=/data/local/tmp/scrcpy-server.jar app_process / com.genymobile.scrcpy.Server ${SCRCPY_VER}` +
          ` scid=${this.scid} tunnel_forward=true audio=false control=true` +
          ` display_id=${dId} video_codec=h264 max_size=${p.maxSize} max_fps=${p.maxFps} video_bit_rate=${p.bitRate}` +
          ` send_device_meta=false send_codec_meta=true send_frame_meta=true`
        ];

        this.proc = spawn(ADB_BIN, serverArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
        this.proc.on('exit', () => {
          this.proc = null;
        });

        await this.connectSocketsWithRetry();
      } finally {
        this.starting = null;
      }
    })();

    return this.starting;
  }

  async connectSocketsWithRetry() {
    for (let attempt = 0; attempt < 15; attempt++) {
      await new Promise((r) => setTimeout(r, 200));
      try {
        const vSock = await new Promise((resolve, reject) => {
          const s = net.connect(this.localPort, '127.0.0.1');
          s.setNoDelay(true);
          let gotDummy = false;
          const onErr = (e) => { s.destroy(); reject(e); };
          s.once('error', onErr);
          s.once('readable', () => {
            const b = s.read(1);
            if (b && b.length === 1) {
              gotDummy = true;
              s.off('error', onErr);
              resolve(s);
            } else {
              s.destroy();
              reject(new Error('EOF before dummy'));
            }
          });
          setTimeout(() => {
            if (!gotDummy) { s.destroy(); reject(new Error('Socket timeout')); }
          }, 1200);
        });

        this.vSock = vSock;
        this.cSock = net.connect(this.localPort, '127.0.0.1');
        this.cSock.setNoDelay(true);
        this.cSock.resume(); // drain any device->client clipboard messages
        this.cSock.on('error', () => {});
        this.startVideoReader(vSock);
        return;
      } catch {
        // retry
      }
    }
    throw new Error('無法連上 scrcpy-server 串流');
  }

  startVideoReader(vSock) {
    let buf = Buffer.alloc(0);
    let state = 'meta';

    vSock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        if (state === 'meta') {
          if (buf.length < 12) break;
          this.width = buf.readUInt32BE(4);
          this.height = buf.readUInt32BE(8);
          buf = buf.subarray(12);
          state = 'frame';
          this.broadcastText({ type: 'meta', width: this.width, height: this.height });
        } else {
          if (buf.length < 12) break;
          const ptsFlags = buf.readBigUInt64BE(0);
          const size = buf.readUInt32BE(8);
          if (size > 16 * 1024 * 1024) {
            vSock.destroy();
            break;
          }
          if (buf.length < 12 + size) break;
          const payload = buf.subarray(12, 12 + size);
          buf = buf.subarray(12 + size);

          const isConfig = (ptsFlags & (1n << 63n)) !== 0n;
          const isKey = (ptsFlags & (1n << 62n)) !== 0n;
          const flags = (isConfig ? 1 : 0) | (isKey ? 2 : 0);
          if (isConfig) {
            this.spsPps = Buffer.from(payload);
          } else if (isKey) {
            this.lastKeyframe = Buffer.from(payload);
          }
          this.broadcastBinary(this.wrapFrame(flags, payload));
        }
      }
    });

    vSock.on('close', () => {
      if (this.vSock === vSock) {
        this.vSock = null;
      }
    });
    vSock.on('error', () => {});
  }

  handleControl(msg) {
    if (!this.cSock || this.cSock.destroyed) return;

    if (msg.t === 'touch') {
      // scrcpy v2.7 INJECT_TOUCH_EVENT (type=2, 32 bytes)
      const action = Number(msg.a); // 0=DOWN, 1=UP, 2=MOVE
      const x = Math.max(0, Math.round(Number(msg.x) || 0));
      const y = Math.max(0, Math.round(Number(msg.y) || 0));
      const w = Math.max(1, Math.round(Number(msg.w) || this.width || 1080));
      const h = Math.max(1, Math.round(Number(msg.h) || this.height || 2400));
      const buf = Buffer.alloc(32);
      buf.writeUInt8(2, 0);
      buf.writeUInt8(action, 1);
      buf.writeBigInt64BE(1n, 2); // pointerId
      buf.writeInt32BE(x, 10);
      buf.writeInt32BE(y, 14);
      buf.writeUInt16BE(w, 18);
      buf.writeUInt16BE(h, 20);
      buf.writeUInt16BE(action === 1 ? 0 : 0xffff, 22); // pressure
      buf.writeUInt32BE(0, 24); // actionButton
      buf.writeUInt32BE(0, 28); // buttons
      this.cSock.write(buf);
    } else if (msg.t === 'key') {
      // scrcpy INJECT_KEYCODE (type=0, 14 bytes) DOWN + UP
      const code = Math.round(Number(msg.code) || 0);
      for (const act of [0, 1]) {
        const buf = Buffer.alloc(14);
        buf.writeUInt8(0, 0);
        buf.writeUInt8(act, 1);
        buf.writeUInt32BE(code, 2);
        buf.writeUInt32BE(0, 6);
        buf.writeUInt32BE(0, 10);
        this.cSock.write(buf);
      }
    } else if (msg.t === 'text' && typeof msg.text === 'string' && msg.text.length > 0) {
      const txt = Buffer.from(msg.text, 'utf8');
      const isAscii = /^[\x20-\x7e]+$/.test(msg.text);
      if (isAscii) {
        // scrcpy INJECT_TEXT (type=1): works even on password/PIN fields
        const buf = Buffer.alloc(5 + txt.length);
        buf.writeUInt8(1, 0);
        buf.writeUInt32BE(txt.length, 1);
        txt.copy(buf, 5);
        this.cSock.write(buf);
      } else {
        // scrcpy SET_CLIPBOARD (type=9, paste=1): supports Chinese / Unicode / Emoji!
        const buf = Buffer.alloc(14 + txt.length);
        buf.writeUInt8(9, 0);          // type = SET_CLIPBOARD
        buf.writeBigUInt64BE(0n, 1);   // sequence = 0 (no ack)
        buf.writeUInt8(1, 9);          // paste = true
        buf.writeUInt32BE(txt.length, 10);
        txt.copy(buf, 14);
        this.cSock.write(buf);
      }
    } else if (msg.t === 'paste' && typeof msg.text === 'string' && msg.text.length > 0) {
      const txt = Buffer.from(msg.text, 'utf8');
      const buf = Buffer.alloc(14 + txt.length);
      buf.writeUInt8(9, 0);
      buf.writeBigUInt64BE(0n, 1);
      buf.writeUInt8(1, 9);
      buf.writeUInt32BE(txt.length, 10);
      txt.copy(buf, 14);
      this.cSock.write(buf);
    } else if (msg.t === 'back_or_on') {
      // scrcpy BACK_OR_SCREEN_ON (type=4, 2 bytes) DOWN + UP
      this.cSock.write(Buffer.from([4, 0, 4, 1]));
    } else if (msg.t === 'scroll') {
      // scrcpy v2.7 INJECT_SCROLL_EVENT (type=3, 21 bytes)
      const x = Math.max(0, Math.round(Number(msg.x) || 0));
      const y = Math.max(0, Math.round(Number(msg.y) || 0));
      const w = Math.max(1, Math.round(Number(msg.w) || this.width || 1080));
      const h = Math.max(1, Math.round(Number(msg.h) || this.height || 2400));
      const clamp16 = (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
      const hs = clamp16(Math.max(-1, Math.min(1, Number(msg.hs) || 0)));
      const vs = clamp16(Math.max(-1, Math.min(1, Number(msg.vs) || 0)));
      const buf = Buffer.alloc(21);
      buf.writeUInt8(3, 0);
      buf.writeInt32BE(x, 1);
      buf.writeInt32BE(y, 5);
      buf.writeUInt16BE(w, 9);
      buf.writeUInt16BE(h, 11);
      buf.writeInt16BE(hs, 13);
      buf.writeInt16BE(vs, 15);
      buf.writeInt32BE(0, 17); // buttons
      this.cSock.write(buf);
    } else if (msg.t === 'screen_power') {
      // scrcpy SET_SCREEN_POWER_MODE (type=10, 2 bytes): 0=OFF (OLED dark), 2=NORMAL (ON)
      const mode = msg.on ? 2 : 0;
      this.cSock.write(Buffer.from([10, mode]));
    }
  }

  async stop() {
    clearTimeout(this.stopTimer);
    this.stopTimer = null;
    if (this.vSock) { try { this.vSock.destroy(); } catch {} this.vSock = null; }
    if (this.cSock) { try { this.cSock.destroy(); } catch {} this.cSock = null; }
    if (this.proc) { try { this.proc.kill(); } catch {} this.proc = null; }
    if (this.serial && this.localPort) {
      await execFileAsync(ADB_BIN, ['-s', this.serial, 'forward', '--remove', `tcp:${this.localPort}`], {
        timeout: 3000,
      }).catch(() => {});
    }
    this.width = 0;
    this.height = 0;
    this.spsPps = null;
    this.lastKeyframe = null;
  }
}
