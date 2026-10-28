// DnD Map Scratcher - one app, two roles.
//
// The Games Master loads a map, and scratching it reveals the map on every player's
// screen. The GM's device is the host: it owns the map and the fog, and pushes both
// straight to the players over WebRTC. See net.js for why that means no backend.

import { VERSION, CHANGELOG } from "./version.js";
import {
  FOG,
  REVEALED,
  FogLayer,
  UndoStack,
  BRUSH_MIN_FRAC,
  BRUSH_MAX_FRAC,
  BRUSH_DEFAULT_FRAC,
  createMask,
  encodeMask,
  decodeMask,
  fillMask,
  maskDimsFor,
  paintCircle,
} from "./fog.js";
import { Viewport, loadMapFromFile, bitmapFromBytes } from "./mapimg.js";
import {
  HostSession,
  GuestSession,
  parseRoomCode,
  isCompleteCode,
} from "./net.js";

// A pinch is only treated as a zoom once the finger distance changes by more than this
// fraction, so resting a second finger down does not jerk the view.
const PINCH_DEADZONE = 0.01;

// Wheel zoom step per notch.
const WHEEL_ZOOM_STEP = 1.12;

// Scratching interpolates along the pointer path in steps of radius * this, so a fast
// drag paints a continuous band instead of a dotted line.
const STROKE_STEP_FRAC = 0.4;

// How long the GM's tap marker stays on the players' screens.
const PING_LIFETIME_MS = 2200;

// How long a status toast stays up.
const TOAST_MS = 2600;

const $ = (id) => document.getElementById(id);

const screens = {
  role: $("screen-role"),
  join: $("screen-join"),
  gm: $("screen-gm"),
  player: $("screen-player"),
};

function showScreen(name) {
  for (const [key, element] of Object.entries(screens)) {
    element.hidden = key !== name;
  }
  document.body.classList.toggle("is-staged", name === "gm" || name === "player");
}

//// Shared stage /////////////////////////////////////////////////////////////////////

// Draws the map with the fog on top, and turns pointer input into either a scratch or a
// pan/pinch. Used by both roles; `canScratch` is what separates them.
class MapStage {
  constructor(canvas, role, hooks = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.hooks = hooks;
    this.canScratch = role === "gm";

    this.bitmap = null;
    this.mask = createMask(1, 1);
    this.viewport = new Viewport();
    this.layers = { gm: new FogLayer("gm"), player: new FogLayer("player") };
    this.activeLayer = role === "gm" ? "gm" : "player";

    this.brushFrac = BRUSH_DEFAULT_FRAC;
    this.paintValue = REVEALED;
    this.pointers = new Map();
    this.strokeLast = null;
    this.pinch = null;
    this.ping = null;
    this.needsRender = false;
    this.fitted = false;

    this.cssWidth = 0;
    this.cssHeight = 0;

    this.bindPointerEvents();
    this.observeSize();
  }

  get brushRadius() {
    return this.brushFrac * Math.max(this.mask.w, this.mask.h);
  }

  setFogRole(role) {
    this.activeLayer = role;
    this.layers[role].markDirty();
    this.invalidate();
  }

  setMap(bitmap, mask) {
    this.bitmap = bitmap;
    this.mask = mask;
    this.layers.gm.markDirty();
    this.layers.player.markDirty();
    this.fitted = false;
    this.resize();
  }

  replaceMask(mask) {
    this.mask = mask;
    this.layers.gm.markDirty();
    this.layers.player.markDirty();
    this.invalidate();
  }

  maskChanged() {
    this.layers.gm.markDirty();
    this.layers.player.markDirty();
    this.invalidate();
  }

  observeSize() {
    const parent = this.canvas.parentElement;
    const observer = new ResizeObserver(() => this.resize());
    observer.observe(parent);
  }

  resize() {
    const parent = this.canvas.parentElement;
    const width = parent.clientWidth;
    const height = parent.clientHeight;
    if (width === 0 || height === 0) return;

    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(width * dpr);
    this.canvas.height = Math.round(height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.cssWidth = width;
    this.cssHeight = height;

    if (!this.fitted && this.bitmap) {
      this.viewport.fit(width, height, this.mask.w, this.mask.h);
      this.fitted = true;
    } else if (this.bitmap) {
      this.viewport.reflow(width, height, this.mask.w, this.mask.h);
    }
    this.invalidate();
  }

  invalidate() {
    if (this.needsRender) return;
    this.needsRender = true;
    requestAnimationFrame(() => {
      this.needsRender = false;
      this.render();
    });
  }

  render() {
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.cssWidth, this.cssHeight);
    if (!this.bitmap) return;

    const rect = this.viewport.rectOnScreen(this.mask.w, this.mask.h);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(this.bitmap, rect.x, rect.y, rect.w, rect.h);

    // The fog is a coarse mask drawn stretched over the map. The upscale blur is what
    // gives it a soft edge, so no extra feathering pass is needed.
    const layer = this.layers[this.activeLayer];
    layer.refresh(this.mask);
    ctx.drawImage(layer.canvas, rect.x, rect.y, rect.w, rect.h);

    if (this.ping) this.drawPing(ctx, rect);
  }

  drawPing(ctx, rect) {
    const age = performance.now() - this.ping.at;
    if (age > PING_LIFETIME_MS) {
      this.ping = null;
      return;
    }
    const progress = age / PING_LIFETIME_MS;
    const screenX = rect.x + this.ping.x * this.viewport.scale;
    const screenY = rect.y + this.ping.y * this.viewport.scale;
    const radius = 10 + progress * 26;

    ctx.save();
    ctx.globalAlpha = 1 - progress;
    ctx.strokeStyle = "#e0a63c";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(screenX, screenY, radius, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
    this.invalidate();
  }

  showPing(x, y) {
    this.ping = { x, y, at: performance.now() };
    this.invalidate();
  }

  //// Input //////////////////////////////////////////////////////////////////////////

  bindPointerEvents() {
    const canvas = this.canvas;
    canvas.addEventListener("pointerdown", (e) => this.onPointerDown(e));
    canvas.addEventListener("pointermove", (e) => this.onPointerMove(e));
    canvas.addEventListener("pointerup", (e) => this.onPointerUp(e));
    canvas.addEventListener("pointercancel", (e) => this.onPointerUp(e));
    canvas.addEventListener("wheel", (e) => this.onWheel(e), { passive: false });
    canvas.addEventListener("contextmenu", (e) => e.preventDefault());
  }

  localPoint(event) {
    const bounds = this.canvas.getBoundingClientRect();
    return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
  }

  onPointerDown(event) {
    if (!this.bitmap) return;
    // Capture keeps a stroke alive if the finger slides off the canvas. It throws when
    // the pointer has already been released, which must not kill the stroke handler.
    try {
      this.canvas.setPointerCapture?.(event.pointerId);
    } catch {
      /* no capture available; the stroke still works, it just ends at the edge */
    }
    const point = this.localPoint(event);
    this.pointers.set(event.pointerId, point);

    if (this.pointers.size === 2) {
      // A second finger means pan/pinch, so abandon any stroke in progress.
      this.strokeLast = null;
      this.beginPinch();
      return;
    }

    if (this.pointers.size === 1 && this.canScratch) {
      this.hooks.onStrokeStart?.();
      const maskPoint = this.viewport.screenToMask(point.x, point.y);
      this.strokeLast = maskPoint;
      this.paintAt(maskPoint.x, maskPoint.y);
    }
  }

  onPointerMove(event) {
    if (!this.pointers.has(event.pointerId)) return;
    const point = this.localPoint(event);
    const previous = this.pointers.get(event.pointerId);
    this.pointers.set(event.pointerId, point);

    if (this.pointers.size >= 2) {
      this.updatePinch();
      return;
    }

    if (this.canScratch && this.strokeLast) {
      const maskPoint = this.viewport.screenToMask(point.x, point.y);
      this.paintLine(this.strokeLast, maskPoint);
      this.strokeLast = maskPoint;
      return;
    }

    // Single finger with no scratching: pan.
    this.viewport.panBy(
      point.x - previous.x,
      point.y - previous.y,
      this.cssWidth,
      this.cssHeight,
      this.mask.w,
      this.mask.h
    );
    this.invalidate();
  }

  onPointerUp(event) {
    this.pointers.delete(event.pointerId);
    if (this.pointers.size < 2) this.pinch = null;
    if (this.pointers.size === 0) {
      this.strokeLast = null;
      this.hooks.onStrokeEnd?.();
    }
  }

  beginPinch() {
    const [a, b] = [...this.pointers.values()];
    this.pinch = {
      distance: Math.hypot(a.x - b.x, a.y - b.y),
      centre: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
    };
  }

  updatePinch() {
    if (!this.pinch) {
      this.beginPinch();
      return;
    }
    const [a, b] = [...this.pointers.values()];
    const distance = Math.hypot(a.x - b.x, a.y - b.y);
    const centre = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };

    this.viewport.panBy(
      centre.x - this.pinch.centre.x,
      centre.y - this.pinch.centre.y,
      this.cssWidth,
      this.cssHeight,
      this.mask.w,
      this.mask.h
    );

    const ratio = distance / this.pinch.distance;
    if (Math.abs(ratio - 1) > PINCH_DEADZONE) {
      this.viewport.zoomAt(
        centre.x,
        centre.y,
        ratio,
        this.cssWidth,
        this.cssHeight,
        this.mask.w,
        this.mask.h
      );
    }

    this.pinch = { distance, centre };
    this.invalidate();
  }

  onWheel(event) {
    if (!this.bitmap) return;
    event.preventDefault();
    const point = this.localPoint(event);
    const factor = event.deltaY < 0 ? WHEEL_ZOOM_STEP : 1 / WHEEL_ZOOM_STEP;
    this.viewport.zoomAt(
      point.x,
      point.y,
      factor,
      this.cssWidth,
      this.cssHeight,
      this.mask.w,
      this.mask.h
    );
    this.invalidate();
  }

  paintAt(x, y) {
    const radius = this.brushRadius;
    if (paintCircle(this.mask, x, y, radius, this.paintValue)) {
      this.maskChanged();
      this.hooks.onPainted?.(x, y, radius, this.paintValue);
    }
  }

  // Walk from `from` to `to` in small steps so fast drags stay continuous.
  paintLine(from, to) {
    const radius = this.brushRadius;
    const distance = Math.hypot(to.x - from.x, to.y - from.y);
    const step = Math.max(0.5, radius * STROKE_STEP_FRAC);
    const count = Math.max(1, Math.ceil(distance / step));
    for (let i = 1; i <= count; i++) {
      const t = i / count;
      this.paintAt(from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t);
    }
  }
}

//// Games Master /////////////////////////////////////////////////////////////////////

const gm = {
  stage: null,
  host: null,
  undo: new UndoStack(),
  mapBytes: null,
  mapMime: null,
  previewing: false,
};

function gmSnapshot() {
  if (!gm.mapBytes || !gm.stage?.bitmap) return null;
  return {
    mapBytes: gm.mapBytes,
    mapMime: gm.mapMime,
    maskBytes: encodeMask(gm.stage.mask),
  };
}

function startGm() {
  showScreen("gm");

  if (!gm.stage) {
    gm.stage = new MapStage($("gm-canvas"), "gm", {
      onStrokeStart: () => {
        gm.undo.push(gm.stage.mask);
        refreshUndoButton();
      },
      onStrokeEnd: () => gm.host?.flushOps(),
      onPainted: (x, y, radius, value) => gm.host?.queueOp(x, y, radius, value),
    });
    wireGmControls();
  }

  if (!gm.host) {
    gm.host = new HostSession({
      onCode: (code) => {
        $("gm-code").textContent = code;
        $("sheet-code").textContent = code;
        drawJoinQr(code);
      },
      onPeerCount: (count) => {
        $("gm-players").textContent = count === 1 ? "1 player" : `${count} players`;
      },
      onError: (message) => window.alert(message),
    });
    gm.host.start(gmSnapshot).catch((err) => window.alert(err.message));
  }
}

function wireGmControls() {
  const fileInput = $("map-file");

  $("gm-load-first").addEventListener("click", () => fileInput.click());
  $("menu-load").addEventListener("click", () => {
    closeSheet("menu-sheet");
    fileInput.click();
  });

  fileInput.addEventListener("change", async () => {
    const file = fileInput.files?.[0];
    fileInput.value = "";
    if (!file) return;
    await loadGmMap(file);
  });

  $("tool-reveal").addEventListener("click", () => setTool(REVEALED));
  $("tool-hide").addEventListener("click", () => setTool(FOG));

  const brush = $("brush-size");
  brush.addEventListener("input", () => {
    const t = Number(brush.value) / 100;
    gm.stage.brushFrac = BRUSH_MIN_FRAC + (BRUSH_MAX_FRAC - BRUSH_MIN_FRAC) * t;
  });

  $("tool-undo").addEventListener("click", () => {
    if (!gm.undo.pop(gm.stage.mask)) return;
    gm.stage.maskChanged();
    gm.host?.sendMask(encodeMask(gm.stage.mask));
    refreshUndoButton();
  });

  $("gm-preview").addEventListener("click", () => {
    gm.previewing = !gm.previewing;
    $("gm-preview").setAttribute("aria-pressed", String(gm.previewing));
    gm.stage.setFogRole(gm.previewing ? "player" : "gm");
  });

  $("gm-room").addEventListener("click", () => openSheet("room-sheet"));
  $("room-close").addEventListener("click", () => closeSheet("room-sheet"));
  $("tool-menu").addEventListener("click", () => openSheet("menu-sheet"));
  $("menu-close").addEventListener("click", () => closeSheet("menu-sheet"));

  $("menu-refog").addEventListener("click", () => {
    closeSheet("menu-sheet");
    if (!gm.stage.bitmap) return;
    if (!window.confirm("Cover the whole map again? The players lose everything they saw.")) {
      return;
    }
    gm.undo.push(gm.stage.mask);
    fillMask(gm.stage.mask, FOG);
    gm.stage.maskChanged();
    gm.host?.sendMask(encodeMask(gm.stage.mask));
    refreshUndoButton();
  });

  $("menu-revealall").addEventListener("click", () => {
    closeSheet("menu-sheet");
    if (!gm.stage.bitmap) return;
    if (!window.confirm("Show the players the whole map?")) return;
    gm.undo.push(gm.stage.mask);
    fillMask(gm.stage.mask, REVEALED);
    gm.stage.maskChanged();
    gm.host?.sendMask(encodeMask(gm.stage.mask));
    refreshUndoButton();
  });

  $("menu-newcode").addEventListener("click", () => {
    closeSheet("menu-sheet");
    if (!window.confirm("Get a new code? Anyone already connected drops out.")) return;
    gm.host?.destroy();
    gm.host = null;
    $("gm-players").textContent = "0 players";
    startGm();
  });

  $("menu-leave").addEventListener("click", () => {
    closeSheet("menu-sheet");
    if (!window.confirm("Close the table and go back to the start?")) return;
    gm.host?.destroy();
    gm.host = null;
    showScreen("role");
  });
}

async function loadGmMap(file) {
  try {
    const { bitmap, bytes, mime } = await loadMapFromFile(file);
    const dims = maskDimsFor(bitmap.width, bitmap.height);
    const mask = createMask(dims.w, dims.h);

    gm.mapBytes = bytes;
    gm.mapMime = mime;
    gm.undo.clear();
    refreshUndoButton();
    gm.stage.setMap(bitmap, mask);
    $("gm-empty").hidden = true;

    // Push the new map and its fresh fog to everyone already at the table.
    await gm.host?.sendMapToAll();
  } catch (err) {
    window.alert(`That image would not open: ${err.message}`);
  }
}

function setTool(value) {
  gm.stage.paintValue = value;
  const revealing = value === REVEALED;
  $("tool-reveal").classList.toggle("is-active", revealing);
  $("tool-hide").classList.toggle("is-active", !revealing);
  $("tool-reveal").setAttribute("aria-pressed", String(revealing));
  $("tool-hide").setAttribute("aria-pressed", String(!revealing));
}

function refreshUndoButton() {
  $("tool-undo").disabled = gm.undo.depth === 0;
}

function drawJoinQr(code) {
  const url = `${location.origin}${location.pathname}?r=${code}`;
  $("sheet-host").textContent = `${location.host}${location.pathname}`;
  const target = $("sheet-qr");
  target.innerHTML = "";
  if (typeof window.qrcode !== "function") return;
  const qr = window.qrcode(0, "M");
  qr.addData(url);
  qr.make();
  target.innerHTML = qr.createSvgTag({ scalable: true, margin: 0 });
}

//// Player ///////////////////////////////////////////////////////////////////////////

const player = { stage: null, guest: null, toastTimer: null };

function startPlayer(code) {
  showScreen("player");

  if (!player.stage) {
    player.stage = new MapStage($("player-canvas"), "player");
  }

  player.guest = new GuestSession({
    onStatus: (status) => {
      if (status === "connected") {
        showToast("Connected to the table");
        $("player-waiting-text").textContent = "Waiting for the GM to load a map...";
      } else if (status === "lost") {
        showToast("Lost the table. Trying to get back...");
      }
    },
    onMapProgress: (fraction) => {
      const bar = $("player-progress");
      bar.hidden = fraction >= 1;
      $("player-progress-bar").style.width = `${Math.round(fraction * 100)}%`;
      if (fraction < 1) $("player-waiting-text").textContent = "Receiving the map...";
    },
    onMap: async (bytes, mime) => {
      try {
        const bitmap = await bitmapFromBytes(bytes, mime);
        const dims = maskDimsFor(bitmap.width, bitmap.height);
        // Keep whatever fog we already hold if it matches this map's shape, so a map
        // resend does not blank out progress; the host sends a fresh mask anyway.
        const existing = player.stage.mask;
        const mask =
          existing.w === dims.w && existing.h === dims.h
            ? existing
            : createMask(dims.w, dims.h);
        player.stage.setMap(bitmap, mask);
        $("player-waiting").hidden = true;
      } catch {
        showToast("That map would not open");
      }
    },
    onMask: (bytes) => {
      try {
        player.stage.replaceMask(decodeMask(bytes));
      } catch {
        /* a corrupt mask is not worth bothering the player about */
      }
    },
    onOps: (ops) => {
      let changed = false;
      for (const op of ops) {
        const [x, y, radius, value] = op;
        if (paintCircle(player.stage.mask, x, y, radius, value)) changed = true;
      }
      if (changed) player.stage.maskChanged();
    },
    onPing: (x, y) => player.stage.showPing(x, y),
    onError: (message) => {
      showToast(message);
      setJoinStatus(message, true);
      showScreen("join");
    },
  });

  player.guest.join(code).catch((err) => {
    setJoinStatus(err.message, true);
    showScreen("join");
  });
}

function showToast(message) {
  const toast = $("player-toast");
  toast.textContent = message;
  toast.hidden = false;
  if (player.toastTimer) clearTimeout(player.toastTimer);
  player.toastTimer = setTimeout(() => {
    toast.hidden = true;
  }, TOAST_MS);
}

//// Join screen //////////////////////////////////////////////////////////////////////

function setJoinStatus(message, isError = false) {
  const line = $("join-status");
  line.textContent = message || "";
  line.classList.toggle("is-error", Boolean(isError) && Boolean(message));
}

function wireJoinScreen() {
  const input = $("join-code");
  const go = $("join-go");

  input.addEventListener("input", () => {
    const cleaned = parseRoomCode(input.value);
    if (input.value !== cleaned) input.value = cleaned;
    go.disabled = !isCompleteCode(cleaned);
    setJoinStatus("");
  });

  $("join-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const code = parseRoomCode(input.value);
    if (!isCompleteCode(code)) return;
    setJoinStatus("Connecting...");
    startPlayer(code);
  });

  $("join-back").addEventListener("click", () => {
    player.guest?.destroy();
    player.guest = null;
    setJoinStatus("");
    showScreen("role");
  });
}

//// Sheets, version badge, boot //////////////////////////////////////////////////////

function openSheet(id) {
  $(id).hidden = false;
}

function closeSheet(id) {
  $(id).hidden = true;
}

function wireVersionBadge() {
  $("version-badge").textContent = VERSION;
  $("version-badge").addEventListener("click", () => {
    const body = $("changelog-body");
    body.innerHTML = "";
    for (const entry of CHANGELOG) {
      const section = document.createElement("section");
      const heading = document.createElement("h3");
      heading.textContent = `${entry.version} `;
      const date = document.createElement("span");
      date.className = "hint";
      date.textContent = entry.date;
      heading.appendChild(date);
      const list = document.createElement("ul");
      for (const note of entry.notes) {
        const item = document.createElement("li");
        item.textContent = note;
        list.appendChild(item);
      }
      section.append(heading, list);
      body.appendChild(section);
    }
    openSheet("changelog");
  });
  $("changelog-close").addEventListener("click", () => closeSheet("changelog"));
}

function boot() {
  wireVersionBadge();
  wireJoinScreen();

  $("pick-gm").addEventListener("click", startGm);
  $("pick-player").addEventListener("click", () => {
    showScreen("join");
    $("join-code").focus();
  });

  // A player who scanned the GM's QR code arrives with the room code in the URL.
  const invited = parseRoomCode(new URLSearchParams(location.search).get("r") || "");
  if (isCompleteCode(invited)) {
    $("join-code").value = invited;
    $("join-go").disabled = false;
    showScreen("join");
    setJoinStatus("Connecting...");
    startPlayer(invited);
  } else {
    showScreen("role");
  }

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(() => {
      /* the app works fine without it; this only affects installing */
    });
  }
}

boot();
