// Before/after wipe: a low-sample-count snapshot revealed over the live,
// converging render.
//
// The snapshot has to be captured, not reconstructed. The accumulation buffer
// holds a running mean, so once it has converged the early-sample image is
// gone -- there is no way back to it. So we grab a copy at exactly
// SNAPSHOT_SAMPLES and hold it.
//
// It is re-captured on every accumulation reset, which is what keeps the two
// halves showing the same camera angle and the same scene. A snapshot that
// outlived a camera move would silently be comparing two different views.

export const SNAPSHOT_SAMPLES = 4;

export function initCompare({ canvas }) {
  const overlay = document.getElementById('compare');
  const handle  = document.getElementById('compare-handle');
  const shot    = document.createElement('canvas');
  const ctx     = shot.getContext('2d');

  overlay.append(shot);

  let enabled = false;
  let split   = 0.5;      // 0..1, fraction of the viewport showing the snapshot
  let haveShot = false;

  const applySplit = () => {
    // The snapshot occupies everything left of the divider.
    shot.style.clipPath = `inset(0 ${(1 - split) * 100}% 0 0)`;
    handle.style.left = `${split * 100}%`;
  };

  // Called once per accumulation run, at SNAPSHOT_SAMPLES.
  //
  // drawImage works here without preserveDrawingBuffer because this runs
  // synchronously inside the same frame as the render that produced it; the
  // drawing buffer is only cleared once control returns to the compositor.
  function capture() {
    if (shot.width !== canvas.width || shot.height !== canvas.height) {
      shot.width  = canvas.width;
      shot.height = canvas.height;
    }
    ctx.drawImage(canvas, 0, 0);
    haveShot = true;
  }

  function invalidate() {
    haveShot = false;
  }

  function setEnabled(on) {
    enabled = on;
    overlay.classList.toggle('active', on);
    if (on) applySplit();
  }

  // Pointer Events cover mouse, touch and pen with one path, and setPointerCapture
  // keeps the drag alive when the pointer leaves the handle -- which it will
  // immediately, since the handle is a few pixels wide.
  handle.addEventListener('pointerdown', (e) => {
    handle.setPointerCapture(e.pointerId);
    e.preventDefault();
  });

  handle.addEventListener('pointermove', (e) => {
    if (!handle.hasPointerCapture(e.pointerId)) return;
    split = Math.min(1, Math.max(0, e.clientX / window.innerWidth));
    applySplit();
    e.preventDefault();
  });

  const end = (e) => {
    if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
  };
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);

  applySplit();

  return {
    capture,
    invalidate,
    setEnabled,
    isEnabled: () => enabled,
    needsCapture: () => enabled && !haveShot,
  };
}
