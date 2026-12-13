/** Run with node scripts/make-finish-textures.mjs. All patterns are original periodic functions.
 * These are linear data maps. R = relative brightness / 2, G = roughness, BA = signed relief.
 * Bake the expensive part once, including height differences across the edges of every repeat. */
import { mkdir } from "node:fs/promises";
import sharp from "sharp";

const output = new URL("../public/finishes/", import.meta.url);
await mkdir(output, { recursive: true });

const mod = (x, period) => ((x % period) + period) % period;
const fract = x => x - Math.floor(x);
const edge = x => Math.abs(fract(x + 0.5) - 0.5);
const clamp = x => Math.max(0, Math.min(1, x));
const mix = (a, b, t) => a + (b - a) * t;
const fade = x => x * x * (3 - 2 * x);
const tau = Math.PI * 2;
const tileMapSize = 512;
const tileBevelScale = 70;
const linearToSrgb = value => value <= 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055;

function hash(x, y, seed = 0) {
  let n = Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1376312589);
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

function noise(u, v, w, h = w, seed = 0) {
  const x = u * w, y = v * h;
  const i = Math.floor(x), j = Math.floor(y);
  const a = mod(i, w), b = mod(j, h), c = (a + 1) % w, d = (b + 1) % h;
  const f = fade(x - i);
  return mix(mix(hash(a, b, seed), hash(c, b, seed), f),
    mix(hash(a, d, seed), hash(c, d, seed), f), fade(y - j)) - 0.5;
}

// Staggered tongue-and-groove boards. Long earlywood bands bend around small darker knots.
function pine(u, v, cladding) {
  const rows = cladding ? 6 : 18, cols = cladding ? 1 : 2;
  const y = v * rows, row = Math.floor(y);
  const x = u * cols + hash(row, 0) * 0.78;
  const k = Math.floor(x) % cols + row * cols;
  const a = fract(x), b = fract(y);
  const dx = (a - 0.15 - hash(k, 2) * 0.7) * (6 + hash(k, 8) * 5);
  const dy = b - 0.2 - hash(k, 3) * 0.6 + dx * (hash(k, 9) - 0.5) * 0.32;
  const d = Math.sqrt(dx * dx + dy * dy) / (0.57 + hash(k, 10) * 0.73);
  const knot = hash(k, 4) < 0.45 ? Math.exp(-d * d * 15) : 0;
  const bend = Math.sin(tau * (a + hash(k, 11)));
  const wave = b + 0.095 * noise(u, v, 6, rows * 2) + 0.036 * bend - dy * knot;
  // A cut closer to the pith has wider, arching rings. Vary that cut between boards.
  const pith = wave - hash(k, 12) * 1.65;
  const radius = Math.sqrt(pith * pith + (0.12 + 0.24 * hash(k, 13) + 0.11 * bend) ** 2);
  const grain = Math.sin(tau * (radius * (9 + hash(k, 5) * 7) + hash(k, 6)
    + 0.28 * Math.sin(9 * wave) + 0.35 * noise(u, v, 15, rows * 6)));
  const lateWood = (grain * 0.5 + 0.5) ** 5;
  const streak = noise(u, v, 14, 320) * 0.13 + noise(u, v, 30, 140) * 0.08;
  const seam = fade(clamp(Math.min(edge(y) * (cladding ? 24 : 38), cladding ? 1 : edge(x) * 250)));
  const heart = knot * (0.16 + 0.55 * Math.exp(-d * d * 145) + 0.13 * Math.cos(d * 96));
  const l = 1.05 + (hash(k, 7) - 0.5) * 0.19 + streak - lateWood * 0.135 - heart;
  return [l * mix(0.55, 1, seam), (cladding ? 0.8 : 0.71) + lateWood * 0.06 + streak,
    seam * 0.23 + streak * 0.24 - lateWood * 0.018 - heart * 0.16];
}

function pattern(kind, u, v, grit) {
  if (kind === "pine") return pine(u, v, false);
  if (kind === "cladding") return pine(v, u, true);
  const broad = noise(u, v, 6), fine = noise(u, v, 45);
  const cloud = broad * 0.44 + noise(u, v, 15) * 0.32 + fine * 0.24;
  if (kind === "roof") {
    const roll = Math.cos(tau * u * 6);
    const lip = Math.exp(-fract(6 * v) * 24);
    return [1.01 + roll * 0.10 - lip * 0.32 + cloud * 0.09, 0.86 + fine * 0.1, roll * 0.72 - lip * 0.58];
  }
  if (kind === "tile" || kind === "tile-dark-grout" || kind === "brick" || kind === "stone") {
    const darkGrout = kind === "tile-dark-grout";
    const brick = kind === "brick", ceramic = kind === "tile" || darkGrout;
    const rows = brick ? 8 : 4, cols = brick ? 3 : 4;
    const y = v * rows, x = u * cols + (brick && Math.floor(y) % 2 ? 0.5 : 0);
    const face = hash(Math.floor(x) % cols, Math.floor(y)) - 0.5;
    const edgeDistance = Math.min(edge(y) * (brick ? 14 : ceramic ? tileBevelScale : 43),
      edge(x) * (brick ? 38 : ceramic ? tileBevelScale : 43));
    const bevel = fade(clamp(edgeDistance + (ceramic ? 0 : fine * 0.35)));
    const fleck = ceramic ? cloud * 0.08 + grit * 0.025 : cloud * 0.28 + grit * 0.16;
    const l = 1.02 + face * (ceramic ? 0.055 : 0.17) + fleck;
    // Grout centres straddle two texels. Give both the full grout colour and keep
    // the outer edge of the bevel in place. A linear value of 0.1 is about #595959 on white.
    const halfTexel = 0.5 * rows * tileBevelScale / tileMapSize;
    const colorBlend = darkGrout ? fade(clamp((edgeDistance - halfTexel) / (1 - halfTexel))) : bevel;
    const grout = darkGrout ? 0.1 : brick ? 0.74 : 0.63;
    return [mix(grout, l, colorBlend), 0.96 - bevel * (ceramic ? 0.06 : 0.11) + fleck * 0.2,
      bevel * (ceramic ? 0.14 : 0.31) + fleck * (ceramic ? 0.18 : 0.52)];
  }
  const [fleck, roughness, height] = {
    paint: [grit * 0.036 + fine * 0.018, 0.9, 0.03],
    plaster: [grit * 0.085 + fine * 0.06 + cloud * 0.08, 0.94, 0.075],
    concrete: [grit * 0.13 + cloud * 0.29, 0.89, 0.065],
    asphalt: [grit * 0.39 + fine * 0.2 + broad * 0.13, 0.94, 0.14],
    grass: [grit * 0.52 + cloud * 0.46 + noise(u, v, 210, 96) * 0.27, 0.94, 0.23],
  }[kind];
  return [1 + fleck, roughness - fleck * 0.14, (grit + fine) * height];
}

for (const [kind, width, height = width] of [
  ["pine", 1024], ["tile", tileMapSize], ["tile-dark-grout", tileMapSize],
  ["brick", 512], ["stone", 512], ["cladding", 256, 512],
  ["roof", 256], ["grass", 512], ["asphalt", 256], ["paint", 128], ["plaster", 256], ["concrete", 256],
]) {
  const rgba = Buffer.alloc(width * height * 4);
  const heights = new Float32Array(width * height);
  const sample = (x, y) => heights[mod(y, height) * width + mod(x, width)];
  const byte = value => Math.round(clamp(value) * 255);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const p = y * width + x;
    const [l, roughness, z] = pattern(kind, (x + 0.5) / width, (y + 0.5) / height, hash(x, y, 42) - 0.5);
    rgba[4 * p] = byte(l * 0.5);
    rgba[4 * p + 1] = byte(roughness);
    heights[p] = z;
  }
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const p = y * width + x;
    rgba[4 * p + 2] = byte(0.5 + (sample(x - 1, y) - sample(x + 1, y)) * 0.5);
    rgba[4 * p + 3] = byte(0.5 + (sample(x, y - 1) - sample(x, y + 1)) * 0.5);
  }
  await sharp(rgba, { raw: { width, height, channels: 4 } }).png().toFile(new URL(kind + ".png", output).pathname);
  // The inspector can preview the real grain over its colour chip without decoding a full map.
  const swatch = Buffer.alloc(width * height);
  for (let p = 0; p < swatch.length; p++) {
    const packedBrightness = rgba[p * 4] / 255;
    swatch[p] = byte(kind === "tile-dark-grout"
      ? linearToSrgb(2 * packedBrightness)
      : 0.5 + (packedBrightness - 0.5) * 2.4);
  }
  await sharp(swatch, { raw: { width, height, channels: 1 } })
    .resize({ width: 192, height: 192, fit: "inside", withoutEnlargement: true })
    .toColourspace("b-w").png().toFile(new URL(kind + "-swatch.png", output).pathname);
}
