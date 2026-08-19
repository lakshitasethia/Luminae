import {
  MATERIAL_PRESETS, SHOWCASE_INDICES, LIGHT_INDEX, MAX_EXTRA_SPHERES,
} from './scene.js';
import { PRESETS, applyPreset } from './presets.js';
import { applyMaterialPreset } from './state.js';

// Every handler in here routes through `reset`, so no interaction can leave
// stale samples blended into the new image (that shows up as ghosting).
//
// Controls also register a sync function. Anything that can change scene state
// from outside the panel -- restoring a permalink, applying a preset -- calls
// sync() afterwards, or the widgets would keep displaying the values they were
// built with while the render showed something else.
export function initUI({
  scene, uniforms, displayUniforms, reset, setRenderScale, getRenderScale,
  copyLink, compare, downloadPNG,
  getOrbit, setOrbit,
  getActiveMaterial, setActiveMaterial,
  clearScene, getExtraCount,
}) {
  const panel = document.getElementById('panel');
  const syncFns = [];
  const sync = () => syncFns.forEach((f) => f());

  const heading = (text) => {
    const el = document.createElement('div');
    el.className = 'heading';
    el.textContent = text;
    panel.append(el);
  };

  const row = (label, node) => {
    const wrap = document.createElement('div');
    wrap.className = 'row';
    const l = document.createElement('label');
    l.textContent = label;
    wrap.append(l, node);
    panel.append(wrap);
    return wrap;
  };

  const wide = (node) => {
    const wrap = document.createElement('div');
    wrap.className = 'wide';
    wrap.append(node);
    panel.append(wrap);
    return wrap;
  };

  const slider = (min, max, step, read, write) => {
    const el = document.createElement('input');
    el.type = 'range';
    el.min = min; el.max = max; el.step = step; el.value = read();
    el.addEventListener('input', () => { write(parseFloat(el.value)); reset(); });
    syncFns.push(() => { el.value = read(); });
    return el;
  };

  const button = (label, onClick) => {
    const el = document.createElement('button');
    el.textContent = label;
    el.addEventListener('click', onClick);
    return el;
  };

  const light = scene.spheres[LIGHT_INDEX];

  // --- presets ----------------------------------------------------------
  heading('presets');

  const presetRow = document.createElement('div');
  presetRow.className = 'presets';
  PRESETS.forEach((p) => {
    presetRow.append(button(p.name, () => {
      const orbit = applyPreset(p, {
        scene, uniforms, displayUniforms, light,
        applyMaterialPreset, showcase: SHOWCASE_INDICES,
      });
      setOrbit(orbit);
      sync();
      reset();
    }));
  });
  panel.append(presetRow);

  // --- material cycling -------------------------------------------------
  heading('materials');

  SHOWCASE_INDICES.forEach((idx, n) => {
    const sphere = scene.spheres[idx];
    const nameOf = () =>
      (MATERIAL_PRESETS.find((p) => p.type === sphere.type) || MATERIAL_PRESETS[0]).name;

    const btn = button(nameOf(), () => {
      const i = MATERIAL_PRESETS.findIndex((p) => p.type === sphere.type);
      applyMaterialPreset(sphere, MATERIAL_PRESETS[(i + 1) % MATERIAL_PRESETS.length].type);
      sync();
      reset();
    });

    syncFns.push(() => { btn.textContent = nameOf(); });
    row(['left', 'center', 'right'][n], btn);
  });

  // --- click-to-place ---------------------------------------------------
  heading('place');

  const activeSel = document.createElement('select');
  MATERIAL_PRESETS.forEach((p) => {
    const o = document.createElement('option');
    o.value = p.type;
    o.textContent = p.name;
    activeSel.append(o);
  });
  activeSel.value = getActiveMaterial();
  activeSel.addEventListener('change', () => setActiveMaterial(parseInt(activeSel.value, 10)));
  syncFns.push(() => { activeSel.value = getActiveMaterial(); });
  row('material', activeSel);

  const countLabel = document.createElement('div');
  countLabel.className = 'note';
  syncFns.push(() => {
    countLabel.textContent = `click the floor to place — ${getExtraCount()}/${MAX_EXTRA_SPHERES}`;
  });
  panel.append(countLabel);

  wide(button('clear placed', () => { clearScene(); sync(); reset(); }));

  // --- light ------------------------------------------------------------
  heading('light');

  row('x',    slider(-2.4, 2.4, 0.05, () => light.center.x, (v) => { light.center.x = v; }));
  row('y',    slider(4.4, 7.0,  0.05, () => light.center.y, (v) => { light.center.y = v; }));
  row('z',    slider(-4.0, 2.0, 0.05, () => light.center.z, (v) => { light.center.z = v; }));
  row('size', slider(0.3, 2.0,  0.05, () => light.radius,   (v) => { light.radius = v; }));

  // Power scales the emission while preserving its hue, so a coloured preset
  // (disco) stays coloured when the visitor turns it up. Setting all three
  // channels to the slider value would silently wash every preset to white.
  row('power', slider(2, 60, 1,
    () => Math.max(light.emission.x, light.emission.y, light.emission.z),
    (v) => {
      const peak = Math.max(light.emission.x, light.emission.y, light.emission.z);
      if (peak < 1e-4) light.emission.set(v, v, v);
      else light.emission.multiplyScalar(v / peak);
    }));

  const orbitBtn = button('', () => { setOrbit(!getOrbit()); sync(); reset(); });
  syncFns.push(() => { orbitBtn.textContent = getOrbit() ? 'on' : 'off'; });
  row('orbit', orbitBtn);

  // --- render -----------------------------------------------------------
  heading('render');

  row('bounces', slider(1, 16, 1,
    () => uniforms.uMaxBounces.value,
    (v) => { uniforms.uMaxBounces.value = Math.round(v); }));

  const neeBtn = button('', () => {
    uniforms.uUseNEE.value = !uniforms.uUseNEE.value;
    sync();
    reset();
  });
  syncFns.push(() => { neeBtn.textContent = uniforms.uUseNEE.value ? 'on' : 'off'; });
  row('direct light', neeBtn);

  row('clamp',    slider(1, 200, 1,
    () => uniforms.uClamp.value, (v) => { uniforms.uClamp.value = v; }));
  row('exposure', slider(0.1, 3.0, 0.05,
    () => displayUniforms.uExposure.value, (v) => { displayUniforms.uExposure.value = v; }));
  row('aperture', slider(0, 0.35, 0.01,
    () => uniforms.uLensRadius.value, (v) => { uniforms.uLensRadius.value = v; }));
  row('focus',    slider(2.0, 16.0, 0.1,
    () => uniforms.uFocusDist.value, (v) => { uniforms.uFocusDist.value = v; }));

  const scaleSel = document.createElement('select');
  [['0.5', 0.5], ['0.75', 0.75], ['1.0', 1.0]].forEach(([label, v]) => {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = label + 'x';
    scaleSel.append(o);
  });
  scaleSel.value = getRenderScale();
  scaleSel.addEventListener('change', () => setRenderScale(parseFloat(scaleSel.value)));
  syncFns.push(() => { scaleSel.value = getRenderScale(); });
  row('resolution', scaleSel);

  // --- share ------------------------------------------------------------
  heading('share');

  const cmpBtn = button('', () => {
    compare.setEnabled(!compare.isEnabled());
    // Restart accumulation on enable: the snapshot is taken at a fixed sample
    // count, so switching on mid-run would otherwise wait for the next reset
    // before it had anything to show.
    if (compare.isEnabled()) reset();
    sync();
  });
  syncFns.push(() => { cmpBtn.textContent = compare.isEnabled() ? 'on' : 'off'; });
  row('compare', cmpBtn);

  wide(button('copy link', copyLink));
  wide(button('download png', downloadPNG));

  // --- panel toggle -----------------------------------------------------
  document.getElementById('toggle')
    .addEventListener('click', () => panel.classList.toggle('hidden'));

  sync();
  return { sync };
}

// Brief confirmation for actions with no visible result of their own.
let toastTimer = 0;
export function toast(message) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 1600);
}
