// src/engine/layers.js
// Owner: Javier. The non-voxel chart layers SceneManager switches between:
//   candle mode  - 3D candlesticks, depth = bar volume
//   heatmap mode - flat volume-at-price tiles (Bookmap style) + close-price line
import * as THREE from '../../js/three.module.js';

// Slightly less neon than the HUD swatches so lit faces and highlights both read
const BULL = new THREE.Color(0x16c98a);
const BEAR = new THREE.Color(0xe2335f);
export const STANDOFF = 0.8; // candles float this far in front of the backplane so their shadows show

/**
 * MeshStandardMaterial with a shader-based bevel. Instead of modelling rounded
 * edges (which would stretch when each instance is scaled), the fragment shader
 * bends the surface normal near every edge, in world units, using each instance's
 * real size read from instanceMatrix. The lighting then puts a thin highlight on the
 * edges that slides along them as the camera orbits. Width is capped at ~1/3 of the
 * smallest dimension so short candles keep a flat front face.
 */
export function createBevelMaterial(bevelWidth = 0.09) {
  const mat = new THREE.MeshStandardMaterial({ roughness: 0.42, metalness: 0.08 });
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uBevelWidth = { value: bevelWidth };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        varying vec3 vBevelLocal;
        varying vec3 vBevelSize;
        varying vec3 vAxisX; varying vec3 vAxisY; varying vec3 vAxisZ;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vBevelLocal = position; // unit box, centered: -0.5..0.5
        #ifdef USE_INSTANCING
          vBevelSize = vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), length(instanceMatrix[2].xyz));
        #else
          vBevelSize = vec3(1.0);
        #endif
        // Box axes in view space (instances are never rotated, only scaled)
        vAxisX = normalize(normalMatrix * vec3(1.0, 0.0, 0.0));
        vAxisY = normalize(normalMatrix * vec3(0.0, 1.0, 0.0));
        vAxisZ = normalize(normalMatrix * vec3(0.0, 0.0, 1.0));`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        uniform float uBevelWidth;
        varying vec3 vBevelLocal;
        varying vec3 vBevelSize;
        varying vec3 vAxisX; varying vec3 vAxisY; varying vec3 vAxisZ;`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        {
          vec3 hs = 0.5 * vBevelSize;
          vec3 c = vBevelLocal * vBevelSize;          // position from the box center, world units
          vec3 d = hs - abs(c);                       // distance to each pair of faces
          float w = min(uBevelWidth, 0.35 * min(min(hs.x, hs.y), hs.z));
          // Ignore the axis of the face we're on; only the other two edges bend the normal
          vec3 m = vec3(1.0);
          if (d.x <= d.y && d.x <= d.z) m.x = 0.0; else if (d.y <= d.z) m.y = 0.0; else m.z = 0.0;
          vec3 t = m * (1.0 - smoothstep(0.0, w, d)) * sign(c);
          normal = normalize(normal + 0.85 * (t.x * vAxisX + t.y * vAxisY + t.z * vAxisZ));
        }`);
  };
  return mat;
}

/**
 * If the data has no candles, approximate them from the footprint:
 * high/low = highest/lowest traded row, open = previous bar's close, close = this bar's POC.
 */
export function deriveCandles(voxels) {
  const cols = new Map();
  for (const v of voxels) {
    let c = cols.get(v.x);
    if (!c) { c = { x: v.x, high: -Infinity, low: Infinity, volume: 0, dv: 0, pocVol: -1, close: v.price, timestamp: v.timestamp }; cols.set(v.x, c); }
    c.high = Math.max(c.high, v.price);
    c.low = Math.min(c.low, v.price);
    c.volume += v.volume;
    c.dv += v.delta * v.volume;
    if (v.volume > c.pocVol) { c.pocVol = v.volume; c.close = v.price; }
  }
  const out = [...cols.values()].sort((a, b) => a.x - b.x);
  out.forEach((c, i) => { c.open = i ? out[i - 1].close : c.close; c.delta = c.volume ? c.dv / c.volume : 0; });
  return out.map(({ pocVol, dv, ...c }) => c);
}

/**
 * 3D candlesticks: bodies and wicks as two InstancedMeshes (2 draw calls total).
 * Body depth (toward the viewer) = bar volume, so heavy bars stand out when angled.
 * Returns setCandle(i, candle) so replay can grow the forming candle every frame.
 */
export function buildCandles(candles, { priceToY, colW, minDepth, maxDepth }) {
  const n = candles.length;
  const maxVol = Math.max(...candles.map((c) => c.volume), 1);
  const material = createBevelMaterial();

  // Centered unit boxes (the bevel shader assumes -0.5..0.5); placement is in the matrices
  const bodies = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), material, n);
  const wicks = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), material, n);
  for (const mesh of [bodies, wicks]) {
    mesh.castShadow = true;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  }

  const m = new THREE.Matrix4();
  const minBody = 0.06;
  const setCandle = (i, c) => {
    const color = c.close >= c.open ? BULL : BEAR;
    const depth = minDepth + Math.min(1, c.volume / maxVol) * (maxDepth - minDepth);
    const yOpen = priceToY(c.open), yClose = priceToY(c.close);
    const yLow = priceToY(c.low), yHigh = priceToY(c.high);
    const bodyH = Math.max(minBody, Math.abs(yClose - yOpen));
    const bodyMid = (yOpen + yClose) / 2;

    m.makeScale(colW * 0.7, bodyH, depth).setPosition(c.x * colW, bodyMid, STANDOFF + depth / 2);
    bodies.setMatrixAt(i, m);
    bodies.setColorAt(i, color);

    const wickH = Math.max(minBody, yHigh - yLow);
    m.makeScale(Math.max(0.08, colW * 0.1), wickH, Math.min(0.25, depth))
      .setPosition(c.x * colW, (yLow + yHigh) / 2, STANDOFF + depth / 2);
    wicks.setMatrixAt(i, m);
    wicks.setColorAt(i, color);

    bodies.instanceMatrix.needsUpdate = true;
    wicks.instanceMatrix.needsUpdate = true;
    bodies.instanceColor.needsUpdate = true;
    wicks.instanceColor.needsUpdate = true;
  };
  candles.forEach((c, i) => setCandle(i, c));
  for (const mesh of [bodies, wicks]) {
    mesh.computeBoundingBox();
    mesh.computeBoundingSphere();
  }

  // What the HUD tooltip shows when a candle is hovered
  const records = candles.map((c) => ({
    timestamp: c.timestamp, delta: c.delta ?? 0, price: c.close, volume: c.volume,
  }));

  const group = new THREE.Group();
  group.add(bodies, wicks);
  return { group, bodies, wicks, records, setCandle };
}

// Dark blue -> cyan -> amber -> white, the usual liquidity heatmap ramp
const RAMP = [
  [0.0, new THREE.Color(0x07121f)],
  [0.25, new THREE.Color(0x0b4f6c)],
  [0.55, new THREE.Color(0x00c8e0)],
  [0.8, new THREE.Color(0xffd166)],
  [1.0, new THREE.Color(0xffffff)],
];
function ramp(t, out) {
  for (let i = 1; i < RAMP.length; i++) {
    if (t <= RAMP[i][0]) {
      const [t0, c0] = RAMP[i - 1], [t1, c1] = RAMP[i];
      return out.copy(c0).lerp(c1, (t - t0) / (t1 - t0));
    }
  }
  return out.copy(RAMP[RAMP.length - 1][1]);
}

/**
 * Liquidity heatmap: one flat tile per voxel on the back wall, colored by volume,
 * plus a white line through each bar's close so price stays readable.
 */
export function buildHeatmap(voxels, candles, { priceToY, colW, rowH }) {
  const geo = new THREE.BoxGeometry(colW, rowH, 0.2);
  geo.translate(0, 0, 0.1);
  const tiles = new THREE.InstancedMesh(geo, new THREE.MeshBasicMaterial(), voxels.length);
  const m = new THREE.Matrix4();
  const color = new THREE.Color();
  voxels.forEach((v, i) => {
    m.makeTranslation(v.x * colW, v.z * rowH, 0);
    tiles.setMatrixAt(i, m);
    tiles.setColorAt(i, ramp(Math.sqrt(v.normVolume), color)); // sqrt lifts mid volumes
  });
  tiles.instanceMatrix.needsUpdate = true;
  tiles.instanceColor.needsUpdate = true;
  tiles.computeBoundingBox();
  tiles.computeBoundingSphere();

  const pts = candles.map((c) => new THREE.Vector3(c.x * colW, priceToY(c.close), 0.45));
  const lineGeo = new THREE.BufferGeometry().setFromPoints(pts);
  const closeLine = new THREE.Line(lineGeo, new THREE.LineBasicMaterial({ color: 0xffffff }));

  const group = new THREE.Group();
  group.add(tiles, closeLine);
  return { group, tiles, closeLine };
}
