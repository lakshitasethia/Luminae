# Luminae — Architecture & Physics Plan

A real-time, browser-based progressive path tracer. All intersection and lighting
math lives in a single WebGL2 fragment shader; Three.js supplies only the
scaffolding (canvas, camera, orbit controls, render loop, ping-pong framebuffers).

Scene primitives: **spheres and planes only**. No meshes, no BVH.

---

## 1. The physics: what we are actually computing

### 1.1 The rendering equation

Everything below is one equation. For a surface point `x` seen from direction
`ωo`, the outgoing radiance is:

```
Lo(x, ωo) = Le(x, ωo) + ∫_Ω  fr(x, ωi, ωo) · Li(x, ωi) · (n · ωi)  dωi
```

- `Le` — light the surface emits itself (nonzero only for our area light).
- `fr` — the **BRDF**: what fraction of light arriving from `ωi` leaves toward `ωo`.
- `Li(x, ωi)` — light arriving from direction `ωi`. This is the recursive part:
  `Li(x, ωi) = Lo(trace(x, ωi), -ωi)`. The integral contains itself.
- `(n · ωi)` — the **cosine term**. Light hitting at a grazing angle spreads over
  more surface area, so it contributes less per unit area (Lambert's cosine law).
- `Ω` — the hemisphere above `x`.

This integral has no closed form for a general scene. There is no analytic
"soft shadow" or "ambient occlusion" term — those effects are what the integral
*produces* when it's evaluated correctly. That is the whole thesis of the project:
we do not fake them, we let the estimator find them.

### 1.2 Monte Carlo estimation

We approximate the integral by sampling. Draw a direction `ωi` from a
probability density `p(ωi)`; the single-sample estimator is:

```
⟨Lo⟩ = Le + [ fr · Li · (n·ωi) ] / p(ωi)
```

This is *unbiased*: its expected value is the true integral. Its variance is
what we see as noise. Averaging N independent samples reduces the standard
deviation as `1/√N` — which is exactly why the image resolves slowly at first
and then only gradually gets cleaner. Four times the samples = half the noise.

Two consequences that shape the whole implementation:

1. **We only need one path per pixel per frame.** Averaging happens across
   frames (milestone 4), not inside the shader. The shader stays cheap and the
   frame rate stays interactive.
2. **Choosing `p` well is free variance reduction.** This is importance sampling.

### 1.3 The path-throughput formulation (no recursion in GLSL)

GLSL has no recursion. The standard trick is to unroll the recursive integral
into an iterative loop carrying two accumulators:

```
radiance   = vec3(0)   // what this path has collected
throughput = vec3(1)   // product of all BRDF/pdf weights so far

for bounce in 0..MAX_BOUNCES:
    hit = intersect(ray)
    if !hit: radiance += throughput * skyColor; break
    radiance += throughput * hit.emission          // hit a light → collect
    (newDir, weight) = sampleBSDF(hit, ray.dir)
    throughput *= weight
    ray = Ray(hit.point + newDir*EPS, newDir)
```

`throughput` is the running product of `fr·cos/p` at every bounce. When a path
finally lands on the light, all of those accumulated factors multiply the
emitted radiance at once. Mathematically identical to the recursive form,
loop-shaped.

### 1.4 The three BRDFs

**Lambertian (diffuse).** Perfectly rough; scatters uniformly in all outgoing
directions. `fr = albedo / π`. The `1/π` normalizes so that a white surface
reflects exactly 100% of incoming energy (∫cos over hemisphere = π).

If we sampled directions uniformly (`p = 1/2π`), the weight would be
`(albedo/π)·cos / (1/2π) = 2·albedo·cos` — correct but noisy, since we waste
samples near the horizon where `cos ≈ 0`.

Instead use **cosine-weighted hemisphere sampling**: `p(ωi) = cos(θ)/π`. Then:

```
weight = fr · cos / p = (albedo/π)·cos / (cos/π) = albedo
```

Everything cancels. The cosine term and the `1/π` disappear entirely, and the
throughput update collapses to `throughput *= albedo`. This is both the fastest
and the lowest-variance option — the single most important optimization in the
whole shader. Concretely: pick a point uniformly on a unit disk, project it up
onto the hemisphere, rotate into the surface's tangent frame.

**Mirror (perfect specular).** The BRDF is a Dirac delta: exactly one incoming
direction contributes. Formally `fr = F·δ(ωi - reflect(ωo,n)) / cos(θ)`. In
practice we don't sample a distribution at all — we take the one direction,
and the delta cancels the cosine and the pdf:

```
newDir     = reflect(rayDir, n)
throughput *= specularColor   // usually near vec3(1)
```

**Dielectric (glass).** At each glass boundary the light either reflects or
refracts. Two pieces of physics:

*Snell's law* gives the refracted direction: `n₁ sin θ₁ = n₂ sin θ₂`. With
`η = n₁/n₂`, GLSL's built-in `refract(I, N, eta)` does this and conveniently
returns `vec3(0)` on **total internal reflection** (when `sin θ₂ > 1`, i.e. the
ray is leaving a dense medium too steeply to escape). TIR is what makes the
underside of a glass sphere go mirror-bright — a real effect we get for free.

*Fresnel equations* give the reflect/refract ratio, which varies with angle:
near-normal incidence glass reflects ~4%, at grazing incidence ~100% (why a
window looks like a mirror edge-on). The usual shortcut is **Schlick's
approximation**:

```
R₀ = ((n₁ - n₂) / (n₁ + n₂))²          // for air→glass at IOR 1.5: R₀ ≈ 0.04
F(θ) = R₀ + (1 - R₀)(1 - cos θ)⁵
```

**We use the exact equations instead.** Schlick is accurate to well under 1% at
IOR 1.5, but its grazing term drives F toward 1 regardless of R₀ — so an
index-matched interface (IOR 1.0, where the true reflectance is *identically
zero* at every angle) still reflects at glancing angles. That breaks the
"set IOR to 1.0 and the glass must vanish" invariant, which is the single most
useful correctness test we have. The exact unpolarised form costs one extra
divide:

```
sin²θt = η²(1 - cos²θi),   η = n₁/n₂
cos θt = √(1 - sin²θt)                  // sin²θt ≥ 1 ⟹ total internal reflection
rs = (η cos θi - cos θt) / (η cos θi + cos θt)
rp = (η cos θt - cos θi) / (η cos θt + cos θi)
F  = (rs² + rp²) / 2
```

At η = 1 this gives rs = rp = 0 exactly, and the invariant holds. Note it also
removes the "which side is denser" bookkeeping that Schlick needs, since η
already encodes the direction of travel.

Rather than tracing both branches (which would double the path count every
glass hit), we **Russian-roulette the choice**: pick reflection with
probability `F`, refraction with probability `1-F`. Because we choose with
probability equal to the weight, the two cancel and `throughput` is unchanged.
Unbiased, one ray, correct on average.

Two implementation traps: when exiting the glass, `η` inverts and the normal
must be flipped; and the Fresnel cosine must be measured on the **denser side**
of the interface (use the incident cosine when entering, the transmitted cosine
when exiting) or the TIR region will be wrong.

### 1.5 Russian roulette (path termination)

Rather than always tracing MAX_BOUNCES, after ~3 bounces terminate paths with
probability `1-q` where `q = max(throughput.r, throughput.g, throughput.b)`,
and divide surviving paths by `q`. Dark paths that contribute little die early;
the estimator stays unbiased because survivors are boosted to compensate. This
buys back frame time on a scene with glass, where paths otherwise bounce a lot.

### 1.6 Next-event estimation (why the naive version stays noisy)

With pure BRDF sampling, a diffuse bounce only contributes if it *randomly*
happens to hit the light. For a small area light that's a low-probability event,
so most paths return black and a few return very bright — high variance, visible
as white "fireflies" that take thousands of frames to average out.

**Next-event estimation** fixes this: at every diffuse bounce, additionally
sample a point directly on the light, trace a shadow ray, and add the direct
contribution explicitly:

```
Ld = albedo/π · Le · (n·ωl) · (nl·-ωl) · V(x,y) · A / d²
```

where `A` is the light's area, `d` the distance, `V` the shadow-ray visibility,
and `nl` the light's normal. Then when continuing the path, *skip* emission on
the next hit if it lands on the light (otherwise it's counted twice).

This is the difference between "clean in a couple of seconds" and "clean in a
minute", and it is **implemented and on by default**. Measured on the final
scene, NEE reaches its converged noise floor by ~50 samples where brute-force
BRDF sampling has not reached it by 800 — roughly a 16× speedup — while
converging to the same image (agreement within 0.7% mean / 1.2% max over a
24-cell grid at 6000 samples).

The residual disagreement is expected and is *not* a bug in NEE: the unclamped
brute-force estimator is heavy-tailed, so its finite-sample mean sits slightly
low until the rare very bright paths have been sampled. Every cell differs in
the same direction, which is the signature of that effect rather than of a
double-counting error.

### 1.7 Output: HDR → display

Path tracing produces unbounded HDR radiance. Accumulation buffers must be
float (`RGBA32F`, or `RGBA16F` as fallback). Only at display time do we
tone-map (ACES filmic) and apply the sRGB transfer (~gamma 2.2). Doing either
of these *before* accumulation would bias the average — the mean of gamma-
encoded values is not the gamma encoding of the mean. This is a common bug and
it looks like "the image is too dark/washed and converges to the wrong thing."

---

## 2. Architecture

### 2.1 How browser path tracers are structured

The pattern, common to Evan Wallace's classic WebGL path tracer, the Shadertoy
convention, and `three-gpu-pathtracer`, is:

- One **full-screen quad** (or a single oversized triangle) drawn with an
  orthographic camera. The fragment shader runs once per pixel; that fragment
  shader *is* the renderer.
- Two float render targets in a **ping-pong** pair. Each frame the trace pass
  reads the previous accumulation and writes the updated one; then the buffers
  swap. A texture cannot be read and written in the same draw call, hence two.
- A separate lightweight **display pass** that reads the current accumulation
  buffer, tone-maps, and writes to the canvas.
- Randomness from a per-pixel hash seeded on `gl_FragCoord` and a frame
  counter, so every frame is a different, decorrelated sample.
- Any camera or scene change **resets the sample counter to 0**, discarding
  accumulated history that no longer matches the current view.

### 2.2 Passes per frame

```
   ┌─────────────────────────────────────────────────┐
   │  Pass 1 — TRACE  (fragment shader = renderer)   │
   │  reads:  accumRead texture, camera uniforms,    │
   │          scene uniforms, uFrame                 │
   │  does:   generate 1 jittered camera ray/pixel,  │
   │          trace ≤ MAX_BOUNCES, return radiance   │
   │  blends: mix(prev, sample, 1/(uFrame+1))        │
   │  writes: accumWrite  (RGBA32F)                  │
   └─────────────────────────────────────────────────┘
                     ↓  swap read/write
   ┌─────────────────────────────────────────────────┐
   │  Pass 2 — DISPLAY                               │
   │  reads:  accumRead                              │
   │  does:   ACES tone-map + sRGB encode            │
   │  writes: canvas                                 │
   └─────────────────────────────────────────────────┘
```

### 2.3 Progressive accumulation math

Running average, so no divide-by-N at display and no precision drift:

```glsl
vec3 prev = texture(uAccum, vUv).rgb;
vec3 curr = tracePath(ray);
outColor  = vec4(mix(prev, curr, 1.0 / (uFrame + 1.0)), 1.0);
```

At `uFrame = 0` the weight is 1.0 — the buffer is fully replaced, which
doubles as the reset mechanism (no explicit clear needed). At frame 100 the new
sample contributes 1%. This is a *true* mean of all samples so far, not an
exponential moving average; the latter would plateau at a noise floor instead
of converging.

Optionally clamp each sample's radiance before blending to suppress fireflies.
This is standard practice but it is **a biased operation, and the bias is not
small**. Measured here: a clamp at 15 darkened the region around the glass
sphere by 5.3%, and it also clipped the light source itself (whose emission is
18). With NEE on, fireflies are rare enough that the clamp only needs to catch
genuine outliers, so the default sits at 60 — above the light's own emission.
Verifying anything about energy or material correctness requires turning the
clamp off first, or it will confound the measurement.

### 2.4 Scene representation

Small and fixed, so uniforms beat textures:

Material fields are inlined into each primitive rather than nested in a
`Material` struct — three.js resolves uniform struct arrays by name, and one
level of nesting is markedly less fragile than two.

```glsl
struct Sphere { vec3 center; float radius;
                vec3 albedo; vec3 emission; float ior; int type; };
struct Plane  { vec3 normal; float dist;      // dot(normal, x) + dist = 0
                vec3 bmin; vec3 bmax;         // clipped to this AABB
                vec3 albedo; vec3 emission; float ior; int type; };
// type: 0 = LAMBERTIAN, 1 = MIRROR, 2 = DIELECTRIC
```

**Planes carry extents.** An infinite-plane Cornell box cannot be orbited: step
outside it and every ray hits the unlit back of a wall, so the screen goes
black. Clipping each plane to an axis-aligned box makes the walls finite, which
costs one `any(lessThan(...))` test and turns the scene into a real room with
one open face. A small epsilon on the bounds keeps adjacent walls meeting
without a hairline crack at the seams.

The camera is additionally confined to the room's interior every frame. This is
more robust than azimuth/polar limits on OrbitControls, which interact awkwardly
with damping: clamping the position leaves the orbit fully free and simply
slides the camera along a wall when it reaches one.

The light is an emissive sphere set into the ceiling. Sampling it for NEE uses
**cone sampling** rather than area sampling — every sampled direction then
points at the visible cap and none are wasted on the far side. For a cone of
half-angle θmax the solid-angle pdf is uniform at `1 / (2π(1 - cos θmax))`.

### 2.5 File structure

```
Luminae/
  index.html            canvas + minimal UI
  src/main.js           Three.js setup, render loop, ping-pong, uniforms
  src/scene.js          scene definition → uniform arrays
  src/controls.js       OrbitControls + accumulation-reset detection + UI
  src/shaders/
    fullscreen.vert     passthrough
    pathtrace.frag      THE RENDERER
    display.frag        tone-map + gamma
```

Shaders as separate files loaded at startup (via `fetch` or a bundler's
`?raw` import) so GLSL keeps syntax highlighting and stays editable.

### 2.6 Key WebGL2 constraints

- `EXT_color_buffer_float` is **required** to render into `RGBA32F`. Feature-
  detect it; fall back to `HalfFloatType` (`EXT_color_buffer_half_float`,
  effectively universal) and warn. Half-float is fine visually but can band in
  very bright regions after thousands of samples.
- Float render targets must use `NearestFilter` for both min and mag, and no
  mipmaps. Linear filtering of float textures is a separate extension.
- No depth buffer needed on the accumulation targets — disable it.
- Resizing the canvas invalidates both buffers → recreate and reset `uFrame`.
- Loop bounds must be compile-time constants in GLSL ES 3.00 for reliable
  unrolling. Use `const int MAX_BOUNCES` with a `#define`, or `break` early on
  a uniform bounce count.

---

## 3. Milestones

Each milestone is independently shippable and visually verifiable. Cut from
the bottom if time runs short.

### M1 — Camera rays + intersection + Lambertian shading
**Build:** full-screen quad; per-pixel ray from camera through NDC; ray-sphere
(quadratic) and ray-plane intersection; nearest-hit selection; shade with
`albedo * max(dot(n, lightDir), 0)` against a single hard-coded directional
light. Single pass, straight to canvas. No accumulation, no bounces.

**Physics:** just the geometry and Lambert's cosine law. Sphere:
`t = (-b ± √(b²-4ac))/2a` on `|o + td - c|² = r²`. Plane: `t = -(n·o + d)/(n·d)`.

**Done when:** three spheres on a floor, correctly sized and positioned, with
visible directional shading and correct silhouettes. Orbiting (M5's controls
can land here early) shows no distortion or parallax error. Hard shadows are
absent — that's expected. This is the "recognizable 3D render" gate.

### M2 — Monte Carlo path tracing with bounces
**Build:** replace the direct-lighting shade with the throughput loop from
§1.3. Add a PCG hash RNG seeded per pixel + frame, cosine-weighted hemisphere
sampling, an ONB builder, an emissive material and a light in the scene. Loop
2–8 bounces. Still one sample per pixel, still no accumulation.

**Physics:** §1.2, §1.3, Lambertian sampling from §1.4.

**Done when:** the image is *extremely* noisy but the structure is right —
recognizable soft shadows under the spheres, color bleeding from colored walls
onto the floor, darkening in the corners (ambient occlusion), all emergent. If
you squint or screenshot-average a few frames, it looks like a Cornell box.
Sanity checks: a scene of pure-white surfaces under a white light should not
gain energy (nothing blows out); bumping MAX_BOUNCES from 2 to 8 should make
the image brighter and the corners softer, not change its character.

### M3 — Mirror and dielectric materials
**Build:** branch on `mat.type` in the scatter function. Mirror: `reflect()`,
`throughput *= specular`. Dielectric: track inside/outside, flip normal and
invert η on exit, Schlick Fresnel, probabilistic reflect/refract choice, handle
`refract()` returning zero as TIR. Add Russian roulette after bounce 3.

**Physics:** §1.4 mirror and dielectric, §1.5.

**Done when:** the mirror sphere reflects the room and the other spheres with
correct handedness (text/pattern on a wall reads mirrored). The glass sphere
shows an **inverted image** of the scene through it (a real lens behaves this
way — if it isn't inverted, the refraction is wrong), a bright caustic-ish
pool of light beneath it, a bright rim from TIR, and a faint Fresnel bright
edge at grazing angles. Setting IOR to 1.0 should make the glass sphere vanish
completely — that's the single best correctness test for the dielectric path.

### M4 — Progressive accumulation
**Build:** two `RGBA32F` render targets, ping-pong swap, `uFrame` counter,
running-average blend, display pass with ACES + sRGB. Sub-pixel jitter on the
camera ray (this is what gives free antialiasing). Reset `uFrame` on camera
move, scene edit, or resize.

**Architecture:** §2.2, §2.3, §2.6.

**Done when:** the image visibly resolves — heavy noise at frame 1, clearly
readable by ~frame 30, essentially clean by ~frame 300–500 (a couple of seconds
at 60fps). Edges are antialiased. Moving the camera instantly resets to noise
and re-converges. A frame counter / "samples: N" readout in the corner makes
this legible and is worth the five lines.

### M5 — Orbit controls + interactivity
**Build:** `OrbitControls` with damping; detect any camera matrix change and
reset accumulation. UI: cycle each sphere's material, move the light, adjust
bounce count, adjust light intensity. Every one of these resets `uFrame`.

**Done when:** dragging orbits smoothly at interactive frame rate (noisy while
moving, converging when still); every control change takes effect immediately
and restarts convergence rather than blending old and new scenes together
(ghosting = a missed reset).

### M6 — Next-event estimation *(built, on by default)*
**Build:** explicit light sampling at each diffuse bounce with a shadow ray;
suppress double-counted emission on the following hit. Cone sampling of the
spherical light. Exposed as a UI toggle so the two estimators can be compared
directly.

**Physics:** §1.6.

**Done when:** at equal sample count the NEE image is dramatically cleaner —
especially in shadowed regions — and converges to the *same* image as the naive
version. If the two converge to different brightness, emission is being
double-counted or the solid-angle conversion is wrong.

**Result:** converges ~16× faster; agrees with brute force to 0.7% mean /
1.2% max. See §1.6.

The double-counting guard is a `collectEmission` flag. It starts true (so the
camera ray sees the light directly), goes false after a diffuse bounce that
already did NEE, and goes true again after a specular bounce — specular hits
get no NEE contribution, so they *must* still collect emission. That last case
is what keeps the light visible in the mirror sphere.

---

## 4. Risks

| Risk | Mitigation |
|---|---|
| No `EXT_color_buffer_float` | Detect, fall back to `HalfFloatType` |
| Shadow acne / self-intersection | Offset ray origin by `1e-3 * normal`, and use a `tMin` of ~1e-3 |
| Fireflies from small light | Luminance clamp; NEE (M6); make the light larger |
| Fragment shader too slow at full res | Render accumulation at 0.5–0.75× and upscale in the display pass |
| GPU watchdog kills the context | **Hit during build.** At devicePixelRatio 2 the trace buffer was 3420×1970 (6.7 M pixels); frames took long enough that the renderer hung. Pixel ratio is pinned to 1 (the sub-pixel jitter already antialiases, so a high DPR buys almost nothing) and a hard `MAX_TRACE_PIXELS` cap rescales the buffer |
| Spurious resize events discard samples | Only reallocate when the computed buffer size actually changes |
| Ghosting after interaction | Single choke point: one `resetAccumulation()` called by every mutator |
| Loop compile time / unrolling | Keep MAX_BOUNCES a `#define`; recompile on change rather than branching per-pixel |


---

## 5. Verification method

Screenshots are a poor instrument for a stochastic renderer: JPEG exaggerates
grain, and a 1% energy error is invisible to the eye but will show up as a wrong
material. Everything above was checked numerically instead, via two dev-only
hooks (`import.meta.env.DEV` guarded) on `window.__luminae`:

- `step(n)` drives `n` accumulation passes directly, bypassing
  `requestAnimationFrame`. Chrome throttles rAF to zero in a background tab, so
  an automated harness cannot otherwise observe convergence at all.
- `regionMean(x0, y0, x1, y1)` reads the float accumulation buffer back and
  averages a normalised sub-rectangle. Monte Carlo noise is zero-mean, so region
  means converge long before individual pixels look clean — which makes this
  sensitive enough to catch a few-percent energy error.

The pattern that made the dielectric bug tractable was **differential testing**:
render config A and config B that should be identical, and difference them over
a coarse grid of cells. The grid immediately localised the discrepancy to the
cells containing the glass sphere, which ruled out a global energy or
tone-mapping problem and pointed straight at the material.

Worth knowing: an unexplained discrepancy is not automatically a bug in the
thing you are testing. The IOR-1.0 test failed three times for three different
reasons — path truncation against the bounce cap, then Schlick's grazing term,
then the firefly clamp — and only the middle one was a defect worth changing the
math for. Always re-run the invariant with the biased features (clamp, bounce
cap, Russian roulette) disabled before concluding anything.
