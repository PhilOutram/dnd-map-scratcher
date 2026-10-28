// Fog of war state and rendering.
//
// The fog is a low-resolution bitmask held in the map image's OWN coordinate space,
// never the canvas's. That is the whole trick: both the GM and every player share one
// mask space, and each device maps mask space onto its own viewport independently. No
// device ever needs to know another device's screen size or aspect ratio.
//
// The mask is deliberately coarse. Drawn scaled up onto the canvas with smoothing on,
// a coarse mask gives soft, feathered fog edges for free - which looks better than the
// hard circles a full-resolution mask would produce, and makes the wire payload tiny.

// Longest side of the mask, in cells. 256 keeps the whole mask under 64K cells, so a
// full resend is a few hundred bytes once run-length encoded.
const MASK_MAX_SIDE = 256;

// Fog colours. The GM sees through their fog so they can plan ahead; players must not.
const GM_FOG = { r: 12, g: 16, b: 28, a: 158 };
const PLAYER_FOG = { r: 6, g: 8, b: 14, a: 255 };

// Brush radius limits, as a fraction of the mask's longest side.
export const BRUSH_MIN_FRAC = 0.012;
export const BRUSH_MAX_FRAC = 0.16;
export const BRUSH_DEFAULT_FRAC = 0.045;

// How many strokes of history to keep for undo.
const UNDO_DEPTH = 40;

export const FOG = 0;
export const REVEALED = 1;

// Pick a mask size that matches the image's aspect ratio, longest side MASK_MAX_SIDE.
export function maskDimsFor(imageWidth, imageHeight) {
  const ratio = imageWidth / imageHeight;
  if (ratio >= 1) {
    return { w: MASK_MAX_SIDE, h: Math.max(1, Math.round(MASK_MAX_SIDE / ratio)) };
  }
  return { w: Math.max(1, Math.round(MASK_MAX_SIDE * ratio)), h: MASK_MAX_SIDE };
}

export function createMask(w, h) {
  return { w, h, cells: new Uint8Array(w * h) };
}

export function cloneMask(mask) {
  return { w: mask.w, h: mask.h, cells: new Uint8Array(mask.cells) };
}

// Paint a filled circle of `value` into the mask. Returns true if any cell changed, so
// callers can skip sending a no-op stroke over the wire.
export function paintCircle(mask, cx, cy, radius, value) {
  const minX = Math.max(0, Math.floor(cx - radius));
  const maxX = Math.min(mask.w - 1, Math.ceil(cx + radius));
  const minY = Math.max(0, Math.floor(cy - radius));
  const maxY = Math.min(mask.h - 1, Math.ceil(cy + radius));
  const rSquared = radius * radius;
  let changed = false;

  for (let y = minY; y <= maxY; y++) {
    const dy = y - cy;
    const rowStart = y * mask.w;
    for (let x = minX; x <= maxX; x++) {
      const dx = x - cx;
      if (dx * dx + dy * dy > rSquared) continue;
      const i = rowStart + x;
      if (mask.cells[i] !== value) {
        mask.cells[i] = value;
        changed = true;
      }
    }
  }
  return changed;
}

export function fillMask(mask, value) {
  mask.cells.fill(value);
}

//// Wire encoding ////////////////////////////////////////////////////////////////////
// Run-length encoding with varint run lengths. Runs always alternate and always start
// with FOG, so a leading zero-length run encodes "starts revealed". Typical fog is a
// handful of large blobs, so this compresses a 64K-cell mask to a few hundred bytes.

function pushVarint(out, n) {
  let value = n;
  while (value >= 0x80) {
    out.push((value & 0x7f) | 0x80);
    value = Math.floor(value / 128);
  }
  out.push(value);
}

export function encodeMask(mask) {
  const out = [];
  pushVarint(out, mask.w);
  pushVarint(out, mask.h);

  const total = mask.cells.length;
  let expected = FOG;
  let i = 0;
  while (i < total) {
    let run = 0;
    while (i + run < total && mask.cells[i + run] === expected) run++;
    pushVarint(out, run);
    i += run;
    expected = expected === FOG ? REVEALED : FOG;
  }
  return new Uint8Array(out);
}

export function decodeMask(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let pos = 0;
  const readVarint = () => {
    let result = 0;
    let shift = 1;
    for (;;) {
      const byte = data[pos++];
      result += (byte & 0x7f) * shift;
      if ((byte & 0x80) === 0) return result;
      shift *= 128;
    }
  };

  const w = readVarint();
  const h = readVarint();
  const mask = createMask(w, h);
  const total = w * h;

  let value = FOG;
  let i = 0;
  while (i < total && pos < data.length) {
    const run = readVarint();
    if (value === REVEALED && run > 0) mask.cells.fill(REVEALED, i, Math.min(total, i + run));
    i += run;
    value = value === FOG ? REVEALED : FOG;
  }
  return mask;
}

//// Rendering ////////////////////////////////////////////////////////////////////////

// Builds and caches an offscreen canvas at mask resolution. The main renderer draws it
// stretched over the map, so the upscale blur becomes the fog's soft edge.
export class FogLayer {
  constructor(role) {
    this.colour = role === "gm" ? GM_FOG : PLAYER_FOG;
    this.canvas = document.createElement("canvas");
    this.ctx = this.canvas.getContext("2d", { willReadFrequently: true });
    this.dirty = true;
    this.width = 0;
    this.height = 0;
  }

  markDirty() {
    this.dirty = true;
  }

  // Re-paint the offscreen canvas from the mask, but only when something changed.
  refresh(mask) {
    if (!this.dirty && this.width === mask.w && this.height === mask.h) return;

    if (this.width !== mask.w || this.height !== mask.h) {
      this.canvas.width = mask.w;
      this.canvas.height = mask.h;
      this.width = mask.w;
      this.height = mask.h;
    }

    const image = this.ctx.createImageData(mask.w, mask.h);
    const pixels = image.data;
    const { r, g, b, a } = this.colour;
    for (let i = 0; i < mask.cells.length; i++) {
      const p = i * 4;
      if (mask.cells[i] === FOG) {
        pixels[p] = r;
        pixels[p + 1] = g;
        pixels[p + 2] = b;
        pixels[p + 3] = a;
      } else {
        pixels[p + 3] = 0;
      }
    }
    this.ctx.putImageData(image, 0, 0);
    this.dirty = false;
  }
}

//// Undo history /////////////////////////////////////////////////////////////////////
// Snapshots rather than inverse operations: a mask is at most 64KB, UNDO_DEPTH of them
// is a couple of megabytes, and snapshots cannot drift out of step with the live mask.

export class UndoStack {
  constructor() {
    this.snapshots = [];
  }

  push(mask) {
    this.snapshots.push(new Uint8Array(mask.cells));
    if (this.snapshots.length > UNDO_DEPTH) this.snapshots.shift();
  }

  // Restores the most recent snapshot into `mask`. Returns false when empty.
  pop(mask) {
    const previous = this.snapshots.pop();
    if (!previous || previous.length !== mask.cells.length) return false;
    mask.cells.set(previous);
    return true;
  }

  get depth() {
    return this.snapshots.length;
  }

  clear() {
    this.snapshots.length = 0;
  }
}
