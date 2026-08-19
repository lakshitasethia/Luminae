# Luminae — Build Execution Checklist

**Status: built and verified.** This document is now both the build order and
the record of what the finished code does. Deviations discovered during
implementation are marked ⚠ with the reason — read those before "fixing"
anything back to the original plan.

Follow top to bottom. Each step ends with a **VISUAL CHECK** — do not move on
until the render matches it. Every stage is independently runnable; if a stage
fails, the bug was introduced in that stage.

Read `plan.md` §1 before writing `pathtrace.frag`, and `plan.md` §5 for how any
of this gets verified.

Run with `npm install && npm run dev`.

---

## Stage 0 — Scaffolding

- [ ] `npm init -y && npm i three && npm i -D vite`
- [ ] `index.html`: full-bleed `<canvas>`, `<div id="hud">`, `margin:0; overflow:hidden`
- [ ] `src/main.js`: `WebGLRenderer({ canvas, antialias: false })` — antialias is
      pointless here, the jitter in Stage 4 does AA.
- [ ] ⚠ `renderer.outputColorSpace = THREE.LinearSRGBColorSpace`. The display
      pass does its own sRGB encode, so three.js must not convert as well.
      `NoColorSpace` is *not* a valid drawing-buffer setting and throws
      (`Cannot read properties of undefined (reading 'outputColorSpaceConfig')`);
      `LinearSRGBColorSpace` is the pass-through value.
- [ ] ⚠ `renderer.setPixelRatio(1)`, **not** `min(dpr, 2)`. At DPR 2 the trace
      buffer was 3420×1970 = 6.7 M pixels and the GPU watchdog hung the
      renderer. The sub-pixel jitter already antialiases, so a high DPR buys
      almost nothing here. Also cap absolute buffer size (`MAX_TRACE_PIXELS`,
      1.6 M) and rescale past it.
- [ ] Confirm WebGL2: `renderer.capabilities.isWebGL2` must be true.
- [ ] Feature-detect float targets:
      ```js
      const hasFloat = renderer.extensions.has('EXT_color_buffer_float');
      const RT_TYPE  = hasFloat ? THREE.FloatType : THREE.HalfFloatType;
      ```
- [ ] Full-screen quad rig:
      ```js
      const quadCam   = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
      const quadScene = new THREE.Scene();
      const quad      = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), traceMat);
      quadScene.add(quad);
      ```
- [ ] `src/shaders/fullscreen.vert`:
      ```glsl
      out vec2 vUv;
      void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
      ```
      Use `RawShaderMaterial` with `glslVersion: THREE.GLSL3`. Raw means three.js
      prepends only `#version 300 es`, so declare everything yourself:
      `precision highp float;`, `in vec3 position; in vec2 uv;` in the vertex
      shader and `out vec4 fragColor;` in each fragment shader. The standard
      attribute names are still bound automatically. The quad needs no camera
      transform — write `gl_Position` straight from `position.xy`.
- [ ] Shaders loaded with Vite `?raw` imports.
- [ ] Resize handler: `renderer.setSize`, update `uResolution`, recreate render
      targets, reset accumulation. ⚠ Guard it: return early if the computed
      buffer size is unchanged. Browsers fire resize events that change nothing,
      and reallocating on those throws away accumulated samples for free.

**VISUAL CHECK:** solid magenta screen from a stub fragment shader, filling the
window, resizing cleanly. No console errors.

---

## Stage 1 — Camera rays, intersection, Lambertian (Milestone 1)

### Camera ray generation
Pass the Three.js camera's matrices as uniforms; let them do the fov/aspect math:

```js
uniforms.uCamToWorld.value.copy(camera.matrixWorld);
uniforms.uProjInv.value.copy(camera.projectionMatrixInverse);
uniforms.uCamPos.value.copy(camera.position);
```

```glsl
Ray cameraRay(vec2 fragCoord, vec2 jitter) {
    vec2 ndc = ((fragCoord + jitter) / uResolution) * 2.0 - 1.0;
    vec3 dirCam = (uProjInv * vec4(ndc, -1.0, 1.0)).xyz;
    return Ray(uCamPos, normalize(mat3(uCamToWorld) * dirCam));
}
```
Pass `jitter = vec2(0.5)` for now; Stage 4 randomizes it.

### Types and signatures — write these exactly

```glsl
struct Ray    { vec3 origin; vec3 dir; };
struct Sphere { vec3 center; float radius;
                vec3 albedo; vec3 emission; float ior; int type; };
struct Plane  { vec3 normal; float dist;        // dot(normal, x) + dist = 0
                vec3 bmin; vec3 bmax;           // wall extent; see Stage 1 note
                vec3 albedo; vec3 emission; float ior; int type; };
struct Hit    { float t; vec3 pos; vec3 normal; bool frontFace;
                vec3 albedo; vec3 emission; float ior; int type; };

#define LAMBERTIAN 0
#define MIRROR     1
#define DIELECTRIC 2
#define T_MIN      1e-3
#define T_MAX      1e30

bool hitSphere(Ray r, Sphere s, float tMin, float tMax, out Hit h);
bool hitPlane (Ray r, Plane  p, float tMin, float tMax, out Hit h);
bool intersectScene(Ray r, out Hit best);
```

⚠ Material fields are inlined into the primitives rather than nested in a
`Material` struct. Three.js resolves uniform struct arrays by name and one level
of nesting is markedly less fragile than two.

- `hitSphere`: solve `|o+td-c|² = r²`. Use the reduced quadratic
  (`b_half = dot(oc, r.dir)`, `disc = b_half*b_half - dot(oc,oc) + radius*radius`)
  — fewer ops, better precision. Take the nearer root in `[tMin, tMax]`, else
  the farther. Set `frontFace = dot(r.dir, outwardNormal) < 0` and flip the
  stored normal to face the ray. **The dielectric in Stage 3 depends on
  `frontFace` being right — get it correct now.**
- `hitPlane`: `denom = dot(n, r.dir)`; bail if `abs(denom) < 1e-6`;
  `t = -(dot(p.normal, r.origin) + p.dist) / denom`. ⚠ Then **clip the hit point
  to `[bmin, bmax]`** and reject if outside. Infinite planes look fine head-on
  but make the room impossible to orbit — step outside and every ray hits the
  unlit back of a wall, so the screen goes black. Use a `1e-4` epsilon on the
  bounds so adjacent walls meet without a hairline crack.
- `intersectScene`: loop all primitives, keep nearest, shrink `tMax` as you go.

### Scene (src/scene.js → uniform arrays)
Cornell box, y-up, open face toward +z. Interior
`x ∈ [-2.75, 2.75]`, `y ∈ [0, 4.6]`, `z ∈ [-5, 8]`. Five finite walls: floor,
ceiling and back white, left red, right green. No wall on the +z face — the
camera sits just inside it.

Spheres radius 0.9 resting on the floor at
`(-1.4, 0.9, -1.0)`, `(0, 0.9, 0.6)`, `(1.4, 0.9, -1.0)` — all LAMBERTIAN for now.
Camera at `(0, 2.4, 7.2)` looking at `(0, 2.2, -0.5)`, fov 44.

⚠ Room proportions are set by framing, not taste. The ceiling started at 5.5 and
had to come down to 4.6: on a wide viewport the vertical FOV is the binding
constraint, and a taller room clipped the spheres off the bottom of the frame.
The room was also deepened (`front` 5 → 8) so the camera can sit far enough back
to frame the whole interior while remaining inside the walls.

### Shading (temporary)
`fragColor = vec4(h.mat.albedo * max(dot(h.normal, normalize(vec3(0.4,1.0,0.3))), 0.05), 1.0);`
Miss → dark grey.

**VISUAL CHECK:** Recognizable 3D. Three round spheres, correct relative sizes,
sitting *on* the floor (no gap, no sinking), red wall left / green wall right,
smooth directional falloff across each sphere. Silhouettes are crisp circles,
not ellipses — if they're stretched, the aspect ratio is coming from the wrong
place. No shadows yet; that's correct.

**Debug views worth keeping behind a `#define`:** output `h.normal*0.5+0.5`
(should be smooth pastel gradients, floor uniformly light green-ish),
and `vec3(h.t*0.05)` (depth should increase smoothly back into the box).

---

## Stage 2 — Monte Carlo path tracing (Milestone 2)

### RNG — PCG hash, add first
```glsl
uint  pcgHash(uint v);                  // v = v*747796405u + 2891336453u; ...
float rand (inout uint state);          // → [0,1)
vec2  rand2(inout uint state);
```
Seed once per pixel per frame:
```glsl
uint seed = pcgHash(uint(gl_FragCoord.x) + uint(gl_FragCoord.y) * uint(uResolution.x)
                    + pcgHash(uint(uFrame)));
```
**Do not** use `fract(sin(dot(...))*43758.5453)` — it has visible structured
artifacts that will show up as diagonal banding in the converged image.

### Sampling
```glsl
void buildONB(vec3 n, out vec3 t, out vec3 b);          // Duff et al., branchless
vec3 cosineSampleHemisphere(vec3 n, inout uint seed);   // pdf = cos/π
```
`cosineSampleHemisphere`: `r = sqrt(u1); phi = 2π*u2;`
`local = vec3(r*cos(phi), r*sin(phi), sqrt(max(0, 1-u1)));` then rotate by ONB.

### The path loop
```glsl
vec3 tracePath(Ray ray, inout uint seed) {
    vec3 radiance   = vec3(0.0);
    vec3 throughput = vec3(1.0);
    for (int i = 0; i < MAX_BOUNCES; ++i) {
        Hit h;
        if (!intersectScene(ray, h)) { radiance += throughput * uSkyColor; break; }
        radiance += throughput * h.mat.emission;
        vec3 newDir;
        if (!scatter(ray, h, seed, newDir, throughput)) break;
        ray = Ray(h.pos + h.normal * T_MIN, newDir);
    }
    return radiance;
}

bool scatter(Ray rIn, Hit h, inout uint seed, out vec3 newDir, inout vec3 throughput);
```
For LAMBERTIAN: `newDir = cosineSampleHemisphere(h.normal, seed);
throughput *= h.mat.albedo;` — nothing else. If you find yourself multiplying
by `cos` or `1/π` here, re-read plan.md §1.4; they cancel.

**Note the ray-origin offset must follow the outgoing direction**, not always
`+normal` — for transmission in Stage 3 use `sign(dot(newDir, h.normal)) * h.normal * T_MIN`.
Wire that in now so Stage 3 doesn't need to revisit it.

### Light
Emissive sphere in the ceiling, e.g. center `(0, 6.2, -1.0)`, radius `1.2`,
`emission = vec3(18.0)`, poking through the ceiling plane. Or an emissive disk.
Start with a **generously sized** light — small lights are the main source of
noise and you want to see structure at this stage, not fireflies.

Set `MAX_BOUNCES` to 4 to start.

**VISUAL CHECK:** Very noisy — heavy salt-and-pepper — but the structure is
unmistakable. Squint and you should see: a soft shadow blob under each sphere,
red tinting the left side of the nearby sphere and green the right side (color
bleeding), corners of the box noticeably darker (ambient occlusion). None of
this was coded; it fell out of the integral.

**Correctness tests before moving on:**
1. Set all albedos to `vec3(1.0)` and emission to `vec3(1.0)`. The image must
   converge to ~white but must **not** blow out to increasing brightness with
   more bounces. Energy gain = the throughput update is wrong.
2. `MAX_BOUNCES = 1` → direct light only, black shadows, no bleeding.
   `MAX_BOUNCES = 8` → brighter, softer, filled-in shadows. Character should
   change smoothly, not abruptly.
3. Comment the seed's `uFrame` term out: the noise pattern should freeze. If it
   still shimmers, something else is time-varying.

---

## Stage 3 — Mirror and glass (Milestone 3)

Extend `scatter`:

```glsl
// MIRROR
newDir = reflect(rIn.dir, h.normal);
throughput *= h.albedo;          // ~vec3(0.95) for a real mirror
return dot(newDir, h.normal) > 0.0;

// DIELECTRIC
float fresnelDielectric(float cosI, float eta);    // exact, not Schlick
```
⚠ **Use the exact Fresnel equations, not Schlick.** Schlick's grazing term goes
to 1 regardless of R0, so an index-matched surface (IOR 1.0, true reflectance
identically zero) still reflects at glancing angles — which breaks the vanishing
test below. Exact costs one extra divide:
```glsl
float fresnelDielectric(float cosI, float eta) {     // eta = n_incident / n_transmitted
    float sinT2 = eta * eta * (1.0 - cosI * cosI);
    if (sinT2 >= 1.0) return 1.0;                    // total internal reflection
    float cosT = sqrt(max(0.0, 1.0 - sinT2));
    float rs = (eta * cosI - cosT) / (eta * cosI + cosT);
    float rp = (eta * cosT - cosI) / (eta * cosT + cosI);
    return 0.5 * (rs * rs + rp * rp);
}
```
Dielectric body:
```glsl
float eta  = h.frontFace ? (1.0 / h.ior) : h.ior;
float cosI = min(dot(-rIn.dir, h.normal), 1.0);
float F    = fresnelDielectric(cosI, eta);
vec3  refracted = vec3(0.0);
if (F < 1.0) {
    refracted = refract(rIn.dir, h.normal, eta);
    if (dot(refracted, refracted) < 1e-8) F = 1.0;   // fp edge-case guard
}
newDir = (rand(seed) < F) ? reflect(rIn.dir, h.normal) : refracted;
// throughput unchanged — the probability cancels the weight
```
`h.normal` is already ray-facing from Stage 1, so `refract()` gets the
correct-sided normal automatically, and `eta` alone encodes direction of travel —
no separate "which side is denser" bookkeeping (which Schlick *does* need).
Add tinted glass later via Beer's law if desired
(`throughput *= exp(-absorb * distanceInside)`), not now.

Then **Russian roulette**, after the scatter, for `i >= 3`:
```glsl
float q = clamp(max(throughput.r, max(throughput.g, throughput.b)), 0.05, 1.0);
if (rand(seed) > q) break;
throughput /= q;
```

Assign materials: left sphere DIELECTRIC (ior 1.5), center MIRROR, right
LAMBERTIAN warm color — or whatever reads best in the box.

**VISUAL CHECK — mirror:** reflects the red and green walls and the other
spheres. The reflection is *mirrored* — the red wall appears on the reflection's
opposite side. A reflection that looks "pasted on" or doesn't move correctly
when you orbit means the reflect direction or the ray offset is wrong.

**VISUAL CHECK — glass:** the scene seen through the sphere is **upside-down
and left-right flipped** (it's a thick lens). A bright pool of focused light on
the floor beneath it. A bright ring near the silhouette edge from total internal
reflection. At grazing view angles the surface goes noticeably more reflective.

**The decisive glass test:** set `ior = 1.0`. The sphere must become completely
invisible — indistinguishable from empty air.

⚠ **This test has three confounds, and all of them must be disabled or it will
fail on a correct implementation.** Measured, in the order they were found:

| Confound | Effect on the test | Why |
|---|---|---|
| Bounce cap | 18.6% error at 6 bounces → 5.3% at 24 | An index-matched surface still consumes two path segments, so paths truncate earlier than in the sphere-free reference |
| Schlick Fresnel | ~0% once exact Fresnel is used | R0 = 0 but the grazing term still drives F → 1 |
| Firefly clamp | 5.3% → 0.24% | Clamping is biased; combined with Russian roulette's `1/q` boosting it removes more energy where paths are longer |

With a high bounce budget, exact Fresnel and the clamp off, the index-matched
sphere measures **-0.24%** against a scene with the sphere removed entirely —
i.e. invisible to within noise. That is the passing result. Restore IOR to 1.5
after.

Verify this numerically, not visually — see `plan.md` §5. Difference the two
configs over a grid of cells; the grid localises any discrepancy to the cells
containing the sphere, which is what distinguishes a material bug from a global
energy or tone-mapping bug.

---

## Stage 4 — Progressive accumulation (Milestone 4)

### Render targets
```js
const rtOpts = {
  type: RT_TYPE, format: THREE.RGBAFormat,
  minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
  depthBuffer: false, stencilBuffer: false, generateMipmaps: false,
};
let rtA = new THREE.WebGLRenderTarget(w, h, rtOpts);
let rtB = new THREE.WebGLRenderTarget(w, h, rtOpts);
```

### Loop
```js
function render() {
  updateCameraUniforms();
  traceUniforms.uAccum.value = rtA.texture;
  traceUniforms.uFrame.value = frame;
  quad.material = traceMaterial;
  renderer.setRenderTarget(rtB);
  renderer.render(quadScene, quadCam);

  displayUniforms.uAccum.value = rtB.texture;
  quad.material = displayMaterial;
  renderer.setRenderTarget(null);
  renderer.render(quadScene, quadCam);

  [rtA, rtB] = [rtB, rtA];
  frame++;
  hud.textContent = `samples: ${frame}`;
}
```

### In `pathtrace.frag`, at the end
```glsl
vec3 prev = texture(uAccum, vUv).rgb;
vec3 curr = tracePath(cameraRay(gl_FragCoord.xy, rand2(seed)), seed);
curr = min(curr, vec3(uClamp));               // firefly clamp -- see warning below
fragColor = vec4(mix(prev, curr, 1.0 / (float(uFrame) + 1.0)), 1.0);
```
The jitter argument is now `rand2(seed)` — that is the antialiasing.

⚠ **Set the clamp above the light's own emission.** A clamp of 15 against an
emission of 18 clips the light source itself, and measurably darkened the glass
region by 5.3%. Clamping is a biased operation; with NEE on (Stage 6) fireflies
are rare enough that it only needs to catch genuine outliers. Default is 60.
Turn it off entirely before measuring anything about energy or materials.

### `display.frag`
ACES filmic approximation, then `pow(color, vec3(1.0/2.2))`.
Set `renderer.outputColorSpace = THREE.NoColorSpace` on the display pass, or
skip the manual gamma and let Three.js do it — **do one, never both**, or the
image will be washed out.

### `resetAccumulation()`
```js
function resetAccumulation() { frame = 0; }
```
That's sufficient — frame 0 has blend weight 1.0 and fully overwrites. Call it
from: camera change, any scene/UI mutation, resize. Make it the *only* way
`frame` is reset, so nothing can forget.

**VISUAL CHECK:** frame 1 is a noise storm. By ~frame 30 the scene is clearly
readable. By ~frame 300–500 (a few seconds) it's essentially clean and
photographic — soft shadow gradients, smooth color bleed, no visible speckle.
Sphere edges and the wall seams are smoothly antialiased, not stair-stepped.
The `samples: N` HUD counts up.

**Failure signatures:**
- *Converges then stops improving at a noise floor* → using a fixed blend
  weight instead of `1/(frame+1)`.
- *Progressively darkens or brightens forever* → tone-mapping or gamma applied
  inside the trace pass instead of the display pass.
- *Streaky smears when orbiting* → missing reset, or the ping-pong swap is
  reading the buffer it just wrote.
- *Banding in bright areas after ~1000 samples* → you're on HalfFloat; expected.

---

## Stage 5 — Controls and interactivity (Milestone 5)

- [ ] `OrbitControls` with `enableDamping = true`, target `(0, 2.4, 0)`.
- [ ] ⚠ Confine the camera to the room's interior every frame:
      ```js
      p.x = clamp(p.x, -halfW + M, halfW - M);   // M ≈ 0.3
      p.y = clamp(p.y, floor + M, ceiling - M);
      p.z = clamp(p.z, back + M, front - M);
      ```
      The room has one open face, so an unconstrained orbit puts the camera
      outside it looking at unlit wall backs — a black screen. Clamping the
      position beats azimuth/polar limits, which interact awkwardly with
      damping: the orbit stays fully free and just slides along a wall.
      OrbitControls re-reads `camera.position` at the start of each `update()`,
      so an external clamp sticks.
- [ ] Detect camera movement each frame:
      ```js
      if (!camera.matrixWorld.equals(prevMatrix)) {
        prevMatrix.copy(camera.matrixWorld);
        resetAccumulation();
      }
      ```
      Matrix comparison, not `controls.addEventListener('change')` — damping
      keeps moving the camera after the pointer is released and the event
      won't fire for it.
- [ ] UI (plain HTML controls, no dat.gui needed):
      - material cycle per sphere (diffuse / mirror / glass)
      - light position x/y slider + intensity
      - bounce count 1–8 (recompiles the shader if it's a `#define`; simpler to
        make it a uniform `uMaxBounces` compared inside a fixed-bound loop)
      - resolution scale 0.5 / 0.75 / 1.0
- [ ] Every handler calls `resetAccumulation()`.

**VISUAL CHECK:** dragging orbits smoothly and stays interactive; the image is
noisy while moving and re-converges within a second or two of release. Swapping
the center sphere to glass shows the change *immediately* with no ghost of the
old material blended in. Moving the light moves the shadows correctly.

---

## Stage 6 — Next-event estimation (Milestone 6 — built, on by default)

Only after Stage 5 is solid.

```glsl
vec3 sampleLightDirect(Hit h, inout uint seed);
```
The light is a sphere, so **sample the cone it subtends**, not its area: every
sampled direction then points at the visible cap and none are wasted on the far
side. For a cone of half-angle θmax the solid-angle pdf is uniform:

```glsl
float cosThetaMax = sqrt(max(0.0, 1.0 - (r*r) / d2));   // d2 = |c - p|^2
float cosTheta    = 1.0 - u1 * (1.0 - cosThetaMax);     // sample the cone
float pdf         = 1.0 / (2.0 * PI * (1.0 - cosThetaMax));
return (h.albedo / PI) * lt.emission * nDotL / pdf;     // fr * Le * cos / pdf
```
Trace a shadow ray first; since only the light emits, "did we reach the light"
is just a test on the emission of whatever the shadow ray hits first.

Guard double-counting with a `collectEmission` flag: start it **true** (the
camera ray must see the light), set it **false** after a diffuse bounce that
already did NEE, and set it **true** again after a specular bounce. That last
case is not optional — specular hits get no NEE contribution, so they must still
collect emission, and it is what keeps the light visible in the mirror sphere.

**VISUAL CHECK:** at the same sample count, dramatically cleaner, especially in
the shadow interiors. One sample per pixel should already produce a fully
readable image, where brute force at one sample is black speckle.

**Measured result:** NEE reaches its converged noise floor by ~50 samples where
brute force has not reached it by 800 (~16× speedup), and the two agree to
0.68% mean / 1.22% max over a 24-cell grid at 6000 samples with the clamp off.

⚠ Expect a *small consistent positive* offset for NEE, as measured here (every
cell +0.1% to +1.2%). That is not double-counting: the unclamped brute-force
estimator is heavy-tailed and its finite-sample mean sits low until rare bright
paths arrive. Double-counting looks different — it is large, and concentrated
where the light is directly visible.

---

## Implementation order summary

```
0  scaffolding + magenta                     → runs                    ✓
1  rays + intersect + lambert                → static 3D render        [M1] ✓
2  RNG + path loop + cosine sampling         → noisy but physical      [M2] ✓
3  mirror + dielectric + russian roulette    → all three materials     [M3] ✓
4  ping-pong + running average + tonemap     → converges to clean      [M4] ✓
5  orbit controls + UI + reset discipline    → interactive             [M5] ✓
6  next-event estimation                     → fast convergence        [M6] ✓
```

Measured on the finished build at 1282×696: **2.2 ms/frame at 4 bounces,
2.9 ms at 6, 3.4 ms at 8** — roughly 5× headroom over a 60 Hz vsync, so about
120 samples/second in the real loop.

## Cheap wins if time remains
- Beer's law absorption for tinted glass
- Depth of field (jitter ray origin on a lens disk, focus at the center sphere)
- Soft sky gradient instead of flat miss color
- Screenshot button (`renderer.domElement.toDataURL()`)
- Adaptive resolution: 0.5× while orbiting, 1.0× when still
