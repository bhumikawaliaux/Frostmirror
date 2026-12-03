/* Frost Mirror
 * A webcam mirror you breathe on. Lean in and blow: MediaPipe face tracking
 * finds your mouth and checks it is shaped for blowing, the microphone hears
 * the breath, and frost blooms out from your mouth across the glass. Then
 * wipe it with your hand (MediaPipe hand tracking) or draw with the mouse.
 *
 * Layers, bottom to top:
 *   1. blurred, hazy camera image   (what you see through frost)
 *   2. frost texture                (ferns, snowflakes, grain; generated once)
 *   3. sharp camera image × mask    (the wiped-clear parts)
 *   4. sparkles, falling snow, fingertip glow
 */
(() => {
  "use strict";

  // ---------- config ----------
  const CFG = {
    maxDpr: 1.5,
    maskDivisor: 3,        // mask resolution = CSS px / this
    fogRate: 3.2,          // how fast a breath frosts the glass it reaches (per second)
    fogSpread: 1.5,        // how fast the frosted patch widens while you blow
    mouthThreshold: 0.3,   // how round/open the mouth must look to count as blowing (0..1)
    mouthHold: 0.2,        // seconds the mouth shape must be held before frost starts
    fingerBrush: 0.05,     // fraction of min(viewport w, h)
    palmBrush: 0.11,
    maxSparkles: 700,
    snowCount: 70,
    handsModel:
      "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task",
    faceModel:
      "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task",
    visionPkg: "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14",
  };

  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // ---------- DOM ----------
  const canvas = document.getElementById("mirror");
  const ctx = canvas.getContext("2d");
  const $ = (id) => document.getElementById(id);
  const intro = $("intro"), title = $("title"), controls = $("controls"), toastEl = $("toast");
  const handBtn = $("hand"), meltBtn = $("melt"), snapBtn = $("snap");

  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.setAttribute("playsinline", "");
  video.autoplay = true;

  // ---------- offscreen canvases ----------
  const mk = () => document.createElement("canvas");
  const sharp = mk(), sctx = sharp.getContext("2d");          // mirrored camera, full res
  const tiny = mk(), tctx = tiny.getContext("2d");            // blur step 1
  const mid = mk(), midctx = mid.getContext("2d");            // blur step 2
  const quarter = mk(), qctx = quarter.getContext("2d");      // blur via ctx.filter when supported
  const canFilter = typeof qctx.filter === "string" && (() => { qctx.filter = "blur(2px)"; const ok = qctx.filter === "blur(2px)"; qctx.filter = "none"; return ok; })();
  const clear = mk(), cctx = clear.getContext("2d");          // sharp × mask
  const frost = mk(), fctx = frost.getContext("2d");          // static frost texture
  const maskC = mk(), mctx = maskC.getContext("2d");          // mask as image

  // ---------- state ----------
  let W = 0, H = 0, dpr = 1, cssW = 0, cssH = 0;
  // mask: 1 = clear glass, 0 = fully frosted
  let mw = 0, mh = 0, mask = null, fogNoise = null, maskImg = null;
  let maskDirty = true, anyClear = true, frostCover = 0;
  let hasCamera = false, started = false;
  // breath
  const breath = {
    mic: 0, level: 0, radius: 0, origin: null, auto: 0,
    analyser: null, time: null, freq: null, floor: 0.01, micOk: false,
  };
  // MediaPipe models and what they last saw
  const vision = { loading: false, face: null, hand: null, lastVideoTime: -1, tick: 0 };
  // mouth: canvas position; shape: how "blowing" the mouth looks (0..1); near: how close the face is (0..1)
  const face = { seen: -1e9, x: 0, y: 0, shape: 0, near: 0, visible: false, blowTime: 0 };
  const sparkles = [];
  const snow = [];
  const pointers = new Map();     // pointerId -> {x, y, down}
  let hover = null;               // mouse hover position for glow
  // hands.state: one track per hand, kept across frames so strokes stay continuous
  const hands = { on: false, state: [], drawingUntil: 0 };
  let lastT = performance.now();
  let interacted = false;

  // ---------- helpers ----------
  const rand = (a, b) => a + Math.random() * (b - a);
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

  let toastTimer = 0;
  function toast(msg, ms = 2600) {
    toastEl.textContent = msg;
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("show"), ms);
  }

  // cover-fit rect for the video inside the canvas
  function coverRect() {
    const vw = video.videoWidth || 16, vh = video.videoHeight || 9;
    const s = Math.max(W / vw, H / vh);
    const dw = vw * s, dh = vh * s;
    return { dx: (W - dw) / 2, dy: (H - dh) / 2, dw, dh };
  }

  // ---------- sizing ----------
  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, CFG.maxDpr);
    cssW = window.innerWidth;
    cssH = window.innerHeight;
    W = Math.round(cssW * dpr);
    H = Math.round(cssH * dpr);
    for (const c of [canvas, sharp, clear, frost]) { c.width = W; c.height = H; }
    tiny.width = Math.max(16, Math.round(cssW / 22));
    tiny.height = Math.max(16, Math.round(cssH / 22));
    mid.width = Math.max(32, Math.round(cssW / 7));
    mid.height = Math.max(32, Math.round(cssH / 7));
    quarter.width = Math.max(32, Math.round(cssW / 4));
    quarter.height = Math.max(32, Math.round(cssH / 4));

    mw = Math.ceil(cssW / CFG.maskDivisor);
    mh = Math.ceil(cssH / CFG.maskDivisor);
    maskC.width = mw; maskC.height = mh;
    mask = new Float32Array(mw * mh).fill(1);
    fogNoise = makeFogNoise(mw, mh);
    maskImg = mctx.createImageData(mw, mh);
    for (let i = 0; i < mw * mh; i++) {
      maskImg.data[i * 4] = 255; maskImg.data[i * 4 + 1] = 255; maskImg.data[i * 4 + 2] = 255;
    }
    maskDirty = true;

    buildFrost();
    initSnow();
  }

  // smooth value noise so breath fog spreads unevenly, like real frost
  function makeFogNoise(w, h) {
    const gs = 12;
    const gw = Math.ceil(w / gs) + 2, gh = Math.ceil(h / gs) + 2;
    const grid = new Float32Array(gw * gh).map(() => Math.random());
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      const gy = y / gs, y0 = gy | 0, fy = gy - y0, sy = fy * fy * (3 - 2 * fy);
      for (let x = 0; x < w; x++) {
        const gx = x / gs, x0 = gx | 0, fx = gx - x0, sx = fx * fx * (3 - 2 * fx);
        const a = grid[y0 * gw + x0], b = grid[y0 * gw + x0 + 1];
        const c = grid[(y0 + 1) * gw + x0], d = grid[(y0 + 1) * gw + x0 + 1];
        out[y * w + x] = 0.45 + 1.1 * ((a + (b - a) * sx) + ((c + (d - c) * sx) - (a + (b - a) * sx)) * sy);
      }
    }
    return out;
  }

  // ---------- frost texture ----------
  function buildFrost() {
    const g = fctx;
    g.clearRect(0, 0, W, H);
    const s = dpr;
    const minDim = Math.min(W, H);

    // denser, whiter frost toward the edges
    const vig = g.createRadialGradient(W / 2, H / 2, minDim * 0.2, W / 2, H / 2, Math.hypot(W, H) * 0.6);
    vig.addColorStop(0, "rgba(235,244,255,0.05)");
    vig.addColorStop(0.65, "rgba(235,244,255,0.18)");
    vig.addColorStop(1, "rgba(245,250,255,0.5)");
    g.fillStyle = vig;
    g.fillRect(0, 0, W, H);

    // fine ice grain
    const grains = Math.round((W * H) / (900 * s));
    for (let i = 0; i < grains; i++) {
      g.fillStyle = `rgba(255,255,255,${rand(0.05, 0.35).toFixed(3)})`;
      const r = rand(0.4, 1.3) * s;
      g.fillRect(Math.random() * W, Math.random() * H, r, r);
    }

    // frost ferns growing in from the top and bottom edges (and a few from the sides)
    g.lineCap = "round";
    const fernCount = Math.round((cssW + cssH) / 26);
    for (let i = 0; i < fernCount; i++) {
      const side = Math.random();
      let x, y, a;
      if (side < 0.4) { x = Math.random() * W; y = H + 4; a = -Math.PI / 2 + rand(-0.5, 0.5); }
      else if (side < 0.7) { x = Math.random() * W; y = -4; a = Math.PI / 2 + rand(-0.5, 0.5); }
      else if (side < 0.85) { x = -4; y = Math.random() * H; a = rand(-0.5, 0.5); }
      else { x = W + 4; y = Math.random() * H; a = Math.PI + rand(-0.5, 0.5); }
      fern(g, x, y, a, rand(0.06, 0.2) * minDim, 3, s);
    }
    // a scatter of small ferns in the body of the glass
    for (let i = 0; i < fernCount / 3; i++) {
      fern(g, Math.random() * W, Math.random() * H, rand(0, Math.PI * 2), rand(0.02, 0.06) * minDim, 2, s);
    }

    // snowflakes of all sizes
    const flakes = Math.round((cssW * cssH) / 2600);
    for (let i = 0; i < flakes; i++) {
      const r = Math.pow(Math.random(), 2.2) * 14 * s + 2 * s;
      drawFlake(g, Math.random() * W, Math.random() * H, r, rand(0, Math.PI), rand(0.35, 0.95), s);
    }

    // tiny bright specks
    for (let i = 0; i < flakes * 1.5; i++) {
      const x = Math.random() * W, y = Math.random() * H, r = rand(0.6, 2) * s;
      g.fillStyle = `rgba(255,255,255,${rand(0.4, 0.95).toFixed(2)})`;
      g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
    }
  }

  function fern(g, x, y, ang, len, depth, s) {
    const ex = x + Math.cos(ang) * len, ey = y + Math.sin(ang) * len;
    g.strokeStyle = `rgba(255,255,255,${(0.12 + depth * 0.06).toFixed(2)})`;
    g.lineWidth = Math.max(0.5, depth * 0.45) * s;
    g.beginPath(); g.moveTo(x, y); g.lineTo(ex, ey); g.stroke();
    if (depth <= 0) return;
    const n = 4 + ((Math.random() * 4) | 0);
    for (let i = 1; i <= n; i++) {
      const t = i / (n + 1);
      const bx = x + (ex - x) * t, by = y + (ey - y) * t;
      const bl = len * (1 - t) * rand(0.35, 0.6);
      const spread = rand(0.7, 1.1);
      fern(g, bx, by, ang + spread, bl, depth - 1, s);
      fern(g, bx, by, ang - spread, bl, depth - 1, s);
    }
  }

  function drawFlake(g, x, y, r, rot, alpha, s) {
    g.save();
    g.translate(x, y);
    g.rotate(rot);
    g.strokeStyle = `rgba(255,255,255,${alpha.toFixed(2)})`;
    g.lineWidth = Math.max(0.7 * s, r / 9);
    g.lineCap = "round";
    g.beginPath();
    for (let k = 0; k < 6; k++) {
      const a = (k * Math.PI) / 3;
      const cx = Math.cos(a), sy = Math.sin(a);
      g.moveTo(0, 0); g.lineTo(cx * r, sy * r);
      if (r > 4 * s) {
        for (const t of [0.45, 0.7]) {
          const px = cx * r * t, py = sy * r * t, b = r * (0.32 - t * 0.18);
          g.moveTo(px, py); g.lineTo(px + Math.cos(a + 0.8) * b, py + Math.sin(a + 0.8) * b);
          g.moveTo(px, py); g.lineTo(px + Math.cos(a - 0.8) * b, py + Math.sin(a - 0.8) * b);
        }
      }
    }
    g.stroke();
    g.restore();
  }

  // ---------- falling snow ----------
  function initSnow() {
    snow.length = 0;
    const n = reducedMotion ? 0 : CFG.snowCount;
    for (let i = 0; i < n; i++) snow.push(newSnow(true));
  }
  function newSnow(anywhere) {
    return {
      x: Math.random() * W,
      y: anywhere ? Math.random() * H : -10 * dpr,
      r: rand(0.8, 2.6) * dpr,
      vy: rand(12, 38) * dpr,
      sway: rand(6, 20) * dpr,
      ph: Math.random() * Math.PI * 2,
      a: rand(0.35, 0.85),
    };
  }

  // ---------- wiping ----------
  function wipeAt(x, y, r) {
    // x, y, r in canvas pixels -> mask cells
    const k = mw / W;
    const cx = x * k, cy = y * k, cr = Math.max(1.5, r * k);
    const x0 = Math.max(0, Math.floor(cx - cr)), x1 = Math.min(mw - 1, Math.ceil(cx + cr));
    const y0 = Math.max(0, Math.floor(cy - cr)), y1 = Math.min(mh - 1, Math.ceil(cy + cr));
    const inv = 1 / cr;
    for (let yy = y0; yy <= y1; yy++) {
      const dy = (yy - cy) * inv;
      for (let xx = x0; xx <= x1; xx++) {
        const dx = (xx - cx) * inv;
        const d = Math.sqrt(dx * dx + dy * dy);
        if (d >= 1) continue;
        const v = d < 0.6 ? 1 : 1 - (d - 0.6) / 0.4;
        const i = yy * mw + xx;
        if (v > mask[i]) { mask[i] = v; maskDirty = true; }
      }
    }
  }

  // how frosted the glass is at a canvas point (0 clear .. 1 frosted)
  function frostAt(x, y) {
    const k = mw / W;
    const xi = clamp(Math.round(x * k), 0, mw - 1), yi = clamp(Math.round(y * k), 0, mh - 1);
    return 1 - mask[yi * mw + xi];
  }

  function wipeSegment(x0, y0, x1, y1, r, sparkle = true) {
    const dist = Math.hypot(x1 - x0, y1 - y0);
    const frosted = frostAt(x1, y1) > 0.35 || frostAt(x0, y0) > 0.35;
    const step = Math.max(1, r * 0.3);
    const n = Math.max(1, Math.ceil(dist / step));
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      wipeAt(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, r);
    }
    if (sparkle && frosted) spawnRim(x0, y0, x1, y1, r, dist);
  }

  function spawnRim(x0, y0, x1, y1, r, dist) {
    const count = Math.min(14, 2 + Math.round(dist / (r * 0.35)));
    for (let i = 0; i < count; i++) {
      if (sparkles.length >= CFG.maxSparkles) sparkles.shift();
      const t = Math.random();
      const a = Math.random() * Math.PI * 2;
      const rr = r * rand(0.78, 1.08);
      sparkles.push({
        x: x0 + (x1 - x0) * t + Math.cos(a) * rr,
        y: y0 + (y1 - y0) * t + Math.sin(a) * rr,
        vx: rand(-6, 6) * dpr,
        vy: rand(-4, 14) * dpr,
        life: 0,
        max: rand(0.7, 2.0),
        size: rand(1.5, 5.5) * dpr,
        rot: Math.random() * Math.PI,
        flake: Math.random() < 0.35,
      });
    }
  }

  function fogCentre() { return breath.origin || { x: W * 0.5, y: H * 0.56 }; }

  // breath frosts the glass outward from your mouth
  function updateFog(dt) {
    const level = breath.level;
    const maxR = 2.3; // in half-diagonals, so a breath from any corner still reaches the far one
    if (level > 0.02) {
      breath.idle = 0;
      // start with a visible patch right away, then widen
      breath.radius = Math.min(maxR, Math.max(0.3, breath.radius + CFG.fogSpread * (0.35 + level) * dt));
      if (!interacted) { interacted = true; setTimeout(() => title.classList.add("faded"), 2500); }
      const c = fogCentre();
      const half = Math.hypot(W, H) / 2;
      const k = W / mw;
      const R = breath.radius, edge = 0.18;
      const amt = CFG.fogRate * level * dt;
      for (let y = 0; y < mh; y++) {
        const dy = (y * k - c.y) / half;
        for (let x = 0; x < mw; x++) {
          const i = y * mw + x;
          if (mask[i] <= 0) continue;
          const dx = (x * k - c.x) / half;
          const d = Math.sqrt(dx * dx + dy * dy) * (0.78 + 0.32 * fogNoise[i]);
          if (d > R) continue;
          const reach = d < R - edge ? 1 : (R - d) / edge;
          const m = mask[i] - amt * reach;
          mask[i] = m < 0 ? 0 : m;
        }
      }
      maskDirty = true;
      spawnFogCrystals(c, R * half, level, dt);
    } else {
      // a fresh breath starts again from the middle
      // keep the patch's size through short pauses between puffs
      breath.idle = (breath.idle || 0) + dt;
      if (breath.idle > 1.5) breath.radius = Math.max(0, breath.radius - dt * 0.8);
    }
  }

  function spawnFogCrystals(c, r, level, dt) {
    for (let n = 60 * level * dt; n > 0; n--) {
      if (n < 1 && Math.random() > n) break;
      if (sparkles.length >= CFG.maxSparkles) sparkles.shift();
      const a = Math.random() * Math.PI * 2, rr = r * rand(0.55, 1);
      sparkles.push({
        x: c.x + Math.cos(a) * rr, y: c.y + Math.sin(a) * rr * 0.9,
        vx: Math.cos(a) * rand(4, 16) * dpr, vy: Math.sin(a) * rand(4, 16) * dpr,
        life: 0, max: rand(0.5, 1.4), size: rand(1.5, 5) * dpr, rot: Math.random() * Math.PI, flake: Math.random() < 0.4,
      });
    }
  }

  function renderMask() {
    if (!maskDirty) return;
    maskDirty = false;
    const data = maskImg.data;
    let sum = 0, clearCells = 0;
    for (let i = 0, n = mask.length; i < n; i++) {
      const m = mask[i];
      sum += m;
      if (m > 0.004) clearCells++;
      data[i * 4 + 3] = (m * 255) | 0;
    }
    mctx.putImageData(maskImg, 0, 0);
    anyClear = clearCells > 0;
    frostCover = 1 - sum / mask.length;
  }

  function melt() {
    if (!mask) return;
    mask.fill(1);
    maskDirty = true;
    breath.radius = 0;
  }

  // ---------- microphone breath detection ----------
  // Blowing on a mic is loud, low and noisy (a flat spectrum), unlike speech
  // or music, which have clear harmonics.
  async function startMic(stream) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC || !stream || !stream.getAudioTracks().length) return false;
    const ac = new AC();
    if (ac.state === "suspended") { try { await ac.resume(); } catch {} }
    const src = ac.createMediaStreamSource(stream);
    const an = ac.createAnalyser();
    an.fftSize = 1024;
    an.smoothingTimeConstant = 0.2;
    src.connect(an);
    breath.analyser = an;
    breath.time = new Float32Array(an.fftSize);
    breath.freq = new Float32Array(an.frequencyBinCount);
    breath.binHz = ac.sampleRate / an.fftSize;
    return true;
  }

  function readMic() {
    const an = breath.analyser;
    if (!an) return 0;
    an.getFloatTimeDomainData(breath.time);
    let ss = 0;
    for (const v of breath.time) ss += v * v;
    const rms = Math.sqrt(ss / breath.time.length);

    an.getFloatFrequencyData(breath.freq);
    const lo = Math.max(1, Math.round(80 / breath.binHz)), hi = Math.round(4000 / breath.binHz);
    let logSum = 0, linSum = 0, n = 0;
    for (let i = lo; i < hi; i++) {
      const p = Math.pow(10, Math.max(-140, breath.freq[i]) / 10);
      logSum += Math.log(p); linSum += p; n++;
    }
    const flatness = n ? Math.exp(logSum / n) / (linSum / n) : 0;

    // adapt to the room's background noise while nobody is blowing
    // (drops quickly, rises slowly, and is capped so a long blow never becomes "background")
    const fk = rms < breath.floor ? 0.05 : 0.004;
    if (breath.mic < 0.05) breath.floor = Math.min(0.03, breath.floor * (1 - fk) + rms * fk);
    const loud = (rms - Math.max(0.006, breath.floor * 1.8)) / 0.05;
    const noisy = (flatness - 0.05) / 0.15;
    return clamp(Math.min(loud, noisy * 1.5), 0, 1);
  }

  function updateBreath(dt) {
    breath.mic = breath.mic * 0.6 + readMic() * 0.4;
    const now = performance.now();
    const faceRecent = now - face.seen < 1200;
    let level = 0;

    // camera: a round "O" or open "haa" mouth, held for a moment, frosts the glass by itself
    // tolerate brief tracking drop-outs (blinks, leaning in very close)
    const faceNow = now - face.seen < 900;
    const mouth = faceNow && face.shape > CFG.mouthThreshold;
    face.blowTime = mouth ? face.blowTime + dt : Math.max(0, face.blowTime - dt * 2);
    const handDrawing = now < hands.drawingUntil;
    const camLevel = face.blowTime > CFG.mouthHold && !handDrawing
      ? clamp(0.5 + (face.shape - CFG.mouthThreshold) + 0.25 * face.near, 0, 1)
      : 0;
    // sound: breath-like noise. Needs a face seen recently, unless face tracking isn't available.
    const breathSound = breath.mic > 0.06;
    const micLevel = breathSound && (faceRecent || !vision.face) ? clamp(0.3 + breath.mic, 0, 1) : 0;

    if (breath.auto > 0) {
      // no camera: frost the demo glass by itself once
      breath.auto -= dt;
      level = 0.8;
    } else if (camLevel && micLevel) {
      level = clamp(camLevel + micLevel * 0.5, 0, 1); // both together: strongest
    } else {
      level = Math.max(camLevel, micLevel);
    }
    breath.level = level;

    // frost grows from your mouth
    if (faceRecent) {
      const o = breath.origin || { x: face.x, y: face.y };
      o.x += (face.x - o.x) * 0.3; o.y += (face.y - o.y) * 0.3;
      breath.origin = o;
    } else if (level === 0) {
      breath.origin = null;
    }
  }

  // ---------- pointer input ----------
  function canvasPoint(e) {
    const rect = canvas.getBoundingClientRect();
    return { x: (e.clientX - rect.left) * (W / rect.width), y: (e.clientY - rect.top) * (H / rect.height) };
  }
  const brushR = (k) => Math.min(W, H) * k;

  canvas.addEventListener("pointerdown", (e) => {
    if (!started) return;
    canvas.setPointerCapture(e.pointerId);
    const p = canvasPoint(e);
    pointers.set(e.pointerId, p);
    wipeSegment(p.x, p.y, p.x, p.y, brushR(CFG.fingerBrush));
  });
  canvas.addEventListener("pointermove", (e) => {
    const p = canvasPoint(e);
    if (e.pointerType === "mouse") hover = p;
    const prev = pointers.get(e.pointerId);
    if (!prev || !started) return;
    // coalesced events give smoother strokes on fast swipes
    const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    let last = prev;
    for (const ce of evs.length ? evs : [e]) {
      const q = canvasPoint(ce);
      wipeSegment(last.x, last.y, q.x, q.y, brushR(CFG.fingerBrush));
      last = q;
    }
    pointers.set(e.pointerId, last);
  });
  const endPointer = (e) => pointers.delete(e.pointerId);
  canvas.addEventListener("pointerup", endPointer);
  canvas.addEventListener("pointercancel", endPointer);
  canvas.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") hover = null; });

  // ---------- MediaPipe: face (mouth) + hands ----------
  async function loadVision() {
    if (vision.loading || vision.face || vision.hand) return;
    vision.loading = true;
    try {
      const lib = await import(`${CFG.visionPkg}/vision_bundle.mjs`);
      const files = await lib.FilesetResolver.forVisionTasks(`${CFG.visionPkg}/wasm`);
      const make = async (Task, opts) => {
        try { return await Task.createFromOptions(files, { ...opts, baseOptions: { ...opts.baseOptions, delegate: "GPU" } }); }
        catch { return await Task.createFromOptions(files, { ...opts, baseOptions: { ...opts.baseOptions, delegate: "CPU" } }); }
      };
      const [f, h] = await Promise.allSettled([
        make(lib.FaceLandmarker, {
          baseOptions: { modelAssetPath: CFG.faceModel },
          runningMode: "VIDEO", numFaces: 1, outputFaceBlendshapes: true,
        }),
        make(lib.HandLandmarker, {
          baseOptions: { modelAssetPath: CFG.handsModel },
          runningMode: "VIDEO", numHands: 2,
        }),
      ]);
      if (f.status === "fulfilled") vision.face = f.value; else console.error(f.reason);
      if (h.status === "fulfilled") { vision.hand = h.value; setHands(true); } else console.error(h.reason);
    } catch (err) {
      console.error(err);
    }
    vision.loading = false;
    return { face: !!vision.face, hand: !!vision.hand };
  }

  function setHands(on) {
    hands.on = on;
    if (!on) hands.state = [];
    handBtn.setAttribute("aria-pressed", String(on));
  }

  function toggleHands() {
    if (!vision.hand) {
      toast(vision.loading ? "Hand tracking is still loading…" : "Hand tracking isn't available here. Draw with your mouse or finger.");
      return;
    }
    setHands(!hands.on);
    toast(hands.on ? "Hand wiping on. Open palm wipes wide, one finger draws." : "Hand wiping off");
  }

  // run the trackers once per new camera frame. While a hand is in view it gets
  // most frames (face every third), otherwise the two alternate.
  function updateVision() {
    if (!hasCamera || video.readyState < 2 || video.currentTime === vision.lastVideoTime) return;
    vision.lastVideoTime = video.currentTime;
    const wantHands = hands.on && vision.hand;
    const wantFace = !!vision.face;
    vision.tick++;
    const now = performance.now();
    const handActive = wantHands && hands.state.some((t) => now - t.seen < 500);
    const faceTurn = wantFace && (!wantHands || (handActive ? vision.tick % 3 === 0 : vision.tick % 2 === 0));
    if (faceTurn) updateFace(now);
    else if (wantHands) updateHands(now);
  }

  function updateFace(now) {
    let res;
    try { res = vision.face.detectForVideo(video, now); } catch { return; }
    const lms = res.faceLandmarks && res.faceLandmarks[0];
    if (!lms) { face.visible = false; return; }
    const rect = coverRect();
    // inner lips (13 upper, 14 lower)
    const m = lmToCanvas({ x: (lms[13].x + lms[14].x) / 2, y: (lms[13].y + lms[14].y) / 2 }, rect);
    face.x = m.x; face.y = m.y;
    // cheek to cheek width as a share of the frame: bigger = closer to the glass
    const faceW = Math.hypot(lms[234].x - lms[454].x, lms[234].y - lms[454].y);
    face.near = face.near * 0.6 + clamp((faceW - 0.22) / 0.2, 0, 1) * 0.4;
    const bs = {};
    for (const c of (res.faceBlendshapes && res.faceBlendshapes[0] && res.faceBlendshapes[0].categories) || []) bs[c.categoryName] = c.score;
    // "haa" (jaw open), "ooh" (funnel) or a pucker all count as a blowing mouth
    const shape = Math.max((bs.jawOpen || 0) * 1.3, (bs.mouthFunnel || 0) * 1.6, (bs.mouthPucker || 0) * 1.1);
    face.shape = face.shape * 0.5 + clamp(shape, 0, 1) * 0.5;
    face.visible = true;
    face.seen = now;
  }

  function lmToCanvas(lm, rect) {
    // landmarks are in un-mirrored video space; the canvas shows a mirror
    return { x: W - (rect.dx + lm.x * rect.dw), y: rect.dy + lm.y * rect.dh };
  }

  // One-euro filter: smooths jitter when the finger is still, stays responsive when it moves fast
  function oneEuro(minCutoff = 1.4, beta = 3, dCutoff = 1) {
    let x = null, dx = 0, lastT = 0;
    const alpha = (cutoff, dt) => 1 / (1 + 1 / (2 * Math.PI * cutoff * dt));
    return {
      reset() { x = null; },
      filter(v, t) {
        if (x === null) { x = v; lastT = t; return v; }
        const dt = Math.max(1e-3, (t - lastT) / 1000);
        lastT = t;
        const ad = alpha(dCutoff, dt);
        dx = ad * ((v - x) / dt) + (1 - ad) * dx;
        const a = alpha(minCutoff + beta * Math.abs(dx), dt);
        x = a * v + (1 - a) * x;
        return x;
      },
    };
  }

  const HAND = {
    grace: 350,       // ms a lost hand keeps its stroke alive (motion blur, a missed frame)
    exitFrames: 4,    // frames a new pose must persist before the current one ends
  };

  // how straight each finger is: tip-to-wrist over knuckle-to-wrist (≈1 curled, >1.2 straight)
  function fingerRatios(lms) {
    const d = (a, b) => Math.hypot(lms[a].x - lms[b].x, lms[a].y - lms[b].y, (lms[a].z - lms[b].z) || 0);
    return { index: d(8, 0) / d(6, 0), middle: d(12, 0) / d(10, 0), ring: d(16, 0) / d(14, 0), pinky: d(20, 0) / d(18, 0) };
  }

  // pose with hysteresis: easy to keep the current pose, harder to switch
  function classify(r, current) {
    const open = (v, keep) => v > (keep ? 1.0 : 1.15);
    // palm: all four fingers straight to start, any three to keep going
    const palmKeep = current === "palm";
    const nOpen = [r.index, r.middle, r.ring, r.pinky].filter((v) => open(v, palmKeep)).length;
    if (nOpen >= (palmKeep ? 3 : 4)) return "palm";
    // finger: index straight with ring and pinky folded to start; index straight is enough to keep going
    const fingerKeep = current === "finger";
    if (open(r.index, fingerKeep) && (fingerKeep || (r.ring < 1.1 && r.pinky < 1.1))) return "finger";
    return "hover";
  }

  function updateHands(now) {
    let res;
    try { res = vision.hand.detectForVideo(video, now); } catch { return; }
    const rect = coverRect();
    const m = Math.min(W, H);
    const tracks = hands.state;
    const used = new Set();

    for (const lms of res.landmarks || []) {
      const wrist = lmToCanvas(lms[0], rect);
      // match this hand to the nearest existing track (hands can swap order between frames)
      let best = null, bestD = m * 0.35;
      for (const t of tracks) {
        if (used.has(t)) continue;
        const dd = Math.hypot(t.wx - wrist.x, t.wy - wrist.y);
        if (dd < bestD) { best = t; bestD = dd; }
      }
      const t = best || { mode: "hover", pending: null, pendingN: 0, fx: oneEuro(), fy: oneEuro(), x: 0, y: 0, seen: 0, drawing: false };
      if (!best) tracks.push(t);
      used.add(t);

      // pose, switching only after the new pose holds for a few frames
      const want = classify(fingerRatios(lms), t.mode);
      if (want === t.mode) { t.pending = null; t.pendingN = 0; }
      else if (want === t.pending) { t.pendingN++; }
      else { t.pending = want; t.pendingN = 1; }
      // starting to draw is instant; stopping or switching needs a steady pose
      const switchNow = t.mode === "hover" ? t.pendingN >= 1 : t.pendingN >= HAND.exitFrames;
      let modeChanged = false;
      if (t.pending && switchNow) { t.mode = t.pending; t.pending = null; t.pendingN = 0; modeChanged = true; }

      const lm = t.mode === "palm" ? lms[9] : lms[8];
      const raw = lmToCanvas(lm, rect);
      if (modeChanged) { t.fx.reset(); t.fy.reset(); }
      const x = t.fx.filter(raw.x / m, now) * m, y = t.fy.filter(raw.y / m, now) * m;
      const r = brushR(t.mode === "palm" ? CFG.palmBrush : CFG.fingerBrush);

      // a hand right at your mouth while you're blowing shouldn't erase the frost forming
      const c = fogCentre();
      const atMouth = breath.level > 0 && Math.hypot(x - c.x, y - c.y) < m * 0.2;
      const canDraw = t.mode !== "hover" && !atMouth;
      if (canDraw) {
        const continuing = t.drawing && !modeChanged && now - t.seen < HAND.grace;
        if (continuing) wipeSegment(t.x, t.y, x, y, r);
        else wipeSegment(x, y, x, y, r);
        hands.drawingUntil = now + 600;
      }
      t.drawing = canDraw;
      t.x = x; t.y = y; t.r = r; t.wx = wrist.x; t.wy = wrist.y; t.seen = now;
    }

    // forget hands that have been gone a while
    hands.state = tracks.filter((t) => now - t.seen < HAND.grace * 3);
  }

  // ---------- fallback scene when there is no camera ----------
  const bokeh = Array.from({ length: 46 }, () => ({
    x: Math.random(), y: Math.random(), r: rand(0.01, 0.05), h: rand(25, 55), ph: Math.random() * 6.28,
  }));
  function drawFallback(g, t) {
    const grd = g.createLinearGradient(0, 0, W, H);
    grd.addColorStop(0, "#2a1a14"); grd.addColorStop(0.5, "#4a2c22"); grd.addColorStop(1, "#1a1220");
    g.fillStyle = grd; g.fillRect(0, 0, W, H);
    const m = Math.min(W, H);
    for (const b of bokeh) {
      const a = 0.55 + 0.45 * Math.sin(t * 0.0012 + b.ph);
      const x = b.x * W, y = b.y * H, r = b.r * m;
      const rg = g.createRadialGradient(x, y, 0, x, y, r);
      rg.addColorStop(0, `hsla(${b.h},100%,80%,${a})`);
      rg.addColorStop(1, `hsla(${b.h},100%,60%,0)`);
      g.fillStyle = rg; g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
    }
  }

  // ---------- render ----------
  function drawSparkle(g, p) {
    const k = p.life / p.max;
    const a = (k < 0.15 ? k / 0.15 : 1 - (k - 0.15) / 0.85) * (0.7 + 0.3 * Math.sin(p.life * 22));
    if (a <= 0) return;
    g.save();
    g.translate(p.x, p.y);
    g.rotate(p.rot);
    g.globalAlpha = clamp(a, 0, 1);
    if (p.flake) {
      drawFlake(g, 0, 0, p.size * 1.4, 0, 0.95, dpr);
    } else {
      const s = p.size;
      g.fillStyle = "#fff";
      g.beginPath();
      g.moveTo(0, -s); g.lineTo(s * 0.18, -s * 0.18); g.lineTo(s, 0); g.lineTo(s * 0.18, s * 0.18);
      g.lineTo(0, s); g.lineTo(-s * 0.18, s * 0.18); g.lineTo(-s, 0); g.lineTo(-s * 0.18, -s * 0.18);
      g.closePath(); g.fill();
    }
    g.restore();
  }

  function drawGlow(g, x, y, r, strength) {
    const rg = g.createRadialGradient(x, y, 0, x, y, r);
    rg.addColorStop(0, `rgba(255,255,255,${0.85 * strength})`);
    rg.addColorStop(0.35, `rgba(200,230,255,${0.45 * strength})`);
    rg.addColorStop(1, "rgba(160,210,255,0)");
    g.fillStyle = rg;
    g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
  }

  function frame(t) {
    const dt = Math.min(0.05, (t - lastT) / 1000);
    lastT = t;

    // 1. the mirror image (sharp)
    sctx.save();
    if (hasCamera && video.readyState >= 2) {
      const r = coverRect();
      sctx.translate(W, 0); sctx.scale(-1, 1);
      sctx.drawImage(video, r.dx, r.dy, r.dw, r.dh);
    } else {
      drawFallback(sctx, t);
    }
    sctx.restore();

    // 2. blur by down/up sampling (works everywhere, incl. Safari)
    ctx.globalCompositeOperation = "source-over";
    ctx.imageSmoothingEnabled = true;
    if (canFilter) {
      qctx.filter = "blur(5px)";
      qctx.drawImage(sharp, -12, -12, quarter.width + 24, quarter.height + 24);
      qctx.filter = "none";
      ctx.drawImage(quarter, 0, 0, W, H);
    } else {
      tctx.imageSmoothingEnabled = midctx.imageSmoothingEnabled = true;
      tctx.drawImage(sharp, 0, 0, tiny.width, tiny.height);
      midctx.drawImage(tiny, 0, 0, mid.width, mid.height);
      ctx.drawImage(mid, 0, 0, W, H);
    }
    ctx.fillStyle = "rgba(214,228,242,0.34)";
    ctx.fillRect(0, 0, W, H);
    ctx.drawImage(frost, 0, 0);

    // 3. clear glass (everywhere the breath hasn't frosted, plus your drawing)
    updateVision();
    updateBreath(dt);
    updateFog(dt);
    renderMask();
    if (anyClear) {
      cctx.globalCompositeOperation = "copy";
      cctx.drawImage(sharp, 0, 0);
      cctx.globalCompositeOperation = "destination-in";
      cctx.imageSmoothingEnabled = true;
      cctx.imageSmoothingQuality = "high";
      cctx.drawImage(maskC, 0, 0, W, H);
      ctx.drawImage(clear, 0, 0);
    }

    // 4. falling snow
    ctx.fillStyle = "#fff";
    const snowA = frostCover;
    for (const f of snow) {
      f.y += f.vy * dt;
      f.ph += dt;
      if (f.y > H + 10) Object.assign(f, newSnow(false));
      if (snowA < 0.02) continue;
      ctx.globalAlpha = f.a * snowA;
      ctx.beginPath();
      ctx.arc(f.x + Math.sin(f.ph) * f.sway, f.y, f.r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    // sparkles along the wipe edges
    for (let i = sparkles.length - 1; i >= 0; i--) {
      const p = sparkles[i];
      p.life += dt;
      if (p.life >= p.max) { sparkles.splice(i, 1); continue; }
      p.x += p.vx * dt; p.y += p.vy * dt;
      drawSparkle(ctx, p);
    }

    // fingertip / cursor glow
    ctx.globalCompositeOperation = "lighter";
    const glowR = brushR(CFG.fingerBrush) * 1.5;
    for (const p of pointers.values()) drawGlow(ctx, p.x, p.y, glowR, 0.9);
    if (hover && !pointers.size) drawGlow(ctx, hover.x, hover.y, glowR * 0.8, 0.45);
    for (const h of hands.state) {
      if (!h || performance.now() - h.seen > HAND.grace) continue;
      drawGlow(ctx, h.x, h.y, h.mode === "hover" ? glowR * 0.7 : h.r * 1.5, h.mode === "hover" ? 0.4 : 0.9);
    }
    ctx.globalCompositeOperation = "source-over";

    requestAnimationFrame(frame);
  }

  // ---------- camera ----------
  async function startCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error("no getUserMedia");
    const videoC = { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } };
    // raw audio: noise suppression would filter out exactly the breath we listen for
    const audioC = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ video: videoC, audio: audioC }); }
    catch { stream = await navigator.mediaDevices.getUserMedia({ video: videoC, audio: false }); }
    video.srcObject = stream;
    await video.play();
    hasCamera = true;
    return stream;
  }

  async function begin() {
    $("start").disabled = true;
    try {
      const stream = await startCamera();
      breath.micOk = await startMic(stream).catch(() => false);
    } catch (err) {
      console.warn(err);
      hasCamera = false;
    }
    started = true;
    intro.classList.add("gone");
    controls.hidden = false;
    if (!hasCamera) {
      breath.auto = 1.8;
      toast("No camera, so here's a frosted demo window. Draw on it.", 5000);
      return;
    }
    toast("Getting the mirror ready…", 30000);
    const got = await loadVision();
    if (got.face) {
      toast("Lean in, make an \"O\" with your mouth and blow", 6000);
    } else if (breath.micOk) {
      toast("Face tracking couldn't load. Blow toward your mic to frost the mirror.", 6000);
    } else {
      toast("No microphone or face tracking, so the mirror can't feel your breath here.", 6000);
    }
  }

  // ---------- controls ----------
  $("start").addEventListener("click", begin);
  handBtn.addEventListener("click", toggleHands);
  meltBtn.addEventListener("click", () => { melt(); toast("Melted. Blow again to frost it"); });
  snapBtn.addEventListener("click", () => {
    canvas.toBlob((blob) => {
      if (!blob) return;
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `frost-mirror-${Date.now()}.png`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      toast("Saved a snapshot");
    }, "image/png");
  });
  window.addEventListener("keydown", (e) => {
    if (!started) return;
    if (e.key === "m" || e.key === "M") { melt(); toast("Melted. Blow again to frost it"); }
    if (e.key === "h" || e.key === "H") toggleHands();
  });

  let resizeTimer = 0;
  window.addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(resize, 150); });

  resize();
  requestAnimationFrame((t) => { lastT = t; frame(t); });

  // test hook
  window.__frost = { wipeSegment, melt, breath, face, vision, hands, setHands, frostAt, get frostCover() { return frostCover; } };
})();
