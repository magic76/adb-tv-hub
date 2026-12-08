# ADB TV Hub (`adb-tv-hub`)

Turn any spare Android phone (especially USB-C HDMI / DeX flagships) into a **home TV Box & multi-device remote hub** controlled from any phone, tablet, or laptop browser on your Wi-Fi — with **zero npm dependencies** and **no app installation required on the target phone**.

將閒置的舊 Android 手機變成**家用電視主機與多機遙控中心**：零 npm 依賴、被控端免裝 App，家裡任何手機或平板打開瀏覽器即可遙控！

---

## Features / 核心功能

- **Zero npm dependencies**: Pure Node.js (`>= 18`) + built-in RFC 6455 WebSocket + WebCodecs `VideoDecoder`.
- **Live H.264 Streaming (30–60 FPS)**: Powered by official `scrcpy-server`, with `1080p / 960p / 720p` quality presets and PNG screenshot fallback.
- **Physical OLED Screen-Off Control (`🌙 熄屏`)**: Keep streaming & controlling while turning off the spare phone's physical screen to save power and prevent OLED burn-in.
- **Fullscreen Mode (`⛶`)**: Edge-to-edge mobile remote with a collapsible floating toolbar and quick text overlay.
- **Couch TV Remote Mode (`🎮 沙發遙控`)**: Large D-Pad (Up/Down/Left/Right/OK), media playback controls, volume/mute, and **One-Click URL / YouTube Casting** — automatically pauses video streaming to save battery while watching TV.
- **Media App Launcher Wall (`🚀 影音捷徑`)**: Auto-detects installed streaming/media apps (YouTube, Netflix, Disney+, Spotify, KKBOX, Twitch, Bilibili, VLC, Kodi, etc.) plus searchable launcher for all installed 3rd-party apps.
- **Unicode / Chinese Text Input**: Smart routing — ASCII via `INJECT_TEXT` (works on password fields), Chinese/Unicode/Emoji via `SET_CLIPBOARD + paste`.
- **Multi-Device Hub & Pairing Wizard (`＋新機`)**: Pair new Android 11+ phones directly from the web UI (`adb pair` → `adb connect` → pin `tcpip 5555`), with automatic LAN → Tailscale fallback.
- **Family LAN Sharing & Optional PIN (`📡`)**: Listens on `0.0.0.0:8765` so family devices on the same Wi-Fi can connect, with optional 4–16 character PIN lock.

---

## Quick Start / 快速開始

### Prerequisites / 環境需求
- **Node.js 18+** and **`adb`** in your `PATH` (works on **Termux**, Linux, macOS, Windows, Raspberry Pi).
- Target Android phone with **Developer Options → Wireless Debugging** enabled on the same Wi-Fi.

### 1. Clone & Download `scrcpy-server`

```bash
git clone https://github.com/magic76/adb-tv-hub.git
cd adb-tv-hub
npm run setup
```

### 2. Start the Hub

```bash
npm start
```

Open `http://127.0.0.1:8765` (or your LAN IP `http://<host-ip>:8765` from another phone on the same Wi-Fi).

### 3. Pair Your Spare Android Phone
1. Click **`＋新機`** in the top bar.
2. On the target Android phone: **Settings → Developer Options → Wireless Debugging → Pair device with pairing code**.
3. Enter the IP, Pairing Port, 6-digit Pairing Code, and Wireless Debugging Port, then click **Start**.
4. Optionally check **"Pin to Port 5555"** and **"Protect Battery 85% (Samsung)"**.

---

## Environment Variables / 環境變數

| Variable | Default | Description |
| :--- | :--- | :--- |
| `REMOTE_HOST` | `0.0.0.0` | Bind address (`127.0.0.1` for local-only) |
| `REMOTE_PORT` | `8765` | HTTP / WebSocket port |
| `REMOTE_PIN` | `""` | Optional access PIN (can also be set in Web UI `📡`) |
| `ADB_BIN` | `adb` | Path to `adb` binary |
| `ADB_REMOTE_DATA_DIR` | `.` | Directory where `devices.json` is stored |

---

## Credits & License

- This project is licensed under the **MIT License** ([LICENSE](./LICENSE)).
- Video streaming & binary control injection use the official [`scrcpy-server`](https://github.com/Genymobile/scrcpy) by Genymobile (Apache License 2.0), downloaded automatically by `npm run setup`.
