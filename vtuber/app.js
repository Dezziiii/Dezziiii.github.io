import { loadRig, RigRenderer, neutralPose } from "./rig.js";

const MP_VERSION = "0.10.14";
const MP_BASE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}`;
const MP_MODEL = "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";
const MODEL_CENTER = [965, 1170];   // source px the view centres on
const MODEL_HEIGHT = 2150;          // source px that fit the window height at zoom 1

const $ = (s) => document.querySelector(s);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const params = new URLSearchParams(location.search);

const canvas = $("#stage");
const panel = $("#panel");
const statusEl = $("#trackStatus");
const toastEl = $("#toast");

function setStatus(msg, err = false) { statusEl.textContent = msg; statusEl.classList.toggle("err", err); }
let toastTimer;
function toast(msg) {
  toastEl.textContent = msg; toastEl.classList.add("show");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => toastEl.classList.remove("show"), 2200);
}

// ---- settings ------------------------------------------------------------------
const saved = JSON.parse(localStorage.getItem("catrig") || "{}");
const settings = { mode: "mouse", bg: "checker", mirror: true, zoom: 1, ox: 0, oy: 0, micGain: 14, ...saved };
if (params.has("obs")) { settings.bg = "none"; settings.mode = "idle"; panel.hidden = true; }
if (params.get("bg")) settings.bg = params.get("bg");
if (params.get("mode")) settings.mode = params.get("mode");
const save = () => {
  const { mode, bg, mirror, zoom, ox, oy, micGain } = settings;
  if (!params.has("obs")) localStorage.setItem("catrig", JSON.stringify({ mode, bg, mirror, zoom, ox, oy, micGain }));
};

document.body.dataset.bg = settings.bg;
for (const r of document.querySelectorAll('input[name="bg"]')) {
  r.checked = r.value === settings.bg;
  r.addEventListener("change", () => { settings.bg = r.value; document.body.dataset.bg = r.value; save(); });
}
$("#mirror").checked = settings.mirror;
$("#mirror").addEventListener("change", (e) => { settings.mirror = e.target.checked; save(); });
$("#micGain").value = settings.micGain;
$("#micGain").addEventListener("input", (e) => { settings.micGain = +e.target.value; save(); });

// ---- rig -------------------------------------------------------------------------
let rig, renderer;
try {
  rig = await loadRig("parts/");
  renderer = new RigRenderer(canvas, rig);
} catch (e) {
  setStatus("Could not start the rig: " + e.message, true);
  throw e;
}

function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(innerWidth * dpr);
  canvas.height = Math.round(innerHeight * dpr);
}
addEventListener("resize", resize);
resize();

function view() {
  const dpr = canvas.width / innerWidth;
  return { cx: MODEL_CENTER[0], cy: MODEL_CENTER[1], scale: (settings.zoom * canvas.height) / MODEL_HEIGHT,
           ox: settings.ox * dpr, oy: settings.oy * dpr };
}
// source px -> CSS px on screen (for aiming the mouse look)
function toScreen(x, y) {
  const v = view(), dpr = canvas.width / innerWidth;
  return [(canvas.width / 2 + (x - v.cx) * v.scale + v.ox) / dpr, (canvas.height / 2 + (y - v.cy) * v.scale + v.oy) / dpr];
}

// ---- drag & zoom -----------------------------------------------------------------
let drag = null;
canvas.addEventListener("pointerdown", (e) => { drag = { x: e.clientX, y: e.clientY, ox: settings.ox, oy: settings.oy }; canvas.setPointerCapture(e.pointerId); });
canvas.addEventListener("pointermove", (e) => {
  if (!drag) return;
  settings.ox = drag.ox + e.clientX - drag.x; settings.oy = drag.oy + e.clientY - drag.y;
});
canvas.addEventListener("pointerup", () => { drag = null; save(); });
canvas.addEventListener("wheel", (e) => {
  e.preventDefault();
  settings.zoom = clamp(settings.zoom * Math.exp(-e.deltaY * 0.0012), 0.2, 6); save();
}, { passive: false });
$("#resetView").addEventListener("click", () => { Object.assign(settings, { zoom: 1, ox: 0, oy: 0 }); save(); });

// ---- inputs ----------------------------------------------------------------------
const mouse = { x: innerWidth / 2, y: innerHeight * 0.3 };
addEventListener("pointermove", (e) => { mouse.x = e.clientX; mouse.y = e.clientY; });

const face = { ok: false, yaw: 0, pitch: 0, roll: 0, blinkL: 0, blinkR: 0, mouth: 0, last: 0 };
const neutral = { yaw: 0, pitch: 0, roll: 0, samples: 0 };
let landmarker = null, video = $("#cam"), camStream = null, lastVideoTime = -1;

async function startCamera() {
  if (camStream) return true;
  if (!navigator.mediaDevices?.getUserMedia) { setStatus("This browser can't open a camera here.", true); return false; }
  try {
    setStatus("Asking for the camera…");
    camStream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480, facingMode: "user" }, audio: false });
    video.srcObject = camStream;
    await video.play();
    if (!landmarker) {
      setStatus("Loading face tracker…");
      const { FaceLandmarker, FilesetResolver } = await import(`${MP_BASE}/vision_bundle.mjs`);
      const files = await FilesetResolver.forVisionTasks(`${MP_BASE}/wasm`);
      const opts = (delegate) => ({ baseOptions: { modelAssetPath: MP_MODEL, delegate }, runningMode: "VIDEO",
                                    numFaces: 1, outputFaceBlendshapes: true });
      try { landmarker = await FaceLandmarker.createFromOptions(files, opts("GPU")); }
      catch { landmarker = await FaceLandmarker.createFromOptions(files, opts("CPU")); }
    }
    neutral.samples = 0;
    setStatus("Tracking. Look at the screen for a second to calibrate.");
    return true;
  } catch (e) {
    camStream = null;
    setStatus(e.name === "NotAllowedError" ? "Camera permission was denied." : "Camera failed: " + e.message, true);
    return false;
  }
}
function stopCamera() {
  camStream?.getTracks().forEach((t) => t.stop());
  camStream = null; video.srcObject = null; face.ok = false;
}

function trackFace(now) {
  if (!landmarker || !camStream || video.readyState < 2 || video.currentTime === lastVideoTime) return;
  lastVideoTime = video.currentTime;
  const res = landmarker.detectForVideo(video, now);
  const lm = res.faceLandmarks?.[0];
  if (!lm) { if (now - face.last > 500) face.ok = false; return; }
  face.ok = true; face.last = now;
  const L = lm[234], R = lm[454], nose = lm[1], top = lm[10], chin = lm[152], e0 = lm[33], e1 = lm[263];
  const yaw = (nose.x - (L.x + R.x) / 2) / (R.x - L.x);
  const pitch = (nose.y - (top.y + chin.y) / 2) / (chin.y - top.y);
  const roll = Math.atan2(e1.y - e0.y, e1.x - e0.x);
  if (neutral.samples < 30) {   // average the first second as the resting pose
    const k = 1 / ++neutral.samples;
    neutral.yaw += (yaw - neutral.yaw) * k; neutral.pitch += (pitch - neutral.pitch) * k; neutral.roll += (roll - neutral.roll) * k;
    if (neutral.samples === 30) setStatus("Tracking.");
  }
  const m = settings.mirror ? -1 : 1;
  face.yaw = clamp(m * (yaw - neutral.yaw) * 4.2, -1, 1);
  face.pitch = clamp((pitch - neutral.pitch) * 7, -1, 1);
  face.roll = clamp(m * (roll - neutral.roll) * 0.9, -0.4, 0.4);
  const bs = {};
  for (const c of res.faceBlendshapes?.[0]?.categories || []) bs[c.categoryName] = c.score;
  const blink = (v) => clamp(((v || 0) - 0.3) / 0.35, 0, 1);
  // eyes[0] is the eye on the viewer's left; in mirror mode that's the user's left eye
  face.blinkL = blink(settings.mirror ? bs.eyeBlinkLeft : bs.eyeBlinkRight);
  face.blinkR = blink(settings.mirror ? bs.eyeBlinkRight : bs.eyeBlinkLeft);
  face.mouth = clamp(((bs.jawOpen || 0) - 0.06) * 2.2, 0, 1);
}

$("#recenter").addEventListener("click", () => { neutral.samples = 0; neutral.yaw = neutral.pitch = neutral.roll = 0; setStatus("Recentering… look at the screen."); });
$("#preview").addEventListener("change", (e) => { video.hidden = !e.target.checked; });

async function setMode(mode) {
  settings.mode = mode; save();
  for (const r of document.querySelectorAll('input[name="mode"]')) r.checked = r.value === mode;
  if (mode === "camera") {
    if (!(await startCamera())) { settings.mode = "mouse"; for (const r of document.querySelectorAll('input[name="mode"]')) r.checked = r.value === "mouse"; }
  } else {
    stopCamera();
    setStatus(mode === "mouse" ? "The cat watches your cursor." : "Idle animation.");
  }
}
for (const r of document.querySelectorAll('input[name="mode"]')) r.addEventListener("change", () => setMode(r.value));

// microphone
const mic = { on: false, level: 0, analyser: null, buf: null, stream: null };
async function setMic(on) {
  if (on && !mic.stream) {
    try {
      mic.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      const ctx = new AudioContext();
      mic.analyser = ctx.createAnalyser(); mic.analyser.fftSize = 1024;
      ctx.createMediaStreamSource(mic.stream).connect(mic.analyser);
      mic.buf = new Float32Array(mic.analyser.fftSize); mic.ctx = ctx;
    } catch (e) {
      $("#mic").checked = false; $("#micLabel").textContent = "blocked"; toast("Microphone permission was denied."); return;
    }
  }
  if (!on && mic.stream) { mic.stream.getTracks().forEach((t) => t.stop()); mic.ctx.close(); mic.stream = null; mic.analyser = null; }
  mic.on = on; $("#micLabel").textContent = on ? "on" : "off"; $("#mic").checked = on;
}
$("#mic").addEventListener("change", (e) => setMic(e.target.checked));
function micLevel() {
  if (!mic.analyser) return 0;
  mic.analyser.getFloatTimeDomainData(mic.buf);
  let s = 0; for (const v of mic.buf) s += v * v;
  const rms = Math.sqrt(s / mic.buf.length);
  const lvl = clamp((rms - 0.01) * settings.micGain, 0, 1);
  $("#micMeter").style.width = (lvl * 100).toFixed(0) + "%";
  return lvl;
}

// ---- actions ---------------------------------------------------------------------
const actions = [];
function act(name) { actions.push({ name, t: 0, dur: { waveL: 1.9, waveR: 1.9, happy: 1.6, wink: 0.7 }[name] }); }
for (const b of document.querySelectorAll("[data-act]")) b.addEventListener("click", () => act(b.dataset.act));
addEventListener("keydown", (e) => {
  if (e.target.matches("input, textarea")) return;
  if (e.key === "h" || e.key === "H") panel.hidden = !panel.hidden;
  else if (e.key === "1") act("waveL");
  else if (e.key === "2") act("waveR");
  else if (e.key === "3") act("happy");
  else if (e.key === "4") act("wink");
});

// ---- animation -------------------------------------------------------------------
const pose = neutralPose();
const ear = { l: 0, lv: 0, r: 0, rv: 0, next: 3 };
let blinkT = 0, nextBlink = 2.5, t = 0, last = performance.now();

function approach(cur, target, rate, dt) { return cur + (target - cur) * (1 - Math.exp(-rate * dt)); }

function frame(now) {
  const dt = Math.min((now - last) / 1000, 0.1); last = now; t += dt;
  trackFace(now);

  // where the head points
  let yaw = 0, pitch = 0, roll = 0, rate = 7;
  const useFace = settings.mode === "camera" && face.ok;
  if (useFace) { ({ yaw, pitch, roll } = face); rate = 16; }
  else if (settings.mode === "mouse") {
    const [hx, hy] = toScreen(872, 690);
    yaw = clamp((mouse.x - hx) / (innerWidth * 0.35), -1, 1);
    pitch = clamp((mouse.y - hy) / (innerHeight * 0.4), -1, 1);
    roll = yaw * 0.05 + 0.03 * Math.sin(t * 0.7);
  } else {
    yaw = 0.3 * Math.sin(t * 0.37) + 0.12 * Math.sin(t * 1.1);
    pitch = 0.18 * Math.sin(t * 0.53 + 1);
    roll = 0.06 * Math.sin(t * 0.29);
  }
  pose.yaw = approach(pose.yaw, yaw, rate, dt);
  pose.pitch = approach(pose.pitch, pitch, rate, dt);
  pose.roll = approach(pose.roll, roll, rate, dt);
  pose.lean = approach(pose.lean, pose.roll * 0.22 + pose.yaw * 0.035, 5, dt);
  pose.shift = pose.yaw * 5;
  pose.breath = Math.sin(t * Math.PI * 2 * 0.23);

  // eyes: tracked, or blink on a timer
  let bl = 0, br = 0;
  if (useFace) { bl = face.blinkL; br = face.blinkR; }
  else {
    blinkT += dt;
    if (blinkT > nextBlink) { blinkT = 0; nextBlink = 1.8 + Math.random() * 4.5 + (Math.random() < 0.15 ? -1.6 : 0); }
    const b = blinkT < 0.16 ? Math.sin((blinkT / 0.16) * Math.PI) : 0;
    bl = br = b;
  }

  // mouth: tracked jaw and/or microphone
  let mouth = useFace ? face.mouth : 0;
  if (mic.on) mouth = Math.max(mouth, micLevel());

  // arms idle, tail wags, ears flick
  let armL = 0.02 * Math.sin(t * 1.3), armR = 0.02 * Math.sin(t * 1.3 + 0.7);
  pose.tail += dt * 2.1;
  pose.tailAmp = 0.06 + 0.03 * Math.sin(t * 0.21);
  pose.tailBias = -0.02 + pose.lean * 0.4;
  ear.next -= dt;
  if (ear.next < 0) { ear.next = 3 + Math.random() * 6; if (Math.random() < 0.6) ear.lv += 2.2; else ear.rv += 2.2; }
  for (const s of ["l", "r"]) { ear[s + "v"] += (-180 * ear[s] - 9 * ear[s + "v"]) * dt; ear[s] += ear[s + "v"] * dt; }
  pose.earL = ear.l * 0.5 + pose.yaw * 0.03; pose.earR = ear.r * 0.5 - pose.yaw * 0.03;

  for (let i = actions.length - 1; i >= 0; i--) {
    const a = actions[i]; a.t += dt;
    const k = Math.sin(clamp(a.t / a.dur, 0, 1) * Math.PI), env = Math.min(1, k * 2.2);
    if (a.name === "waveL") armL += env * (0.62 + 0.16 * Math.sin(a.t * 13));
    if (a.name === "waveR") armR += env * (0.62 + 0.16 * Math.sin(a.t * 13));
    if (a.name === "happy") { bl = Math.max(bl, env); br = Math.max(br, env); mouth = Math.max(mouth, env * 0.4); pose.tailAmp += env * 0.06; }
    if (a.name === "wink") br = Math.max(br, env);
    if (a.t >= a.dur) actions.splice(i, 1);
  }
  pose.armL = approach(pose.armL, armL, 12, dt);
  pose.armR = approach(pose.armR, armR, 12, dt);
  pose.blinkL = useFace ? approach(pose.blinkL, bl, 30, dt) : bl;
  pose.blinkR = useFace ? approach(pose.blinkR, br, 30, dt) : br;
  pose.mouth = mouth > pose.mouth ? approach(pose.mouth, mouth, 35, dt) : approach(pose.mouth, mouth, 14, dt);

  renderer.draw(pose, view());
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

setMode(settings.mode === "camera" ? "camera" : settings.mode);
if (params.has("mic")) setMic(true);

// ---- PNGTuber export ---------------------------------------------------------------
let exporter;
export async function renderFrames(states = { idle: {}, blink: { blinkL: 1, blinkR: 1 }, talk: { mouth: 0.75 },
                                               talk_blink: { mouth: 0.75, blinkL: 1, blinkR: 1 } }) {
  const crop = { x: 350, y: 150, w: 1260, h: 2040 }, s = 0.5;
  if (!exporter) {
    const c = document.createElement("canvas");
    c.width = Math.round(crop.w * s); c.height = Math.round(crop.h * s);
    exporter = new RigRenderer(c, rig, { preserve: true });
  }
  const v = { cx: crop.x + crop.w / 2, cy: crop.y + crop.h / 2, scale: s };
  const out = {};
  for (const [name, p] of Object.entries(states)) {
    exporter.draw({ ...neutralPose(), ...p }, v);
    out[name] = await new Promise((res) => exporter.canvas.toBlob(res, "image/png"));
  }
  return out;
}
window.renderFrames = renderFrames;
$("#export").addEventListener("click", async () => {
  const frames = await renderFrames();
  for (const [name, blob] of Object.entries(frames)) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = `cat_${name}.png`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    await new Promise((r) => setTimeout(r, 250));
  }
  toast("Saved 4 PNGTuber frames.");
});
