import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRCPY_VER = '2.7';
const URL = `https://github.com/Genymobile/scrcpy/releases/download/v${SCRCPY_VER}/scrcpy-server-v${SCRCPY_VER}`;
const DEST = path.join(__dirname, 'scrcpy-server.jar');

async function main() {
  if (fs.existsSync(DEST) && fs.statSync(DEST).size > 50000) {
    console.log(`scrcpy-server.jar already exists (${DEST})`);
    return;
  }
  console.log(`Downloading scrcpy-server v${SCRCPY_VER} from GitHub...`);
  const res = await fetch(URL, { redirect: 'follow' });
  if (!res.ok) {
    throw new Error(`Download failed: HTTP ${res.status}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(DEST, buf);
  console.log(`Saved ${DEST} (${(buf.length / 1024).toFixed(1)} KB)`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
