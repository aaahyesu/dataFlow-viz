// Tiny PNG decoder + animated GIF encoder (popularity palette, LZW, delta frames). No deps.
import { inflateSync } from 'node:zlib';

export function decodePng(buf) {
  let pos = 8; let width = 0; let height = 0; let colorType = 0; let bitDepth = 0; const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos); const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); bitDepth = data[8]; colorType = data[9]; if (data[12]) throw new Error('interlaced PNG'); }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) throw new Error(`unsupported PNG ${colorType}/${bitDepth}`);
  const bpp = colorType === 6 ? 4 : 3; const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idat)); const out = Buffer.alloc(width * height * 3);
  let prev = Buffer.alloc(stride); let cur = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)]; const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0; const b = prev[i]; const c = i >= bpp ? prev[i - bpp] : 0;
      let v = line[i];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c; const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      cur[i] = v & 255;
    }
    for (let x = 0; x < width; x++) { out[(y * width + x) * 3] = cur[x * bpp]; out[(y * width + x) * 3 + 1] = cur[x * bpp + 1]; out[(y * width + x) * 3 + 2] = cur[x * bpp + 2]; }
    [prev, cur] = [cur, prev];
  }
  return { width, height, rgb: out };
}

const key15 = (r, g, b) => ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);

function buildPalette(frames, size = 255) {
  const stats = new Map();
  for (const f of frames) for (let i = 0; i < f.rgb.length; i += 3 * 2) {
    const r = f.rgb[i]; const g = f.rgb[i + 1]; const b = f.rgb[i + 2]; const k = key15(r, g, b);
    let s = stats.get(k); if (!s) { s = [0, 0, 0, 0]; stats.set(k, s); }
    s[0] += r; s[1] += g; s[2] += b; s[3]++;
  }
  return [...stats.values()].sort((a, b) => b[3] - a[3]).slice(0, size)
    .map((s) => [Math.round(s[0] / s[3]), Math.round(s[1] / s[3]), Math.round(s[2] / s[3])]);
}

function makeMapper(palette) {
  const cache = new Int16Array(32768).fill(-1);
  return (r, g, b) => {
    const k = key15(r, g, b); let v = cache[k];
    if (v >= 0) return v;
    let best = 0; let bd = Infinity;
    for (let i = 0; i < palette.length; i++) { const p = palette[i]; const d = 2 * (p[0] - r) ** 2 + 4 * (p[1] - g) ** 2 + 3 * (p[2] - b) ** 2; if (d < bd) { bd = d; best = i; } }
    cache[k] = best; return best;
  };
}

function lzw(indices, minCode = 8) {
  const clear = 1 << minCode; const eoi = clear + 1; const bytes = []; let cur = 0; let nbits = 0;
  let size = minCode + 1; let next = eoi + 1; let dict = new Map();
  const emit = (code) => { cur |= code << nbits; nbits += size; while (nbits >= 8) { bytes.push(cur & 255); cur >>= 8; nbits -= 8; } };
  emit(clear);
  let prefix = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const c = indices[i]; const k = prefix * 4096 + c; const hit = dict.get(k);
    if (hit !== undefined) { prefix = hit; continue; }
    emit(prefix);
    if (next < 4096) { dict.set(k, next++); if (next > (1 << size) && size < 12) size++; }
    else { emit(clear); dict = new Map(); size = minCode + 1; next = eoi + 1; }
    prefix = c;
  }
  emit(prefix); emit(eoi); if (nbits > 0) bytes.push(cur & 255);
  const out = [minCode];
  for (let i = 0; i < bytes.length; i += 255) { const chunk = bytes.slice(i, i + 255); out.push(chunk.length, ...chunk); }
  out.push(0); return Buffer.from(out);
}

/** frames: [{ png: Buffer, delay: ms }] → GIF Buffer */
export function encodeGif(frames) {
  const dec = frames.map((f) => ({ ...decodePng(f.png), delay: f.delay }));
  const { width, height } = dec[0];
  const palette = buildPalette(dec); while (palette.length < 255) palette.push([0, 0, 0]);
  const TRANSPARENT = 255; const map = makeMapper(palette);
  const parts = [];
  const head = Buffer.alloc(13); head.write('GIF89a', 0); head.writeUInt16LE(width, 6); head.writeUInt16LE(height, 8); head[10] = 0xf7; parts.push(head);
  const gct = Buffer.alloc(768); palette.forEach((p, i) => { gct[i * 3] = p[0]; gct[i * 3 + 1] = p[1]; gct[i * 3 + 2] = p[2]; }); parts.push(gct);
  parts.push(Buffer.from([0x21, 0xff, 0x0b, ...Buffer.from('NETSCAPE2.0'), 0x03, 0x01, 0x00, 0x00, 0x00])); // loop forever
  let prevIdx = null;
  for (const f of dec) {
    const idx = new Uint8Array(width * height);
    for (let p = 0, i = 0; p < idx.length; p++, i += 3) idx[p] = map(f.rgb[i], f.rgb[i + 1], f.rgb[i + 2]);
    let x0 = 0; let y0 = 0; let x1 = width - 1; let y1 = height - 1; let useTransparent = false;
    if (prevIdx) {
      x0 = width; y0 = height; x1 = -1; y1 = -1;
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) { const p = y * width + x; if (idx[p] !== prevIdx[p]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; } }
      if (x1 < 0) { x0 = 0; y0 = 0; x1 = 0; y1 = 0; }
      useTransparent = true;
    }
    const w = x1 - x0 + 1; const h = y1 - y0 + 1; const sub = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const p = (y + y0) * width + (x + x0); sub[y * w + x] = useTransparent && prevIdx[p] === idx[p] ? TRANSPARENT : idx[p];
    }
    const delay = Math.max(2, Math.round(f.delay / 10));
    parts.push(Buffer.from([0x21, 0xf9, 0x04, (1 << 2) | (useTransparent ? 1 : 0), delay & 255, delay >> 8, TRANSPARENT, 0]));
    const desc = Buffer.alloc(10); desc[0] = 0x2c; desc.writeUInt16LE(x0, 1); desc.writeUInt16LE(y0, 3); desc.writeUInt16LE(w, 5); desc.writeUInt16LE(h, 7); desc[9] = 0; parts.push(desc);
    parts.push(lzw(sub));
    prevIdx = idx;
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}
