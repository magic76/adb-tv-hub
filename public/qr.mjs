// Minimal zero-dependency QR Code SVG generator (Byte mode, EC Level L, Versions 1-6)
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x = (x << 1) ^ (x & 128 ? 0x11d : 0);
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}

function gfMul(a, b) {
  return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]];
}

function rsPoly(ecLen) {
  let poly = [1];
  for (let i = 0; i < ecLen; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], EXP[i]);
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data, ecLen) {
  const gen = rsPoly(ecLen);
  const res = new Uint8Array(data.length + ecLen);
  res.set(data, 0);
  for (let i = 0; i < data.length; i++) {
    const coef = res[i];
    if (coef !== 0) {
      for (let j = 1; j < gen.length; j++) {
        res[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  return res.subarray(data.length);
}

// Version specs (EC Level L): [size, dataCodewords, ecPerBlock, blocks, alignCoords]
const VERSIONS = [
  null,
  [21, 19, 7, 1, []],
  [25, 34, 10, 1, [6, 18]],
  [29, 55, 15, 1, [6, 22]],
  [33, 80, 20, 1, [6, 26]],
  [37, 108, 26, 1, [6, 30]],
  [41, 136, 18, 2, [6, 34]],
];

// Format info bits for EC Level L (01) + Mask 0 (000) -> 01000 -> BCH+mask = 0x77c4
const FORMAT_L_MASK0 = 0x77c4;

export function makeQrSvg(text) {
  const bytes = new TextEncoder().encode(text);
  let ver = 1;
  while (ver <= 6 && bytes.length + 2 > VERSIONS[ver][1]) ver++;
  if (ver > 6) throw new Error('Text too long for QR');

  const [size, dataCw, ecPerBlock, blocks, align] = VERSIONS[ver];

  // Build bitstream: mode 0100 (byte), 8-bit length, payload, terminator, pad
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);
  const maxBits = dataCw * 8;
  for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const padBytes = [0xec, 0x11];
  let pi = 0;
  while (bits.length < maxBits) {
    pushBits(padBytes[pi++ & 1], 8);
  }

  const data = new Uint8Array(dataCw);
  for (let i = 0; i < dataCw; i++) {
    let v = 0;
    for (let b = 0; b < 8; b++) v = (v << 1) | bits[i * 8 + b];
    data[i] = v;
  }

  // Split into blocks & compute RS EC
  const blockLen = Math.floor(dataCw / blocks);
  const dataBlocks = [];
  const ecBlocks = [];
  for (let b = 0; b < blocks; b++) {
    const slice = data.subarray(b * blockLen, (b + 1) * blockLen);
    dataBlocks.push(slice);
    ecBlocks.push(rsEncode(slice, ecPerBlock));
  }

  const codewords = [];
  for (let i = 0; i < blockLen; i++) {
    for (let b = 0; b < blocks; b++) codewords.push(dataBlocks[b][i]);
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (let b = 0; b < blocks; b++) codewords.push(ecBlocks[b][i]);
  }

  const grid = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
  const isFn = Array.from({ length: size }, () => new Uint8Array(size));

  const setFn = (r, c, val) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      grid[r][c] = val ? 1 : 0;
      isFn[r][c] = 1;
    }
  };

  const drawFinder = (r0, c0) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const inside = r >= 0 && r <= 6 && c >= 0 && c <= 6;
        const border = r === 0 || r === 6 || c === 0 || c === 6;
        const core = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        setFn(r0 + r, c0 + c, inside && (border || core));
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  if (align.length >= 2) {
    for (const r of align) {
      for (const c of align) {
        if (isFn[r][c]) continue;
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            const dist = Math.max(Math.abs(dr), Math.abs(dc));
            setFn(r + dr, c + dc, dist !== 1);
          }
        }
      }
    }
  }

  // Dark module
  setFn(4 * ver + 9, 8, 1);

  // Reserve format info areas
  for (let i = 0; i < 9; i++) {
    if (i !== 6) { setFn(8, i, 0); setFn(i, 8, 0); }
  }
  for (let i = 0; i < 8; i++) {
    setFn(8, size - 1 - i, 0);
    if (i < 7) setFn(size - 1 - i, 8, 0);
  }

  // Place data bits with mask 0 ((r + c) % 2 === 0)
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col--;
    const upward = ((size - 1 - col) >> 1) % 2 === 0;
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (isFn[row][c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
        if ((row + c) % 2 === 0) bit ^= 1;
        grid[row][c] = bit;
      }
    }
  }

  // Write format info (EC L, Mask 0)
  for (let i = 0; i < 15; i++) {
    const bit = (FORMAT_L_MASK0 >> i) & 1;
    // Copy 1
    if (i < 6) grid[i][8] = bit;
    else if (i < 8) grid[i + 1][8] = bit;
    else grid[size - 15 + i][8] = bit;
    // Copy 2
    if (i < 8) grid[8][size - 1 - i] = bit;
    else if (i < 9) grid[8][15 - i] = bit;
    else grid[8][14 - i] = bit;
  }

  // Render crisp SVG
  const quiet = 2;
  const dim = size + quiet * 2;
  let paths = '';
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (grid[r][c] === 1) {
        paths += `M${c + quiet},${r + quiet}h1v1h-1z`;
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="180" height="180" shape-rendering="crispEdges"><rect width="${dim}" height="${dim}" fill="#fff"/><path d="${paths}" fill="#000"/></svg>`;
}
