// Curated one-click looks. Each is a complete description of everything the
// preset owns, with no partial application: a preset that left, say, exposure
// untouched would look different depending on what the visitor had already
// fiddled with, which defeats the point of a preset.
//
// Camera is deliberately NOT part of a preset. Presets are for the look of the
// scene; yanking the view out from under someone who has just framed a shot
// they like is the more annoying behaviour.

import { LAMBERTIAN, MIRROR, DIELECTRIC } from './scene.js';

export const PRESETS = [
  {
    name: 'classic',
    materials: [DIELECTRIC, MIRROR, LAMBERTIAN],
    light: { center: [0.0, 5.25, -1.0], radius: 1.15, emission: [18, 18, 18] },
    exposure: 1.0,
    bounces: 6,
    orbit: false,
  },
  {
    name: 'all glass',
    // Three dielectrics stacked in depth: each one lenses the ones behind it,
    // so this is the preset that shows caustics and TIR most clearly. Wants a
    // big bright source, since glass mostly forwards light rather than
    // scattering it, and more bounces, since paths survive far longer.
    materials: [DIELECTRIC, DIELECTRIC, DIELECTRIC],
    light: { center: [0.0, 5.1, -1.0], radius: 1.5, emission: [22, 22, 22] },
    exposure: 1.0,
    bounces: 12,
    orbit: false,
  },
  {
    name: 'disco',
    // Saturated, small, fast-moving. Mirrors give it something to throw
    // coloured highlights across.
    materials: [MIRROR, MIRROR, DIELECTRIC],
    light: { center: [1.6, 4.9, -1.0], radius: 0.55, emission: [46, 10, 38] },
    exposure: 1.15,
    bounces: 8,
    orbit: true,
  },
  {
    name: 'moody',
    // Small source, set well off to one side: a small solid angle is what makes
    // a shadow hard, and the offset is what gives it a long raking edge. Low
    // exposure keeps the falloff readable instead of crushing to black.
    materials: [LAMBERTIAN, LAMBERTIAN, DIELECTRIC],
    light: { center: [-1.9, 4.6, 0.8], radius: 0.34, emission: [30, 27, 22] },
    exposure: 0.6,
    bounces: 6,
    orbit: false,
  },
];

export function applyPreset(preset, { scene, uniforms, displayUniforms, light, applyMaterialPreset, showcase }) {
  preset.materials.forEach((type, i) => {
    applyMaterialPreset(scene.spheres[showcase[i]], type);
  });

  light.center.set(...preset.light.center);
  light.radius = preset.light.radius;
  light.emission.set(...preset.light.emission);

  uniforms.uMaxBounces.value      = preset.bounces;
  displayUniforms.uExposure.value = preset.exposure;

  return preset.orbit;
}
