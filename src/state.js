// Scene state <-> URL permalink.
//
// Encoded as a flat run of numbers joined with '_'. Every character used is
// digits, '.', '-' or '_', all URL-safe unescaped, so the link stays readable
// and diffable -- base64 of a JSON blob would be longer here and opaque when
// something goes wrong.
//
// Layout: a fixed-length header, then zero or more 5-number sphere groups.
// Anything after the header is user-placed geometry (phase 6), which is what
// lets that part be variable-length without a count field.

import * as THREE from 'three';
import { MATERIAL_PRESETS, SHOWCASE_INDICES, LIGHT_INDEX } from './scene.js';

export const PARAM = 's';
const VERSION = 1;

// header:
//  0        version
//  1..3     showcase material types
//  4..6     light centre xyz
//  7        light radius
//  8..10    light emission rgb
//  11..13   camera position xyz
//  14..16   orbit target xyz
//  17       max bounces
//  18       NEE on/off
//  19       exposure
//  20       firefly clamp
//  21       lens radius
//  22       focus distance
//  23       light orbit on/off
const HEADER_LEN = 24;

// Trailing zeros are pure URL weight; +toFixed() drops them.
const r = (n, p = 3) => +Number(n).toFixed(p);

export function encodeState({ scene, uniforms, displayUniforms, camera, target, orbit }) {
  const light = scene.spheres[LIGHT_INDEX];

  const out = [
    VERSION,
    ...SHOWCASE_INDICES.map((i) => scene.spheres[i].type),
    r(light.center.x), r(light.center.y), r(light.center.z),
    r(light.radius),
    r(light.emission.x, 2), r(light.emission.y, 2), r(light.emission.z, 2),
    r(camera.position.x), r(camera.position.y), r(camera.position.z),
    r(target.x), r(target.y), r(target.z),
    uniforms.uMaxBounces.value,
    uniforms.uUseNEE.value ? 1 : 0,
    r(displayUniforms.uExposure.value, 2),
    r(uniforms.uClamp.value, 1),
    r(uniforms.uLensRadius.value, 3),
    r(uniforms.uFocusDist.value, 2),
    orbit ? 1 : 0,
  ];

  for (const s of scene.extraSpheres) {
    out.push(r(s.center.x), r(s.center.y), r(s.center.z), r(s.radius), s.type);
  }

  return out.join('_');
}

// Returns null on anything malformed. A bad link should fall back to the
// default scene silently rather than leaving a half-applied one.
export function decodeState(str) {
  if (!str) return null;

  const n = str.split('_').map(Number);
  if (n.length < HEADER_LEN) return null;
  if (n.some((v) => !Number.isFinite(v))) return null;
  if (n[0] !== VERSION) return null;

  const extras = [];
  for (let i = HEADER_LEN; i + 4 < n.length; i += 5) {
    extras.push({
      center: new THREE.Vector3(n[i], n[i + 1], n[i + 2]),
      radius: n[i + 3],
      type: n[i + 4],
    });
  }

  return {
    materials: [n[1], n[2], n[3]],
    lightCenter: new THREE.Vector3(n[4], n[5], n[6]),
    lightRadius: n[7],
    lightEmission: new THREE.Vector3(n[8], n[9], n[10]),
    cameraPos: new THREE.Vector3(n[11], n[12], n[13]),
    target: new THREE.Vector3(n[14], n[15], n[16]),
    bounces: n[17],
    nee: n[18] === 1,
    exposure: n[19],
    clamp: n[20],
    lensRadius: n[21],
    focusDist: n[22],
    orbit: n[23] === 1,
    extras,
  };
}

const isType = (t) => t === 0 || t === 1 || t === 2;

// Materials are stored as a type id, and albedo/ior are derived from the
// preset rather than serialised -- the UI only ever assigns whole presets, so
// carrying the colour too would be three redundant numbers per sphere that
// could also disagree with the preset.
export function applyMaterialPreset(sphere, type) {
  const preset = MATERIAL_PRESETS.find((p) => p.type === type) || MATERIAL_PRESETS[0];
  sphere.type = preset.type;
  sphere.albedo.copy(preset.albedo);
  sphere.ior = preset.ior;
}

export function applyState(st, { scene, uniforms, displayUniforms, camera, controls, addSphere, clearSpheres }) {
  if (!st) return;

  st.materials.forEach((t, i) => {
    if (isType(t)) applyMaterialPreset(scene.spheres[SHOWCASE_INDICES[i]], t);
  });

  const light = scene.spheres[LIGHT_INDEX];
  light.center.copy(st.lightCenter);
  light.radius = Math.max(0.05, st.lightRadius);
  light.emission.copy(st.lightEmission);

  camera.position.copy(st.cameraPos);
  controls.target.copy(st.target);
  controls.update();

  uniforms.uMaxBounces.value       = THREE.MathUtils.clamp(Math.round(st.bounces), 1, 16);
  uniforms.uUseNEE.value           = st.nee;
  uniforms.uClamp.value            = st.clamp;
  uniforms.uLensRadius.value       = st.lensRadius;
  uniforms.uFocusDist.value        = st.focusDist;
  displayUniforms.uExposure.value  = st.exposure;

  clearSpheres();
  for (const s of st.extras) {
    if (isType(s.type)) addSphere(s.center, s.radius, s.type);
  }

  return st.orbit;
}

export function readStateFromURL() {
  const p = new URLSearchParams(window.location.search).get(PARAM);
  return decodeState(p);
}

// replaceState, not pushState: sliders fire continuously, and every drag would
// otherwise bury the visitor's real previous page under hundreds of entries.
export function writeStateToURL(encoded) {
  const url = new URL(window.location.href);
  url.searchParams.set(PARAM, encoded);
  window.history.replaceState(null, '', url);
}

export function currentShareURL(encoded) {
  const url = new URL(window.location.href);
  url.searchParams.set(PARAM, encoded);
  return url.toString();
}
