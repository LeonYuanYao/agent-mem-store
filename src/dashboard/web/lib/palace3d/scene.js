// The 3D palace scene. Three.js is served by the dashboard from the installed package
// (see the server's vendor list); everything else here is plain DOM.
//
// Halls are slabs with walls; each memory is a block whose height grows with how often it was
// injected (never-injected memories lie flat as paving), colored by category, with a cinnabar
// seal on Human-authored ones. Relationships are arcs between blocks. The scene renders only
// when something changes, and dispose() releases the WebGL context.

import * as THREE from "/vendor/three/three.module.js";
import { orbitControls } from "./controls.js";
import { hallWalls, palaceLayout, rotate } from "./layout.js";

const WALL_HEIGHT = 0.75;
const WALL_THICKNESS = 0.14;
const TILE = 0.8;
const SLAB = 0.18;
const ARC_SEGMENTS = 20;
const BASE_RADIUS = 0.028;
const BASE_OPACITY = 0.75;

/** Edge kinds: CSS color token for each. */
export const EDGE_COLORS = {
  together: "--azurite",
  echo: "--gamboge",
  duplicate: "--cinnabar",
  neighbor: "--malachite",
  theme: "--ochre"
};

const BASE_FOV = 38;
const REF_ASPECT = 1.25;
const MAX_FOV = 72;

export function tileHeight(injections) {
  return 0.12 + 0.42 * Math.log2(1 + Math.max(0, injections ?? 0));
}

function token(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || "#888888";
}

function colorOf(name) {
  return new THREE.Color(token(name));
}

/**
 * container: an empty element sized by CSS. rooms: the floor plan's rooms.
 * handlers: { onHover(memory | null, event), onSelect(label | null), onOpen(label), onHall(hall) }.
 * options.view: a camera view to start from (as `view` returns) instead of the default, without
 * the blocks rising; for a reload after a change.
 */
export function createPalaceScene(container, rooms, handlers = {}, options = {}) {
  const layout = palaceLayout(rooms);
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;

  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setClearColor(0x000000, 0);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  const canvas = renderer.domElement;
  canvas.classList.add("p3d-canvas");
  canvas.tabIndex = 0;
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", "立体宫殿：每个厅是一个项目，方块是记忆，弧线是记忆之间的关联。旁边的洞察列表列出了同样的内容。");
  const labelLayer = document.createElement("div");
  labelLayer.className = "p3d-labels";
  container.append(canvas, labelLayer);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(BASE_FOV, 1, 0.1, 2000);
  const extent = layout.extent;
  const { minX, maxX, minZ, maxZ } = layout.bounds;
  const span = Math.max(maxX - minX, maxZ - minZ);
  // Frame the halls rather than the middle (the largest halls pull the palace off-center), and
  // look from the side opposite the bulk of the memories so the big halls do not hide the rest.
  const weight = layout.halls.reduce((sum, hall) => sum + hall.total, 0) || 1;
  const bulk = layout.halls.reduce((sum, hall) => ({ x: sum.x + (hall.x * hall.total) / weight, z: sum.z + (hall.z * hall.total) / weight }), { x: 0, z: 0 });
  const azimuth = Math.hypot(bulk.x, bulk.z) > 0.5 ? Math.atan2(-bulk.x, -bulk.z) : 0.3;
  const home = { azimuth, polar: 0.9, distance: span * 1.6 + 6, x: (minX + maxX) / 2, y: 0, z: (minZ + maxZ) / 2 };

  const disposables = [];
  const keep = (item) => { disposables.push(item); return item; };

  // ---------- Light ----------
  const hemisphere = new THREE.HemisphereLight(0xffffff, 0x888888, 1.25);
  scene.add(hemisphere);
  const sun = new THREE.DirectionalLight(0xffffff, 1.9);
  sun.position.set(-extent * 0.6, extent * 1.4, extent * 0.9);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  const shadowCamera = sun.shadow.camera;
  shadowCamera.left = -extent * 1.2;
  shadowCamera.right = extent * 1.2;
  shadowCamera.top = extent * 1.2;
  shadowCamera.bottom = -extent * 1.2;
  shadowCamera.near = 1;
  shadowCamera.far = extent * 5;
  sun.shadow.bias = -0.0008;
  scene.add(sun);

  // ---------- Ground and halls ----------
  const platformMaterial = keep(new THREE.MeshStandardMaterial({ roughness: 0.95 }));
  const platform = new THREE.Mesh(keep(new THREE.CylinderGeometry(extent * 1.04, extent * 1.08, 0.4, 96)), platformMaterial);
  platform.position.y = -SLAB - 0.2;
  platform.receiveShadow = true;
  scene.add(platform);

  const slabMaterial = keep(new THREE.MeshStandardMaterial({ roughness: 0.9 }));
  const globalSlabMaterial = keep(new THREE.MeshStandardMaterial({ roughness: 0.9 }));
  const wallMaterial = keep(new THREE.MeshStandardMaterial({ roughness: 0.8 }));
  const hallObjects = layout.halls.map((hall) => {
    const group = new THREE.Group();
    group.position.set(hall.x, 0, hall.z);
    group.rotation.y = hall.rotation;
    const slab = new THREE.Mesh(keep(new THREE.BoxGeometry(hall.width + 0.3, SLAB, hall.depth + 0.3)),
      hall.kind === "global" ? globalSlabMaterial : slabMaterial);
    slab.position.y = -SLAB / 2;
    slab.receiveShadow = true;
    group.add(slab);
    for (const [x1, z1, x2, z2] of hallWalls(hall)) {
      const length = Math.hypot(x2 - x1, z2 - z1);
      if (length < 0.05) continue;
      const wall = new THREE.Mesh(keep(new THREE.BoxGeometry(length + WALL_THICKNESS, WALL_HEIGHT, WALL_THICKNESS)), wallMaterial);
      wall.position.set((x1 + x2) / 2, WALL_HEIGHT / 2, (z1 + z2) / 2);
      wall.rotation.y = -Math.atan2(z2 - z1, x2 - x1);
      wall.castShadow = true;
      wall.receiveShadow = true;
      group.add(wall);
    }
    scene.add(group);
    return group;
  });

  // ---------- Memory blocks ----------
  const labels = [...layout.tiles.keys()];
  const indexOf = new Map(labels.map((label, index) => [label, index]));
  const tileGeometry = keep(new THREE.BoxGeometry(TILE, 1, TILE));
  tileGeometry.translate(0, 0.5, 0);
  const tileMaterial = keep(new THREE.MeshStandardMaterial({ roughness: 0.62, metalness: 0.02 }));
  const tiles = new THREE.InstancedMesh(tileGeometry, tileMaterial, labels.length);
  tiles.castShadow = true;
  tiles.receiveShadow = true;
  scene.add(tiles);
  const heights = labels.map((label) => tileHeight(layout.tiles.get(label).memory.injections));
  const humanLabels = labels.filter((label) => layout.tiles.get(label).memory.authority === "human_authored");
  const sealGeometry = keep(new THREE.BoxGeometry(0.36, 0.07, 0.36));
  const sealMaterial = keep(new THREE.MeshStandardMaterial({ roughness: 0.5 }));
  const seals = new THREE.InstancedMesh(sealGeometry, sealMaterial, Math.max(1, humanLabels.length));
  seals.count = humanLabels.length;
  scene.add(seals);

  const matrix = new THREE.Matrix4();
  const quaternion = new THREE.Quaternion();
  const up = new THREE.Vector3(0, 1, 0);
  const position = new THREE.Vector3();
  const scale = new THREE.Vector3();
  let growth = reduced || options.view ? 1 : 0;

  function placeTiles() {
    labels.forEach((label, index) => {
      const tile = layout.tiles.get(label);
      // Blocks nearer the middle rise first.
      const delay = Math.min(0.5, Math.hypot(tile.x, tile.z) / (extent * 2));
      const t = Math.min(1, Math.max(0, (growth - delay) / 0.5));
      const eased = 1 - (1 - t) ** 3;
      quaternion.setFromAxisAngle(up, tile.rotation);
      position.set(tile.x, 0, tile.z);
      scale.set(1, Math.max(0.001, heights[index] * eased), 1);
      tiles.setMatrixAt(index, matrix.compose(position, quaternion, scale));
    });
    tiles.instanceMatrix.needsUpdate = true;
    humanLabels.forEach((label, index) => {
      const tile = layout.tiles.get(label);
      const t = Math.min(1, Math.max(0, (growth - Math.min(0.5, Math.hypot(tile.x, tile.z) / (extent * 2))) / 0.5));
      const eased = 1 - (1 - t) ** 3;
      quaternion.setFromAxisAngle(up, tile.rotation);
      position.set(tile.x, heights[indexOf.get(label)] * eased + 0.035, tile.z);
      scale.set(1, 1, 1);
      seals.setMatrixAt(index, matrix.compose(position, quaternion, scale));
    });
    seals.instanceMatrix.needsUpdate = true;
    tiles.computeBoundingSphere();
    // Seals rise with their blocks; a sphere computed while they lay flat would cull them later.
    seals.computeBoundingSphere();
    tiles.computeBoundingBox?.();
  }
  placeTiles();

  // ---------- Selection marker ----------
  const markerGeometry = keep(new THREE.EdgesGeometry(new THREE.BoxGeometry(TILE + 0.14, 1, TILE + 0.14)));
  markerGeometry.translate(0, 0.5, 0);
  const markerMaterial = keep(new THREE.LineBasicMaterial({ transparent: true, opacity: 0.95 }));
  const marker = new THREE.LineSegments(markerGeometry, markerMaterial);
  marker.visible = false;
  scene.add(marker);

  // ---------- Arcs ----------
  const anchor = (label) => {
    const tile = layout.tiles.get(label);
    if (!tile) return null;
    return new THREE.Vector3(tile.x, heights[indexOf.get(label)] + 0.05, tile.z);
  };
  /** The tallest block in each hall, by the layout's hall index. */
  const hallTops = new Map();
  labels.forEach((label, index) => {
    const hall = layout.tiles.get(label).hall;
    hallTops.set(hall, Math.max(hallTops.get(hall) ?? 0, heights[index]));
  });
  function curveOf(a, b) {
    const start = anchor(a);
    const end = anchor(b);
    if (!start || !end) return null;
    const distance = start.distanceTo(end);
    // Most pairs are in one hall, a few tiles apart among taller blocks; an arc kept low would be
    // hidden by them, so it rises above the tallest block of either hall. A quadratic curve peaks
    // halfway between its ends' mean height and its control point.
    const above = Math.max(hallTops.get(layout.tiles.get(a).hall) ?? 0, hallTops.get(layout.tiles.get(b).hall) ?? 0) + 0.5;
    const peak = Math.max(Math.max(start.y, end.y) + 0.4 + distance * 0.15, above);
    const middle = start.clone().add(end).multiplyScalar(0.5);
    middle.y = 2 * peak - (start.y + end.y) / 2;
    return new THREE.QuadraticBezierCurve3(start, middle, end);
  }

  const baseLayers = new Map();
  const baseMaterials = new Map();
  /** The base edge kinds shown; the bold arcs of a focus follow it too. */
  let shownKinds = null;
  const shows = (kind) => !baseLayers.has(kind) || shownKinds === null || shownKinds.has(kind);
  /**
   * edgesByKind: { together: [{ a, b }], ... } shown as thin tubes when the kind is on. WebGL draws
   * lines one device pixel wide whatever the width asked, too faint to tell a layer on from off.
   */
  function setBaseEdges(edgesByKind) {
    for (const [kind, edges] of Object.entries(edgesByKind)) {
      const old = baseLayers.get(kind);
      if (old) {
        scene.remove(old);
        for (const child of old.children) child.geometry.dispose();
      }
      let material = baseMaterials.get(kind);
      if (!material) {
        material = keep(new THREE.MeshBasicMaterial({ transparent: true, opacity: BASE_OPACITY, depthWrite: false }));
        material.color = colorOf(EDGE_COLORS[kind] ?? "--ink-3");
        baseMaterials.set(kind, material);
      }
      const group = new THREE.Group();
      for (const edge of edges) {
        const curve = curveOf(edge.a, edge.b);
        if (!curve) continue;
        const tube = new THREE.Mesh(new THREE.TubeGeometry(curve, ARC_SEGMENTS, BASE_RADIUS, 4, false), material);
        tube.renderOrder = 2;
        group.add(tube);
      }
      group.visible = shows(kind);
      baseLayers.set(kind, group);
      scene.add(group);
    }
    invalidate();
  }

  const focusGroup = new THREE.Group();
  focusGroup.renderOrder = 3;
  scene.add(focusGroup);
  const focusMaterials = new Map();
  function focusMaterial(kind) {
    let material = focusMaterials.get(kind);
    if (!material) {
      material = keep(new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.95 }));
      material.color = colorOf(EDGE_COLORS[kind] ?? "--ink");
      focusMaterials.set(kind, material);
    }
    return material;
  }
  function clearFocusArcs() {
    for (const child of [...focusGroup.children]) {
      focusGroup.remove(child);
      child.geometry.dispose();
    }
  }

  // ---------- Colors ----------
  const baseColors = labels.map(() => new THREE.Color());
  const dimmed = new THREE.Color();
  let surface = new THREE.Color();
  let focused = null;
  let selected = null;

  function paintTiles() {
    labels.forEach((label, index) => {
      const color = baseColors[index];
      if (focused && !focused.has(label)) tiles.setColorAt(index, dimmed.copy(color).lerp(surface, 0.78));
      else tiles.setColorAt(index, color);
    });
    if (tiles.instanceColor) tiles.instanceColor.needsUpdate = true;
  }

  function recolor() {
    surface = colorOf("--surface");
    labels.forEach((label, index) => {
      const memory = layout.tiles.get(label).memory;
      const color = colorOf(`--cat-${memory.category}`);
      // Never-injected memories are paving: their color is half-way to the floor.
      if (!memory.injections) color.lerp(surface, 0.38);
      baseColors[index].copy(color);
    });
    platformMaterial.color = colorOf("--surface-2");
    slabMaterial.color = colorOf("--surface");
    globalSlabMaterial.color = colorOf("--gamboge-soft");
    wallMaterial.color = colorOf("--wall");
    sealMaterial.color = colorOf("--cinnabar");
    markerMaterial.color = colorOf("--ink");
    hemisphere.color = colorOf("--surface");
    hemisphere.groundColor = colorOf("--surface-2");
    for (const [kind, material] of baseMaterials) material.color = colorOf(EDGE_COLORS[kind] ?? "--ink-3");
    for (const [kind, material] of focusMaterials) material.color = colorOf(EDGE_COLORS[kind] ?? "--ink");
    paintTiles();
    invalidate();
  }

  // ---------- Hall labels (DOM, projected each frame) ----------
  const hallLabels = layout.halls.map((hall) => {
    const element = document.createElement("button");
    element.type = "button";
    element.className = hall.kind === "global" ? "p3d-label p3d-label--global" : "p3d-label";
    element.style.display = "none";
    element.textContent = hall.name;
    element.title = `${hall.name}：${hall.total} 条记忆，点一下飞过去`;
    element.addEventListener("click", () => {
      flyToHall(hall);
      handlers.onHall?.(hall);
    });
    labelLayer.append(element);
    // Above the facade (the door side), which faces the courtyard and the default camera.
    const facade = rotate(0, -hall.depth / 2, hall.rotation);
    const point = hall.kind === "global"
      ? new THREE.Vector3(0, WALL_HEIGHT + 1.3, -hall.depth / 2)
      : new THREE.Vector3(hall.x + facade.x, WALL_HEIGHT + 1.1, hall.z + facade.z);
    return { element, point };
  });
  const projected = new THREE.Vector3();
  function placeLabels(width, height) {
    for (const { element, point } of hallLabels) {
      projected.copy(point).project(camera);
      const visible = projected.z < 1 && Math.abs(projected.x) < 1.1 && Math.abs(projected.y) < 1.1;
      element.style.display = visible ? "" : "none";
      if (visible) element.style.transform = `translate(${((projected.x + 1) / 2) * width}px, ${((1 - projected.y) / 2) * height}px) translate(-50%, -100%)`;
    }
  }

  // ---------- Render loop ----------
  let frame = 0;
  let size = { width: 0, height: 0 };
  let introStart = null;
  const controls = orbitControls(camera, canvas, {
    view: options.view ? { ...home, ...options.view } : home,
    minDistance: 3,
    maxDistance: extent * 6,
    panLimit: extent * 1.3,
    onChange: () => invalidate()
  });

  function invalidate() {
    if (!frame) frame = requestAnimationFrame(tick);
  }

  function tick(time) {
    frame = 0;
    if (!size.width || !size.height) return;
    let animating = false;
    if (growth < 1) {
      introStart ??= time;
      growth = Math.min(1, (time - introStart) / 1100);
      placeTiles();
      if (selected) placeMarker(selected);
      animating = growth < 1;
    }
    const moving = controls.update();
    renderer.render(scene, camera);
    placeLabels(size.width, size.height);
    if (moving || animating) invalidate();
  }

  const baseHalfTan = Math.tan(THREE.MathUtils.degToRad(BASE_FOV / 2));
  function renderNow() {
    if (!size.width || !size.height) return;
    controls.update();
    renderer.render(scene, camera);
    placeLabels(size.width, size.height);
  }
  function syncSize(width, height) {
    if (!width || !height) return;
    size = { width, height };
    renderer.setSize(width, height);
    const aspect = width / height;
    camera.aspect = aspect;
    // PerspectiveCamera takes vertical FOV; widen it on narrow/portrait stages so the palace does not clip left and right.
    camera.fov = aspect < REF_ASPECT
      ? Math.min(MAX_FOV, THREE.MathUtils.radToDeg(2 * Math.atan((baseHalfTan * REF_ASPECT) / Math.max(aspect, 0.45))))
      : BASE_FOV;
    camera.updateProjectionMatrix();
    renderNow();
    invalidate();
  }

  const resizeObserver = new ResizeObserver(([entry]) => {
    syncSize(Math.round(entry.contentRect.width), Math.round(entry.contentRect.height));
  });
  resizeObserver.observe(container);
  if (container.clientWidth && container.clientHeight) syncSize(container.clientWidth, container.clientHeight);

  const themeObserver = new MutationObserver(() => recolor());
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  recolor();

  // ---------- Picking ----------
  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  function pick(event) {
    const rect = canvas.getBoundingClientRect();
    pointer.set(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1);
    raycaster.setFromCamera(pointer, camera);
    const hit = raycaster.intersectObject(tiles, false)[0];
    return hit?.instanceId === undefined ? null : labels[hit.instanceId] ?? null;
  }
  let hovered = null;
  let pressed = false;
  canvas.addEventListener("pointerdown", () => {
    pressed = true;
    handlers.onHover?.(null);
  });
  canvas.addEventListener("pointermove", (event) => {
    if (pressed) return;
    const label = pick(event);
    if (label !== hovered) canvas.style.cursor = label ? "pointer" : "";
    hovered = label;
    handlers.onHover?.(label ? layout.tiles.get(label).memory : null, event);
  });
  canvas.addEventListener("pointerleave", () => {
    hovered = null;
    handlers.onHover?.(null);
  });
  canvas.addEventListener("pointerup", (event) => {
    // Only a press that began on the canvas is a click here (not one from a hall label or the side panel).
    const began = pressed;
    pressed = false;
    if (!began || controls.dragged() || event.button !== 0) return;
    handlers.onSelect?.(pick(event));
  });
  canvas.addEventListener("pointercancel", () => { pressed = false; });
  canvas.addEventListener("dblclick", (event) => {
    const label = pick(event);
    if (label) handlers.onOpen?.(label);
  });

  // ---------- Camera moves ----------
  function frameLabels(list, { minimum = 7 } = {}) {
    const points = list.map((label) => layout.tiles.get(label)).filter(Boolean);
    if (!points.length) return;
    const xs = points.map((point) => point.x);
    const zs = points.map((point) => point.z);
    const span = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...zs) - Math.min(...zs));
    controls.set({
      x: (Math.max(...xs) + Math.min(...xs)) / 2,
      z: (Math.max(...zs) + Math.min(...zs)) / 2,
      distance: Math.max(minimum, span * 1.6 + 4)
    });
  }
  function flyToHall(hall) {
    controls.set({ x: hall.x, z: hall.z, distance: Math.max(9, Math.max(hall.width, hall.depth) * 1.9) });
  }

  function placeMarker(label) {
    const tile = layout.tiles.get(label);
    if (!tile) {
      marker.visible = false;
      return;
    }
    const height = heights[indexOf.get(label)] * Math.min(1, growth);
    marker.position.set(tile.x, -0.02, tile.z);
    marker.rotation.y = tile.rotation;
    marker.scale.set(1, height + 0.08, 1);
    marker.visible = true;
  }

  return {
    layout,
    setBaseEdges,
    /** Shows only the base edge kinds in `kinds` (a Set), as thin tubes and as a focus's bold arcs. */
    setLayers(kinds) {
      shownKinds = new Set(kinds);
      for (const [kind, group] of baseLayers) group.visible = shows(kind);
      for (const tube of focusGroup.children) tube.visible = shows(tube.userData.kind);
      invalidate();
    },
    /**
     * Focus on some memories: others fade, base lines fade, and `edges` ({ a, b, kind }) are drawn
     * bold. Pass null to clear.
     */
    focus(focus) {
      clearFocusArcs();
      focused = focus ? new Set(focus.labels) : null;
      for (const material of baseMaterials.values()) material.opacity = focused ? 0.12 : BASE_OPACITY;
      for (const edge of focus?.edges ?? []) {
        const curve = curveOf(edge.a, edge.b);
        if (!curve) continue;
        const radius = edge.kind === "neighbor" || edge.kind === "theme" ? 0.035 : 0.05;
        const tube = new THREE.Mesh(new THREE.TubeGeometry(curve, ARC_SEGMENTS, radius, 6, false), focusMaterial(edge.kind));
        tube.userData.kind = edge.kind;
        tube.visible = shows(edge.kind);
        focusGroup.add(tube);
      }
      paintTiles();
      invalidate();
    },
    select(label) {
      selected = label && layout.tiles.has(label) ? label : null;
      if (selected) placeMarker(selected);
      else marker.visible = false;
      invalidate();
    },
    frame: frameLabels,
    /** The camera's current goal, to start a rebuilt scene from. */
    get view() {
      return controls.view;
    },
    reset() {
      controls.set(home);
    },
    topView() {
      controls.set({ polar: 0.05, azimuth: home.azimuth, distance: span * 1.7 + 6, x: home.x, z: home.z });
    },
    dispose() {
      cancelAnimationFrame(frame);
      frame = 0;
      resizeObserver.disconnect();
      themeObserver.disconnect();
      controls.dispose();
      clearFocusArcs();
      for (const group of baseLayers.values()) for (const tube of group.children) tube.geometry.dispose();
      for (const item of disposables) item.dispose?.();
      tiles.dispose();
      seals.dispose();
      for (const group of hallObjects) scene.remove(group);
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
      labelLayer.remove();
    }
  };
}
