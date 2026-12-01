// Draws the Home Screen icons (icons/icon-180.png and icons/icon-512.png):
// a purple gradient square with a lilac heart, no dependencies beyond Node itself.
// Run from the repository root: node tools/make-icons.mjs
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = bytes => {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
};
const png = (size, rgb) => {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // truecolour RGB, no alpha (iOS dislikes transparent icons)
  const raw = Buffer.alloc(size * (size * 3 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 3 + 1)] = 0; // filter: none
    rgb.copy(raw, y * (size * 3 + 1) + 1, y * size * 3, (y + 1) * size * 3);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
};

const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * Math.min(1, Math.max(0, t)));
const TOP = [0x4a, 0x2e, 0x80];    // lifted purple
const BOTTOM = [0x15, 0x0d, 0x29]; // the site's night purple
const GLOW = [0x8a, 0x5c, 0xd6];
const HEART_TOP = [0xf5, 0xef, 0xff];
const HEART_BOTTOM = [0xc7, 0xa4, 0xff];

// The classic heart curve: (x² + y² − 1)³ − x²y³ ≤ 0, with y pointing up.
const inHeart = (x, y) => (x * x + y * y - 1) ** 3 - x * x * y ** 3 <= 0;

function draw(size) {
  const rgb = Buffer.alloc(size * size * 3);
  const samples = 4; // 4×4 supersampling for smooth edges
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const u = (px + 0.5) / size;
      const v = (py + 0.5) / size;
      let colour = mix(TOP, BOTTOM, (u * 0.35 + v * 0.65) * 1.05);
      const glow = Math.max(0, 1 - Math.hypot(u - 0.5, v - 0.48) / 0.5);
      colour = mix(colour, GLOW, glow * glow * 0.45);

      let hits = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const hx = ((px + (sx + 0.5) / samples) / size - 0.5) * 4.2;
          const hy = -((py + (sy + 0.5) / samples) / size - 0.53) * 4.2;
          if (inHeart(hx, hy)) hits++;
        }
      }
      const cover = hits / (samples * samples);
      if (cover > 0) colour = mix(colour, mix(HEART_TOP, HEART_BOTTOM, (v - 0.3) / 0.42), cover);

      const at = (py * size + px) * 3;
      rgb[at] = Math.round(colour[0]);
      rgb[at + 1] = Math.round(colour[1]);
      rgb[at + 2] = Math.round(colour[2]);
    }
  }
  return png(size, rgb);
}

mkdirSync('icons', { recursive: true });
for (const size of [180, 512]) {
  writeFileSync(`icons/icon-${size}.png`, draw(size));
  console.log(`icons/icon-${size}.png`);
}
