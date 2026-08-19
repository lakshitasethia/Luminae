import * as THREE from 'three';

export const LAMBERTIAN = 0;
export const MIRROR     = 1;
export const DIELECTRIC = 2;

// Cornell-box dimensions. y-up, open face toward +z.
export const BOX = {
  floor:   0.0,
  ceiling: 4.6,
  back:   -5.0,
  front:   8.0,   // the open face; the camera sits just inside it
  halfW:   2.75,
};

const WHITE = new THREE.Vector3(0.73, 0.73, 0.73);
const RED   = new THREE.Vector3(0.65, 0.05, 0.05);
const GREEN = new THREE.Vector3(0.12, 0.45, 0.15);
const BLACK = new THREE.Vector3(0.0, 0.0, 0.0);

function sphere({ center, radius, albedo, emission = BLACK, ior = 1.5, type = LAMBERTIAN }) {
  return {
    center: center.clone(),
    radius,
    albedo: albedo.clone(),
    emission: emission.clone(),
    ior,
    type,
  };
}

// Plane is  dot(normal, x) + dist = 0, clipped to the axis-aligned box
// [bmin, bmax] so the wall is finite.
function plane({ normal, dist, bmin, bmax, albedo, emission = BLACK, ior = 1.5, type = LAMBERTIAN }) {
  return {
    normal: normal.clone().normalize(),
    dist,
    bmin: bmin.clone(),
    bmax: bmax.clone(),
    albedo: albedo.clone(),
    emission: emission.clone(),
    ior,
    type,
  };
}

const V = (x, y, z) => new THREE.Vector3(x, y, z);

// Index of the emissive sphere, so the UI can move and dim it.
export const LIGHT_INDEX = 3;

// Indices of the three "showcase" spheres whose materials the UI can cycle.
export const SHOWCASE_INDICES = [0, 1, 2];

// The three showcase spheres plus the light. User-placed spheres append after
// these, which is what keeps LIGHT_INDEX valid as the scene grows -- the shader
// samples the light by index for NEE, so that slot cannot be allowed to move.
export const BASE_SPHERE_COUNT = 4;

// Shader-side capacity. The uniform array is always sent at this full length:
// three.js sizes a uniform struct array from the JS array it is handed, so a
// short array would leave whatever was in the trailing slots last upload.
// Inactive slots are inert (radius 0) and the shader breaks before reaching
// them anyway, but a degenerate sphere is the safer thing to leave behind.
export const MAX_SPHERES = 12;
export const MAX_EXTRA_SPHERES = MAX_SPHERES - BASE_SPHERE_COUNT;

export function createScene() {
  const spheres = [
    // Glass — shows refraction, the inverted lens image, TIR, and a caustic.
    sphere({
      center: new THREE.Vector3(-1.4, 0.9, -1.0),
      radius: 0.9,
      albedo: new THREE.Vector3(1.0, 1.0, 1.0),
      ior: 1.5,
      type: DIELECTRIC,
    }),
    // Mirror — shows the room reflected, including the other two spheres.
    sphere({
      center: new THREE.Vector3(0.0, 0.9, 0.6),
      radius: 0.9,
      albedo: new THREE.Vector3(0.95, 0.95, 0.95),
      type: MIRROR,
    }),
    // Diffuse — shows color bleeding from the walls and soft contact shadows.
    sphere({
      center: new THREE.Vector3(1.4, 0.9, -1.0),
      radius: 0.9,
      albedo: new THREE.Vector3(0.85, 0.45, 0.20),
      type: LAMBERTIAN,
    }),
    // Area light, poking down through the ceiling.
    sphere({
      center: new THREE.Vector3(0.0, 5.25, -1.0),
      radius: 1.15,
      albedo: BLACK,
      emission: new THREE.Vector3(18.0, 18.0, 18.0),
      type: LAMBERTIAN,
    }),
  ];

  const { floor, ceiling, back, front, halfW } = BOX;

  // Five walls; the +z face is left open for the camera to look through.
  const planes = [
    plane({ normal: V(0, 1, 0),  dist: -floor,
            bmin: V(-halfW, floor, back),     bmax: V(halfW, floor, front),     albedo: WHITE }),
    plane({ normal: V(0, -1, 0), dist: ceiling,
            bmin: V(-halfW, ceiling, back),   bmax: V(halfW, ceiling, front),   albedo: WHITE }),
    plane({ normal: V(0, 0, 1),  dist: -back,
            bmin: V(-halfW, floor, back),     bmax: V(halfW, ceiling, back),    albedo: WHITE }),
    plane({ normal: V(1, 0, 0),  dist: halfW,
            bmin: V(-halfW, floor, back),     bmax: V(-halfW, ceiling, front),  albedo: RED   }),
    plane({ normal: V(-1, 0, 0), dist: halfW,
            bmin: V(halfW, floor, back),      bmax: V(halfW, ceiling, front),   albedo: GREEN }),
  ];

  // Pad to full capacity with inert slots.
  while (spheres.length < MAX_SPHERES) {
    spheres.push(sphere({
      center: new THREE.Vector3(0, -1000, 0),
      radius: 0,
      albedo: BLACK,
    }));
  }

  return {
    spheres,
    planes,
    // User-placed spheres, in the order they occupy slots BASE_SPHERE_COUNT+.
    // Kept as its own list so serialisation and the object cap do not have to
    // re-derive which slots are "real".
    extraSpheres: [],
    get count() { return BASE_SPHERE_COUNT + this.extraSpheres.length; },
  };
}

// Claim the next free slot. Returns the sphere, or null when at capacity.
export function addSphere(scene, center, radius, type) {
  if (scene.extraSpheres.length >= MAX_EXTRA_SPHERES) return null;

  const preset = MATERIAL_PRESETS.find((p) => p.type === type) || MATERIAL_PRESETS[0];
  const slot = scene.spheres[BASE_SPHERE_COUNT + scene.extraSpheres.length];

  slot.center.copy(center);
  slot.radius = radius;
  slot.type = preset.type;
  slot.albedo.copy(preset.albedo);
  slot.emission.set(0, 0, 0);
  slot.ior = preset.ior;

  scene.extraSpheres.push(slot);
  return slot;
}

export function clearExtraSpheres(scene) {
  for (const s of scene.extraSpheres) {
    s.radius = 0;
    s.center.set(0, -1000, 0);
  }
  scene.extraSpheres.length = 0;
}

// Presets the UI cycles through when you click a sphere's material button.
export const MATERIAL_PRESETS = [
  { name: 'diffuse', type: LAMBERTIAN, albedo: new THREE.Vector3(0.85, 0.45, 0.20), ior: 1.5 },
  { name: 'mirror',  type: MIRROR,     albedo: new THREE.Vector3(0.95, 0.95, 0.95), ior: 1.5 },
  { name: 'glass',   type: DIELECTRIC, albedo: new THREE.Vector3(1.00, 1.00, 1.00), ior: 1.5 },
];
