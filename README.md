# Luminae

![Luminae: the same frame at 4 samples and fully converged](docs/noise-vs-converged.jpg)

<p align="center"><em>The same frame, split down the middle: 4 samples on the left, converged on the right.</em></p>

A real-time progressive **path tracer** that runs entirely inside a single WebGL2
fragment shader. Three.js supplies only the scaffolding — canvas, camera, orbit
controls, render loop, ping-pong framebuffers. Every intersection test and every
lighting calculation is raw GLSL.

Soft shadows, colour bleeding, ambient occlusion, caustics and Fresnel edges are
never special-cased. They fall out of evaluating the rendering equation correctly.

```bash
npm install
npm run dev
```

Drag to orbit, scroll to zoom. The image resolves from noise to a clean render in
about a second; any camera or scene change restarts accumulation from zero.

Click the floor to drop a sphere, hit a preset, then **copy link** — the whole
scene lives in the URL, so whatever you land on is shareable as-is.

---

## What it computes

For a surface point `x` seen from direction `ωo`:

```
Lo(x, ωo) = Le(x, ωo) + ∫_Ω fr(x, ωi, ωo) · Li(x, ωi) · (n · ωi) dωi
```

The integral contains itself and has no closed form, so it is estimated by Monte
Carlo — one path per pixel per frame, averaged across frames. Noise falls as
`1/√N`, which is exactly what you see on screen: four times the samples, half the
grain.

GLSL has no recursion, so the recursive integral is unrolled into an iterative
loop carrying a `radiance` accumulator and a `throughput` product:

```glsl
for (bounce = 0; bounce < MAX_BOUNCES; ++bounce) {
    hit = intersect(ray);
    if (!hit) { radiance += throughput * sky; break; }
    radiance   += throughput * hit.emission;
    throughput *= sampleBSDF(hit, ray.dir);   // fr·cos/pdf
    ray = Ray(hit.point + newDir * EPS, newDir);
}
```

### Materials

| Material | Physics |
|---|---|
| **Lambertian** | `fr = albedo/π`, cosine-weighted hemisphere sampling. Everything cancels: `throughput *= albedo`. Lowest variance and fastest — the single most important optimisation in the shader. |
| **Mirror** | Dirac-delta BRDF. One direction, no sampling: `reflect()` and `throughput *= specular`. |
| **Dielectric** | Snell refraction, total internal reflection, and the **exact unpolarised Fresnel equations** — not Schlick. Reflect/refract chosen by Russian roulette with probability `F`, so the weights cancel and throughput is untouched. |

Exact Fresnel is deliberate. Schlick is accurate to well under 1% at IOR 1.5, but
its grazing term pushes `F → 1` regardless of `R₀`, so an index-matched interface
(IOR 1.0, where true reflectance is identically zero at every angle) still
reflects at glancing angles. That breaks the *"set IOR to 1.0 and the glass must
vanish"* invariant — the single most useful correctness test in the project. The
exact form costs one extra divide and gives `rs = rp = 0` at `η = 1`.

### Next-event estimation

With pure BRDF sampling a diffuse bounce only contributes if it randomly happens
to hit the light — rare for a small light, so most paths return black and a few
return very bright. That is high variance, visible as fireflies.

NEE samples a point on the light directly at every diffuse bounce, traces a
shadow ray, and adds the direct contribution explicitly, suppressing the
double-counted emission on the following hit. The spherical light is **cone
sampled** rather than area sampled, so no direction is wasted on its far side.

Measured on the final scene: NEE reaches its converged noise floor by ~50 samples
where brute-force BRDF sampling has not reached it by 800 — roughly **16× faster**
— while converging to the same image (0.7% mean / 1.2% max agreement over a 24-cell
grid at 6000 samples). Both estimators are exposed in the UI so they can be
compared directly.

### Accumulation and output

Two float render targets ping-pong each frame. The trace pass reads the previous
buffer and writes a running mean:

```glsl
outColor = vec4(mix(prev, curr, 1.0 / (uFrame + 1.0)), 1.0);
```

A true mean, not an exponential moving average — the latter would plateau at a
noise floor instead of converging. At `uFrame = 0` the weight is 1.0, so reset
needs no explicit clear. Sub-pixel jitter on the camera ray gives free antialiasing.

Tone mapping (ACES) and the sRGB transfer happen **only in the display pass**.
Doing either before accumulation would bias the average: the mean of gamma-encoded
values is not the gamma encoding of the mean.

---

## Pipeline

```
Pass 1 — TRACE                          Pass 2 — DISPLAY
reads   accumRead, camera + scene       reads   accumRead
does    1 jittered ray/pixel,           does    ACES tone-map + sRGB
        ≤ MAX_BOUNCES, Russian          writes  canvas
        roulette after bounce 3
blends  mix(prev, curr, 1/(N+1))
writes  accumWrite (RGBA32F)
           ↓ swap
```

Scene primitives are spheres and planes only — no meshes, no BVH — passed as
uniforms with material fields inlined rather than nested (three.js resolves one
level of uniform struct nesting far more reliably than two).

The sphere array is a fixed `MAX_SPHERES = 12` with a `uNumSpheres` uniform the
loop breaks on, rather than a compile-time count. It is always uploaded at full
length: three.js sizes a uniform struct array from the JS array it is handed, so
a short array leaves whatever was in the trailing slots last upload. At this
scale a uniform array still beats a texture-backed scene buffer — no fetch
latency, no packing. `LIGHT_INDEX` is positional and NEE samples the light by
index, so user-placed spheres append *after* it and that slot never moves.

**Planes carry extents.** An infinite-plane Cornell box cannot be orbited: step
outside it and every ray hits the unlit back of a wall, so the screen goes black.
Each plane is clipped to an AABB, which costs one `any(lessThan(...))` and turns
the scene into a real room with one open face. The camera is additionally confined
to the room's interior each frame — more robust than azimuth/polar limits, which
interact badly with damping.

---

## Controls

Orbit and zoom with the mouse. The `controls` panel exposes:

- **presets** — classic, all glass, disco, moody
- **materials** — cycle each of the three showcase spheres through diffuse, mirror, glass
- **place** — pick a material, then click the floor to spawn a sphere (cap 8); clear placed
- **light** — position (x, y, z), size, power, and an orbit toggle
- **render** — bounce count (1–16), direct-light (NEE) toggle, firefly clamp, exposure
- **camera** — aperture and focus distance (depth of field)
- **resolution** — 0.5× / 0.75× / 1.0× trace scale
- **share** — comparison wipe, copy link, download PNG

Every control routes through a single `resetAccumulation()` choke point. Ghosting
after an interaction means a missed reset.

### Shareable permalinks

The full scene — materials, light, camera, render settings, placed spheres — is
serialised into `?s=` as a flat run of numbers. It is written with
`history.replaceState` and debounced, because a slider drag fires on every frame
and `pushState` would bury the visitor's real previous page under hundreds of
entries. Round-tripping is a fixed point: re-encoding a restored scene reproduces
the URL it came from, byte for byte.

Restore happens *before* the control panel is built. The panel reads its initial
widget values from live state, so applying the permalink afterwards would leave
every slider showing the default while the render showed the shared scene.

### Noise vs. converged wipe

A draggable split showing a 4-sample render against the converged one.

The early image has to be *captured*, not reconstructed — the accumulation buffer
holds a running mean, so once it converges the 4-sample image is genuinely gone.
It is grabbed at exactly `SNAPSHOT_SAMPLES` and re-grabbed on every accumulation
reset, which is what keeps both halves on the same camera angle; a snapshot that
outlived a camera move would silently compare two different views.

### Animated light

The orbit toggle sweeps the light in a circle in xz, leaving y, size and power
wherever you set them.

While it moves, the accumulation *cannot* be a true mean — the scene being
averaged is still changing, so old samples are simply wrong. `uMinBlend` puts a
floor under the blend weight, turning the buffer into an exponential moving
average over roughly the last 10 frames: noise that trails the light rather than
a smear of every position it has ever occupied. This is deliberately the biased
estimator, and it is the right trade only while moving, so the floor drops back
to 0 the moment the orbit stops. The HUD shows `(ema 10)` while it is engaged.

Note this is a floor on the *weight*, not a cap on `uFrame`. `uFrame` also seeds
the RNG, so pinning it would redraw the identical sample every frame and the
grain would freeze in place instead of averaging away.

---

## Layout

```
index.html            canvas, panel, wipe overlay, toast
public/favicon.svg    served verbatim at /favicon.svg
src/main.js           renderer setup, ping-pong loop, uniforms, picking, orbit
src/scene.js          Cornell box definition → uniform arrays, sphere slots
src/controls.js       UI wiring + widget sync
src/state.js          scene state ⇄ URL permalink
src/presets.js        curated one-click looks
src/compare.js        before/after wipe
src/shaders/
  fullscreen.vert     passthrough
  pathtrace.frag      the renderer
  display.frag        tone map + sRGB
```

- **Physics and architecture:** [`plan.md`](plan.md)
- **Build order, function signatures, per-stage checks:** [`build_execution.md`](build_execution.md)

---

## Verification

Screenshots are a poor instrument for a stochastic renderer: JPEG exaggerates
grain, and a 1% energy error is invisible to the eye but shows up as a wrong
material. Everything was checked numerically instead, via dev-only hooks
(`import.meta.env.DEV` guarded) on `window.__luminae`:

- `step(n)` — drives `n` accumulation passes directly, bypassing
  `requestAnimationFrame`, which Chrome throttles to zero in a background tab.
- `regionMean(x0, y0, x1, y1)` — reads back the float buffer and averages a
  normalised sub-rectangle. Monte Carlo noise is zero-mean, so region means
  converge long before individual pixels look clean — sensitive enough to catch a
  few-percent energy error.
- `reset()`, `setOrbit()`, `placeAt()`, `encodeState()` and the live scene object.

`step()` takes an explicit `dt` (default 1/60) so the animated light can be
driven headlessly too — rAF's real delta is unavailable there, and 0 would leave
the orbit frozen while every other test still passed.

The technique that made the dielectric bug tractable was **differential testing**:
render configs A and B that should be identical and difference them over a coarse
grid. The grid localised the discrepancy to the cells containing the glass sphere,
ruling out a global energy or tone-mapping problem.

Worth knowing: an unexplained discrepancy is not automatically a bug in the thing
you are testing. The IOR-1.0 test failed three times for three different reasons —
path truncation against the bounce cap, then Schlick's grazing term, then the
firefly clamp — and only the middle one was a real defect. Always re-run an
invariant with the biased features (clamp, bounce cap, Russian roulette) disabled
before concluding anything.

---

## Notes and gotchas

- `EXT_color_buffer_float` is required for `RGBA32F`; the renderer feature-detects
  and falls back to half-float, which is visually fine but can band in very bright
  regions after thousands of samples.
- Float render targets need `NearestFilter` and no mipmaps.
- The firefly clamp is **biased, and the bias is not small** — a clamp at 15
  darkened the region around the glass sphere by 5.3% and clipped the light itself
  (emission 18). With NEE on, the default sits at 60, above the light's emission.
- Device pixel ratio is pinned to 1 with a hard `MAX_TRACE_PIXELS` cap. At DPR 2
  the trace buffer hit 6.7 M pixels and the GPU watchdog killed the context; the
  sub-pixel jitter already antialiases, so a high DPR buys almost nothing.
- Resize only reallocates when the computed buffer size actually changes, so
  spurious resize events don't discard accumulated samples.

## Stack

Three.js `^0.180` · Vite `^6` · WebGL2 / GLSL ES 3.00

## License

MIT — see [LICENSE](LICENSE).
