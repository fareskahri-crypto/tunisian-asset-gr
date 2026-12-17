/* ============================================================
   PBR Forge — WebGL2 real-time viewer engine
   One fullscreen triangle, one uber-shader, zero framework.
   Modes: 0 = Lit 3D, 1 = Raytraced, 2 = Tiling flat, 3 = Map view
   ============================================================ */
(function () {
  'use strict';

  const VERT = `#version 300 es
  void main(){
    vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
    gl_Position = vec4(p, 0.0, 1.0);
  }`;

  const FRAG = `#version 300 es
  precision highp float;
  out vec4 O;

  uniform vec2  uRes;
  uniform vec3  uCamPos;
  uniform vec3  uCamR;
  uniform vec3  uCamU;
  uniform vec3  uCamF;
  uniform float uFovTan;
  uniform float uTiles;
  uniform float uExposure;
  uniform float uLightDeg;
  uniform float uDisplace;
  uniform float uDepth;
  uniform float uNormalStr;
  uniform float uStepFac;
  uniform int   uMode;
  uniform int   uShape;
  uniform int   uEnv;
  uniform int   uMapView;
  uniform sampler2D uAlbedo;
  uniform sampler2D uMaps;
  uniform sampler2D uAO;

  const float PI = 3.14159265;
  const float FLOOR_Y = -1.52;

  float hash12(vec2 p){
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
  }

  /* ---------------- environment ---------------- */
  vec3 envColor(vec3 rd){
    if(uEnv == 3) return vec3(0.18);
    if(uEnv == 1){
      vec3 c = vec3(0.010, 0.011, 0.014);
      c += vec3(0.9, 0.95, 1.05) * 2.2 * smoothstep(0.90, 0.999, dot(rd, normalize(vec3(0.25, 0.85, -0.35))));
      return c;
    }
    if(uEnv == 2){
      vec3 sky = mix(vec3(0.55, 0.62, 0.74), vec3(0.16, 0.38, 0.78), smoothstep(0.0, 0.65, rd.y));
      vec3 gnd = vec3(0.20, 0.18, 0.15);
      vec3 c = mix(gnd, sky, smoothstep(-0.05, 0.08, rd.y));
      vec3 sun = normalize(vec3(0.45, 0.55, 0.55));
      c += vec3(1.2, 1.0, 0.75) * 12.0 * smoothstep(0.9985, 0.9996, dot(rd, sun));
      c += vec3(0.4, 0.36, 0.30) * 0.35 * pow(max(dot(rd, sun), 0.0), 6.0);
      return c;
    }
    float h = rd.y * 0.5 + 0.5;
    vec3 c = mix(vec3(0.030, 0.034, 0.042), vec3(0.11, 0.12, 0.14), pow(h, 1.4));
    c += vec3(1.0, 0.96, 0.90) * 4.0 * smoothstep(0.850, 0.995, dot(rd, normalize(vec3(-0.55, 0.72, 0.38))));
    c += vec3(0.55, 0.62, 0.78) * 2.1 * smoothstep(0.900, 0.999, dot(rd, normalize(vec3(0.80, 0.18, 0.45))));
    c += vec3(0.05, 0.05, 0.055) * smoothstep(-0.15, -1.0, rd.y);
    return c;
  }

  /* ---------------- shape helpers ---------------- */
  vec3 baseNormal(vec3 p){
    if(uShape == 0) return normalize(p);
    if(uShape == 1){
      vec3 a = abs(p);
      if(a.x >= a.y && a.x >= a.z) return vec3(sign(p.x), 0.0, 0.0);
      if(a.y >= a.z) return vec3(0.0, sign(p.y), 0.0);
      return vec3(0.0, 0.0, sign(p.z));
    }
    vec2 xz = p.xz;
    float l = length(xz);
    vec2 cp = (l > 1e-4 ? xz / l : vec2(1.0, 0.0)) * 0.82;
    return normalize(p - vec3(cp.x, 0.0, cp.y));
  }

  vec2 shapeUV(vec3 p, vec3 n){
    if(uShape == 0){
      return vec2(0.5 + atan(n.z, n.x) / (2.0 * PI), 0.5 - asin(clamp(n.y, -1.0, 1.0)) / PI);
    }
    if(uShape == 1){
      vec3 a = abs(n);
      vec2 q;
      if(a.x >= a.y && a.x >= a.z) q = p.zy;
      else if(a.y >= a.z) q = p.xz;
      else q = p.xy;
      return q / 1.56 + 0.5;
    }
    float major = atan(p.z, p.x) / (2.0 * PI) + 0.5;
    vec2 q = vec2(length(p.xz) - 0.82, p.y);
    float minor = atan(q.y, q.x) / (2.0 * PI) + 0.5;
    return vec2(major, minor);
  }

  float sdfBase(vec3 p){
    if(uShape == 0) return length(p) - 1.0;
    if(uShape == 1){
      vec3 q = abs(p) - vec3(0.78);
      return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0) - 0.06;
    }
    vec2 q = vec2(length(p.xz) - 0.82, p.y);
    return length(q) - 0.36;
  }

  float sdf(vec3 p){
    float d = sdfBase(p);
    if(uDisplace > 0.5){
      vec3 n = baseNormal(p);
      vec2 uv = shapeUV(p, n);
      float h = textureLod(uMaps, uv, 2.0).a;  // lod sample: smooth march steps, no pinholes
      d -= (h - 0.5) * uDepth * 0.55;
    }
    return d;
  }

  vec2 march(vec3 ro, vec3 rd){
    float t = 0.004;
    for(int i = 0; i < 96; i++){
      vec3 p = ro + rd * t;
      float d = sdf(p);
      if(d < (0.0012 * t + 0.0006)) return vec2(t, 1.0);
      t += d * uStepFac;
      if(t > 22.0) break;
    }
    return vec2(t, 0.0);
  }

  vec2 marchFar(vec3 ro, vec3 rd){
    float t = 0.004;
    for(int i = 0; i < 48; i++){
      vec3 p = ro + rd * t;
      float d = sdf(p);
      if(d < (0.0022 * t + 0.0014)) return vec2(t, 1.0);
      t += d * 0.9;
      if(t > 22.0) break;
    }
    return vec2(t, 0.0);
  }

  vec3 calcN(vec3 p){
    const float e = 0.0016;
    vec2 k = vec2(1.0, -1.0);
    return normalize(
      k.xyy * sdf(p + k.xyy * e) + k.yyx * sdf(p + k.yyx * e) +
      k.yxy * sdf(p + k.yxy * e) + k.xxx * sdf(p + k.xxx * e));
  }

  float softShadow(vec3 ro, vec3 rd, float k){
    float res = 1.0;
    float t = 0.02;
    for(int i = 0; i < 44; i++){
      float h = sdf(ro + rd * t);
      res = min(res, k * h / t);
      t += clamp(h, 0.015, 0.30);
      if(res < 0.004 || t > 9.0) break;
    }
    return clamp(res, 0.0, 1.0);
  }

  float calcAO(vec3 p, vec3 n){
    float occ = 0.0, sca = 1.0;
    for(int i = 0; i < 5; i++){
      float h = 0.02 + 0.12 * float(i);
      float d = sdf(p + n * h);
      occ += (h - d) * sca;
      sca *= 0.70;
    }
    return clamp(1.0 - 1.7 * occ, 0.0, 1.0);
  }

  /* ---------------- lights + BRDF ---------------- */
  void getLights(out vec3 kd, out vec3 kc, out vec3 fd, out vec3 fc, out vec3 rimD, out vec3 rimC){
    float az = radians(uLightDeg);
    kd = normalize(vec3(sin(az) * 0.85, 1.0, cos(az) * 0.85));
    kc = vec3(1.0, 0.97, 0.92) * 3.2;
    fd = normalize(vec3(-sin(az) * 0.7, 0.28, -cos(az) * 0.7));
    fc = vec3(0.50, 0.57, 0.70) * 0.9;
    rimD = normalize(vec3(-sin(az) * 0.35, 0.65, -cos(az) * 0.35));
    rimC = vec3(0.85, 0.92, 1.0) * 1.15;
  }

  vec3 shadeLight(vec3 n, vec3 v, vec3 alb, float rough, vec3 l, vec3 lc){
    float ndl = dot(n, l);
    if(ndl <= 0.0) return vec3(0.0);
    vec3 h = normalize(l + v);
    float ndv = max(dot(n, v), 1e-3);
    float ndh = max(dot(n, h), 0.0);
    float vdh = max(dot(v, h), 0.0);
    float a = max(rough * rough, 0.002);
    float a2 = a * a;
    float dnm = ndh * ndh * (a2 - 1.0) + 1.0;
    float D = a2 / (PI * dnm * dnm);
    float k = a * 0.5;
    float G = (ndv / (ndv * (1.0 - k) + k)) * (ndl / (ndl * (1.0 - k) + k));
    vec3 F = vec3(0.04) + 0.96 * pow(1.0 - vdh, 5.0);
    vec3 spec = D * G * F;
    vec3 diff = alb * (1.0 - F) * ndl / PI;
    return (diff + spec) * lc;
  }

  vec3 quickShade(vec3 p, vec3 n){
    vec3 bn = baseNormal(p);
    vec2 uv = shapeUV(p, bn);
    vec3 alb = texture(uAlbedo, uv).rgb;
    vec3 kd, kc, fd, fc, rimD, rimC;
    getLights(kd, kc, fd, fc, rimD, rimC);
    float ndl = max(dot(n, kd), 0.0);
    return alb * (ndl * 2.1 + envColor(n) * 0.55);
  }

  /* normal-mapped surface normal (tangent frame from derivatives) */
  vec3 mappedNormal(vec3 p, vec3 n, out vec2 uv){
    vec3 bn = baseNormal(p);
    uv = shapeUV(p, bn);
    vec2 nxy = texture(uMaps, uv).rg * 2.0 - 1.0;
    nxy *= uNormalStr;
    float nz = sqrt(max(0.0, 1.0 - dot(nxy, nxy)));
    vec3 nm = vec3(nxy, max(nz, 0.05));
    vec3 dpx = dFdx(p), dpy = dFdy(p);
    vec2 dux = dFdx(uv), duy = dFdy(uv);
    float det = dux.x * duy.y - dux.y * duy.x;
    if(abs(det) < 1e-9) return n;
    vec3 T = (dpx * duy.y - dpy * dux.y) / det;
    if(dot(T, T) < 1e-12) return n;
    T = normalize(T - n * dot(T, n));
    vec3 B = cross(n, T);
    if(det < 0.0) B = -B;
    return normalize(T * nm.x + B * nm.y + n * nm.z);
  }

  vec3 aces(vec3 x){
    return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
  }

  /* ================= main ================= */
  void main(){
    vec2 frag = gl_FragCoord.xy;

    /* ---- flat modes: tiling + map inspection (raw colors, no tonemap) ---- */
    if(uMode == 2 || uMode == 3){
      float scale = min(uRes.x, uRes.y);
      vec2 p = (frag - 0.5 * uRes) / scale;
      vec3 col;
      if(uMode == 2 || uMapView == 6){
        vec2 tuv = fract(p * uTiles + 0.5);
        vec3 alb = texture(uAlbedo, tuv).rgb;
        vec4 mp = texture(uMaps, tuv);
        vec2 nxy = mp.rg * 2.0 - 1.0;
        nxy *= uNormalStr;
        float nz = sqrt(max(0.0, 1.0 - dot(nxy, nxy)));
        vec3 n = normalize(vec3(nxy, max(nz, 0.15)));
        float az = radians(uLightDeg);
        vec3 L = normalize(vec3(sin(az) * 0.8, 0.85, cos(az) * 0.8));
        col = shadeLight(n, vec3(0.0, 0.0, 1.0), alb, clamp(mp.b, 0.05, 1.0), L, vec3(1.0, 0.97, 0.92) * 2.6);
        col += alb * 0.30;
        col = aces(col * uExposure);
        O = vec4(pow(max(col, 0.0), vec3(1.0 / 2.2)), 1.0);
      } else {
        vec2 uv = p + 0.5;
        if(uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0){
          vec2 c = floor(frag / 16.0);
          col = (mod(c.x + c.y, 2.0) < 1.0) ? vec3(0.09) : vec3(0.125);
        } else if(uMapView == 1){
          col = texture(uAlbedo, uv).rgb;
        } else if(uMapView == 2){
          vec2 nxy = texture(uMaps, uv).rg * 2.0 - 1.0;
          col = vec3(nxy * 0.5 + 0.5, sqrt(max(0.0, 1.0 - dot(nxy, nxy))));
        } else if(uMapView == 3){
          col = vec3(texture(uMaps, uv).b);
        } else if(uMapView == 4){
          col = vec3(texture(uMaps, uv).a);
        } else if(uMapView == 5){
          col = vec3(texture(uAO, uv).r);
        } else {
          col = texture(uAlbedo, uv).rgb;
        }
        O = vec4(col, 1.0);
      }
      return;
    }

    /* ---- 3D modes ---- */
    vec2 ndc = (frag - 0.5 * uRes) / uRes.y;
    vec3 rd = normalize(uCamR * ndc.x + uCamU * ndc.y + uCamF * uFovTan);
    vec3 ro = uCamPos;

    vec3 kd, kc, fd, fc, rimD, rimC;
    getLights(kd, kc, fd, fc, rimD, rimC);

    vec2 hit = march(ro, rd);
    float tS = hit.x;
    bool hitS = hit.y > 0.5;

    float tF = -1.0;
    if(uMode == 1 && rd.y < -1e-4){
      float tf = (FLOOR_Y - ro.y) / rd.y;
      if(tf > 0.0 && tf < 22.0) tF = tf;
    }

    vec3 col;

    if(tF > 0.0 && (!hitS || tF < tS)){
      /* ---- studio floor (raytraced mode) ---- */
      vec3 fp = ro + rd * tF;
      vec3 fn = vec3(0.0, 1.0, 0.0);
      float fade = smoothstep(10.0, 2.5, length(fp.xz));
      float sh = softShadow(fp + fn * 0.012, kd, 8.0);
      float contact = smoothstep(0.0, 1.5, length(fp - vec3(0.0, FLOOR_Y, 0.0)));
      vec3 frr = reflect(rd, fn);
      vec2 h3 = marchFar(fp + fn * 0.012, frr);
      vec3 frefl;
      if(h3.y > 0.5){
        vec3 p3 = fp + fn * 0.012 + frr * h3.x;
        frefl = quickShade(p3, calcN(p3)) * 1.2;
      } else {
        frefl = envColor(frr);
      }
      float fres = 0.04 + 0.96 * pow(1.0 - max(dot(fn, -rd), 0.0), 5.0);
      vec3 fdiff = (vec3(0.062, 0.064, 0.070) + envColor(fn) * 0.055) *
                   (0.30 + 0.70 * max(dot(fn, kd), 0.0) * sh) *
                   mix(0.30, 1.0, contact);
      col = mix(fdiff, frefl, clamp(fres * 2.6, 0.0, 0.85));
      col = mix(envColor(rd), col, fade);
    }
    else if(hitS){
      /* ---- the object ---- */
      vec3 p = ro + rd * tS;
      vec3 ng = calcN(p);
      vec2 uv;
      vec3 n = mappedNormal(p, ng, uv);
      vec3 alb = texture(uAlbedo, uv).rgb;
      vec4 mp = texture(uMaps, uv);
      float rough = clamp(mp.b, 0.04, 1.0);
      float aoT = texture(uAO, uv).r;
      vec3 v = -rd;

      float shadowK = (uMode == 1) ? 9.0 : 42.0;
      float sh = softShadow(p + n * 0.006, kd, shadowK);

      vec3 c = vec3(0.0);
      c += shadeLight(n, v, alb, rough, kd, kc) * sh;
      c += shadeLight(n, v, alb, rough, fd, fc);
      c += shadeLight(n, v, alb, rough, rimD, rimC);

      float ao = aoT;
      if(uMode == 1) ao *= calcAO(p, n);
      c *= ao;
      c += alb * envColor(n) * 0.38 * ao;

      float fres = pow(1.0 - clamp(dot(n, v), 0.0, 1.0), 5.0);
      if(uMode == 1){
        /* real reflection bounce */
        vec3 rr = reflect(rd, n);
        vec2 h2 = marchFar(p + n * 0.006, rr);
        vec3 refl;
        if(h2.y > 0.5){
          vec3 p2 = p + n * 0.006 + rr * h2.x;
          refl = quickShade(p2, calcN(p2));
        } else {
          refl = envColor(rr);
        }
        float F = 0.06 + 0.94 * fres;
        c = mix(c, refl, clamp(F * (1.0 - rough * 0.55), 0.0, 1.0) * 1.35);
      } else {
        vec3 es = envColor(normalize(reflect(rd, n)));
        c += es * (0.04 + 0.96 * fres) * (1.0 - rough * 0.75) * 0.9;
      }
      col = c;
    }
    else {
      col = envColor(rd);
    }

    col = aces(col * uExposure);
    vec2 q = frag / uRes;
    col *= 0.72 + 0.28 * pow(16.0 * q.x * q.y * (1.0 - q.x) * (1.0 - q.y), 0.18);
    col += (hash12(frag) - 0.5) / 255.0;
    O = vec4(pow(max(col, 0.0), vec3(1.0 / 2.2)), 1.0);
  }`;

  /* ================= JS side ================= */
  const clampf = (v, a, b) => Math.min(b, Math.max(a, v));

  class ForgeGL {
    constructor(canvas, hooks) {
      this.cv = canvas;
      this.hooks = hooks || {};
      this.gl = null;
      this.gpuString = 'WebGL2';
      this.params = {
        mode: 0, shape: 0, env: 0, mapview: 1, tiles: 3, exposure: 1.0,
        light: 315, displace: false, depth: 0.30, normalStr: 1.0, turntable: true
      };
      this.cam = { yaw: 0.62, pitch: 0.34, dist: 3.45, targetY: -0.12 };
      this.turnSpeed = 0.22;
      this.dirty = true;
      this.running = false;
      this.raf = 0;
      this.lastT = 0;
      this.emaMs = 8;
      this.scale = 1;            // render scale (auto-quality)
      this.slowFrames = 0;
      this.fastFrames = 0;
      this.statAcc = 0;
      this.texSrc = { albedo: null, maps: null, ao: null }; // canvases for re-upload after context loss
      this._lost = false;
      this._inputBound = false;
    }

    /* ---------- init ---------- */
    init() {
      try {
        const gl = this.cv.getContext('webgl2', {
          antialias: false, alpha: false, depth: false, stencil: false,
          preserveDrawingBuffer: false, powerPreference: 'high-performance'
        });
        if (!gl) { this._fatal('WebGL2 is not available in this browser. The real-time viewer needs WebGL2 — try Chrome, Edge or Firefox with hardware acceleration on.'); return false; }
        this.gl = gl;

        const dbg = gl.getExtension('WEBGL_debug_renderer_info');
        if (dbg) {
          const r = gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '';
          this.gpuString = String(r).replace(/^ANGLE \((.*)\)$/, (m, s) => {
            const parts = s.split(',');
            return 'ANGLE (' + parts.slice(0, Math.min(2, parts.length)).join(',') + (parts.length > 2 ? ',…' : '') + ')';
          });
        }

        this.cv.addEventListener('webglcontextlost', (e) => {
          e.preventDefault();
          this._lost = true;
          this.stop();
          if (this.hooks.onContextLost) this.hooks.onContextLost();
        }, false);
        this.cv.addEventListener('webglcontextrestored', () => {
          this._lost = false;
          if (this.rebuild()) {
            if (this.hooks.onContextRestored) this.hooks.onContextRestored();
            this.start();
          }
        }, false);

        return this.rebuild();
      } catch (e) {
        this._fatal('Could not start the 3D viewer: ' + (e && e.message ? e.message : e));
        return false;
      }
    }

    rebuild() {
      const gl = this.gl;
      this.ok = false;
      try {
        const prog = this._program(VERT, FRAG);
        if (!prog) return false;
        gl.useProgram(prog);
        this.prog = prog;
        this.U = {};
        const names = ['uRes','uCamPos','uCamR','uCamU','uCamF','uFovTan','uTiles','uExposure','uLightDeg',
          'uDisplace','uDepth','uNormalStr','uStepFac','uMode','uShape','uEnv','uMapView','uAlbedo','uMaps','uAO'];
        for (const n of names) this.U[n] = gl.getUniformLocation(prog, n);

        // default 1x1 textures until first bake arrives
        this.tex = { albedo: this._tex1([210, 205, 195, 255]), maps: this._tex1([128, 128, 128, 128]), ao: this._tex1([255, 255, 255, 255]) };
        gl.uniform1i(this.U.uAlbedo, 0);
        gl.uniform1i(this.U.uMaps, 1);
        gl.uniform1i(this.U.uAO, 2);

        this.resize();
        this.dirty = true;
        this.ok = true;
        return true;
      } catch (e) {
        this._fatal('Viewer rebuild failed: ' + (e && e.message ? e.message : e));
        return false;
      }
    }

    _fatal(msg) {
      console.error('[PBR Forge]', msg);
      if (this.hooks.onFatal) this.hooks.onFatal(msg);
    }

    _program(vsSrc, fsSrc) {
      const gl = this.gl;
      const mk = (type, src) => {
        const sh = gl.createShader(type);
        gl.shaderSource(sh, src);
        gl.compileShader(sh);
        if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
          const log = gl.getShaderInfoLog(sh);
          this._fatal('Shader compile error — ' + log);
          return null;
        }
        return sh;
      };
      const vs = mk(gl.VERTEX_SHADER, vsSrc);
      const fs = mk(gl.FRAGMENT_SHADER, fsSrc);
      if (!vs || !fs) return null;
      const p = gl.createProgram();
      gl.attachShader(p, vs);
      gl.attachShader(p, fs);
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
        this._fatal('Program link error — ' + gl.getProgramInfoLog(p));
        return null;
      }
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      return p;
    }

    _tex1(rgba) {
      const gl = this.gl;
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(rgba));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
      return t;
    }

    _upload(unit, tex, canvas) {
      const gl = this.gl;
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
    }

    updateMaps(albedoCanvas, mapsCanvas, aoCanvas) {
      if (!this.gl || !this.ok || this._lost) return false;
      if (!albedoCanvas || albedoCanvas.width < 1 || albedoCanvas.height < 1) return false;
      try {
        this._upload(0, this.tex.albedo, albedoCanvas);
        this._upload(1, this.tex.maps, mapsCanvas);
        this._upload(2, this.tex.ao, aoCanvas);
        this.texSrc = { albedo: albedoCanvas, maps: mapsCanvas, ao: aoCanvas };
        this.dirty = true;
        return true;
      } catch (e) {
        this._fatal('Texture upload failed (image too large?) — ' + (e && e.message ? e.message : e));
        return false;
      }
    }

    /* ---------- sizing ---------- */
    resize() {
      if (!this.gl) return;
      const r = this.cv.getBoundingClientRect();
      const w = Math.max(1, Math.round(r.width));
      const h = Math.max(1, Math.round(r.height));
      const dpr = clampf(window.devicePixelRatio || 1, 1, 2) * this.scale;
      const bw = Math.max(2, Math.round(w * dpr));
      const bh = Math.max(2, Math.round(h * dpr));
      if (this.cv.width !== bw || this.cv.height !== bh) {
        this.cv.width = bw;
        this.cv.height = bh;
        this.dirty = true;
      }
    }

    /* ---------- camera ---------- */
    cameraPos() {
      const c = this.cam;
      const cp = Math.cos(c.pitch), sp = Math.sin(c.pitch);
      const cy = Math.cos(c.yaw), sy = Math.sin(c.yaw);
      return [
        c.dist * cp * sy,
        c.dist * sp + c.targetY,
        c.dist * cp * cy
      ];
    }

    resetCamera() {
      this.cam.yaw = 0.62; this.cam.pitch = 0.34; this.cam.dist = 3.45;
      this.dirty = true;
    }

    /* ---------- input ---------- */
    attachInput() {
      if (this._inputBound) return;
      this._inputBound = true;
      const cv = this.cv;
      let drag = null;

      cv.style.touchAction = 'none';
      cv.addEventListener('pointerdown', (e) => {
        drag = { x: e.clientX, y: e.clientY, yaw: this.cam.yaw, pitch: this.cam.pitch, id: e.pointerId, moved: false };
        cv.setPointerCapture(e.pointerId);
      });
      cv.addEventListener('pointermove', (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
        if (Math.abs(dx) + Math.abs(dy) > 2) drag.moved = true;
        this.cam.yaw = drag.yaw - dx * 0.0075;
        this.cam.pitch = clampf(drag.pitch + dy * 0.0062, -1.35, 1.5);
        this.dirty = true;
      });
      const end = (e) => {
        if (drag && e.pointerId === drag.id) {
          if (!drag.moved && this.hooks.onCanvasClick) this.hooks.onCanvasClick();
          drag = null;
        }
      };
      cv.addEventListener('pointerup', end);
      cv.addEventListener('pointercancel', end);

      cv.addEventListener('wheel', (e) => {
        e.preventDefault();
        this.cam.dist = clampf(this.cam.dist * Math.exp(e.deltaY * 0.0011), 1.7, 10.0);
        this.dirty = true;
      }, { passive: false });

      cv.addEventListener('dblclick', () => this.resetCamera());

      if (window.ResizeObserver) {
        this.ro = new ResizeObserver(() => { this.resize(); });
        this.ro.observe(cv.parentElement || cv);
      } else {
        window.addEventListener('resize', () => this.resize());
      }
    }

    /* ---------- loop ---------- */
    start() {
      if (this.running || !this.gl || !this.ok || this._lost) return;
      this.running = true;
      this.lastT = performance.now();
      const tick = (now) => {
        if (!this.running) return;
        const dt = Math.min(0.1, (now - this.lastT) / 1000);
        this.lastT = now;

        if (this.params.turntable) {
          this.cam.yaw += this.turnSpeed * dt;
          this.dirty = true;
        }
        if (this.dirty) {
          const t0 = performance.now();
          this.render();
          const ms = performance.now() - t0;
          this.dirty = false;
          // frame cost estimate: render submit + last vsync interval blend
          this.emaMs = this.emaMs * 0.85 + Math.max(ms, 0.5) * 0.15;
          this._autoQuality();
        }

        this.statAcc += dt;
        if (this.statAcc > 0.25 && this.hooks.onStats) {
          this.statAcc = 0;
          this.hooks.onStats({ ms: this.emaMs, scale: this.scale });
        }
        this.raf = requestAnimationFrame(tick);
      };
      this.raf = requestAnimationFrame(tick);
    }

    stop() {
      this.running = false;
      if (this.raf) cancelAnimationFrame(this.raf);
      this.raf = 0;
    }

    requestFrame() { this.dirty = true; }

    _autoQuality() {
      if (this.emaMs > 26 && this.scale > 0.45) {
        if (++this.slowFrames > 26) {
          this.scale = Math.max(0.45, this.scale * 0.8);
          this.slowFrames = 0;
          this.resize();
        }
      } else if (this.emaMs < 11) {
        if (++this.fastFrames > 240 && this.scale < 1) {
          this.scale = Math.min(1, this.scale / 0.8);
          this.fastFrames = 0;
          this.resize();
        }
      } else {
        this.slowFrames = Math.max(0, this.slowFrames - 1);
        this.fastFrames = Math.max(0, this.fastFrames - 1);
      }
    }

    /* ---------- draw ---------- */
    render() {
      const gl = this.gl;
      if (!gl || !this.ok || this._lost) return;
      const P = this.params;
      const [ex, ey, ez] = this.cameraPos();
      const c = this.cam;
      // forward: eye -> target (0, targetY, 0)
      let fx = -ex, fy = (c.targetY - ey), fz = -ez;
      const fl = Math.hypot(fx, fy, fz) || 1;
      fx /= fl; fy /= fl; fz /= fl;
      // right = normalize(cross(fwd, worldUp)), worldUp = (0,1,0)  =>  (-fz, 0, fx)
      let rx = -fz, ry = 0, rz = fx;
      const rl = Math.hypot(rx, rz) || 1;
      rx /= rl; rz /= rl;
      // up = cross(right, fwd)
      const ux = ry * fz - rz * fy;
      const uy = rz * fx - rx * fz;
      const uz = rx * fy - ry * fx;

      gl.viewport(0, 0, this.cv.width, this.cv.height);
      gl.useProgram(this.prog);
      gl.uniform2f(this.U.uRes, this.cv.width, this.cv.height);
      gl.uniform3f(this.U.uCamPos, ex, ey, ez);
      gl.uniform3f(this.U.uCamR, rx, ry, rz);
      gl.uniform3f(this.U.uCamU, ux, uy, uz);
      gl.uniform3f(this.U.uCamF, fx, fy, fz);
      gl.uniform1f(this.U.uFovTan, Math.tan(16.5 * Math.PI / 180));
      gl.uniform1f(this.U.uTiles, P.tiles);
      gl.uniform1f(this.U.uExposure, P.exposure);
      gl.uniform1f(this.U.uLightDeg, P.light);
      gl.uniform1f(this.U.uDisplace, P.displace ? 1 : 0);
      gl.uniform1f(this.U.uDepth, P.depth);
      gl.uniform1f(this.U.uNormalStr, P.normalStr);
      gl.uniform1f(this.U.uStepFac, P.displace ? 0.55 : 0.92);
      gl.uniform1i(this.U.uMode, P.mode);
      gl.uniform1i(this.U.uShape, P.shape);
      gl.uniform1i(this.U.uEnv, P.env);
      gl.uniform1i(this.U.uMapView, P.mapview);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    /* ---------- snapshot (readPixels, flipped) ---------- */
    snapshot() {
      const gl = this.gl;
      if (!gl) return null;
      try {
        if (this.dirty) this.render();
        const w = this.cv.width, h = this.cv.height;
        const px = new Uint8Array(w * h * 4);
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
        const cv = document.createElement('canvas');
        cv.width = w; cv.height = h;
        const ctx = cv.getContext('2d');
        const img = ctx.createImageData(w, h);
        // flip vertically
        for (let y = 0; y < h; y++) {
          const src = (h - 1 - y) * w * 4, dst = y * w * 4;
          img.data.set(px.subarray(src, src + w * 4), dst);
        }
        ctx.putImageData(img, 0, 0);
        return cv;
      } catch (e) {
        console.error('[PBR Forge] snapshot failed', e);
        return null;
      }
    }
  }

  window.ForgeGL = ForgeGL;
})();
