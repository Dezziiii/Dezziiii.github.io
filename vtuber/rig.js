// Cat VTuber rig: layered cut-outs, mesh deformers, procedural blink and mouth.
// Everything is in source-image pixels (see parts/rig.json) until the view
// transform at the end of the vertex shader.

const VS = `#version 300 es
in vec2 aPos; in vec2 aSrc;
uniform vec4 uView;   // scale x, scale y, offset x, offset y (clip space)
uniform vec4 uRect;   // layer x, y, w, h in source px
out vec2 vUV; out vec2 vSrc;
void main() {
  vSrc = aSrc;
  vUV = (aSrc - uRect.xy) / uRect.zw;
  gl_Position = vec4(aPos * uView.xy + uView.zw, 0.0, 1.0);
}`;

const FS = `#version 300 es
precision highp float;
in vec2 vUV; in vec2 vSrc;
uniform sampler2D uTex;
uniform vec4 uRect;
uniform bool uHead;
uniform vec4 uEye0; uniform vec4 uEye1;   // cx, cy, rx, ry
uniform vec2 uBlink;
uniform vec4 uMouth;                      // cx, cy, w, h
uniform float uOpen;
uniform vec3 uFur;
out vec4 outColor;

vec4 texAt(vec2 src) { return texture(uTex, (src - uRect.xy) / uRect.zw); }

vec4 eyelid(vec4 col, vec4 eye, float b) {
  if (b < 0.01) return col;
  vec2 e = (vSrc - eye.xy) / eye.zw;
  float aa = max(fwidth(e.y) * 1.2, 0.004);
  float inside = 1.0 - smoothstep(1.0 - 2.0 * aa, 1.0 + 2.0 * aa, length(e / vec2(1.16, 1.12)));
  float lid = mix(-1.15, 0.3, b) - 0.34 * b * e.x * e.x;
  float bottom = mix(1.5, lid, smoothstep(0.5, 0.92, b));
  float cover = max(1.0 - smoothstep(lid - aa, lid + aa, e.y), smoothstep(bottom - aa, bottom + aa, e.y));
  // the lid takes its colour from the fur just around the eye, so it meets
  // the face without a seam
  float ang = atan(e.y, e.x);
  vec3 ring = vec3(0.0);
  for (int i = 0; i < 4; i++) {
    float aj = ang + (float(i) - 1.5) * 0.18;
    float rj = i % 2 == 0 ? 1.24 : 1.4;
    vec4 s = texAt(eye.xy + vec2(cos(aj), sin(aj)) * eye.zw * rj);
    ring += s.rgb / max(s.a, 0.01);
  }
  ring = min(ring * 0.25, uFur * 1.2);   // keep stray whisker highlights out
  vec3 fur = mix(ring, uFur, 0.25) * (0.97 - 0.08 * clamp(e.y + 0.4, 0.0, 1.0));
  vec3 c = mix(col.rgb / max(col.a, 0.001), fur, cover);
  float th = (0.06 + 0.07 * b) * (1.0 - 0.55 * e.x * e.x);
  float lash = 1.0 - smoothstep(th - aa, th + aa, abs(e.y - lid));
  lash *= 1.0 - smoothstep(0.92, 1.05, abs(e.x));
  c = mix(c, vec3(0.07, 0.06, 0.07), lash * smoothstep(0.0, 0.08, b));
  return mix(col, vec4(c * col.a, col.a), inside);
}

vec4 mouth(vec4 col) {
  if (uOpen < 0.02) return col;
  float rx = uMouth.z * (0.5 + 0.5 * uOpen);
  float ry = uMouth.w * 0.5 * uOpen + 3.0;
  vec2 c = vec2(uMouth.x, uMouth.y + ry);
  vec2 e = (vSrc - c) / vec2(rx, ry);
  e.y *= e.y < 0.0 ? 1.25 : 1.0;
  float d = length(e);
  float aa = max(fwidth(d) * 1.2, 0.01);
  float shape = 1.0 - smoothstep(1.0 - aa, 1.0 + aa, d);
  float edgePx = (1.0 - d) * min(rx, ry);
  vec3 inner = mix(vec3(0.36, 0.11, 0.15), vec3(0.22, 0.06, 0.09), smoothstep(-0.8, 0.4, -e.y));
  vec2 t = (vSrc - vec2(c.x, c.y + ry * 0.78)) / vec2(rx * 0.72, ry * 0.62);
  float tongue = 1.0 - smoothstep(1.0 - 2.0 * aa, 1.0 + 2.0 * aa, length(t));
  inner = mix(inner, vec3(0.85, 0.47, 0.52), tongue);
  vec3 m = mix(vec3(0.07, 0.05, 0.06), inner, smoothstep(3.0, 5.0, edgePx));
  return mix(col, vec4(m, 1.0), shape);
}

void main() {
  vec4 col = texture(uTex, vUV);
  if (uHead) {
    col = eyelid(col, uEye0, uBlink.x);
    col = eyelid(col, uEye1, uBlink.y);
    col = mouth(col);
  }
  outColor = col;
}`;

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const sstep = (e0, e1, x) => { const t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); };
function rot(x, y, cx, cy, a) {
  const c = Math.cos(a), s = Math.sin(a), dx = x - cx, dy = y - cy;
  return [cx + dx * c - dy * s, cy + dx * s + dy * c];
}

// Pose parameters the deformers read. Angles in radians, the rest roughly -1..1.
export function neutralPose() {
  return { yaw: 0, pitch: 0, roll: 0, lean: 0, shift: 0, breath: 0, armL: 0, armR: 0,
           tail: 0, tailAmp: 0, tailBias: 0, earL: 0, earR: 0, blinkL: 0, blinkR: 0, mouth: 0 };
}

export async function loadRig(base) {
  const rig = await (await fetch(base + "rig.json")).json();
  await Promise.all(rig.layers.map((l) => new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => { l.image = img; res(); };
    img.onerror = rej;
    img.src = base + l.file;
  })));
  return rig;
}

export class RigRenderer {
  constructor(canvas, rig, { preserve = false } = {}) {
    this.canvas = canvas;
    this.rig = rig;
    const gl = canvas.getContext("webgl2", { premultipliedAlpha: true, alpha: true, antialias: true,
                                              preserveDrawingBuffer: preserve });
    if (!gl) throw new Error("WebGL2 is not available in this browser.");
    this.gl = gl;
    this.prog = this.#program(VS, FS);
    this.u = {};
    for (const n of ["uView", "uRect", "uTex", "uHead", "uEye0", "uEye1", "uBlink", "uMouth", "uOpen", "uFur"])
      this.u[n] = gl.getUniformLocation(this.prog, n);
    this.aPos = gl.getAttribLocation(this.prog, "aPos");
    this.aSrc = gl.getAttribLocation(this.prog, "aSrc");
    const grid = { head: [44, 44], body: [24, 40], arm_l: [12, 22], arm_r: [12, 22], tail: [14, 36] };
    this.layers = rig.layers.map((l) => this.#layer(l, ...(grid[l.name] || [16, 16])));
  }

  #program(vs, fs) {
    const gl = this.gl;
    const sh = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER, vs));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    return p;
  }

  #layer(l, cols, rows) {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, l.image);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const n = (cols + 1) * (rows + 1);
    const src = new Float32Array(n * 2);
    for (let j = 0, k = 0; j <= rows; j++)
      for (let i = 0; i <= cols; i++, k += 2) {
        src[k] = l.x + (l.w * i) / cols;
        src[k + 1] = l.y + (l.h * j) / rows;
      }
    const idx = new Uint16Array(cols * rows * 6);
    for (let j = 0, k = 0; j < rows; j++)
      for (let i = 0; i < cols; i++) {
        const a = j * (cols + 1) + i, b = a + 1, c = a + cols + 1, d = c + 1;
        idx.set([a, b, c, b, d, c], k); k += 6;
      }
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const srcBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, srcBuf);
    gl.bufferData(gl.ARRAY_BUFFER, src, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(this.aSrc);
    gl.vertexAttribPointer(this.aSrc, 2, gl.FLOAT, false, 0, 0);
    const posBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, src.byteLength, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(this.aPos);
    gl.vertexAttribPointer(this.aPos, 2, gl.FLOAT, false, 0, 0);
    const ib = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    return { ...l, tex, vao, posBuf, src, pos: new Float32Array(n * 2), count: idx.length };
  }

  // ---- deformers ------------------------------------------------------------
  #bodyW(y) {
    const P = this.rig.pivots;
    return sstep(0, 1, (P.hips[1] - y) / (P.hips[1] - P.neck[1]));
  }

  #body(x, y, w, p) {
    const P = this.rig.pivots;
    y -= p.breath * 6 * w;
    x += (x - P.hips[0]) * p.breath * 0.01 * w;
    [x, y] = rot(x, y, P.hips[0], P.hips[1], p.lean * w);
    return [x + p.shift * w, y];
  }

  #head(x, y, p) {
    const P = this.rig.pivots;
    // ears flick about their bases
    const wy = sstep(450, 270, y);
    const wl = wy * sstep(790, 700, x), wr = wy * sstep(955, 1045, x);
    if (wl > 0) [x, y] = rot(x, y, 650, 440, -p.earL * wl);
    if (wr > 0) [x, y] = rot(x, y, 1095, 440, p.earR * wr);
    // turn: the face slides across the skull more than the outline does
    const dx = x - P.face[0], dy = y - P.face[1];
    const g = Math.exp(-(dx * dx + dy * dy) / (2 * 230 * 230));
    x += p.yaw * (36 * g - 8 * (1 - g));
    y += p.pitch * (26 * g - 7 * (1 - g));
    [x, y] = rot(x, y, P.neck[0], P.neck[1], p.roll);
    x += p.yaw * 10; y += p.pitch * 9;
    return this.#body(x, y, this.#bodyW(P.neck[1]), p);
  }

  #arm(x, y, p, left) {
    const P = this.rig.pivots, s = left ? P.shoulder_l : P.shoulder_r;
    [x, y] = rot(x, y, s[0], s[1], left ? p.armL : -p.armR);
    return this.#body(x, y, this.#bodyW(s[1]), p);
  }

  #tail(x, y, p) {
    const P = this.rig.pivots.tail;
    const t = clamp((P[1] + 30 - y) / 700, 0, 1);
    const a = p.tailAmp * (0.15 + 0.85 * t) * Math.sin(p.tail - t * 2.4) + p.tailBias * t;
    [x, y] = rot(x, y, P[0], P[1], a || 0);
    return this.#body(x, y, this.#bodyW(P[1]), p);
  }

  #deform(l, p) {
    const s = l.src, o = l.pos;
    for (let k = 0; k < s.length; k += 2) {
      let r;
      switch (l.name) {
        case "head": r = this.#head(s[k], s[k + 1], p); break;
        case "arm_l": r = this.#arm(s[k], s[k + 1], p, true); break;
        case "arm_r": r = this.#arm(s[k], s[k + 1], p, false); break;
        case "tail": r = this.#tail(s[k], s[k + 1], p); break;
        default: r = this.#body(s[k], s[k + 1], this.#bodyW(s[k + 1]), p);
      }
      o[k] = r[0]; o[k + 1] = r[1];
    }
  }

  // view: { cx, cy, scale } — model point (cx, cy) lands at the canvas centre,
  // scale is canvas pixels per source pixel.
  draw(pose, view, clear = [0, 0, 0, 0]) {
    const gl = this.gl, c = this.canvas, rig = this.rig;
    gl.viewport(0, 0, c.width, c.height);
    gl.clearColor(...clear);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(this.prog);
    const sx = (2 * view.scale) / c.width, sy = (-2 * view.scale) / c.height;
    gl.uniform4f(this.u.uView, sx, sy, -view.cx * sx + (2 * (view.ox || 0)) / c.width,
                 -view.cy * sy - (2 * (view.oy || 0)) / c.height);
    const [e0, e1] = rig.eyes, m = rig.mouth;
    gl.uniform4f(this.u.uEye0, e0.cx, e0.cy, e0.rx, e0.ry);
    gl.uniform4f(this.u.uEye1, e1.cx, e1.cy, e1.rx, e1.ry);
    gl.uniform2f(this.u.uBlink, pose.blinkL, pose.blinkR);
    gl.uniform4f(this.u.uMouth, m.cx, m.cy, m.w, m.h);
    gl.uniform1f(this.u.uOpen, pose.mouth);
    gl.uniform3f(this.u.uFur, ...rig.fur);
    gl.uniform1i(this.u.uTex, 0);
    gl.activeTexture(gl.TEXTURE0);
    for (const l of this.layers) {
      this.#deform(l, pose);
      gl.bindVertexArray(l.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, l.posBuf);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, l.pos);
      gl.bindTexture(gl.TEXTURE_2D, l.tex);
      gl.uniform4f(this.u.uRect, l.x, l.y, l.w, l.h);
      gl.uniform1i(this.u.uHead, l.name === "head" ? 1 : 0);
      gl.drawElements(gl.TRIANGLES, l.count, gl.UNSIGNED_SHORT, 0);
    }
    gl.bindVertexArray(null);
  }
}
