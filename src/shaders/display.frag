// Display pass: HDR accumulation buffer -> tone mapped, sRGB-encoded pixels.
//
// Both of these steps happen HERE and nowhere else. Tone mapping or gamma
// applied before accumulation would bias the average, because the mean of
// gamma-encoded values is not the gamma encoding of the mean.

precision highp float;

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uAccum;
uniform float     uExposure;

// Narkowicz's fit to the ACES filmic curve.
vec3 acesFilmic(vec3 x) {
    const float a = 2.51;
    const float b = 0.03;
    const float c = 2.43;
    const float d = 0.59;
    const float e = 0.14;
    return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}

void main() {
    vec3 hdr = texture(uAccum, vUv).rgb * uExposure;
    vec3 mapped = acesFilmic(hdr);
    fragColor = vec4(pow(mapped, vec3(1.0 / 2.2)), 1.0);
}
