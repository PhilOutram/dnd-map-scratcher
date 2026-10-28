// Map image loading and the viewport transform.
//
// Everything on screen is positioned in MASK SPACE (see fog.js) and converted to screen
// pixels by the Viewport below. Mask space is proportional to the image, so one
// transform serves the map, the fog and the pointer.

// Longest side we keep. A map wider than this is downscaled once, on load, and the
// downscaled version is what the GM draws AND what goes to the players - so every
// device is looking at identical pixels. 2048 is past the point any tablet resolves.
const MAP_MAX_SIDE = 2048;

// Re-encode quality for the downscaled copy that crosses the wire.
const JPEG_QUALITY = 0.82;

// Zoom limits, as a multiple of the "whole map fits on screen" scale.
const ZOOM_MIN = 1;
const ZOOM_MAX = 8;

// How much of the map must stay on screen when panning, as a fraction of the canvas.
const PAN_KEEP_VISIBLE = 0.25;

export const MAP_MIME = "image/jpeg";

// Load a user-picked file, downscale if needed, and return both the drawable bitmap and
// the bytes to send to players.
export async function loadMapFromFile(file) {
  const sourceBitmap = await createImageBitmap(file);
  const longest = Math.max(sourceBitmap.width, sourceBitmap.height);

  if (longest <= MAP_MAX_SIDE) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    return { bitmap: sourceBitmap, bytes, mime: file.type || MAP_MIME };
  }

  const factor = MAP_MAX_SIDE / longest;
  const width = Math.round(sourceBitmap.width * factor);
  const height = Math.round(sourceBitmap.height * factor);

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(sourceBitmap, 0, 0, width, height);
  sourceBitmap.close?.();

  const blob = await new Promise((resolve) => canvas.toBlob(resolve, MAP_MIME, JPEG_QUALITY));
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const bitmap = await createImageBitmap(blob);
  return { bitmap, bytes, mime: MAP_MIME };
}

// Rebuild a bitmap from bytes received over the wire.
export async function bitmapFromBytes(bytes, mime) {
  const blob = new Blob([bytes], { type: mime || MAP_MIME });
  return createImageBitmap(blob);
}

export class Viewport {
  constructor() {
    this.scale = 1;      // screen pixels per mask cell
    this.offsetX = 0;    // screen x of mask-space origin
    this.offsetY = 0;
    this.baseScale = 1;  // the "whole map visible" scale, recomputed on resize
  }

  // Fit the whole mask inside the canvas and centre it.
  fit(canvasWidth, canvasHeight, maskWidth, maskHeight) {
    const scale = Math.min(canvasWidth / maskWidth, canvasHeight / maskHeight);
    this.baseScale = scale;
    this.scale = scale;
    this.offsetX = (canvasWidth - maskWidth * scale) / 2;
    this.offsetY = (canvasHeight - maskHeight * scale) / 2;
  }

  // Keep the current zoom factor but recompute for a new canvas size, so a rotation or
  // a resize does not throw the view away.
  reflow(canvasWidth, canvasHeight, maskWidth, maskHeight) {
    const previousZoom = this.baseScale > 0 ? this.scale / this.baseScale : 1;
    const focusX = canvasWidth / 2;
    const focusY = canvasHeight / 2;
    const maskFocus = this.screenToMask(focusX, focusY);
    this.baseScale = Math.min(canvasWidth / maskWidth, canvasHeight / maskHeight);
    this.scale = this.baseScale * previousZoom;
    this.offsetX = focusX - maskFocus.x * this.scale;
    this.offsetY = focusY - maskFocus.y * this.scale;
    this.clamp(canvasWidth, canvasHeight, maskWidth, maskHeight);
  }

  screenToMask(screenX, screenY) {
    return {
      x: (screenX - this.offsetX) / this.scale,
      y: (screenY - this.offsetY) / this.scale,
    };
  }

  // The on-screen rectangle the whole mask (and so the whole map) occupies.
  rectOnScreen(maskWidth, maskHeight) {
    return {
      x: this.offsetX,
      y: this.offsetY,
      w: maskWidth * this.scale,
      h: maskHeight * this.scale,
    };
  }

  get zoom() {
    return this.baseScale > 0 ? this.scale / this.baseScale : 1;
  }

  // Zoom about a screen point, so pinch and wheel both keep that point still.
  zoomAt(screenX, screenY, factor, canvasWidth, canvasHeight, maskWidth, maskHeight) {
    const target = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, this.zoom * factor));
    const nextScale = this.baseScale * target;
    if (nextScale === this.scale) return;

    const before = this.screenToMask(screenX, screenY);
    this.scale = nextScale;
    this.offsetX = screenX - before.x * this.scale;
    this.offsetY = screenY - before.y * this.scale;
    this.clamp(canvasWidth, canvasHeight, maskWidth, maskHeight);
  }

  panBy(dx, dy, canvasWidth, canvasHeight, maskWidth, maskHeight) {
    this.offsetX += dx;
    this.offsetY += dy;
    this.clamp(canvasWidth, canvasHeight, maskWidth, maskHeight);
  }

  // Stop the map being dragged off into empty space. When the map is smaller than the
  // canvas on an axis it stays centred on that axis instead.
  clamp(canvasWidth, canvasHeight, maskWidth, maskHeight) {
    const mapWidth = maskWidth * this.scale;
    const mapHeight = maskHeight * this.scale;
    const keepX = canvasWidth * PAN_KEEP_VISIBLE;
    const keepY = canvasHeight * PAN_KEEP_VISIBLE;

    if (mapWidth <= canvasWidth) {
      this.offsetX = (canvasWidth - mapWidth) / 2;
    } else {
      this.offsetX = Math.min(canvasWidth - keepX, Math.max(keepX - mapWidth, this.offsetX));
    }

    if (mapHeight <= canvasHeight) {
      this.offsetY = (canvasHeight - mapHeight) / 2;
    } else {
      this.offsetY = Math.min(canvasHeight - keepY, Math.max(keepY - mapHeight, this.offsetY));
    }
  }
}
