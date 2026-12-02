#!/usr/bin/env bun
// Generates crisp PocketDeck app icons (PNG + macOS ICNS) and statusbar tray icons
// using signed-distance-field supersampling + pure zlib PNG encoding (zero external deps).

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

const OUT = join(import.meta.dir, "..", "src-tauri", "icons");
mkdirSync(OUT, { recursive: true });

// ---- PNG encoder (RGBA8) -----------------------------------------------------
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(b: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function encodePngRgba(rgba: Uint8Array, w: number, h: number): Uint8Array {
  const stride = w * 4;
  const raw = new Uint8Array(h * (stride + 1));
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0;
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w);
  dv.setUint32(4, h);
  ihdr.set([8, 6, 0, 0, 0], 8); // 8-bit RGBA
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", new Uint8Array()),
  ];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

// ---- Minimal Apple ICNS writer (embeds PNG payloads directly) ----------------
function encodeIcns(entries: { type: string; png: Uint8Array }[]): Uint8Array {
  const total = 8 + entries.reduce((n, e) => n + 8 + e.png.length, 0);
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  out.set(new TextEncoder().encode("icns"), 0);
  dv.setUint32(4, total);
  let o = 8;
  for (const e of entries) {
    out.set(new TextEncoder().encode(e.type), o);
    dv.setUint32(o + 4, 8 + e.png.length);
    out.set(e.png, o + 8);
    o += 8 + e.png.length;
  }
  return out;
}

// ---- SDF canvas helpers ------------------------------------------------------
type Color = [number, number, number, number];
const hex = (h: string, a = 255): Color => [
  parseInt(h.slice(1, 3), 16),
  parseInt(h.slice(3, 5), 16),
  parseInt(h.slice(5, 7), 16),
  a,
];

function sdRoundRect(px: number, py: number, x: number, y: number, w: number, h: number, r: number): number {
  const cx = x + w / 2;
  const cy = y + h / 2;
  const qx = Math.abs(px - cx) - (w / 2 - r);
  const qy = Math.abs(py - cy) - (h / 2 - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdCircle(px: number, py: number, cx: number, cy: number, r: number): number {
  return Math.hypot(px - cx, py - cy) - r;
}

function blend(buf: Uint8Array, idx: number, c: Color, cov: number) {
  const sa = (c[3] / 255) * cov;
  if (sa <= 0) return;
  const da = buf[idx + 3]! / 255;
  const outA = sa + da * (1 - sa);
  if (outA <= 0) return;
  for (let ch = 0; ch < 3; ch++) {
    const src = c[ch]!;
    const dst = buf[idx + ch]!;
    buf[idx + ch] = Math.round((src * sa + dst * da * (1 - sa)) / outA);
  }
  buf[idx + 3] = Math.round(outA * 255);
}

function render(size: number, draw: (x: number, y: number, aa: number, put: (c: Color, cov: number) => void) => void): Uint8Array {
  const buf = new Uint8Array(size * size * 4);
  const aa = 1 / size;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const idx = (py * size + px) * 4;
      const u = (px + 0.5) / size;
      const v = (py + 0.5) / size;
      draw(u, v, aa, (c, cov) => blend(buf, idx, c, Math.max(0, Math.min(1, cov))));
    }
  }
  return buf;
}

const fillCov = (d: number, aa: number) => 0.5 - d / (aa * 1.4);

// ---- App icon (g8row/design dark squircle + PocketDeck rail & expressive tiles)
function renderAppIcon(size: number): Uint8Array {
  const ground = hex("#0a0a0a");
  const border = hex("#2f2f2f");
  const rail = hex("#161616");
  const tile = hex("#202020");
  const accent = hex("#a8c7fa");
  const emerald = hex("#9ee6c3");
  const rose = hex("#ffb4a8");
  const fg = hex("#ededed");

  return render(size, (x, y, aa, put) => {
    // Outer dark rounded container
    const outer = sdRoundRect(x, y, 0.06, 0.06, 0.88, 0.88, 0.22);
    put(ground, fillCov(outer, aa));
    // Crisp 1px-ish hairline ring
    const ring = Math.abs(outer + 0.012) - 0.012;
    put(border, fillCov(ring, aa));

    // Inner tablet frame (16:10)
    const tab = sdRoundRect(x, y, 0.14, 0.22, 0.72, 0.56, 0.075);
    put(hex("#101010"), fillCov(tab, aa));
    put(hex("#363636"), fillCov(Math.abs(tab) - 0.009, aa));

    // Left ambient rail + accent status square mark
    put(rail, fillCov(sdRoundRect(x, y, 0.175, 0.255, 0.13, 0.49, 0.035), aa));
    put(fg, fillCov(sdRoundRect(x, y, 0.205, 0.30, 0.07, 0.028, 0.014), aa));
    put(hex("#7a7a7a"), fillCov(sdRoundRect(x, y, 0.205, 0.35, 0.055, 0.022, 0.011), aa));
    put(emerald, fillCov(sdCircle(x, y, 0.24, 0.67, 0.024), aa));

    // Expressive deck tiles: wide accent pill top, circle + rounded tiles bottom
    put(accent, fillCov(sdRoundRect(x, y, 0.345, 0.265, 0.475, 0.19, 0.095), aa));
    put(hex("#0b1d33"), fillCov(sdCircle(x, y, 0.44, 0.36, 0.055), aa));
    put(hex("#0b1d33"), fillCov(sdRoundRect(x, y, 0.535, 0.34, 0.20, 0.04, 0.02), aa));

    put(rose, fillCov(sdCircle(x, y, 0.445, 0.615, 0.10), aa));
    put(tile, fillCov(sdRoundRect(x, y, 0.58, 0.50, 0.24, 0.23, 0.065), aa));
    put(hex("#ffd27a"), fillCov(sdRoundRect(x, y, 0.745, 0.535, 0.038, 0.038, 0.01), aa));
  });
}

// ---- Tray icon (44x44 crisp statusbar glyph) ---------------------------------
type TrayMode = "idle" | "connected" | "attention" | "paused";

function renderTrayIcon(size: number, mode: TrayMode, template: boolean): Uint8Array {
  const stroke = hex("#ffffff", mode === "paused" ? 135 : 245);
  const dim = hex("#ffffff", mode === "paused" ? 95 : 155);
  const badgeColor = template
    ? hex("#ffffff", 255)
    : mode === "connected"
      ? hex("#9ee6c3", 255)
      : mode === "attention"
        ? hex("#ffd27a", 255)
        : hex("#a1a1aa", 200);

  return render(size, (x, y, aa, put) => {
    const strokeW = 0.045;
    // Tablet outline
    const body = sdRoundRect(x, y, 0.09, 0.18, 0.82, 0.64, 0.13);
    put(stroke, fillCov(Math.abs(body) - strokeW, aa));

    // Left rail divider
    const div = sdRoundRect(x, y, 0.31, 0.23, 0.055, 0.54, 0.02);
    put(dim, fillCov(div, aa));

    if (mode === "paused") {
      // Two pause bars inside the main area
      put(stroke, fillCov(sdRoundRect(x, y, 0.48, 0.36, 0.085, 0.28, 0.03), aa));
      put(stroke, fillCov(sdRoundRect(x, y, 0.64, 0.36, 0.085, 0.28, 0.03), aa));
      return;
    }

    // 2x2 rounded deck tiles on the right
    const fillMain = mode === "connected" || mode === "attention";
    put(fillMain ? stroke : dim, fillCov(sdRoundRect(x, y, 0.43, 0.31, 0.17, 0.15, 0.055), aa));
    put(dim, fillCov(sdRoundRect(x, y, 0.65, 0.31, 0.16, 0.15, 0.055), aa));
    put(dim, fillCov(sdRoundRect(x, y, 0.43, 0.53, 0.17, 0.15, 0.055), aa));
    put(fillMain ? stroke : dim, fillCov(sdRoundRect(x, y, 0.65, 0.53, 0.16, 0.15, 0.055), aa));

    // Status pip in the rail (or bold attention dot at top-right)
    if (mode === "connected") {
      put(badgeColor, fillCov(sdCircle(x, y, 0.20, 0.64, 0.068), aa));
    } else if (mode === "attention") {
      // Cutout ring + bright pip at top-right corner
      put(badgeColor, fillCov(sdCircle(x, y, 0.83, 0.22, 0.135), aa));
    }
  });
}

// Write app icons
const p32 = encodePngRgba(renderAppIcon(32), 32, 32);
const p128 = encodePngRgba(renderAppIcon(128), 128, 128);
const p256 = encodePngRgba(renderAppIcon(256), 256, 256);
const p512 = encodePngRgba(renderAppIcon(512), 512, 512);

writeFileSync(join(OUT, "32x32.png"), p32);
writeFileSync(join(OUT, "128x128.png"), p128);
writeFileSync(join(OUT, "128x128@2x.png"), p256);
writeFileSync(join(OUT, "icon.png"), p512);
writeFileSync(
  join(OUT, "icon.icns"),
  encodeIcns([
    { type: "ic07", png: p128 },
    { type: "ic08", png: p256 },
    { type: "ic09", png: p512 },
  ]),
);

// Write tray icons (color for Linux, monochrome template for macOS)
for (const mode of ["idle", "connected", "attention", "paused"] as const) {
  writeFileSync(join(OUT, `tray-${mode}.png`), encodePngRgba(renderTrayIcon(44, mode, false), 44, 44));
  writeFileSync(join(OUT, `tray-template-${mode}.png`), encodePngRgba(renderTrayIcon(44, mode, true), 44, 44));
}

console.log(`generated PocketDeck app & tray icons in ${OUT}`);
