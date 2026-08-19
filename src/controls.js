import { MATERIAL_PRESETS, SHOWCASE_INDICES, LIGHT_INDEX } from './scene.js';

// Every handler in here routes through `reset`, so no interaction can leave
// stale samples blended into the new image (that shows up as ghosting).
export function initUI({ scene, uniforms, displayUniforms, reset, setRenderScale, getRenderScale }) {
  const panel = document.getElementById('panel');

  const row = (label, node) => {
    const wrap = document.createElement('div');
    wrap.className = 'row';
    const l = document.createElement('label');
    l.textContent = label;
    wrap.append(l, node);
    panel.append(wrap);
    return wrap;
  };

  const slider = (min, max, step, value, onInput) => {
    const el = document.createElement('input');
    el.type = 'range';
    el.min = min; el.max = max; el.step = step; el.value = value;
    el.addEventListener('input', () => { onInput(parseFloat(el.value)); reset(); });
    return el;
  };

  // --- material cycling -----------------------------------------------
  const heading = document.createElement('div');
  heading.className = 'heading';
  heading.textContent = 'materials';
  panel.append(heading);

  SHOWCASE_INDICES.forEach((idx, n) => {
    const sphere = scene.spheres[idx];
    const btn = document.createElement('button');

    const currentName = () =>
      (MATERIAL_PRESETS.find((p) => p.type === sphere.type) || MATERIAL_PRESETS[0]).name;

    btn.textContent = currentName();
    btn.addEventListener('click', () => {
      const i = MATERIAL_PRESETS.findIndex((p) => p.type === sphere.type);
      const next = MATERIAL_PRESETS[(i + 1) % MATERIAL_PRESETS.length];
      sphere.type = next.type;
      sphere.albedo.copy(next.albedo);
      sphere.ior = next.ior;
      btn.textContent = next.name;
      reset();
    });

    row(['left', 'center', 'right'][n], btn);
  });

  // --- light ------------------------------------------------------------
  const lightHeading = document.createElement('div');
  lightHeading.className = 'heading';
  lightHeading.textContent = 'light';
  panel.append(lightHeading);

  const light = scene.spheres[LIGHT_INDEX];

  row('x', slider(-2.4, 2.4, 0.05, light.center.x, (v) => { light.center.x = v; }));
  row('y', slider(4.4, 7.0, 0.05, light.center.y, (v) => { light.center.y = v; }));
  row('z', slider(-4.0, 2.0, 0.05, light.center.z, (v) => { light.center.z = v; }));
  row('size', slider(0.3, 2.0, 0.05, light.radius, (v) => { light.radius = v; }));
  row('power', slider(2, 60, 1, light.emission.x, (v) => { light.emission.set(v, v, v); }));

  // --- render -----------------------------------------------------------
  const renderHeading = document.createElement('div');
  renderHeading.className = 'heading';
  renderHeading.textContent = 'render';
  panel.append(renderHeading);

  row('bounces', slider(1, 16, 1, uniforms.uMaxBounces.value, (v) => {
    uniforms.uMaxBounces.value = Math.round(v);
  }));

  const nee = document.createElement('button');
  nee.textContent = uniforms.uUseNEE.value ? 'on' : 'off';
  nee.addEventListener('click', () => {
    uniforms.uUseNEE.value = !uniforms.uUseNEE.value;
    nee.textContent = uniforms.uUseNEE.value ? 'on' : 'off';
    reset();
  });
  row('direct light', nee);

  row('clamp', slider(1, 200, 1, uniforms.uClamp.value, (v) => {
    uniforms.uClamp.value = v;
  }));

  row('exposure', slider(0.1, 3.0, 0.05, displayUniforms.uExposure.value, (v) => {
    displayUniforms.uExposure.value = v;
    // Exposure is a display-pass parameter and does not invalidate the samples,
    // but resetting anyway keeps the "any change restarts" rule simple.
  }));

  row('aperture', slider(0, 0.35, 0.01, uniforms.uLensRadius.value, (v) => {
    uniforms.uLensRadius.value = v;
  }));

  row('focus', slider(2.0, 16.0, 0.1, uniforms.uFocusDist.value, (v) => {
    uniforms.uFocusDist.value = v;
  }));

  const scaleSel = document.createElement('select');
  [['0.5', 0.5], ['0.75', 0.75], ['1.0', 1.0]].forEach(([label, v]) => {
    const o = document.createElement('option');
    o.value = String(v);
    o.textContent = label + 'x';
    if (v === getRenderScale()) o.selected = true;
    scaleSel.append(o);
  });
  scaleSel.addEventListener('change', () => setRenderScale(parseFloat(scaleSel.value)));
  row('resolution', scaleSel);

  // --- toggle -----------------------------------------------------------
  const toggle = document.getElementById('toggle');
  toggle.addEventListener('click', () => panel.classList.toggle('hidden'));
}
