import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

import fullscreenVert from './shaders/fullscreen.vert?raw';
import pathtraceFrag  from './shaders/pathtrace.frag?raw';
import displayFrag    from './shaders/display.frag?raw';

import {
  createScene, BOX, LIGHT_INDEX,
  addSphere, clearExtraSpheres,
} from './scene.js';
import { initUI, toast } from './controls.js';
import {
  encodeState, readStateFromURL, applyState, writeStateToURL, currentShareURL,
} from './state.js';
import { initCompare, SNAPSHOT_SAMPLES } from './compare.js';

const canvas = document.getElementById('view');
const hud    = document.getElementById('hud');

// ---------------------------------------------------------------- renderer

const renderer = new THREE.WebGLRenderer({ canvas, antialias: false });
renderer.setPixelRatio(1);
renderer.setSize(window.innerWidth, window.innerHeight, false);
// The display pass writes final sRGB values itself, so three.js must not also
// convert. LinearSRGBColorSpace is the pass-through setting here; leaving it at
// the default SRGBColorSpace would encode a second time and wash the image out.
renderer.outputColorSpace = THREE.LinearSRGBColorSpace;

if (!renderer.capabilities.isWebGL2) {
  document.body.innerHTML = '<p style="color:#fff;font:16px system-ui;padding:2rem">' +
    'Luminae needs WebGL2, which this browser does not appear to support.</p>';
  throw new Error('WebGL2 required');
}

// RGBA32F render targets need this extension. Half-float is effectively
// universal and looks the same until several thousand samples in, where it can
// band slightly in very bright regions.
const hasFloat     = renderer.extensions.has('EXT_color_buffer_float');
const RT_TYPE      = hasFloat ? THREE.FloatType : THREE.HalfFloatType;
const canFilterRT  = hasFloat ? renderer.extensions.has('OES_texture_float_linear') : true;

// ---------------------------------------------------------------- camera

const camera = new THREE.PerspectiveCamera(44, window.innerWidth / window.innerHeight, 0.1, 100);
camera.position.set(0, 2.4, 7.2);

const controls = new OrbitControls(camera, canvas);
controls.target.set(0, 2.2, -0.5);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.minDistance = 1.5;
controls.maxDistance = 11.0;
controls.update();

// ---------------------------------------------------------------- scene

const scene = createScene();

// ---------------------------------------------------------------- fullscreen rig

const quadCam   = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
const quadScene = new THREE.Scene();
const quadGeo   = new THREE.PlaneGeometry(2, 2);
const quad      = new THREE.Mesh(quadGeo, null);
quad.frustumCulled = false;
quadScene.add(quad);

const traceUniforms = {
  uResolution: { value: new THREE.Vector2() },
  uCamToWorld: { value: new THREE.Matrix4() },
  uProjInv:    { value: new THREE.Matrix4() },
  uCamPos:     { value: new THREE.Vector3() },

  uFrame:      { value: 0 },
  uMaxBounces: { value: 6 },
  // Above the light's own emission, so the light source itself is never clipped.
  // Clamping is a biased operation; with NEE on, fireflies are rare enough that
  // it only needs to catch genuine outliers.
  uClamp:      { value: 60.0 },
  uSkyColor:   { value: new THREE.Vector3(0.0, 0.0, 0.0) },

  uLightIndex: { value: LIGHT_INDEX },
  uUseNEE:     { value: true },

  // Live sphere count; the rest of the array is inert padding.
  uNumSpheres: { value: scene.count },

  // 0.0 = true running mean. Raised only while the light is animating.
  uMinBlend:   { value: 0.0 },

  uLensRadius: { value: 0.0 },
  uFocusDist:  { value: 9.0 },

  uAccum:      { value: null },

  uSpheres:    { value: scene.spheres },
  uPlanes:     { value: scene.planes },
};

const displayUniforms = {
  uAccum:    { value: null },
  uExposure: { value: 1.0 },
};

const traceMaterial = new THREE.RawShaderMaterial({
  glslVersion: THREE.GLSL3,
  vertexShader: fullscreenVert,
  fragmentShader: pathtraceFrag,
  uniforms: traceUniforms,
  depthTest: false,
  depthWrite: false,
});

const displayMaterial = new THREE.RawShaderMaterial({
  glslVersion: THREE.GLSL3,
  vertexShader: fullscreenVert,
  fragmentShader: displayFrag,
  uniforms: displayUniforms,
  depthTest: false,
  depthWrite: false,
});

// ---------------------------------------------------------------- ping-pong targets

let rtA = null;
let rtB = null;
let renderScale = 1.0;

function makeTarget(w, h) {
  const filter = canFilterRT ? THREE.LinearFilter : THREE.NearestFilter;
  return new THREE.WebGLRenderTarget(w, h, {
    type: RT_TYPE,
    format: THREE.RGBAFormat,
    minFilter: filter,
    magFilter: filter,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false,
  });
}

// One fragment shader invocation here traces a whole path, so cost scales
// directly with pixel count. Past a few million pixels a frame takes long enough
// that the browser's GPU watchdog can kill the context, so cap the budget.
const MAX_TRACE_PIXELS = 1_600_000;

function allocateTargets() {
  const dpr = renderer.getPixelRatio();
  let w = Math.max(1, Math.floor(window.innerWidth  * dpr * renderScale));
  let h = Math.max(1, Math.floor(window.innerHeight * dpr * renderScale));

  const over = (w * h) / MAX_TRACE_PIXELS;
  if (over > 1) {
    const k = Math.sqrt(over);
    w = Math.max(1, Math.floor(w / k));
    h = Math.max(1, Math.floor(h / k));
  }

  // Browsers fire resize events that do not actually change the buffer size.
  // Reallocating on those would throw away accumulated samples for nothing.
  if (rtA && rtA.width === w && rtA.height === h) return;

  if (rtA) rtA.dispose();
  if (rtB) rtB.dispose();
  rtA = makeTarget(w, h);
  rtB = makeTarget(w, h);

  traceUniforms.uResolution.value.set(w, h);
  resetAccumulation();
}

// ---------------------------------------------------------------- accumulation reset
//
// Frame 0 has a blend weight of 1.0, so it fully overwrites whatever is in the
// buffer. That makes this the only reset mechanism needed — and the single
// choke point every mutator has to go through, so nothing can forget.

let frame = 0;
let ready = false;   // suppresses URL writes during module init

export function resetAccumulation() {
  frame = 0;
  // The 4-sample snapshot belongs to the run that is being discarded. Keeping
  // it would leave the wipe comparing the previous camera angle against the
  // new one.
  compare.invalidate();
  if (ready) scheduleURLUpdate();
}

// ---------------------------------------------------------------- comparison wipe

const compare = initCompare({ canvas });

// ---------------------------------------------------------------- permalink
//
// The URL is rewritten as state changes rather than behind a "save" button, so
// whatever the visitor is looking at is always what the address bar holds and
// there is no invisible unsaved state to lose. It is debounced because a slider
// drag or an orbit fires this on every frame, and it uses replaceState so those
// hundreds of intermediate states never enter session history.

let urlTimer = 0;

function snapshotState() {
  return encodeState({
    scene,
    uniforms: traceUniforms,
    displayUniforms,
    camera,
    target: controls.target,
    orbit: orbitOn,
  });
}

function scheduleURLUpdate() {
  clearTimeout(urlTimer);
  urlTimer = setTimeout(() => writeStateToURL(snapshotState()), 350);
}

async function copyLink() {
  const url = currentShareURL(snapshotState());
  try {
    await navigator.clipboard.writeText(url);
    toast('link copied');
  } catch {
    // Clipboard API needs a secure context and can still be refused. Falling
    // back to a selected prompt beats silently doing nothing.
    window.prompt('Copy this link:', url);
  }
}

// ---------------------------------------------------------------- png export
//
// The canvas is not created with preserveDrawingBuffer, because that forces the
// browser to keep a copy of every frame and costs real performance on a
// renderer that is already fill-rate bound. Instead the display pass is re-run
// immediately before the read, so the drawing buffer is guaranteed live for the
// duration of this synchronous block.

function downloadPNG() {
  displayUniforms.uAccum.value = rtA.texture;
  quad.material = displayMaterial;
  renderer.setRenderTarget(null);
  renderer.render(quadScene, quadCam);

  canvas.toBlob((blob) => {
    if (!blob) { toast('export failed'); return; }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `luminae-render-${stamp}.png`;
    a.click();
    URL.revokeObjectURL(a.href);
    toast(`saved at ${frame} samples`);
  }, 'image/png');
}

// ---------------------------------------------------------------- animated light

let orbitOn      = false;
let orbitAngle   = 0;
let orbitRadius  = 1.6;

// The light circles the room's centre in xz. y, size and power stay wherever
// the visitor put them, so the orbit composes with the manual controls instead
// of overriding them.
const ORBIT_CX    = 0.0;
const ORBIT_CZ   = -1.0;
const ORBIT_SPEED = 0.55;   // rad/s

// While animating, the accumulation cannot be a true mean -- the scene it is
// averaging is still changing, so old samples are simply wrong. Flooring the
// blend weight turns the buffer into an exponential moving average over roughly
// the last ORBIT_WINDOW frames: still noisy, but noise that trails the light
// instead of a smear of every position it has ever occupied.
//
// This is deliberately the biased estimator. It is the right trade only while
// moving, which is why uMinBlend drops back to 0 the moment the orbit stops.
const ORBIT_WINDOW = 10;

function setOrbit(on) {
  if (on === orbitOn) return;
  orbitOn = on;

  if (on) {
    // Pick up the circle from wherever the light currently sits, so toggling on
    // does not teleport it.
    const light = scene.spheres[LIGHT_INDEX];
    const dx = light.center.x - ORBIT_CX;
    const dz = light.center.z - ORBIT_CZ;
    orbitRadius = Math.min(2.0, Math.max(0.6, Math.hypot(dx, dz)));
    orbitAngle  = Math.atan2(dz, dx);
    traceUniforms.uMinBlend.value = 1 / ORBIT_WINDOW;
  } else {
    // Freeze in place and let a true mean converge from here.
    traceUniforms.uMinBlend.value = 0.0;
  }
  resetAccumulation();
}

function advanceOrbit(dt) {
  if (!orbitOn) return;
  orbitAngle += ORBIT_SPEED * dt;
  const light = scene.spheres[LIGHT_INDEX];
  light.center.x = ORBIT_CX + orbitRadius * Math.cos(orbitAngle);
  light.center.z = ORBIT_CZ + orbitRadius * Math.sin(orbitAngle);
  // Deliberately no resetAccumulation() here: uMinBlend is what keeps the
  // moving image current. Resetting every frame would pin it at 1 sample.
}

// ---------------------------------------------------------------- click to place

let activeMaterial = 0;

// Spheres sit on the floor, so the radius is also the centre height.
const PLACE_RADIUS = 0.55;

const ndc = new THREE.Vector2();
const rayDir = new THREE.Vector3();

// Distinguishes a click from the end of an orbit drag. OrbitControls consumes
// the same pointer stream, and without this every release after a rotation
// would drop a sphere.
let downX = 0, downY = 0, downT = 0;
const CLICK_SLOP_PX = 5;
const CLICK_MAX_MS  = 500;

canvas.addEventListener('pointerdown', (e) => {
  downX = e.clientX; downY = e.clientY; downT = performance.now();
});

canvas.addEventListener('pointerup', (e) => {
  if (performance.now() - downT > CLICK_MAX_MS) return;
  if (Math.hypot(e.clientX - downX, e.clientY - downY) > CLICK_SLOP_PX) return;
  placeAt(e.clientX, e.clientY);
});

function placeAt(px, py) {
  ndc.set((px / window.innerWidth) * 2 - 1, -((py / window.innerHeight) * 2 - 1));

  // Unproject to a world-space ray, then meet the floor plane y = 0.
  rayDir.set(ndc.x, ndc.y, 0.5).unproject(camera).sub(camera.position).normalize();
  if (Math.abs(rayDir.y) < 1e-6) return;

  const t = (BOX.floor - camera.position.y) / rayDir.y;
  if (t <= 0) return;   // floor is behind the camera

  const x = camera.position.x + rayDir.x * t;
  const z = camera.position.z + rayDir.z * t;

  // Only inside the room, and far enough in that the sphere is not half-buried
  // in a wall.
  const lim = BOX.halfW - PLACE_RADIUS;
  if (x < -lim || x > lim) return;
  if (z < BOX.back + PLACE_RADIUS || z > BOX.front - PLACE_RADIUS) return;

  const placed = addSphere(
    scene,
    new THREE.Vector3(x, BOX.floor + PLACE_RADIUS, z),
    PLACE_RADIUS,
    activeMaterial,
  );

  if (!placed) { toast('sphere limit reached'); return; }

  traceUniforms.uNumSpheres.value = scene.count;
  ui.sync();
  resetAccumulation();
}

function clearPlaced() {
  clearExtraSpheres(scene);
  traceUniforms.uNumSpheres.value = scene.count;
  resetAccumulation();
}

// ---------------------------------------------------------------- resize

function onResize() {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setPixelRatio(1);
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  allocateTargets();
}
window.addEventListener('resize', onResize);

// ---------------------------------------------------------------- UI

// Restore before initUI, not after: the panel reads its initial widget values
// from the live state, so applying the permalink second would leave every
// slider showing the default while the render showed the shared scene.
const restored = readStateFromURL();
if (restored) {
  const wantOrbit = applyState(restored, {
    scene,
    uniforms: traceUniforms,
    displayUniforms,
    camera,
    controls,
    addSphere: (c, r, t) => addSphere(scene, c, r, t),
    clearSpheres: () => clearExtraSpheres(scene),
  });
  traceUniforms.uNumSpheres.value = scene.count;
  if (wantOrbit) setOrbit(true);
}

const ui = initUI({
  scene,
  uniforms: traceUniforms,
  displayUniforms,
  reset: resetAccumulation,
  setRenderScale: (s) => { renderScale = s; allocateTargets(); },
  getRenderScale: () => renderScale,

  copyLink,
  compare,
  downloadPNG,

  getOrbit: () => orbitOn,
  setOrbit,

  getActiveMaterial: () => activeMaterial,
  setActiveMaterial: (t) => { activeMaterial = t; },

  clearScene: clearPlaced,
  getExtraCount: () => scene.extraSpheres.length,
});

// ---------------------------------------------------------------- loop

const prevCamMatrix = new THREE.Matrix4();
let lastHudUpdate = 0;

function updateCameraUniforms() {
  camera.updateMatrixWorld();
  traceUniforms.uCamToWorld.value.copy(camera.matrixWorld);
  traceUniforms.uProjInv.value.copy(camera.projectionMatrixInverse);
  traceUniforms.uCamPos.value.copy(camera.position);
}

// The room has one open face, so an unconstrained orbit can put the camera
// outside it looking at unlit wall backs -- a black screen. Rather than fight
// this with azimuth/polar limits (which interact awkwardly with damping), just
// keep the camera position inside the room every frame: the orbit stays fully
// free and simply slides along a wall when it reaches one.
const CAM_MARGIN = 0.3;
function confineCameraToRoom() {
  const p = camera.position;
  p.x = THREE.MathUtils.clamp(p.x, -BOX.halfW + CAM_MARGIN, BOX.halfW - CAM_MARGIN);
  p.y = THREE.MathUtils.clamp(p.y, BOX.floor + CAM_MARGIN, BOX.ceiling - CAM_MARGIN);
  p.z = THREE.MathUtils.clamp(p.z, BOX.back + CAM_MARGIN, BOX.front - CAM_MARGIN);
}

function renderPass(dt = 0) {
  advanceOrbit(dt);
  controls.update();
  confineCameraToRoom();
  camera.updateMatrixWorld();

  // Compare matrices rather than listening for OrbitControls' 'change' event:
  // with damping enabled the camera keeps moving after the pointer is released,
  // and the event does not fire for that tail.
  if (!camera.matrixWorld.equals(prevCamMatrix)) {
    prevCamMatrix.copy(camera.matrixWorld);
    resetAccumulation();
  }

  updateCameraUniforms();

  // Pass 1 — trace. Read the previous average, write the updated one.
  traceUniforms.uFrame.value = frame;
  traceUniforms.uAccum.value = rtA.texture;
  quad.material = traceMaterial;
  renderer.setRenderTarget(rtB);
  renderer.render(quadScene, quadCam);

  // Pass 2 — display. Tone map the fresh average to the canvas.
  displayUniforms.uAccum.value = rtB.texture;
  quad.material = displayMaterial;
  renderer.setRenderTarget(null);
  renderer.render(quadScene, quadCam);

  // Swap, so next frame reads what we just wrote.
  const t = rtA; rtA = rtB; rtB = t;
  frame++;

  // Grab the low-sample image for the wipe. This has to happen here, inside the
  // same synchronous block as the render that produced it -- the drawing buffer
  // is cleared once we yield to the compositor.
  if (frame === SNAPSHOT_SAMPLES && compare.needsCapture()) compare.capture();
}

function updateHud() {
  const res = traceUniforms.uResolution.value;
  hud.textContent =
    `samples: ${frame}${orbitOn ? ` (ema ${ORBIT_WINDOW})` : ''}   ${res.x}x${res.y}   ` +
    `${traceUniforms.uMaxBounces.value} bounces   ` +
    `${scene.count} spheres   ` +
    `${hasFloat ? 'float32' : 'float16'}`;
}

let lastNow = 0;

function render(now) {
  requestAnimationFrame(render);

  // Clamped: a backgrounded tab returns a huge dt on resume, which would fling
  // the orbiting light most of the way round the room in one step.
  const dt = lastNow ? Math.min(0.05, (now - lastNow) / 1000) : 0;
  lastNow = now;

  renderPass(dt);

  if (now - lastHudUpdate > 100) {
    lastHudUpdate = now;
    updateHud();
  }
}

onResize();
prevCamMatrix.copy(camera.matrixWorld);
ready = true;
scheduleURLUpdate();
requestAnimationFrame(render);

// Dev-only handle for driving accumulation without relying on requestAnimationFrame
// (which Chrome throttles to zero in background tabs, making convergence
// impossible to observe from an automated harness).
if (import.meta.env.DEV) {
  window.__luminae = {
    // dt is explicit so the animated light can be driven headlessly too;
    // rAF's real dt is unavailable here and 0 would leave the orbit frozen.
    step(n = 1, dt = 1 / 60) { for (let i = 0; i < n; i++) renderPass(dt); updateHud(); return frame; },
    getFrame: () => frame,
    reset: resetAccumulation,
    // Mean radiance over a normalised sub-rectangle of the accumulation buffer.
    // Monte Carlo noise is zero-mean, so region means converge even while
    // individual pixels are still visibly noisy -- which makes this a far more
    // sensitive correctness probe than looking at a screenshot.
    regionMean(x0 = 0, y0 = 0, x1 = 1, y1 = 1) {
      const rt = rtA;                       // rtA holds the freshly written average post-swap
      const px = Math.floor(x0 * rt.width);
      const py = Math.floor(y0 * rt.height);
      const w  = Math.max(1, Math.floor((x1 - x0) * rt.width));
      const h  = Math.max(1, Math.floor((y1 - y0) * rt.height));
      const buf = new Float32Array(w * h * 4);
      renderer.readRenderTargetPixels(rt, px, py, w, h, buf);
      let r = 0, g = 0, b = 0;
      for (let i = 0; i < w * h; i++) { r += buf[i*4]; g += buf[i*4+1]; b += buf[i*4+2]; }
      const n = w * h;
      return [r/n, g/n, b/n];
    },
    scene,
    uniforms: traceUniforms,
    displayUniforms,
    camera,
    controls,
    compare,
    setOrbit,
    placeAt,
    clearPlaced,
    encodeState: snapshotState,
  };
}
