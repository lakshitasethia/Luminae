import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

import fullscreenVert from './shaders/fullscreen.vert?raw';
import pathtraceFrag  from './shaders/pathtrace.frag?raw';
import displayFrag    from './shaders/display.frag?raw';

import { createScene, BOX, LIGHT_INDEX } from './scene.js';
import { initUI } from './controls.js';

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

export function resetAccumulation() {
  frame = 0;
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

initUI({
  scene,
  uniforms: traceUniforms,
  displayUniforms,
  reset: resetAccumulation,
  setRenderScale: (s) => { renderScale = s; allocateTargets(); },
  getRenderScale: () => renderScale,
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

function renderPass() {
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
}

function updateHud() {
  const res = traceUniforms.uResolution.value;
  hud.textContent =
    `samples: ${frame}   ${res.x}x${res.y}   ` +
    `${traceUniforms.uMaxBounces.value} bounces   ` +
    `${hasFloat ? 'float32' : 'float16'}`;
}

function render(now) {
  requestAnimationFrame(render);
  renderPass();

  if (now - lastHudUpdate > 100) {
    lastHudUpdate = now;
    updateHud();
  }
}

onResize();
prevCamMatrix.copy(camera.matrixWorld);
requestAnimationFrame(render);

// Dev-only handle for driving accumulation without relying on requestAnimationFrame
// (which Chrome throttles to zero in background tabs, making convergence
// impossible to observe from an automated harness).
if (import.meta.env.DEV) {
  window.__luminae = {
    step(n = 1) { for (let i = 0; i < n; i++) renderPass(); updateHud(); return frame; },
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
  };
}
