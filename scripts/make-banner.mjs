// Generate an ASCII boot banner from a logo image.
//
//   node scripts/make-banner.mjs [image] [--width 64] [--invert] [--out file]
//
// Writes an ASCII rendering plus a ready-to-install banner for a site server.
// Pure Node - decodes PNG itself rather than pulling in an image library, so
// it runs on a freshly installed server with nothing but Node present.
import { readFileSync, writeFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i > -1 ? args[i + 1] : fallback;
};

const SOURCE = args.find((a) => !a.startsWith('--') && /\.png$/i.test(a))
  || 'frontend/public/l3-logo.png';
const WIDTH = parseInt(flag('width', '58'));
const INVERT = args.includes('--invert');
const OUT = flag('out', 'deploy/banner.txt');

// ---------------------------------------------------------------------------
// Minimal PNG decoder
// ---------------------------------------------------------------------------

function decodePng(buffer) {
  const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) {
    if (buffer[i] !== SIGNATURE[i]) throw new Error('Not a PNG file');
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  let palette = null;
  const idat = [];

  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);

    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      if (data[12] !== 0) throw new Error('Interlaced PNGs are not supported');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length; // length + type + data + CRC
  }

  if (bitDepth !== 8) throw new Error(`Unsupported bit depth ${bitDepth} (expected 8)`);

  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error(`Unsupported colour type ${colorType}`);

  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = Buffer.alloc(height * stride);

  // Undo PNG line filters. Each scanline is prefixed with a filter byte and
  // encoded relative to the pixel to its left (a) and the line above (b).
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride);
    const out = pixels.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : null;

    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? out[x - channels] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= channels ? prev[x - channels] : 0;
      let value = line[x];

      switch (filter) {
        case 1: value += a; break;
        case 2: value += b; break;
        case 3: value += (a + b) >> 1; break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          break;
        }
      }
      out[x] = value & 0xff;
    }
  }

  return { width, height, channels, colorType, palette, pixels };
}

/** Luminance 0-255, with transparent pixels treated as background. */
function luminanceAt(img, x, y) {
  const { width, channels, colorType, palette, pixels } = img;
  const i = (y * width + x) * channels;

  if (colorType === 3) {
    const p = pixels[i] * 3;
    return 0.299 * palette[p] + 0.587 * palette[p + 1] + 0.114 * palette[p + 2];
  }
  if (colorType === 0) return pixels[i];
  if (colorType === 4) return pixels[i + 1] < 128 ? 255 : pixels[i];

  const alpha = colorType === 6 ? pixels[i + 3] : 255;
  if (alpha < 128) return 255; // transparent reads as white
  return 0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2];
}

// ---------------------------------------------------------------------------

const image = decodePng(readFileSync(SOURCE));

// Terminal cells are roughly twice as tall as they are wide, so sample half
// as many rows or the result comes out stretched vertically.
const CELL_ASPECT = 2.05;
const outWidth = WIDTH;
const outHeight = Math.max(1, Math.round((image.height / image.width) * outWidth / CELL_ASPECT));

// Dense-to-sparse ramp. Block characters hold their shape far better than
// punctuation ramps on a bold two-tone mark like this one.
const RAMP = ['#', '#', '%', '*', '+', ':', '.', ' '];

const rows = [];
for (let row = 0; row < outHeight; row++) {
  let line = '';
  for (let col = 0; col < outWidth; col++) {
    // Average the source block this cell covers rather than point-sampling,
    // which would alias badly on thin strokes.
    const x0 = Math.floor((col / outWidth) * image.width);
    const x1 = Math.max(x0 + 1, Math.floor(((col + 1) / outWidth) * image.width));
    const y0 = Math.floor((row / outHeight) * image.height);
    const y1 = Math.max(y0 + 1, Math.floor(((row + 1) / outHeight) * image.height));

    let total = 0;
    let count = 0;
    for (let y = y0; y < y1 && y < image.height; y++) {
      for (let x = x0; x < x1 && x < image.width; x++) {
        total += luminanceAt(image, x, y);
        count++;
      }
    }

    let value = count ? total / count : 255;
    if (INVERT) value = 255 - value;
    line += RAMP[Math.min(RAMP.length - 1, Math.floor((value / 256) * RAMP.length))];
  }
  rows.push(line.replace(/\s+$/, ''));
}

// Trim fully blank edges so the art sits flush.
while (rows.length && !rows[0].trim()) rows.shift();
while (rows.length && !rows[rows.length - 1].trim()) rows.pop();

// ---------------------------------------------------------------------------
// Compose the full banner
// ---------------------------------------------------------------------------

const artWidth = Math.max(...rows.map((r) => r.length));

/** Centre against the artwork, not the terminal, so it stays aligned anywhere. */
function centre(text) {
  const pad = Math.max(0, Math.floor((artWidth - text.length) / 2));
  return ' '.repeat(pad) + text;
}

const TITLE = 'SABIN CDC';
const SUBTITLE = 'Monitoring and Management Platform';
const VERSION = flag('version', '1.0a');
const AUTHOR = 'Designed by Josh McKinney';
const DATE = flag('date', '12/20/26');
const ORG = 'Lab3 Solutions  |  Humanity MSP';

const banner = [
  '',
  ...rows,
  '',
  centre(TITLE),
  centre(SUBTITLE),
  '',
  centre(`Version ${VERSION}`),
  centre(`${AUTHOR}  ${DATE}`),
  centre(ORG),
  '',
].join('\n');

console.log(`\n  Source : ${SOURCE} (${image.width}x${image.height}, colour type ${image.colorType})`);
console.log(`  Output : ${artWidth}x${rows.length} characters of art\n`);
console.log(banner);

writeFileSync(OUT, `${banner}\n`, 'utf8');
console.log(`  Written to ${OUT}`);
console.log('  Install on the server with:  sudo ./deploy/install-banner.sh\n');
