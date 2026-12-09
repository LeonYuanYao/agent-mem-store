// A small orbit camera for the 3D palace: drag to turn, right-drag or Shift-drag to pan, wheel or
// pinch to zoom, arrow keys and +/- when the canvas has focus. The camera eases toward its goal
// each frame (instantly under prefers-reduced-motion). Needs only an object with
// position.set() and lookAt(x, y, z), so it does not import Three.js.

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function orbitControls(camera, element, options = {}) {
  const limits = {
    minDistance: options.minDistance ?? 4,
    maxDistance: options.maxDistance ?? 200,
    minPolar: options.minPolar ?? 0.05,
    maxPolar: options.maxPolar ?? 1.45,
    panLimit: options.panLimit ?? 100
  };
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const goal = { azimuth: 0, polar: 1, distance: 40, x: 0, y: 0, z: 0, ...options.view };
  const current = { ...goal };
  const pointers = new Map();
  let mode = null;
  let travelled = 0;
  let pinchDistance = 0;
  const onChange = options.onChange ?? (() => {});

  function clampGoal() {
    goal.polar = clamp(goal.polar, limits.minPolar, limits.maxPolar);
    goal.distance = clamp(goal.distance, limits.minDistance, limits.maxDistance);
    const reach = Math.hypot(goal.x, goal.z);
    if (reach > limits.panLimit) {
      goal.x *= limits.panLimit / reach;
      goal.z *= limits.panLimit / reach;
    }
  }

  function rotate(dx, dy) {
    goal.azimuth -= dx * 0.0065;
    goal.polar -= dy * 0.0065;
    clampGoal();
    onChange();
  }

  /** Moves the target on the ground plane, in screen directions. */
  function pan(dx, dy) {
    const scale = goal.distance * 0.0017;
    const sin = Math.sin(goal.azimuth);
    const cos = Math.cos(goal.azimuth);
    // Screen right is (cos, -sin) on the ground; screen up (away from the camera) is (-sin, -cos).
    goal.x -= (cos * dx + sin * dy) * scale;
    goal.z -= (-sin * dx + cos * dy) * scale;
    clampGoal();
    onChange();
  }

  function zoom(factor) {
    goal.distance *= factor;
    clampGoal();
    onChange();
  }

  function onPointerDown(event) {
    if (event.pointerType === "mouse" && event.button !== 0 && event.button !== 2) return;
    element.setPointerCapture?.(event.pointerId);
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    travelled = 0;
    if (pointers.size === 2) {
      mode = "pinch";
      const [first, second] = [...pointers.values()];
      pinchDistance = Math.hypot(first.x - second.x, first.y - second.y);
    } else {
      mode = event.button === 2 || event.shiftKey || event.metaKey ? "pan" : "rotate";
    }
  }

  function onPointerMove(event) {
    const last = pointers.get(event.pointerId);
    if (!last) return;
    const dx = event.clientX - last.x;
    const dy = event.clientY - last.y;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    travelled += Math.abs(dx) + Math.abs(dy);
    if (mode === "pinch" && pointers.size === 2) {
      const [first, second] = [...pointers.values()];
      const distance = Math.hypot(first.x - second.x, first.y - second.y);
      if (pinchDistance > 0 && distance > 0) zoom(pinchDistance / distance);
      pinchDistance = distance;
    } else if (mode === "pan") {
      pan(dx, dy);
    } else if (mode === "rotate") {
      rotate(dx, dy);
    }
  }

  function onPointerUp(event) {
    pointers.delete(event.pointerId);
    element.releasePointerCapture?.(event.pointerId);
    if (pointers.size === 0) mode = null;
    else if (pointers.size === 1) mode = "rotate";
  }

  function onWheel(event) {
    event.preventDefault();
    // Trackpad pinch arrives as a wheel event with ctrlKey and small deltas.
    zoom(Math.exp(event.deltaY * (event.ctrlKey ? 0.01 : 0.0012)));
  }

  function onKeyDown(event) {
    const step = event.shiftKey ? 60 : 24;
    const keys = {
      ArrowLeft: () => rotate(-step, 0),
      ArrowRight: () => rotate(step, 0),
      ArrowUp: () => rotate(0, -step),
      ArrowDown: () => rotate(0, step),
      "+": () => zoom(0.85),
      "=": () => zoom(0.85),
      "-": () => zoom(1 / 0.85)
    };
    const action = keys[event.key];
    if (!action) return;
    event.preventDefault();
    action();
  }

  const onContextMenu = (event) => event.preventDefault();
  element.addEventListener("pointerdown", onPointerDown);
  element.addEventListener("pointermove", onPointerMove);
  element.addEventListener("pointerup", onPointerUp);
  element.addEventListener("pointercancel", onPointerUp);
  element.addEventListener("wheel", onWheel, { passive: false });
  element.addEventListener("keydown", onKeyDown);
  element.addEventListener("contextmenu", onContextMenu);

  function apply() {
    const sinPolar = Math.sin(current.polar);
    camera.position.set(
      current.x + current.distance * sinPolar * Math.sin(current.azimuth),
      current.y + current.distance * Math.cos(current.polar),
      current.z + current.distance * sinPolar * Math.cos(current.azimuth));
    camera.lookAt(current.x, current.y, current.z);
  }

  return {
    /** Eases toward the goal and places the camera; true while still moving. */
    update() {
      const ease = reduced ? 1 : 0.16;
      let moving = false;
      for (const key of Object.keys(goal)) {
        const difference = goal[key] - current[key];
        if (Math.abs(difference) > (key === "distance" ? 0.002 * goal.distance : 0.0004)) {
          current[key] += difference * ease;
          moving = true;
        } else {
          current[key] = goal[key];
        }
      }
      apply();
      return moving;
    },
    /** Sets part of the goal: { azimuth, polar, distance, x, y, z }; `instant` skips the easing. */
    set(view, { instant = false } = {}) {
      // Turn the short way round: dragging can wind the azimuth up by several turns.
      const turn = view.azimuth === undefined ? undefined
        : current.azimuth + Math.atan2(Math.sin(view.azimuth - current.azimuth), Math.cos(view.azimuth - current.azimuth));
      Object.assign(goal, view, turn === undefined ? {} : { azimuth: turn });
      clampGoal();
      if (instant) Object.assign(current, goal);
      onChange();
    },
    get view() {
      return { ...goal };
    },
    /** Whether the last press moved far enough to be a drag rather than a click. */
    dragged: () => travelled > 5,
    dispose() {
      element.removeEventListener("pointerdown", onPointerDown);
      element.removeEventListener("pointermove", onPointerMove);
      element.removeEventListener("pointerup", onPointerUp);
      element.removeEventListener("pointercancel", onPointerUp);
      element.removeEventListener("wheel", onWheel);
      element.removeEventListener("keydown", onKeyDown);
      element.removeEventListener("contextmenu", onContextMenu);
    }
  };
}
