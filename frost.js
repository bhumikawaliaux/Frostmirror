/* Frost Mirror
 * A webcam mirror behind frosted glass. Wipe the frost with your finger,
 * mouse, or (optionally) your hand in the air; it slowly grows back.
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
    holdSeconds: 1.6,      // how long a wipe stays fully clear before regrowing
    fingerBrush: 0.05,     // fraction of min(viewport w, h)
    palmBrush: 0.11,
    maxSparkles: 700,
    snowCount: 70,
    handsModel:
      "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task",
    visionPkg: "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14",
  };

  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // ---------- DOM ----------
  const canvas = document.getElementById("mirror");
  const ctx = canvas.getContext("2d");
  const $ = (id) => document.getElementById(id);
  const intro = $("intro"), title = $("title"), controls = $("controls"), toastEl = $("toast");
  const fileInput = $("file");
  const handBtn = $("hand"), refrostBtn = $("refrost"), snapBtn = $("snap"), regrowInput = $("regrow");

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
  let mw = 0, mh = 0, mask = null, hold = null, regrowNoise = null, maskImg = null;
  let maskActive = false;
  let hasCamera = false, started = false;
  let media = null; // a picked photo or video, used when there is no camera
  let regrowLevel = Number(regrowInput.value);
  const sparkles = [];
  const snow = [];
  const pointers = new Map();     // pointerId -> {x, y, down}
  let hover = null;               // mouse hover position for glow
  const hands = { on: false, loading: false, landmarker: null, lastVideoTime: -1, state: [] };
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
    const src = hasCamera ? video : media;
    const vw = (src && (src.videoWidth || src.naturalWidth)) || 16;
    const vh = (src && (src.videoHeight || src.naturalHeight)) || 9;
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
    mask = new Float32Array(mw * mh);
    hold = new Float32Array(mw * mh);
    regrowNoise = makeRegrowNoise(mw, mh);
    maskImg = mctx.createImageData(mw, mh);
    for (let i = 0; i < mw * mh; i++) {
      maskImg.data[i * 4] = 255; maskImg.data[i * 4 + 1] = 255; maskImg.data[i * 4 + 2] = 255;
    }
    maskActive = false;

    buildFrost();
    initSnow();
  }

  // smooth value noise so frost creeps back unevenly, like real ice
  function makeRegrowNoise(w, h) {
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
        if (v > mask[i]) mask[i] = v;
        hold[i] = CFG.holdSeconds;
      }
    }
    maskActive = true;
  }

  function wipeSegment(x0, y0, x1, y1, r, sparkle = true) {
    const dist = Math.hypot(x1 - x0, y1 - y0);
    const step = Math.max(1, r * 0.3);
    const n = Math.max(1, Math.ceil(dist / step));
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      wipeAt(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, r);
    }
    if (sparkle) spawnRim(x0, y0, x1, y1, r, dist);
    if (!interacted) { interacted = true; setTimeout(() => title.classList.add("faded"), 3000); }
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

  function updateMask(dt) {
    if (!maskActive) return;
    const rate = regrowLevel <= 0 ? 0 : 0.012 * regrowLevel * regrowLevel + 0.015 * regrowLevel; // per second
    let any = false;
    const data = maskImg.data;
    for (let i = 0, n = mask.length; i < n; i++) {
      let m = mask[i];
      if (m > 0) {
        if (hold[i] > 0) hold[i] -= dt;
        else if (rate > 0) { m -= rate * regrowNoise[i] * dt; if (m < 0) m = 0; mask[i] = m; }
        if (m > 0) any = true;
      }
      data[i * 4 + 3] = (m * 255) | 0;
    }
    mctx.putImageData(maskImg, 0, 0);
    maskActive = any;
    if (!any) mctx.clearRect(0, 0, mw, mh);
  }

  function refrost() {
    if (!mask) return;
    mask.fill(0); hold.fill(0);
    maskActive = true; // one more pass to clear the image
    // a burst of crystals across the glass
    for (let i = 0; i < 160; i++) {
      if (sparkles.length >= CFG.maxSparkles) sparkles.shift();
      sparkles.push({
        x: Math.random() * W, y: Math.random() * H, vx: 0, vy: rand(2, 10) * dpr,
        life: 0, max: rand(0.6, 1.6), size: rand(2, 6) * dpr, rot: Math.random() * Math.PI, flake: Math.random() < 0.5,
      });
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

  // ---------- hand tracking (optional) ----------
  async function toggleHands() {
    if (hands.loading) return;
    if (hands.on) {
      hands.on = false; hands.state = [];
      handBtn.setAttribute("aria-pressed", "false");
      toast("Hand wiping off");
      return;
    }
    if (!hasCamera) { toast("Hand wiping needs the camera"); return; }
    if (!hands.landmarker) {
      hands.loading = true;
      toast("Waking up the hand tracker…", 20000);
      try {
        const vision = await import(`${CFG.visionPkg}/vision_bundle.mjs`);
        const files = await vision.FilesetResolver.forVisionTasks(`${CFG.visionPkg}/wasm`);
        const opts = (delegate) => ({
          baseOptions: { modelAssetPath: CFG.handsModel, delegate },
          runningMode: "VIDEO",
          numHands: 2,
        });
        try { hands.landmarker = await vision.HandLandmarker.createFromOptions(files, opts("GPU")); }
        catch { hands.landmarker = await vision.HandLandmarker.createFromOptions(files, opts("CPU")); }
      } catch (err) {
        console.error(err);
        hands.loading = false;
        toast("Couldn't load hand tracking. Wipe with your finger or mouse instead.");
        return;
      }
      hands.loading = false;
    }
    hands.on = true;
    handBtn.setAttribute("aria-pressed", "true");
    toast("Point one finger to wipe. Open palm wipes wide.", 3800);
  }

  function lmToCanvas(lm, rect) {
    // landmarks are in un-mirrored video space; the canvas shows a mirror
    return { x: W - (rect.dx + lm.x * rect.dw), y: rect.dy + lm.y * rect.dh };
  }

  function updateHands() {
    if (!hands.on || !hands.landmarker || video.readyState < 2) return;
    if (video.currentTime === hands.lastVideoTime) return;
    hands.lastVideoTime = video.currentTime;
    let res;
    try { res = hands.landmarker.detectForVideo(video, performance.now()); } catch { return; }
    const rect = coverRect();
    const next = [];
    (res.landmarks || []).forEach((lms, h) => {
      const d = (a, b) => Math.hypot(lms[a].x - lms[b].x, lms[a].y - lms[b].y);
      const ext = (tip, pip) => d(tip, 0) > d(pip, 0) * 1.12;
      const idx = ext(8, 6), midF = ext(12, 10), ring = ext(16, 14), pinky = ext(20, 18);
      const nExt = idx + midF + ring + pinky;
      let mode = "hover", lmPt = lms[8], r = brushR(CFG.fingerBrush);
      if (nExt >= 3) { mode = "palm"; lmPt = lms[9]; r = brushR(CFG.palmBrush); }
      else if (idx && !ring && !pinky) { mode = "finger"; }
      const raw = lmToCanvas(lmPt, rect);
      const prev = hands.state[h];
      const p = prev ? { x: prev.x + (raw.x - prev.x) * 0.55, y: prev.y + (raw.y - prev.y) * 0.55 } : raw;
      if (mode !== "hover") {
        if (prev && prev.mode === mode) wipeSegment(prev.x, prev.y, p.x, p.y, r);
        else wipeSegment(p.x, p.y, p.x, p.y, r);
      }
      next[h] = { x: p.x, y: p.y, mode, r };
    });
    hands.state = next;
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
    } else if (media && (media.tagName === "IMG" ? media.complete : media.readyState >= 2)) {
      const r = coverRect();
      sctx.drawImage(media, r.dx, r.dy, r.dw, r.dh);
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

    // 3. wiped-clear areas
    updateHands();
    updateMask(dt);
    if (maskActive) {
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
    for (const f of snow) {
      f.y += f.vy * dt;
      f.ph += dt;
      if (f.y > H + 10) Object.assign(f, newSnow(false));
      ctx.globalAlpha = f.a;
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
      if (!h) continue;
      drawGlow(ctx, h.x, h.y, h.mode === "hover" ? glowR * 0.7 : h.r * 1.5, h.mode === "hover" ? 0.4 : 0.9);
    }
    ctx.globalCompositeOperation = "source-over";

    requestAnimationFrame(frame);
  }

  // ---------- camera ----------
  async function startCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error("no getUserMedia");
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
    video.srcObject = stream;
    await video.play();
    hasCamera = true;
  }

  async function begin() {
    $("start").disabled = true;
    try {
      await startCamera();
    } catch (err) {
      console.warn(err);
      hasCamera = false;
      toast("No camera, so here is a cosy window instead. You can still wipe the frost.", 5000);
    }
    started = true;
    intro.classList.add("gone");
    controls.hidden = false;
  }

  // ---------- controls ----------
  $("start").addEventListener("click", begin);
  function stopCamera() {
    const st = video.srcObject;
    if (st) st.getTracks().forEach((tr) => tr.stop());
    video.srcObject = null;
    hasCamera = false;
    if (hands.on) { hands.on = false; hands.state = []; handBtn.setAttribute("aria-pressed", "false"); }
  }
  document.querySelectorAll('label[for="file"]').forEach((l) => {
    l.tabIndex = 0;
    l.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fileInput.click(); } });
  });
  fileInput.addEventListener("change", () => {
    const f = fileInput.files && fileInput.files[0];
    fileInput.value = "";
    if (!f) return;
    const url = URL.createObjectURL(f);
    let el;
    if (f.type.startsWith("video/")) {
      el = document.createElement("video");
      el.muted = true; el.loop = true; el.playsInline = true; el.setAttribute("playsinline", "");
      el.src = url;
      el.play().catch(() => {});
    } else if (f.type.startsWith("image/")) {
      el = new Image();
      el.src = url;
    } else { toast("Pick a photo or a video"); return; }
    if (media && media.src) URL.revokeObjectURL(media.src);
    stopCamera();
    media = el;
    refrost();
    if (!started) { started = true; intro.classList.add("gone"); controls.hidden = false; }
    toast("Now wipe the frost off it");
  });
  handBtn.addEventListener("click", toggleHands);
  refrostBtn.addEventListener("click", () => { refrost(); toast("Fogged up again"); });
  regrowInput.addEventListener("input", () => { regrowLevel = Number(regrowInput.value); });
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
    if (!started || e.target.closest("input")) return;
    if (e.key === "r" || e.key === "R") { refrost(); toast("Fogged up again"); }
    if (e.key === "h" || e.key === "H") toggleHands();
  });

  let resizeTimer = 0;
  window.addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(resize, 150); });

  resize();
  requestAnimationFrame((t) => { lastT = t; frame(t); });

  // test hook
  window.__frost = { wipeSegment, refrost, get maskActive() { return maskActive; } };
})();
