// Luminae — the renderer.
//
// One sample per pixel per frame, blended into a running average held in a
// float ping-pong buffer. See plan.md §1 for the physics this implements.

precision highp float;
precision highp int;

in vec2 vUv;
out vec4 fragColor;

// ---------------------------------------------------------------- constants

#define LAMBERTIAN 0
#define MIRROR     1
#define DIELECTRIC 2

#define T_MIN 1e-3
#define T_MAX 1e30
#define PI    3.14159265359

#define MAX_BOUNCE_LIMIT 16
#define RR_START_BOUNCE  3

// Shader-side capacity, not the live count. uNumSpheres says how many slots are
// actually populated; the loops break there. Keep in sync with MAX_SPHERES in
// scene.js. At this size a uniform struct array is still far cheaper than a
// texture-backed scene buffer -- no fetch latency, no packing/unpacking.
const int MAX_SPHERES = 12;
const int NUM_PLANES  = 5;

// ---------------------------------------------------------------- types

struct Ray { vec3 origin; vec3 dir; };

struct Sphere {
    vec3  center;
    float radius;
    vec3  albedo;
    vec3  emission;
    float ior;
    int   type;
};

// A plane clipped to an axis-aligned box, i.e. a finite wall. Infinite planes
// make the room impossible to orbit around -- step outside and there is nothing
// to see -- so every wall carries the extent it actually occupies.
struct Plane {
    vec3  normal;
    float dist;      // plane is  dot(normal, x) + dist = 0
    vec3  bmin;
    vec3  bmax;
    vec3  albedo;
    vec3  emission;
    float ior;
    int   type;
};

struct Hit {
    float t;
    vec3  pos;
    vec3  normal;    // always faces against the incoming ray
    bool  frontFace; // true if the ray hit the outside of the surface
    vec3  albedo;
    vec3  emission;
    float ior;
    int   type;
};

// ---------------------------------------------------------------- uniforms

uniform vec2  uResolution;
uniform mat4  uCamToWorld;
uniform mat4  uProjInv;
uniform vec3  uCamPos;

uniform int   uFrame;
uniform int   uMaxBounces;
uniform float uClamp;
uniform vec3  uSkyColor;

uniform int   uLightIndex;   // index of the emissive sphere in uSpheres
uniform bool  uUseNEE;

// Floor on the accumulation blend weight. 0.0 gives the true running mean.
// Anything above turns the buffer into an exponential moving average, which is
// what the animated-light mode wants: it must keep re-converging on a scene
// that is still changing, and a true mean cannot do that. See main().
uniform float uMinBlend;

uniform float uLensRadius;   // 0.0 disables depth of field
uniform float uFocusDist;

uniform sampler2D uAccum;

uniform int    uNumSpheres;  // live slots in uSpheres; the rest are inert
uniform Sphere uSpheres[MAX_SPHERES];
uniform Plane  uPlanes[NUM_PLANES];

// ---------------------------------------------------------------- rng
//
// PCG hash. Deliberately not the fract(sin(dot(...))) trick, which produces
// structured artifacts that survive averaging as diagonal banding.

uint pcgHash(uint v) {
    uint state = v * 747796405u + 2891336453u;
    uint word  = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
    return (word >> 22u) ^ word;
}

float rand(inout uint state) {
    state = pcgHash(state);
    return float(state) * (1.0 / 4294967296.0);
}

vec2 rand2(inout uint state) {
    return vec2(rand(state), rand(state));
}

// ---------------------------------------------------------------- sampling

// Duff et al., branchless orthonormal basis from a unit vector.
void buildONB(vec3 n, out vec3 t, out vec3 b) {
    float s  = n.z >= 0.0 ? 1.0 : -1.0;
    float a  = -1.0 / (s + n.z);
    float ab = n.x * n.y * a;
    t = vec3(1.0 + s * n.x * n.x * a, s * ab, -s * n.x);
    b = vec3(ab, s + n.y * n.y * a, -n.y);
}

// pdf = cos(theta) / PI  — chosen so the Lambertian weight collapses to albedo.
vec3 cosineSampleHemisphere(vec3 n, inout uint seed) {
    float u1  = rand(seed);
    float u2  = rand(seed);
    float r   = sqrt(u1);
    float phi = 2.0 * PI * u2;

    vec3 local = vec3(r * cos(phi), r * sin(phi), sqrt(max(0.0, 1.0 - u1)));

    vec3 t, b;
    buildONB(n, t, b);
    return normalize(t * local.x + b * local.y + n * local.z);
}

vec2 sampleUnitDisk(inout uint seed) {
    float r   = sqrt(rand(seed));
    float phi = 2.0 * PI * rand(seed);
    return r * vec2(cos(phi), sin(phi));
}

// ---------------------------------------------------------------- geometry

bool hitSphere(Ray r, Sphere s, float tMin, float tMax, out Hit h) {
    // r.dir is normalized, so the quadratic's a-term is 1 and drops out.
    vec3  oc    = r.origin - s.center;
    float bHalf = dot(oc, r.dir);
    float c     = dot(oc, oc) - s.radius * s.radius;
    float disc  = bHalf * bHalf - c;

    if (disc < 0.0) return false;

    float sq = sqrt(disc);
    float t  = -bHalf - sq;
    if (t < tMin || t > tMax) {
        t = -bHalf + sq;
        if (t < tMin || t > tMax) return false;
    }

    h.t   = t;
    h.pos = r.origin + t * r.dir;

    vec3 outward = (h.pos - s.center) / s.radius;
    h.frontFace  = dot(r.dir, outward) < 0.0;
    h.normal     = h.frontFace ? outward : -outward;

    h.albedo   = s.albedo;
    h.emission = s.emission;
    h.ior      = s.ior;
    h.type     = s.type;
    return true;
}

bool hitPlane(Ray r, Plane p, float tMin, float tMax, out Hit h) {
    float denom = dot(p.normal, r.dir);
    if (abs(denom) < 1e-6) return false;

    float t = -(dot(p.normal, r.origin) + p.dist) / denom;
    if (t < tMin || t > tMax) return false;

    vec3 pos = r.origin + t * r.dir;

    // Clip to the wall's extent. The epsilon keeps adjacent walls meeting
    // cleanly instead of leaving a hairline crack at the seams.
    const vec3 eps = vec3(1e-4);
    if (any(lessThan(pos, p.bmin - eps)) || any(greaterThan(pos, p.bmax + eps))) return false;

    h.t         = t;
    h.pos       = pos;
    h.frontFace = denom < 0.0;
    h.normal    = h.frontFace ? p.normal : -p.normal;

    h.albedo   = p.albedo;
    h.emission = p.emission;
    h.ior      = p.ior;
    h.type     = p.type;
    return true;
}

bool intersectScene(Ray r, out Hit best) {
    bool  found = false;
    float tMax  = T_MAX;
    Hit   tmp;

    for (int i = 0; i < MAX_SPHERES; ++i) {
        if (i >= uNumSpheres) break;
        if (hitSphere(r, uSpheres[i], T_MIN, tMax, tmp)) {
            found = true;
            tMax  = tmp.t;
            best  = tmp;
        }
    }
    for (int i = 0; i < NUM_PLANES; ++i) {
        if (hitPlane(r, uPlanes[i], T_MIN, tMax, tmp)) {
            found = true;
            tMax  = tmp.t;
            best  = tmp;
        }
    }
    return found;
}

// ---------------------------------------------------------------- bsdf

// Unpolarised Fresnel reflectance for a dielectric interface, evaluated exactly
// rather than via Schlick's approximation.
//
// Schlick is the usual choice and is accurate to well under 1% at ior 1.5, but
// its grazing term drives F toward 1 regardless of R0. That makes an
// index-matched interface (ior 1.0, where the true reflectance is identically
// zero) spuriously reflective at glancing angles, which breaks the standard
// "set ior to 1.0 and the glass must vanish" invariant. The exact form costs one
// extra divide and satisfies it.
//
// eta = n_incident / n_transmitted, cosI measured against the ray-facing normal.
float fresnelDielectric(float cosI, float eta) {
    float sinT2 = eta * eta * (1.0 - cosI * cosI);
    if (sinT2 >= 1.0) return 1.0;                 // total internal reflection

    float cosT = sqrt(max(0.0, 1.0 - sinT2));
    float rs = (eta * cosI - cosT) / (eta * cosI + cosT);
    float rp = (eta * cosT - cosI) / (eta * cosT + cosI);
    return 0.5 * (rs * rs + rp * rp);
}

// Picks an outgoing direction and folds the BRDF/pdf weight into throughput.
// Returns false when the path should be terminated.
bool scatter(Ray rIn, Hit h, inout uint seed, out vec3 newDir, inout vec3 throughput) {
    if (h.type == LAMBERTIAN) {
        // fr = albedo/PI, pdf = cos/PI, weight = fr*cos/pdf = albedo.
        // The cosine term and the 1/PI cancel exactly. Nothing else belongs here.
        newDir = cosineSampleHemisphere(h.normal, seed);
        throughput *= h.albedo;
        return true;
    }

    if (h.type == MIRROR) {
        // Delta BRDF: one direction, and the delta cancels the cosine and pdf.
        newDir = reflect(rIn.dir, h.normal);
        throughput *= h.albedo;
        return dot(newDir, h.normal) > 0.0;
    }

    // DIELECTRIC. h.normal already faces the ray, so eta only depends on side.
    float eta  = h.frontFace ? (1.0 / h.ior) : h.ior;
    float cosI = min(dot(-rIn.dir, h.normal), 1.0);

    float F = fresnelDielectric(cosI, eta);
    vec3  refracted = vec3(0.0);

    if (F < 1.0) {
        refracted = refract(rIn.dir, h.normal, eta);
        if (dot(refracted, refracted) < 1e-8) F = 1.0;   // guard against fp edge cases
    }

    // Russian-roulette the reflect/refract choice. Because we pick with
    // probability equal to the weight, the two cancel and throughput is
    // unchanged — one ray instead of two, still unbiased.
    newDir = (rand(seed) < F) ? reflect(rIn.dir, h.normal) : refracted;
    throughput *= h.albedo;
    return true;
}

// ---------------------------------------------------------------- direct lighting
//
// Next-event estimation. Letting a diffuse bounce find the light by chance is a
// low-probability event, so most paths come back black and a few come back very
// bright -- high variance, seen as fireflies. Sampling the light explicitly at
// every diffuse bounce converges dramatically faster for the same sample count.
//
// The light is a sphere, so we sample the cone it subtends rather than its area:
// every sampled direction then points at the visible cap, and none are wasted on
// the back side. For a cone of half-angle thetaMax the solid-angle pdf is
// uniform at 1 / (2*PI*(1 - cos thetaMax)).
vec3 sampleLightDirect(Hit h, inout uint seed) {
    Sphere lt = uSpheres[uLightIndex];

    vec3  toC = lt.center - h.pos;
    float d2  = dot(toC, toC);
    float d   = sqrt(d2);
    if (d <= lt.radius) return vec3(0.0);          // shading point is inside the light

    float cosThetaMax = sqrt(max(0.0, 1.0 - (lt.radius * lt.radius) / d2));

    float u1 = rand(seed);
    float u2 = rand(seed);
    float cosTheta = 1.0 - u1 * (1.0 - cosThetaMax);
    float sinTheta = sqrt(max(0.0, 1.0 - cosTheta * cosTheta));
    float phi = 2.0 * PI * u2;

    vec3 w = toC / d;
    vec3 t, b;
    buildONB(w, t, b);
    vec3 wi = normalize(t * (cos(phi) * sinTheta) + b * (sin(phi) * sinTheta) + w * cosTheta);

    float nDotL = dot(h.normal, wi);
    if (nDotL <= 0.0) return vec3(0.0);

    // Shadow ray. Only the light emits, so "did we reach the light" is just a
    // test on the emission of whatever we hit first.
    Hit sh;
    if (!intersectScene(Ray(h.pos + h.normal * T_MIN, wi), sh)) return vec3(0.0);
    if (dot(sh.emission, sh.emission) <= 0.0) return vec3(0.0);

    float pdf = 1.0 / (2.0 * PI * (1.0 - cosThetaMax));

    // fr * Le * cos / pdf, with fr = albedo/PI for a Lambertian surface.
    return (h.albedo / PI) * lt.emission * nDotL / pdf;
}

// ---------------------------------------------------------------- integrator

vec3 tracePath(Ray ray, inout uint seed) {
    vec3 radiance   = vec3(0.0);
    vec3 throughput = vec3(1.0);

    // Whether the previous bounce was specular (or this is the camera ray).
    // With NEE on, a diffuse bounce already accounted for the light explicitly,
    // so the continuation ray must not also collect emission if it happens to
    // land on the light -- that would count it twice. Specular bounces have no
    // NEE contribution, so they must still collect it: this is what keeps the
    // light visible in the mirror.
    bool collectEmission = true;

    for (int i = 0; i < MAX_BOUNCE_LIMIT; ++i) {
        if (i >= uMaxBounces) break;

        Hit h;
        if (!intersectScene(ray, h)) {
            radiance += throughput * uSkyColor;
            break;
        }

        if (collectEmission) radiance += throughput * h.emission;

        if (uUseNEE && h.type == LAMBERTIAN) {
            radiance += throughput * sampleLightDirect(h, seed);
            collectEmission = false;
        } else {
            collectEmission = true;
        }

        vec3 newDir;
        if (!scatter(ray, h, seed, newDir, throughput)) break;

        // Offset along the outgoing direction's side of the surface, so this
        // works for transmission as well as reflection.
        vec3 offset = h.normal * (dot(newDir, h.normal) < 0.0 ? -T_MIN : T_MIN);
        ray = Ray(h.pos + offset, newDir);

        // Russian roulette: kill dim paths early, boost survivors to compensate.
        if (i >= RR_START_BOUNCE) {
            float q = clamp(max(throughput.r, max(throughput.g, throughput.b)), 0.05, 1.0);
            if (rand(seed) > q) break;
            throughput /= q;
        }
    }

    return radiance;
}

// ---------------------------------------------------------------- camera

Ray cameraRay(vec2 fragCoord, vec2 jitter, inout uint seed) {
    vec2 ndc = ((fragCoord + jitter) / uResolution) * 2.0 - 1.0;

    // Let the projection matrix carry fov and aspect for us.
    vec3 dirCam = (uProjInv * vec4(ndc, -1.0, 1.0)).xyz;
    vec3 dir    = normalize(mat3(uCamToWorld) * dirCam);

    if (uLensRadius <= 0.0) return Ray(uCamPos, dir);

    // Thin-lens depth of field: jitter the origin across the aperture and
    // re-aim at the focal point, so the focus plane stays sharp and everything
    // else picks up a circle of confusion.
    vec3  forward = normalize(mat3(uCamToWorld) * vec3(0.0, 0.0, -1.0));
    float tFocus  = uFocusDist / max(1e-4, dot(dir, forward));
    vec3  focal   = uCamPos + dir * tFocus;

    vec2 lens   = sampleUnitDisk(seed) * uLensRadius;
    vec3 origin = uCamPos + mat3(uCamToWorld) * vec3(lens, 0.0);
    return Ray(origin, normalize(focal - origin));
}

// ---------------------------------------------------------------- main

void main() {
    // Decorrelate every pixel and every frame.
    uint seed = pcgHash(
        uint(gl_FragCoord.x) +
        uint(gl_FragCoord.y) * uint(uResolution.x) +
        pcgHash(uint(uFrame) + 1u)
    );

    // The sub-pixel jitter is what gives us antialiasing for free.
    Ray  ray  = cameraRay(gl_FragCoord.xy, rand2(seed), seed);
    vec3 curr = tracePath(ray, seed);

    // Clamp fireflies. Slightly biased, but standard, and it keeps a handful of
    // freak-bright paths from taking thousands of frames to average out.
    curr = min(curr, vec3(uClamp));

    // Running average, not an exponential moving average: an EMA would plateau
    // at a noise floor instead of converging. At uFrame == 0 the weight is 1.0,
    // which doubles as the accumulation reset.
    //
    // uMinBlend puts a floor under that weight, deliberately converting this to
    // an EMA while the light is animating. It is applied here rather than by
    // pinning uFrame, because uFrame also seeds the RNG above: holding it fixed
    // would redraw the identical sample every frame and the grain would freeze
    // in place instead of averaging away.
    vec3 prev = texture(uAccum, vUv).rgb;
    float w = max(1.0 / (float(uFrame) + 1.0), uMinBlend);
    vec3 blended = mix(prev, curr, w);

    fragColor = vec4(blended, 1.0);
}
