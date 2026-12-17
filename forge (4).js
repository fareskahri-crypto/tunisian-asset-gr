/* ============================================================
   PBR Forge — app logic: source, pipeline, adjust, maps, ZIP
   All CPU work is debounced and off the render path (no lag).
   ============================================================ */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const smooth = (t) => t * t * (3 - 2 * t);

  /* ---------------- state ---------------- */
  const DEFAULTS = {
    src: { kind: 'proc', name: 'sample_plaster', seed: 1337, w: 1024, h: 1024 },
    pipeline: { outSize: 'original', upscale: false, seamless: true, method: 'offset-hard', seamBlend: 25, preset: 'Generic' },
    adjust: { zoom: 101, offX: 0, offY: 0, bright: 100, contrast: 72, gamma: 93 },
    shuffle: { image: false, seed: 1337 },
    viewer: { shape: 'sphere', env: 'studio', mode: 'lit', tiles: 3, exposure: 1.0, light: 315, displace: false, depth: 0.30, turntable: true, normalStr: 1.0 }
  };
  let S = JSON.parse(JSON.stringify(DEFAULTS));

  const PRESETS = {
    Generic: { s: 1.00, r0: 0.82, r1: -0.50, ao: 1.00 },
    Plaster: { s: 1.35, r0: 0.88, r1: -0.35, ao: 1.15 },
    Marble:  { s: 0.75, r0: 0.32, r1: -0.22, ao: 0.70 },
    Metal:   { s: 0.45, r0: 0.28, r1: -0.15, ao: 0.50 },
    Fabric:  { s: 1.60, r0: 0.94, r1: -0.12, ao: 1.25 }
  };

  const SAMPLES = ['sample_plaster', 'sample_concrete', 'sample_wood', 'sample_fabric'];

  /* ---------------- toasts ---------------- */
  function toast(msg, ms) {
    const wrap = $('toasts');
    if (!wrap) return;
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    wrap.appendChild(el);
    requestAnimationFrame(() => el.classList.add('on'));
    setTimeout(() => { el.classList.remove('on'); setTimeout(() => el.remove(), 350); }, ms || 2600);
  }

  /* ---------------- seeded procedural textures (tileable noise) ---------------- */
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function makeLattice(rng, freq) {
    const g = new Float32Array(freq * freq);
    for (let i = 0; i < g.length; i++) g[i] = rng();
    return { g, freq };
  }
  function sampleLattice(l, u, v) { // u,v in [0,1), wraps => tileable
    const f = l.freq;
    let x = u * f, y = v * f;
    const x0 = Math.floor(x), y0 = Math.floor(y);
    const fx = smooth(x - x0), fy = smooth(y - y0);
    const i00 = (y0 % f + f) % f * f + ((x0 % f) + f) % f;
    const i10 = (y0 % f + f) % f * f + (((x0 + 1) % f) + f) % f;
    const i01 = (((y0 + 1) % f) + f) % f * f + ((x0 % f) + f) % f;
    const i11 = (((y0 + 1) % f) + f) % f * f + (((x0 + 1) % f) + f) % f;
    const a = l.g[i00] + (l.g[i10] - l.g[i00]) * fx;
    const b = l.g[i01] + (l.g[i11] - l.g[i01]) * fx;
    return a + (b - a) * fy;
  }
  function fbm(lattices, u, v, oct) { // lattices[k] has freq base*2^k
    let sum = 0, amp = 0.5, norm = 0;
    for (let o = 0; o < oct; o++) {
      sum += sampleLattice(lattices[o], u, v) * amp;
      norm += amp; amp *= 0.5;
    }
    return sum / norm;
  }
  function buildLattices(rng, base, oct) {
    const ls = [];
    for (let o = 0; o < oct; o++) ls.push(makeLattice(rng, base << o));
    return ls;
  }

  function genSample(name, seed, size) {
    size = size || 1024;
    const cv = document.createElement('canvas');
    cv.width = cv.height = size;
    const ctx = cv.getContext('2d');
    const img = ctx.createImageData(size, size);
    const d = img.data;
    const rng = mulberry32(seed);

    if (name === 'sample_plaster') {
      const latB = buildLattices(rng, 8, 5);   // mottle
      const latT = buildLattices(rng, 6, 4);   // vein turbulence
      const latW = buildLattices(rng, 3, 3);   // vein width
      const latS = buildLattices(rng, 64, 2);  // speckle
      const latT2 = buildLattices(rng, 5, 4);  // vein 2 turbulence
      for (let y = 0; y < size; y++) {
        const v = y / size;
        for (let x = 0; x < size; x++) {
          const u = x / size;
          const mott = fbm(latB, u, v, 5) - 0.5;
          let r = 240 + mott * 18, g = 236 + mott * 16, b = 226 + mott * 14;
          const spec = (fbm(latS, u, v, 2) - 0.5) * 10;
          r += spec; g += spec; b += spec * 0.8;
          // main dark marble veins
          const turb = fbm(latT, u, v, 4) - 0.5;
          const t = u * 2.3 + v * 1.35 + turb * 3.4;
          const vein = Math.abs(((t % 1) + 1) % 1 - 0.5) * 2; // 0 at core
          const w = 0.05 + 0.09 * fbm(latW, u, v, 3);
          const mask = Math.max(0, 1 - vein / w);
          const m = mask * mask * (3 - 2 * mask);
          // secondary fine veins
          const t2 = u * 0.9 + v * 2.6 + (fbm(latT2, u, v, 4) - 0.5) * 4.2;
          const vein2 = Math.abs(((t2 % 1) + 1) % 1 - 0.5) * 2;
          const w2 = 0.022 + 0.03 * fbm(latW, v, u, 2);
          const m2 = Math.max(0, 1 - vein2 / w2);
          const mm = clamp(m * 0.95 + m2 * m2 * 0.55, 0, 1);
          r = r * (1 - mm) + 22 * mm;
          g = g * (1 - mm) + 29 * mm;
          b = b * (1 - mm) + 40 * mm;
          const i = (y * size + x) * 4;
          d[i] = clamp(r, 0, 255); d[i + 1] = clamp(g, 0, 255); d[i + 2] = clamp(b, 0, 255); d[i + 3] = 255;
        }
      }
    } else if (name === 'sample_concrete') {
      const latB = buildLattices(rng, 5, 5);
      const latP = buildLattices(rng, 3, 4);
      const latF = buildLattices(rng, 48, 2);
      for (let y = 0; y < size; y++) {
        const v = y / size;
        for (let x = 0; x < size; x++) {
          const u = x / size;
          let l = 0.60 + (fbm(latB, u, v, 5) - 0.5) * 0.20;
          const stain = fbm(latP, u, v, 4);
          if (stain > 0.62) l -= (stain - 0.62) * 0.55;
          const pore = fbm(latF, u, v, 2);
          if (pore > 0.80) l -= (pore - 0.80) * 1.1;
          const i = (y * size + x) * 4;
          d[i] = clamp(255 * l * 1.02, 0, 255);
          d[i + 1] = clamp(255 * l * 1.01, 0, 255);
          d[i + 2] = clamp(255 * l * 0.97, 0, 255);
          d[i + 3] = 255;
        }
      }
    } else if (name === 'sample_wood') {
      const latR = buildLattices(rng, 4, 4);
      const latG = buildLattices(rng, 32, 3);
      for (let y = 0; y < size; y++) {
        const v = y / size;
        for (let x = 0; x < size; x++) {
          const u = x / size;
          const warp = (fbm(latR, u, v, 4) - 0.5) * 0.55;
          const rr = (u * 0.75 + v * 0.35) + warp;
          const ring = Math.abs(((rr % 1) + 1) % 1 - 0.5) * 2; // 0 dark line .. 1 light
          const band = 0.42 + 0.5 * ring;
          const grain = 1 + (fbm(latG, u, v, 3) - 0.5) * 0.18;
          const i = (y * size + x) * 4;
          d[i] = clamp(178 * band * grain, 0, 255);
          d[i + 1] = clamp(126 * band * grain, 0, 255);
          d[i + 2] = clamp(76 * band * grain, 0, 255);
          d[i + 3] = 255;
        }
      }
    } else { // sample_fabric
      const latN = buildLattices(rng, 24, 3);
      const latW = buildLattices(rng, 8, 4);
      const N = 9;
      for (let y = 0; y < size; y++) {
        const v = y / size;
        for (let x = 0; x < size; x++) {
          const u = x / size;
          const su = Math.sin(u * Math.PI * 2 * N), sv = Math.sin(v * Math.PI * 2 * N);
          const weave = su * sv;
          const over = (weave > 0 ? su : sv);
          let l = 0.66 + 0.16 * over + (fbm(latN, u, v, 3) - 0.5) * 0.12 + (fbm(latW, u, v, 4) - 0.5) * 0.07;
          const i = (y * size + x) * 4;
          d[i] = clamp(255 * l, 0, 255);
          d[i + 1] = clamp(255 * l * 0.95, 0, 255);
          d[i + 2] = clamp(255 * l * 0.86, 0, 255);
          d[i + 3] = 255;
        }
      }
    }
    ctx.putImageData(img, 0, 0);
    return cv;
  }

  /* ---------------- source handling ---------------- */
  let srcCanvas = null; // current source (canvas), always

  function ensureSource() {
    if (!srcCanvas) srcCanvas = genSample(S.src.name, S.src.seed, S.src.w >= 1024 ? 1024 : S.src.w);
  }

  function setProceduralSource(name, seed) {
    S.src = { kind: 'proc', name, seed, w: 1024, h: 1024 };
    srcCanvas = genSample(name, seed, 1024);
  }

  function setImageSource(name, imgLike, w, h) {
    const maxSide = 2048;
    let cw = w, ch = h;
    if (Math.max(w, h) > maxSide) {
      const k = maxSide / Math.max(w, h);
      cw = Math.max(1, Math.round(w * k)); ch = Math.max(1, Math.round(h * k));
      toast('Image was large — scaled to ' + cw + '×' + ch + ' for real-time speed');
    }
    const cv = document.createElement('canvas');
    cv.width = cw; cv.height = ch;
    const ctx = cv.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(imgLike, 0, 0, cw, ch);
    srcCanvas = cv;
    S.src = { kind: 'img', name, w: cw, h: ch };
  }

  /* ---------------- pipeline bake ---------------- */
  const workCv = document.createElement('canvas');   // final albedo (toned, seamless)
  const mapsCv = document.createElement('canvas');   // rg=normal, b=rough, a=height
  const aoCv = document.createElement('canvas');     // r=ao
  let lastBakeMs = 0;
  let bakeTimer = 0;
  let bakeQueued = false;

  function scheduleBake(delay) {
    bakeQueued = true;
    $('statProc').hidden = false;
    clearTimeout(bakeTimer);
    bakeTimer = setTimeout(() => {
      bakeQueued = false;
      try { bakeNow(); }
      catch (e) {
        console.error(e);
        toast('Processing error: ' + (e && e.message ? e.message : e));
        $('statProc').hidden = true;
      }
    }, delay == null ? 110 : delay);
  }

  function toneLUT() {
    const lut = new Uint8ClampedArray(256);
    const b = S.adjust.bright / 100;
    const c = S.adjust.contrast / 100;
    const g = 100 / clamp(S.adjust.gamma, 10, 250);
    for (let i = 0; i < 256; i++) {
      let x = i / 255;
      x = (x - 0.5) * c + 0.5;
      x = clamp(x, 0, 1) * b;
      x = Math.pow(clamp(x, 0, 1), g);
      lut[i] = Math.round(clamp(x, 0, 1) * 255);
    }
    return lut;
  }

  function bakeNow() {
    const t0 = performance.now();
    ensureSource();
    const srcW = srcCanvas.width, srcH = srcCanvas.height;

    let W = srcW, H = srcH;
    if (S.pipeline.outSize !== 'original') W = H = parseInt(S.pipeline.outSize, 10) || srcW;
    if (S.pipeline.upscale) { W = Math.min(2048, W * 2); H = Math.min(2048, H * 2); }

    // -- fit source to working size --
    const fit = document.createElement('canvas');
    fit.width = W; fit.height = H;
    const fctx = fit.getContext('2d', { willReadFrequently: true });
    fctx.imageSmoothingEnabled = true; fctx.imageSmoothingQuality = 'high';
    fctx.drawImage(srcCanvas, 0, 0, srcW, srcH, 0, 0, W, H);

    // -- crop zoom + pan (wrap when seamless, clamp otherwise) --
    workCv.width = W; workCv.height = H;
    const wctx = workCv.getContext('2d', { willReadFrequently: true });
    const zoom = clamp(S.adjust.zoom, 100, 300) / 100;
    const cw = W / zoom, ch = H / zoom;
    const ox = clamp(S.adjust.offX, -50, 50) / 100;
    const oy = clamp(S.adjust.offY, -50, 50) / 100;
    if (S.pipeline.seamless) {
      const big = document.createElement('canvas');
      big.width = W * 3; big.height = H * 3;
      const bctx = big.getContext('2d');
      for (let j = 0; j < 3; j++) for (let i = 0; i < 3; i++) bctx.drawImage(fit, i * W, j * H);
      wctx.drawImage(big, W + ox * W, H + oy * H, cw, ch, 0, 0, W, H);
    } else {
      const sx = clamp(W / 2 - cw / 2 + ox * W, 0, W - cw);
      const sy = clamp(H / 2 - ch / 2 + oy * H, 0, H - ch);
      wctx.drawImage(fit, sx, sy, cw, ch, 0, 0, W, H);
    }

    // -- seamless blend + tone, single pass --
    const img = wctx.getImageData(0, 0, W, H);
    const data = img.data;
    const orig = new Uint8ClampedArray(data);
    const lut = toneLUT();
    const method = S.pipeline.seamless ? S.pipeline.method : 'none';
    if (method === 'offset-hard' || method === 'offset-soft' || method === 'mirror') {
      const hb = (S.pipeline.seamBlend / 100) * 0.25; // blend half-width (normalized)
      const soft = method !== 'offset-hard';
      for (let y = 0; y < H; y++) {
        const v = y / H;
        let mv = 0;
        if (method !== 'mirror') {
          const dv = Math.abs(v - 0.5);
          const tv = clamp(1 - dv / Math.max(hb, 1e-4), 0, 1);
          mv = soft ? smooth(tv) : tv;
        }
        for (let x = 0; x < W; x++) {
          const i = (y * W + x) * 4;
          let j = i;
          if (method === 'mirror') {
            const mx = x < W / 2 ? x : W - 1 - x;
            const my = y < H / 2 ? y : H - 1 - y;
            j = (my * W + mx) * 4;
          } else {
            const u = x / W;
            const du = Math.abs(u - 0.5);
            const tu = clamp(1 - du / Math.max(hb, 1e-4), 0, 1);
            const mu = soft ? smooth(tu) : tu;
            const m = Math.max(mu, mv);
            if (m > 0.001) {
              const rx = W - 1 - x, ry = H - 1 - y;
              j = (ry * W + rx) * 4;
              data[i] = orig[i] * (1 - m) + orig[j] * m;
              data[i + 1] = orig[i + 1] * (1 - m) + orig[j + 1] * m;
              data[i + 2] = orig[i + 2] * (1 - m) + orig[j + 2] * m;
              j = -1; // mixed already
            }
          }
          if (j >= 0) {
            data[i] = orig[j]; data[i + 1] = orig[j + 1]; data[i + 2] = orig[j + 2];
          }
          data[i] = lut[data[i]]; data[i + 1] = lut[data[i + 1]]; data[i + 2] = lut[data[i + 2]];
        }
      }
    } else {
      for (let i = 0; i < data.length; i += 4) {
        data[i] = lut[data[i]]; data[i + 1] = lut[data[i + 1]]; data[i + 2] = lut[data[i + 2]];
      }
    }
    wctx.putImageData(img, 0, 0);

    // -- derive maps: height (luma), normal (sobel), roughness --
    mapsCv.width = W; mapsCv.height = H;
    const mctx = mapsCv.getContext('2d', { willReadFrequently: true });
    const mimg = mctx.createImageData(W, H);
    const md = mimg.data;
    const P = PRESETS[S.pipeline.preset] || PRESETS.Generic;
    const sobK = P.s * 2.6;
    const wrap = S.pipeline.seamless;
    const luma = new Float32Array(W * H);
    for (let p = 0, q = 0; p < W * H; p++, q += 4) {
      luma[p] = (0.2126 * data[q] + 0.7152 * data[q + 1] + 0.0722 * data[q + 2]) / 255;
    }
    const L = (x, y) => {
      if (wrap) {
        x = ((x % W) + W) % W; y = ((y % H) + H) % H;
      } else {
        x = clamp(x, 0, W - 1); y = clamp(y, 0, H - 1);
      }
      return luma[y * W + x];
    };
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const gx = (L(x + 1, y) - L(x - 1, y)) * sobK;
        const gy = (L(x, y + 1) - L(x, y - 1)) * sobK;
        let nx = -gx, ny = gy, nz = 1;
        const il = 1 / Math.sqrt(nx * nx + ny * ny + 1);
        nx *= il; ny *= il; nz *= il;
        const p = y * W + x, q = p * 4;
        md[q] = (nx * 0.5 + 0.5) * 255;
        md[q + 1] = (ny * 0.5 + 0.5) * 255;
        md[q + 2] = clamp(P.r0 + luma[p] * P.r1, 0.02, 1.0) * 255;
        md[q + 3] = luma[p] * 255;
      }
    }
    // height into alpha
    for (let p = 0, q = 3; p < W * H; p++, q += 4) md[q] = luma[p] * 255;
    mctx.putImageData(mimg, 0, 0);

    // -- AO (cavity from blurred height, computed at 1/4 res) --
    const aw = Math.max(1, W >> 2), ah = Math.max(1, H >> 2);
    const small = document.createElement('canvas');
    small.width = aw; small.height = ah;
    const sctx = small.getContext('2d', { willReadFrequently: true });
    sctx.drawImage(workCv, 0, 0, aw, ah);
    const simg = sctx.getImageData(0, 0, aw, ah);
    const sd = simg.data;
    const sl = new Float32Array(aw * ah);
    for (let p = 0, q = 0; p < aw * ah; p++, q += 4) sl[p] = (sd[q] * 0.2126 + sd[q + 1] * 0.7152 + sd[q + 2] * 0.0722) / 255;
    const blur = new Float32Array(aw * ah);
    const bl2 = new Float32Array(aw * ah);
    for (let y = 0; y < ah; y++) for (let x = 0; x < aw; x++) {
      let s = 0, n = 0;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        let xx = x + dx, yy = y + dy;
        if (wrap) { xx = ((xx % aw) + aw) % aw; yy = ((yy % ah) + ah) % ah; }
        else { xx = clamp(xx, 0, aw - 1); yy = clamp(yy, 0, ah - 1); }
        s += sl[yy * aw + xx]; n++;
      }
      blur[y * aw + x] = s / n;
    }
    for (let y = 0; y < ah; y++) for (let x = 0; x < aw; x++) {
      let s = 0, n = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        let xx = x + dx, yy = y + dy;
        if (wrap) { xx = ((xx % aw) + aw) % aw; yy = ((yy % ah) + ah) % ah; }
        else { xx = clamp(xx, 0, aw - 1); yy = clamp(yy, 0, ah - 1); }
        s += blur[yy * aw + xx]; n++;
      }
      bl2[y * aw + x] = s / n;
    }
    for (let p = 0; p < aw * ah; p++) {
      const cav = clamp(1 - Math.max(0, bl2[p] - sl[p]) * 6.0 * P.ao, 0, 1);
      sd[p * 4] = sd[p * 4 + 1] = sd[p * 4 + 2] = cav * 255; sd[p * 4 + 3] = 255;
    }
    sctx.putImageData(simg, 0, 0);
    aoCv.width = W; aoCv.height = H;
    const actx = aoCv.getContext('2d');
    actx.imageSmoothingEnabled = true; actx.imageSmoothingQuality = 'high';
    actx.clearRect(0, 0, W, H);
    actx.drawImage(small, 0, 0, W, H);

    // -- push to GPU --
    if (window.glr) window.glr.updateMaps(workCv, mapsCv, aoCv);

    lastBakeMs = performance.now() - t0;
    $('statProc').hidden = true;
    updateSourceRow();
    updateStatus();
  }

  /* ---------------- UI helpers ---------------- */
  function updateSourceRow() {
    const th = $('srcThumb');
    const t = th.getContext('2d');
    t.imageSmoothingQuality = 'high';
    t.clearRect(0, 0, th.width, th.height);
    if (srcCanvas) t.drawImage(srcCanvas, 0, 0, th.width, th.height);
    $('srcName').textContent = S.src.name;
    $('srcMeta').textContent = S.src.w + '×' + S.src.h + (S.src.kind === 'proc' ? ' · procedural' : ' · image');
  }

  let frameMs = 0, gpuScale = 1;
  function updateStatus() {
    const w = workCv.width || 0;
    const left = 'source ' + S.src.w + '×' + S.src.h +
      (w ? ' · working ' + w + '×' + workCv.height : '') +
      ' · ' + (frameMs ? frameMs.toFixed(1) : '0.0') + ' ms' +
      (gpuScale < 1 ? ' · auto\u2011q ' + Math.round(gpuScale * 100) + '%' : '');
    $('statText').textContent = left;
  }

  function fillRange(el) {
    const min = +el.min, max = +el.max, v = +el.value;
    const p = max > min ? ((v - min) / (max - min)) * 100 : 0;
    el.style.background = 'linear-gradient(90deg, var(--acc) ' + p + '%, #343b46 ' + p + '%)';
  }
  function bindRange(id, valId, fmt, onChange) {
    const el = $(id), val = $(valId);
    const apply = () => {
      val.textContent = fmt(+el.value);
      fillRange(el);
    };
    el.addEventListener('input', () => { apply(); onChange(+el.value); });
    apply();
    return { el, refresh: apply };
  }

  /* ---------------- engine ---------------- */
  window.glr = null;
  function initEngine() {
    const cv = $('gl');
    window.glr = new ForgeGL(cv, {
      onFatal: (msg) => {
        const f = $('glFatal');
        $('glFatalMsg').textContent = msg;
        f.hidden = false;
      },
      onContextLost: () => toast('GPU context lost — recovering…'),
      onContextRestored: () => {
        if (window.glr) window.glr.updateMaps(workCv, mapsCv, aoCv);
        toast('Viewer recovered');
      },
      onStats: (st) => {
        frameMs = st.ms; gpuScale = st.scale;
        updateStatus();
      }
    });
    const ok = window.glr.init();
    if (ok) {
      window.glr.attachInput();
      window.glr.start();
    }
    $('gpuName').textContent = window.glr.gpuString;
    $('gpuName').title = window.glr.gpuString;
    return ok;
  }

  function pushViewer() {
    const V = S.viewer;
    const map = { lit: 0, ray: 1, tile: 2, map: 3 };
    const shapes = { sphere: 0, cube: 1, torus: 2 };
    const envs = { studio: 0, dark: 1, outdoor: 2, neutral: 3 };
    const P = window.glr.params;
    P.mode = map[V.mode] != null ? map[V.mode] : 0;
    P.shape = shapes[V.shape] != null ? shapes[V.shape] : 0;
    P.env = envs[V.env] != null ? envs[V.env] : 0;
    P.tiles = V.tiles;
    P.exposure = V.exposure;
    P.light = V.light;
    P.displace = V.displace;
    P.depth = V.depth;
    P.turntable = V.turntable;
    P.normalStr = V.normalStr;
    P.mapview = window.mapView || 1;
    window.glr.requestFrame();
    $('mapChip').hidden = !(P.mode === 3);
    if (P.mode === 3) $('mapChipTxt').textContent = 'MAP VIEW ' + ['', 'albedo', 'normal', 'roughness', 'height', 'AO', 'tiling'][P.mapview] + ' — press 0 to exit';
  }

  /* ---------------- ZIP writer (STORE, no deps) ---------------- */
  const CRC_T = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();
  function crc32(u8) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < u8.length; i++) c = CRC_T[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }
  function zipStore(files) {
    const chunks = [], central = [];
    let offset = 0;
    const enc = new TextEncoder();
    const now = new Date();
    const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xFFFF;
    const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xFFFF;
    for (const f of files) {
      const name = enc.encode(f.name);
      const crc = crc32(f.data);
      const dv = new DataView(new ArrayBuffer(30));
      dv.setUint32(0, 0x04034b50, true);
      dv.setUint16(4, 20, true); dv.setUint16(6, 0, true); dv.setUint16(8, 0, true);
      dv.setUint16(10, dosTime, true); dv.setUint16(12, dosDate, true);
      dv.setUint32(14, crc, true);
      dv.setUint32(18, f.data.length, true); dv.setUint32(22, f.data.length, true);
      dv.setUint16(26, name.length, true); dv.setUint16(28, 0, true);
      chunks.push(new Uint8Array(dv.buffer), name, f.data);
      central.push({ name, crc, size: f.data.length, off: offset });
      offset += 30 + name.length + f.data.length;
    }
    const cdStart = offset;
    for (const c of central) {
      const dv = new DataView(new ArrayBuffer(46));
      dv.setUint32(0, 0x02014b50, true);
      dv.setUint16(4, 20, true); dv.setUint16(6, 20, true);
      dv.setUint16(8, 0, true); dv.setUint16(10, 0, true);
      dv.setUint16(12, dosTime, true); dv.setUint16(14, dosDate, true);
      dv.setUint32(16, c.crc, true);
      dv.setUint32(20, c.size, true); dv.setUint32(24, c.size, true);
      dv.setUint16(28, c.name.length, true);
      dv.setUint32(42, c.off, true);
      chunks.push(new Uint8Array(dv.buffer), c.name);
      offset += 46 + c.name.length;
    }
    const dv = new DataView(new ArrayBuffer(22));
    dv.setUint32(0, 0x06054b50, true);
    dv.setUint16(8, central.length, true); dv.setUint16(10, central.length, true);
    dv.setUint32(12, offset - cdStart, true); dv.setUint32(16, cdStart, true);
    chunks.push(new Uint8Array(dv.buffer));
    return new Blob(chunks, { type: 'application/zip' });
  }
  /* ---------------- image encoding with fail-safe ----------------
     canvas.toBlob can silently never call back in some embedded/browser
     shells. We probe it once at boot and fall back to toDataURL (which uses
     a different code path) so exports NEVER hang. */
  let blobOK = null;
  function probeBlob() {
    return new Promise((res) => {
      let settled = false;
      const done = (v) => { if (!settled) { settled = true; res(v); } };
      try {
        const c = document.createElement('canvas');
        c.width = c.height = 2;
        c.toBlob((b) => done(!!b), 'image/png');
        setTimeout(() => done(false), 450);
      } catch (e) { done(false); }
    });
  }
  function b64ToU8(url) {
    const b64 = url.substring(url.indexOf(',') + 1);
    const bin = atob(b64);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8;
  }
  function canvasU8(cv, type, q) {
    const viaDataURL = () => {
      try { return Promise.resolve(b64ToU8(cv.toDataURL(type, q))); }
      catch (e) { return Promise.reject(new Error('canvas encode failed')); }
    };
    if (blobOK === false) return viaDataURL();
    return new Promise((res, rej) => {
      let done = false;
      const finish = (p) => { if (!done) { done = true; p.then(res).catch(rej); } };
      try {
        cv.toBlob((b) => {
          if (done) return;
          if (!b) { finish(viaDataURL()); return; }
          finish(b.arrayBuffer().then((ab) => new Uint8Array(ab)).catch(() => b64ToU8(cv.toDataURL(type, q))));
        }, type, q);
      } catch (e) { finish(viaDataURL()); return; }
      setTimeout(() => { if (!done) finish(viaDataURL()); }, 2500); // hang fail-safe
    });
  }
  function channelCanvas(srcMapsCv, ch) { // 0..3 -> grayscale canvas
    const W = srcMapsCv.width, H = srcMapsCv.height;
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    const img = ctx.getImageData(0, 0, W, H);
    const s = srcMapsCv.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
    for (let p = 0, q = 0; p < W * H; p++, q += 4) {
      const v = s[p * 4 + ch];
      img.data[q] = img.data[q + 1] = img.data[q + 2] = v;
      img.data[q + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    return c;
  }
  function download(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 4000);
  }

  async function exportZip() {
    try {
      if (bakeQueued) { clearTimeout(bakeTimer); bakeNow(); }
      toast('Packing ZIP…', 1600);
      const W = workCv.width, H = workCv.height;
      const settings = settingsJSON();
      const files = [
        { name: 'albedo.png', data: await canvasU8(workCv, 'image/png') },
        { name: 'normal.png', data: await canvasU8(normalOnlyCanvas(), 'image/png') },
        { name: 'roughness.png', data: await canvasU8(channelCanvas(mapsCv, 2), 'image/png') },
        { name: 'height.png', data: await canvasU8(channelCanvas(mapsCv, 3), 'image/png') },
        { name: 'ao.png', data: await canvasU8(channelCanvas(aoCv, 0), 'image/png') },
        { name: 'params.json', data: new TextEncoder().encode(JSON.stringify(settings, null, 2)) }
      ];
      const prev = window.glr && window.glr.snapshot();
      if (prev) files.push({ name: 'preview.jpg', data: await canvasU8(prev, 'image/jpeg', 0.9) });
      const zip = zipStore(files);
      download(zip, 'pbrforge_' + String(S.src.name).replace(/[^\w.-]+/g, '_') + '_' + W + 'x' + H + '.zip');
      toast('ZIP downloaded — ' + files.length + ' files, ' + W + '×' + H);
    } catch (e) {
      console.error(e);
      toast('ZIP export failed: ' + (e && e.message ? e.message : e));
    }
  }

  function normalOnlyCanvas() {
    // proper normal map PNG (rgb = xy from maps + z)
    const W = mapsCv.width, H = mapsCv.height;
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    const src = mapsCv.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
    const img = ctx.createImageData(W, H);
    for (let p = 0, q = 0; p < W * H; p++, q += 4) {
      const nx = src[p * 4] / 127.5 - 1, ny = src[p * 4 + 1] / 127.5 - 1;
      const nz = Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny));
      img.data[q] = src[p * 4];
      img.data[q + 1] = src[p * 4 + 1];
      img.data[q + 2] = Math.round(nz * 127.5 + 127.5);
      img.data[q + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    return c;
  }

  /* ---------------- settings ---------------- */
  function settingsJSON() {
    const o = { app: 'pbr-forge', version: 1, pipeline: S.pipeline, adjust: S.adjust, shuffle: S.shuffle, viewer: S.viewer, source: { kind: S.src.kind, name: S.src.name, seed: S.src.seed, w: S.src.w, h: S.src.h } };
    if (S.src.kind === 'img' && srcCanvas) {
      try {
        const url = srcCanvas.toDataURL('image/png');
        if (url.length < 1.6e6) o.source.dataURL = url;
        else o.source.dataURL = srcCanvas.toDataURL('image/jpeg', 0.85);
      } catch (e) { /* skip */ }
    }
    return o;
  }
  function applySettings(o) {
    if (!o || o.app !== 'pbr-forge') throw new Error('not a PBR Forge settings file');
    const D = JSON.parse(JSON.stringify(DEFAULTS));
    S = {
      src: D.src,
      pipeline: Object.assign(D.pipeline, o.pipeline || {}),
      adjust: Object.assign(D.adjust, o.adjust || {}),
      shuffle: Object.assign(D.shuffle, o.shuffle || {}),
      viewer: Object.assign(D.viewer, o.viewer || {})
    };
    if (o.source && o.source.name) {
      if (o.source.kind === 'proc') {
        setProceduralSource(String(o.source.name), (o.source.seed | 0) || 1337);
      } else if (o.source.dataURL) {
        const img = new Image();
        img.onload = () => {
          setImageSource(String(o.source.name), img, img.naturalWidth, img.naturalHeight);
          syncUI(); scheduleBake(0); toast('Settings applied');
        };
        img.onerror = () => { setProceduralSource('sample_plaster', 1337); syncUI(); scheduleBake(0); toast('Embedded image unreadable — used sample'); };
        img.src = o.source.dataURL;
        syncUI(); return;
      } else {
        setProceduralSource('sample_plaster', 1337);
      }
    } else {
      setProceduralSource('sample_plaster', 1337);
    }
    syncUI(); scheduleBake(0);
    toast('Settings applied');
  }

  /* ---------------- sync UI <-> state ---------------- */
  const R = {};
  function syncUI() {
    $('selOut').value = S.pipeline.outSize;
    $('chkUpscale').checked = S.pipeline.upscale;
    $('upsPill').textContent = S.pipeline.upscale ? '2×' : 'OFF';
    $('chkSeamless').checked = S.pipeline.seamless;
    $('selMethod').value = S.pipeline.method;
    $('selPreset').value = S.pipeline.preset;
    $('chkShuffle').checked = S.shuffle.image;
    $('inpSeed').value = S.shuffle.seed;
    $('selShape').value = S.viewer.shape;
    $('selEnv').value = S.viewer.env;
    $('selMode').value = S.viewer.mode;
    $('chkDisplace').checked = S.viewer.displace;
    $('chkTurntable').checked = S.viewer.turntable;
    R.zoom.el.value = S.adjust.zoom; R.zoom.refresh();
    R.offX.el.value = S.adjust.offX; R.offX.refresh();
    R.offY.el.value = S.adjust.offY; R.offY.refresh();
    R.bright.el.value = S.adjust.bright; R.bright.refresh();
    R.contrast.el.value = S.adjust.contrast; R.contrast.refresh();
    R.gamma.el.value = S.adjust.gamma; R.gamma.refresh();
    R.blend.el.value = S.pipeline.seamBlend; R.blend.refresh();
    R.tiles.el.value = S.viewer.tiles; R.tiles.refresh();
    R.expo.el.value = S.viewer.exposure; R.expo.refresh();
    R.light.el.value = S.viewer.light; R.light.refresh();
    R.depth.el.value = S.viewer.depth; R.depth.refresh();
    updateSourceRow();
    pushViewer();
  }

  /* ---------------- randomizers ---------------- */
  const rnd = (a, b) => a + Math.random() * (b - a);
  const rndi = (a, b) => Math.round(rnd(a, b));
  function doRandomize() {
    if (S.shuffle.image && S.src.kind === 'proc') {
      S.shuffle.seed = (Math.random() * 1e9) | 0;
      setProceduralSource(S.src.name, S.shuffle.seed);
      $('inpSeed').value = S.shuffle.seed;
    }
    S.adjust.zoom = rndi(100, 145);
    S.adjust.offX = rndi(-18, 18);
    S.adjust.offY = rndi(-18, 18);
    S.adjust.bright = rndi(88, 116);
    S.adjust.contrast = rndi(55, 145);
    S.adjust.gamma = rndi(78, 128);
    if (S.pipeline.seamless) S.pipeline.seamBlend = rndi(8, 60);
    syncUI(); scheduleBake(0);
    toast('Randomized');
  }
  function doParams() {
    S.viewer.exposure = +rnd(0.65, 1.55).toFixed(2);
    S.viewer.light = rndi(0, 359);
    S.viewer.depth = +rnd(0.08, 0.62).toFixed(2);
    S.viewer.displace = Math.random() < 0.4;
    S.viewer.normalStr = +rnd(0.5, 1.7).toFixed(2);
    const envs = ['studio', 'dark', 'outdoor', 'neutral'];
    S.viewer.env = envs[rndi(0, envs.length - 1)];
    syncUI();
    toast('Viewer params shuffled');
  }

  /* ---------------- boot ---------------- */
  function bindAll() {
    /* pipeline */
    $('selOut').addEventListener('change', (e) => { S.pipeline.outSize = e.target.value; scheduleBake(0); });
    $('chkUpscale').addEventListener('change', (e) => { S.pipeline.upscale = e.target.checked; $('upsPill').textContent = e.target.checked ? '2×' : 'OFF'; scheduleBake(0); });
    $('chkSeamless').addEventListener('change', (e) => { S.pipeline.seamless = e.target.checked; scheduleBake(0); });
    $('selMethod').addEventListener('change', (e) => { S.pipeline.method = e.target.value; scheduleBake(0); });
    $('selPreset').addEventListener('change', (e) => { S.pipeline.preset = e.target.value; scheduleBake(0); });
    R.blend = bindRange('rngBlend', 'valBlend', (v) => v + '%', (v) => { S.pipeline.seamBlend = v; scheduleBake(); });

    /* adjust */
    R.zoom = bindRange('rngZoom', 'valZoom', (v) => v + '%', (v) => { S.adjust.zoom = v; scheduleBake(); });
    R.offX = bindRange('rngOffX', 'valOffX', (v) => v + '%', (v) => { S.adjust.offX = v; scheduleBake(); });
    R.offY = bindRange('rngOffY', 'valOffY', (v) => v + '%', (v) => { S.adjust.offY = v; scheduleBake(); });
    R.bright = bindRange('rngBright', 'valBright', (v) => v.toFixed(2), (v) => { S.adjust.bright = v; scheduleBake(); });
    R.contrast = bindRange('rngContrast', 'valContrast', (v) => v.toFixed(2), (v) => { S.adjust.contrast = v; scheduleBake(); });
    R.gamma = bindRange('rngGamma', 'valGamma', (v) => v.toFixed(2), (v) => { S.adjust.gamma = v; scheduleBake(); });

    /* shuffle */
    $('chkShuffle').addEventListener('change', (e) => { S.shuffle.image = e.target.checked; });
    $('inpSeed').addEventListener('change', (e) => {
      const s = parseInt(e.target.value, 10) || 0;
      S.shuffle.seed = s;
      if (S.src.kind === 'proc') { setProceduralSource(S.src.name, s); scheduleBake(0); }
    });

    /* viewer */
    $('selShape').addEventListener('change', (e) => { S.viewer.shape = e.target.value; pushViewer(); });
    $('selEnv').addEventListener('change', (e) => { S.viewer.env = e.target.value; pushViewer(); });
    $('selMode').addEventListener('change', (e) => {
      S.viewer.mode = e.target.value;
      if (S.viewer.mode === 'map' && !window.mapView) window.mapView = 1;
      pushViewer();
    });
    R.tiles = bindRange('rngTiles', 'valTiles', (v) => String(v), (v) => { S.viewer.tiles = v; pushViewer(); });
    R.expo = bindRange('rngExpo', 'valExpo', (v) => v.toFixed(2), (v) => { S.viewer.exposure = v; pushViewer(); });
    R.light = bindRange('rngLight', 'valLight', (v) => v + '°', (v) => { S.viewer.light = v; pushViewer(); });
    R.depth = bindRange('rngDepth', 'valDepth', (v) => v.toFixed(2), (v) => { S.viewer.depth = v; pushViewer(); });
    $('chkDisplace').addEventListener('change', (e) => { S.viewer.displace = e.target.checked; pushViewer(); });
    $('chkTurntable').addEventListener('change', (e) => { S.viewer.turntable = e.target.checked; pushViewer(); });

    /* toolbar */
    $('btnSample').addEventListener('click', () => {
      const i = SAMPLES.indexOf(S.src.name);
      const next = SAMPLES[(i + 1) % SAMPLES.length];
      setProceduralSource(next, (Math.random() * 1e9) | 0);
      syncUI(); scheduleBake(0);
      toast('Sample: ' + next);
    });
    $('btnRandom').addEventListener('click', doRandomize);
    $('btnParams').addEventListener('click', doParams);
    $('btnZip').addEventListener('click', exportZip);
    $('btnReset').addEventListener('click', () => {
      S = JSON.parse(JSON.stringify(DEFAULTS));
      setProceduralSource('sample_plaster', 1337);
      if (window.glr) window.glr.resetCamera();
      window.mapView = 0;
      syncUI(); scheduleBake(0);
      toast('Reset to defaults');
    });
    $('btnSave').addEventListener('click', () => {
      try {
        download(new Blob([JSON.stringify(settingsJSON(), null, 2)], { type: 'application/json' }), 'pbrforge-settings.json');
        toast('Settings saved');
      } catch (e) { toast('Save failed: ' + e.message); }
    });
    $('btnLoad').addEventListener('click', () => $('fileLoad').click());
    $('fileLoad').addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      const rd = new FileReader();
      rd.onload = () => {
        try { applySettings(JSON.parse(rd.result)); }
        catch (err) { toast('Could not load: ' + err.message); }
      };
      rd.onerror = () => toast('Could not read that file');
      rd.readAsText(f);
      e.target.value = '';
    });

    /* viewport buttons */
    $('btnSnap').addEventListener('click', () => {
      if (!window.glr) return toast('Viewer not running');
      const cv = window.glr.snapshot();
      if (!cv) return toast('Snapshot failed');
      canvasU8(cv, 'image/png').then((u8) => {
        download(new Blob([u8], { type: 'image/png' }), 'pbrforge_preview.png');
        toast('Snapshot saved');
      }).catch(() => toast('Snapshot failed'));
    });
    $('btnEdit').addEventListener('click', () => {
      const panel = $('panelAdjust');
      panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
      panel.classList.remove('flash');
      void panel.offsetWidth;
      panel.classList.add('flash');
      toast('Crop & tone controls — left panel');
    });
    $('btnFull2').addEventListener('click', toggleFull);

    /* sidebar toggle (small screens) */
    $('sideToggle').addEventListener('click', () => $('side').classList.toggle('open'));

    /* upload: click + drop + paste */
    $('dropZone').addEventListener('click', () => $('fileInput').click());
    $('fileInput').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) loadFile(f); e.target.value = ''; });
    ['dragover', 'dragenter'].forEach((ev) => {
      window.addEventListener(ev, (e) => { e.preventDefault(); $('dropZone').classList.add('over'); });
    });
    ['dragleave', 'drop'].forEach((ev) => {
      window.addEventListener(ev, (e) => { e.preventDefault(); if (ev === 'drop' || e.target === document.documentElement) $('dropZone').classList.remove('over'); });
    });
    window.addEventListener('drop', (e) => {
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) loadFile(f);
    });
    window.addEventListener('paste', (e) => {
      const items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      for (const it of items) {
        if (it.type && it.type.startsWith('image/')) {
          const f = it.getAsFile();
          if (f) { loadFile(f); e.preventDefault(); }
          return;
        }
      }
    });

    /* keyboard */
    window.addEventListener('keydown', (e) => {
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA')) return;
      const k = e.key;
      if (k >= '1' && k <= '6') {
        const n = +k;
        window.mapView = n;
        S.viewer.mode = 'map';
        $('selMode').value = 'map';
        pushViewer();
        e.preventDefault();
      } else if (k === '0' || k === 'Escape') {
        if (S.viewer.mode === 'map') {
          window.mapView = 0;
          S.viewer.mode = 'lit';
          $('selMode').value = 'lit';
          pushViewer();
        }
        if (k === 'Escape') return;
        e.preventDefault();
      } else if (k === 'e' || k === 'E') { exportZip(); e.preventDefault(); }
      else if (k === 'f' || k === 'F') { toggleFull(); e.preventDefault(); }
      else if (k === 'r' || k === 'R') { if (window.glr) window.glr.resetCamera(); e.preventDefault(); }
      else if (k === ' ') {
        S.viewer.turntable = !S.viewer.turntable;
        $('chkTurntable').checked = S.viewer.turntable;
        pushViewer(); e.preventDefault();
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (window.glr) { if (document.hidden) window.glr.stop(); else window.glr.start(); }
    });
  }

  function toggleFull() {
    try {
      if (!document.fullscreenElement) document.documentElement.requestFullscreen().catch(() => toast('Fullscreen blocked by browser'));
      else document.exitFullscreen();
    } catch (e) { toast('Fullscreen not available'); }
  }

  function loadFile(f) {
    if (!f.type || !f.type.startsWith('image/')) { toast('That file is not an image'); return; }
    const url = URL.createObjectURL(f);
    const img = new Image();
    img.onload = () => {
      setImageSource(f.name.replace(/\.[^.]+$/, ''), img, img.naturalWidth, img.naturalHeight);
      URL.revokeObjectURL(url);
      syncUI(); scheduleBake(0);
      toast('Source: ' + f.name);
    };
    img.onerror = () => { URL.revokeObjectURL(url); toast('Could not read that image'); };
    img.src = url;
  }

  /* ---------------- go ---------------- */
  function boot() {
    bindAll();
    probeBlob().then((v) => { blobOK = v; });
    const ok = initEngine();
    setProceduralSource('sample_plaster', 1337);
    syncUI();
    if (ok) scheduleBake(0);
    else {
      // engine dead — still allow map-side workflow? show fatal overlay already; keep bake for ZIP
      scheduleBake(0);
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
