/**
 * Tiny PNG painter for fixture screenshots: flat rectangles that read as a page of an invented shop ("Toko Kopi").
 * No dependencies: raw RGBA rows, zlib, CRC32.
 */
import { deflateSync } from 'node:zlib';

type Rgb = [number, number, number];

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) c = (CRC_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

class Canvas {
  readonly data: Buffer;
  constructor(
    readonly width: number,
    readonly height: number,
    bg: Rgb,
  ) {
    this.data = Buffer.alloc(width * height * 3);
    this.rect(0, 0, width, height, bg);
  }
  rect(x: number, y: number, w: number, h: number, [r, g, b]: Rgb): this {
    for (let yy = Math.max(0, y); yy < Math.min(this.height, y + h); yy++)
      for (let xx = Math.max(0, x); xx < Math.min(this.width, x + w); xx++) {
        const i = (yy * this.width + xx) * 3;
        this.data[i] = r;
        this.data[i + 1] = g;
        this.data[i + 2] = b;
      }
    return this;
  }
  png(): Buffer {
    const rows: Buffer[] = [];
    for (let y = 0; y < this.height; y++) {
      rows.push(Buffer.from([0]), this.data.subarray(y * this.width * 3, (y + 1) * this.width * 3));
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(this.width, 0);
    ihdr.writeUInt32BE(this.height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      chunk('IDAT', deflateSync(Buffer.concat(rows), { level: 9 })),
      chunk('IEND', Buffer.alloc(0)),
    ]);
  }
}

const BROWN: Rgb = [92, 58, 38];
const CREAM: Rgb = [250, 246, 240];
const TEXT: Rgb = [60, 52, 46];
const MUTED: Rgb = [196, 186, 176];

/** A page of the shop: header, a hero or a product grid or a checkout form, by `variant`. */
export function shopScreenshot(
  variant: number,
  opts: { width?: number; height?: number; error?: boolean } = {},
): Buffer {
  const width = opts.width ?? 960;
  const height = opts.height ?? 600;
  const c = new Canvas(width, height, [255, 255, 255]);
  c.rect(0, 0, width, 56, BROWN);
  c.rect(24, 20, 120, 16, CREAM);
  for (let i = 0; i < 4; i++) c.rect(width - 360 + i * 84, 24, 60, 8, [214, 190, 170]);
  const kind = variant % 4;
  if (kind === 0) {
    c.rect(0, 56, width, 220, [244, 233, 220]);
    c.rect(48, 110, 360, 22, TEXT);
    c.rect(48, 146, 280, 12, MUTED);
    c.rect(48, 196, 140, 40, [196, 98, 45]);
    c.rect(width - 340, 86, 280, 160, [214, 180, 150]);
  }
  const gridTop = kind === 0 ? 308 : 88;
  if (kind <= 1) {
    const cols = 4;
    const gap = 24;
    const cw = Math.floor((width - 48 * 2 - gap * (cols - 1)) / cols);
    for (let i = 0; i < cols * 2; i++) {
      const x = 48 + (i % cols) * (cw + gap);
      const y = gridTop + Math.floor(i / cols) * (cw + 64);
      if (y + cw > height) break;
      const tint = 200 + ((i * 7 + variant * 3) % 40);
      c.rect(x, y, cw, Math.floor(cw * 0.75), [tint, tint - 30, tint - 60]);
      c.rect(x, y + Math.floor(cw * 0.75) + 12, Math.floor(cw * 0.7), 10, TEXT);
      c.rect(x, y + Math.floor(cw * 0.75) + 30, Math.floor(cw * 0.4), 8, [196, 98, 45]);
    }
  } else {
    // checkout: form on the left, summary on the right
    c.rect(48, 96, 220, 18, TEXT);
    for (let i = 0; i < 5; i++) {
      c.rect(48, 140 + i * 64, 90, 8, MUTED);
      c.rect(48, 156 + i * 64, 420, 34, [244, 244, 246]);
      c.rect(48, 156 + i * 64, 420, 1, [220, 220, 226]);
    }
    c.rect(width - 380, 96, 330, 300, [248, 244, 238]);
    for (let i = 0; i < 4; i++) c.rect(width - 356, 124 + i * 36, 200, 10, MUTED);
    c.rect(width - 356, 300, 280, 44, kind === 3 ? [196, 98, 45] : [46, 125, 80]);
    if (opts.error || kind === 3) {
      c.rect(48, 470, 420, 44, [253, 236, 234]);
      c.rect(48, 470, 4, 44, [180, 35, 24]);
      c.rect(64, 487, 260, 10, [180, 35, 24]);
    }
  }
  c.rect(0, height - 40, width, 40, [244, 240, 235]);
  return c.png();
}
