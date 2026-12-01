// src/engine/sceneManager.js
// Owner: Javier. Core Three.js scene, InstancedMesh voxel terrain, FVG boxes,
// price/time axes, camera presets, and grid/FVG toggles. The HUD (uiManager)
// and VoxelRaycaster call into this class; Kai's shaders and Wahid's MarketData plug in.
//
// LAYOUT (reads like a normal chart from the front):
//   world X = time      (voxel.x, left -> right)
//   world Y = price     (voxel.z price row, bottom -> top)
//   world Z = volume    (bars extrude toward the viewer, length = volume)
// Modes (HUD MODE dropdown): 'candle' = 3D candles (depth = bar volume, default),
// 'voxel' = footprint (volume at every price per bar), 'heatmap' = liquidity heatmap.
// Session levels (POC, value area high/low) are drawn across the chart in every mode.
// Right of the chart: session volume profile (total volume per price).
// Camera presets: FRONT = footprint chart, SIDE = price vs volume,
// TOP = volume over time, ISO = angled 3D view of all three.
import * as THREE from '../../js/three.module.js';
import { OrbitControls } from '../../js/OrbitControls.js';
import { CSS2DRenderer, CSS2DObject } from '../../js/renderers/CSS2DRenderer.js';
import { EffectComposer } from '../../js/postprocessing/EffectComposer.js';
import { RenderPass } from '../../js/postprocessing/RenderPass.js';
import { UnrealBloomPass } from '../../js/postprocessing/UnrealBloomPass.js';
import { OutputPass } from '../../js/postprocessing/OutputPass.js';
import { createVoxelMaterial } from '../shaders/voxelShader.js';
import { createFVGMaterial } from '../shaders/fvgShader.js';
import { detectFVGs } from '../logic/fvgDetector.js';
import { aggregateTimeframe, TF_MINUTES } from './timeframe.js';
import { deriveCandles, buildCandles, buildHeatmap, STANDOFF } from './layers.js';
import { addProximityGlow, createOrb, createLaser } from './effects.js';
import { THREEx } from '../../js/KeyboardState.js';

const COL_W = 1.0;        // default world width of one time column (scaled per timeframe)
const ROW_H = 0.6;        // default world height of one price row (auto-fitted per dataset)
const TARGET_ASPECT = 2.6; // chart width : height the row height is fitted to
const GAP = 0.12;         // gap between neighbouring cells
const MIN_DEPTH = 0.15;   // so tiny volume is still visible
const MAX_DEPTH = 14.0;   // bar length at normVolume = 1
const CANDLE_MAX_DEPTH = 10.0; // depth of the highest-volume candle
const VALUE_AREA = 0.7;   // value area = price range holding 70% of session volume
const BG_COLOR = 0x05080f;
const CAMERA_TWEEN_SECONDS = 0.6;
const PROFILE_GAP = 7.0;  // space between the chart and the volume profile (price axis sits here)
const PROFILE_LEN = 12.0; // length of the longest profile bar
const REPLAY_SECONDS = 30; // a full session replays in this many seconds at 1x
const FOLLOW_COLS = 90;    // during playback the camera shows this many of the newest bars
const LABEL_SPACE = 10.0; // room for the POC/VAH/VAL price labels right of the profile
const HUD_LEFT_PX = 250;  // width covered by the HUD side panel; chart is shifted right of it

export class SceneManager {
  constructor(renderer, canvas) {
    this.renderer = renderer;
    this.canvas = canvas;
    this.renderer.setClearColor(BG_COLOR);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(BG_COLOR);

    // Narrow FOV from farther back: keeps real perspective depth but the grid and
    // axes barely skew (a middle ground between perspective and orthographic)
    this.camera = new THREE.PerspectiveCamera(28, window.innerWidth / window.innerHeight, 0.1, 5000);
    this.camera.position.set(0, 20, 120);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.screenSpacePanning = true;

    // HTML labels for the price/time axes (crisp text, matches HUD font)
    this.labelRenderer = new CSS2DRenderer();
    Object.assign(this.labelRenderer.domElement.style, {
      position: 'fixed', inset: '0', pointerEvents: 'none', zIndex: '5',
    });
    document.body.appendChild(this.labelRenderer.domElement);

    this._setupLights();

    // Everything data-related lives in dataRoot, which gets centered on the origin
    this.dataRoot = new THREE.Group();
    this.terrainGroup = new THREE.Group();
    this.fvgGroup = new THREE.Group();
    this.priceGroup = new THREE.Group();   // POC line + session volume profile
    this.priceAxis = new THREE.Group();    // price labels
    this.timeAxis = new THREE.Group();     // time labels
    this.gridHelper = null;                // back wall grid (toggled by GRID)
    this.candleGroup = new THREE.Group();
    this.heatmapGroup = new THREE.Group();
    this.levelsGroup = new THREE.Group();  // POC / VAH / VAL lines across the chart
    this.dataRoot.add(this.candleGroup, this.heatmapGroup, this.levelsGroup);
    this.dataRoot.add(this.terrainGroup, this.fvgGroup, this.priceGroup, this.priceAxis, this.timeAxis);
    this.scene.add(this.dataRoot);

    // A1 orb at the current price + shared uniforms for the proximity glow
    this._prox = { uOrbPos: { value: new THREE.Vector3(1e6, 1e6, 1e6) }, uProxRange: { value: 2.5 } };
    this.orb = createOrb();
    this.dataRoot.add(this.orb.group);
    // A3 measuring laser (lives in world space; targets are converted from data space)
    this.laser = createLaser();
    this.scene.add(this.laser.mesh, this.laser.label);
    this._measureIdx = -1;
    this._setupKeyboard();

    this.voxelMesh = null;
    this.voxels = [];
    this.rowH = ROW_H;
    this.colW = COL_W;

    // Data / timeframe / replay state
    this.sourceData = null;     // the 1-minute MarketData as loaded
    this.mode = 'candle';
    this.timeframe = '5m'; // opening shot: 5M fills the frame and has a readable silhouette
    this.numCols = 0;
    this.colStart = [];         // colStart[c] = index of the first voxel in column c
    this.revealCols = 0;        // how many columns are currently shown (float while playing)
    this.playing = false;
    this.playbackSpeed = 1;
    this._lastRevealK = -1;
    this._listeners = { rebuild: [], progress: [], playbackEnd: [], playState: [] };
    this.fvgMaterials = [];
    this.bounds = { center: new THREE.Vector3(), size: new THREE.Vector3(40, 30, MAX_DEPTH) };

    this._tween = null;
    this._updateCallbacks = [];
    this.clock = new THREE.Clock();

    this._setupBloom();
    this._onResize = this._onResize.bind(this);
    window.addEventListener('resize', this._onResize);
    this._onResize();
  }

  // ------------------------------------------------------------ data / TF

  /**
   * Main entry point for data. Takes 1-minute MarketData ({ voxels, imbalances })
   * and builds everything at the current timeframe. Returns the voxel InstancedMesh.
   */
  loadMarketData(data) {
    this.sourceData = data;
    this.revealCols = Infinity; // show the full session after a load
    return this._applyData(true);
  }

  /** @param {'1m'|'5m'|'15m'} tf  re-buckets the loaded data, keeps the replay position */
  setTimeframe(tf) {
    if (!TF_MINUTES[tf] || !this.sourceData) return;
    const pct = this.getProgress();
    this.timeframe = tf;
    this._applyData(false, pct);
    // Re-frame for the new number of columns, keeping the current camera angle
    if (this.playing) this._startFollow();
    else this.setCameraPreset(this._preset || 'iso', true);
  }

  /** Fires with (mesh, records) whenever the hover target changes (load, TF or mode change). */
  onRebuild(fn) { this._listeners.rebuild.push(fn); }

  _applyData(resetCamera, keepPct = null) {
    const agg = aggregateTimeframe(this.sourceData, TF_MINUTES[this.timeframe]);
    // Sorted by time then price, so "first N voxels" = "first N columns" for replay.
    // Ids are re-assigned to the sorted index, which is what the raycaster/tooltip use.
    const voxels = [...agg.voxels]
      .sort((a, b) => a.x - b.x || a.z - b.z)
      .map((v, i) => ({ ...v, id: i }));

    const candles = [...(agg.candles || deriveCandles(voxels))].sort((a, b) => a.x - b.x);

    this.buildTerrain(voxels, resetCamera);
    this._buildModeLayers(candles);
    this.buildFVGs(detectFVGs(candles));

    this.revealCols = keepPct == null ? Math.min(this.revealCols, this.numCols) : (keepPct / 100) * this.numCols;
    this._lastRevealK = -1;
    this._applyReveal();

    this._emitRebuild();
    return this.getRaycastTarget().mesh;
  }

  // -------------------------------------------------------------- modes

  /** @param {'candle'|'voxel'|'heatmap'} mode */
  setMode(mode) {
    if (!['candle', 'voxel', 'heatmap'].includes(mode)) return;
    this.mode = mode;
    this._applyMode();
    this._emitRebuild(); // hover target changes with the mode
  }

  /** The mesh + per-instance records the raycaster/tooltip should use in the current mode. */
  getRaycastTarget() {
    if (this.mode === 'candle' && this._candles) return { mesh: this._candles.bodies, records: this._candles.records };
    if (this.mode === 'heatmap' && this._heat) return { mesh: this._heat.tiles, records: this.voxels };
    return { mesh: this.voxelMesh, records: this.voxels };
  }

  _emitRebuild() {
    const { mesh, records } = this.getRaycastTarget();
    for (const fn of this._listeners.rebuild) fn(mesh, records);
  }

  _applyMode() {
    const m = this.mode;
    this.terrainGroup.visible = m === 'voxel';
    if (this._pocTube) this._pocTube.visible = m === 'voxel';
    this.candleGroup.visible = m === 'candle';
    this.heatmapGroup.visible = m === 'heatmap';
  }

  _buildModeLayers(candles) {
    for (const grp of [this.candleGroup, this.heatmapGroup]) {
      grp.traverse((o) => { o.geometry?.dispose(); o.material?.dispose(); o.dispose?.(); });
      grp.clear();
    }
    this.candles = candles;
    // candleStart[c] = number of candles with x < c (for replay)
    this._candleStart = new Array(this.numCols + 1).fill(candles.length);
    for (let i = candles.length - 1; i >= 0; i--) this._candleStart[candles[i].x] = i;
    for (let c = this.numCols - 1; c >= 0; c--) {
      if (this._candleStart[c] > this._candleStart[c + 1]) this._candleStart[c] = this._candleStart[c + 1];
    }

    const opts = { priceToY: this.priceToY, colW: this.colW, rowH: this.rowH, minDepth: 0.4, maxDepth: CANDLE_MAX_DEPTH };
    this._candles = buildCandles(candles, opts);
    this.candleGroup.add(this._candles.group);
    this._heat = buildHeatmap(this.voxels, candles, opts);
    this.heatmapGroup.add(this._heat.group);
    this._applyMode();
  }

  // ---------------------------------------------------------------- replay

  /** Play/pause the session replay. Playing from the end restarts at the first bar. */
  setPlaying(playing) {
    const restart = playing && this.revealCols >= this.numCols;
    if (restart) {
      this.revealCols = 0;
      this._applyReveal();
    }
    this.playing = !!playing;
    if (!this.playing) return;
    if (restart) {
      // Opening move: start on the flat, readable chart, then ease into the 3D angle
      // while the first candles form
      const angle = this._preset && this._preset !== 'front' ? this._preset : 'iso';
      this.setCameraPreset('front', true);
      this._nextTweenSeconds = 3.0;
      this.setCameraPreset(angle);
    } else {
      this._startFollow();
    }
  }

  /** 1 = full session in REPLAY_SECONDS, 2 = twice as fast, ... */
  setPlaybackSpeed(mult) { this.playbackSpeed = Math.max(0.1, mult); }

  /** Shows only the first pct% of the session (scrubbing). */
  setTimelineProgress(pct) {
    this._restoreForming();
    this.revealCols = (Math.max(0, Math.min(100, pct)) / 100) * this.numCols;
    this._applyReveal();
  }

  getProgress() {
    return this.numCols ? (Math.min(this.revealCols, this.numCols) / this.numCols) * 100 : 100;
  }

  /** Fires with (pct 0..100, timestamp of the newest visible bar) as the replay moves. */
  onProgress(fn) { this._listeners.progress.push(fn); }

  /** Fires when playback reaches the last bar and stops. */
  onPlaybackEnd(fn) { this._listeners.playbackEnd.push(fn); }

  // Shows the first k columns: terrain, POC line, profile, FVGs and the price marker
  // all update together, so a replay looks like bars arriving live.
  _applyReveal() {
    if (!this.voxelMesh) return;
    const k = Math.max(0, Math.min(this.numCols, Math.floor(this.revealCols + 1e-6)));
    if (k === this._lastRevealK) return;
    this._lastRevealK = k;
    this._restoreForming();

    this.voxelMesh.count = this.colStart[k];
    const nc = this._candleStart ? this._candleStart[k] : 0;
    if (this._candles) { this._candles.bodies.count = nc; this._candles.wicks.count = nc; }
    if (this._heat) { this._heat.tiles.count = this.colStart[k]; this._heat.closeLine.geometry.setDrawRange(0, nc); }

    // POC line: draw the tube only up to column k
    if (this._pocTube) {
      const frac = k <= 1 ? 0 : this._pocFrac[Math.min(k - 1, this._pocFrac.length - 1)];
      const { tubular, radial } = this._pocTube.userData;
      this._pocTube.geometry.setDrawRange(0, Math.floor(frac * tubular) * radial * 6);
    }

    // The price axis, profile and price marker sit at the "now" edge of the chart
    const edgeCol = Math.max(k, Math.min(this.numCols, FOLLOW_COLS));
    this._updateVolumeProfile(this.colStart[k], (Math.max(k, 1) - 0.5) * this.colW);

    // FVGs appear once formed and stretch right until price fills them.
    // Filled gaps stay visible but faded, so you can review which gaps got respected.
    for (const box of this.fvgGroup.children) {
      const g = box.userData.fvg;
      box.visible = k > g.endX;
      const filled = g.filledX != null && g.filledX < k;
      const end = filled ? g.filledX : Math.max(g.endX, k - 1);
      const width = Math.max(1, end - g.startX + 1) * this.colW;
      box.scale.x = width;
      box.position.x = g.startX * this.colW - this.colW / 2 + width / 2;
      if (box.material.isMeshBasicMaterial) box.material.opacity = filled ? 0.07 : 0.2;
    }

    const edgeShift = (edgeCol - this.numCols) * this.colW;
    this.priceAxis.position.x = edgeShift;
    if (this._profile) this._profile.mesh.position.x = edgeShift;
    const pos = this._lastMarker.geometry.attributes.position;
    pos.setX(1, (edgeCol - 0.5) * this.colW + PROFILE_GAP * 0.15);
    pos.needsUpdate = true;
    this._lastMarker.computeLineDistances();
    this._stepFollow(k);

    // Price marker at the newest bar's close
    const last = nc > 0 ? this.candles[nc - 1] : null;
    this._lastMarker.visible = !!last;
    if (last) {
      const y = this.priceToY(last.close);
      this._lastMarker.position.y = y;
      this._lastLabel.position.y = y;
      this._lastLabel.element.textContent = `▶ ${last.close.toFixed(2)}`;
      this._lastLabel.element.style.background = last.close >= last.open ? '#00ff9d' : '#ff2a5f';
      this._placeOrb(last.x, last.close);
    } else {
      this.orb.group.visible = false;
    }
    this._lastLabel.visible = !!last && this._showPrice !== false;

    const ts = last ? last.timestamp : '';
    const pct = this.getProgress();
    for (const fn of this._listeners.progress) fn(pct, ts);
  }

  _stepPlayback(dt) {
    if (!this.playing || !this.numCols) return;
    this.revealCols += dt * (this.numCols / REPLAY_SECONDS) * this.playbackSpeed;
    if (this.revealCols >= this.numCols) {
      this.revealCols = this.numCols;
      this.playing = false;
      this._applyReveal();
      for (const fn of this._listeners.playbackEnd) fn();
      this._emitPlayState();
      return;
    }
    this._applyReveal();
    this._updateForming();
  }

  // The candle for the bar being replayed grows every frame. On 5M/15M it is built from
  // the real 1-minute candles inside it (so the wick extends when a new high/low prints);
  // within a single minute, or on 1M, the growth is interpolated (a stylized reveal).
  _updateForming() {
    if (!this._candles || !this.playing) return;
    const k = Math.floor(this.revealCols);
    if (k >= this.numCols) return;
    const idx = this._candleStart[k];
    const full = this.candles[idx];
    if (!full || full.x !== k) return;

    const partial = this._partialCandle(full, k, this.revealCols - k);
    this._candles.setCandle(idx, partial);
    this._formingIdx = idx;
    this._candles.bodies.count = this._candles.wicks.count = idx + 1;

    const y = this.priceToY(partial.close);
    this._lastMarker.visible = true;
    this._lastMarker.position.y = y;
    this._lastLabel.position.y = y;
    this._lastLabel.visible = this._showPrice !== false;
    this._lastLabel.element.textContent = `\u25B6 ${partial.close.toFixed(2)}`;
    this._lastLabel.element.style.background = partial.close >= partial.open ? '#00ff9d' : '#ff2a5f';
    this._placeOrb(full.x, partial.close);
  }

  // ------------------------------------------------- orb / laser / keyboard

  // The orb sits just in front of the newest candle at its (forming) close
  _placeOrb(col, price) {
    this.orb.group.position.set(col * this.colW, this.priceToY(price), STANDOFF + CANDLE_MAX_DEPTH * 0.55);
    this.orb.group.visible = true;
    this._orbCol = col;
    this._orbPrice = price;
  }

  /**
   * Point the measuring laser at a hovered bar (index into the current raycast records),
   * or pass -1 to hide it. Shows the move from that bar to now, in points and bars.
   */
  setMeasureTarget(index) {
    this._measureIdx = index == null ? -1 : index;
  }

  _updateMeasure() {
    const i = this._measureIdx;
    if (i < 0 || !this.orb.group.visible) { this.laser.hide(); return; }
    const rec = this.mode === 'candle' ? this.candles[i] : this.voxels[i];
    if (!rec) { this.laser.hide(); return; }
    const price = this.mode === 'candle' ? rec.close : rec.price;

    // Data space -> world space (the same local-to-world step as A3's lasers)
    const to = this.dataRoot.localToWorld(new THREE.Vector3(rec.x * this.colW, this.priceToY(price), STANDOFF + 1.0));
    const from = this.orb.group.getWorldPosition(new THREE.Vector3());
    const move = this._orbPrice - price;
    const bars = this._orbCol - rec.x;
    const mins = bars * TF_MINUTES[this.timeframe];
    const ago = mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`;
    const text = `${move >= 0 ? '+' : ''}${move.toFixed(2)} pts \u00b7 ${bars} bars (${ago}) ago`;
    this.laser.aim(from, to, text, move >= 0 ? '#00ff9d' : '#ff2a5f');
  }

  /** Fires with (playing) whenever play/pause changes from inside the engine (keyboard, end of replay). */
  onPlayStateChange(fn) { this._listeners.playState.push(fn); }
  _emitPlayState() { for (const fn of this._listeners.playState) fn(this.playing); }

  // Keyboard control (A1 used THREEx.KeyboardState to move the orb):
  //   Left / Right = step one bar back / forward (hold to repeat), Shift = 5 bars at a time,
  //   Space = play / pause. Steps use keydown events so quick taps are never missed;
  //   KeyboardState is polled for the Shift modifier.
  // True while a HUD input/dropdown has focus, so keys aren't also used as camera/replay controls
  _typing() {
    return ['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName);
  }

  _setupKeyboard() {
    this.keyboard = new THREEx.KeyboardState();
    const typing = () => this._typing();
    window.addEventListener('keydown', (e) => {
      if (typing() || !this.numCols) return;
      if (e.code === 'Space') {
        e.preventDefault(); // don't also "click" a focused HUD button
        if (!e.repeat) { this.setPlaying(!this.playing); this._emitPlayState(); }
      } else if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') {
        e.preventDefault();
        const n = this.keyboard.pressed('shift') ? 5 : 1;
        this._stepBar(e.code === 'ArrowLeft' ? -n : n);
      }
    }, true);
    window.addEventListener('keyup', (e) => { if (e.code === 'Space' && !typing()) e.preventDefault(); }, true);
  }

  _stepBar(dir) {
    if (this.playing) { this.playing = false; this._emitPlayState(); }
    this._restoreForming();
    const k = Math.round(Math.min(this.revealCols, this.numCols)) + dir;
    this.revealCols = Math.max(1, Math.min(this.numCols, k));
    this._applyReveal();
  }

  _partialCandle(full, k, f) {
    const grow = (c, t) => {
      const e = t * t * (3 - 2 * t);
      const close = c.open + (c.close - c.open) * e;
      return {
        ...c,
        close,
        high: Math.max(c.open, close) + (c.high - Math.max(c.open, c.close)) * e,
        low: Math.min(c.open, close) - (Math.min(c.open, c.close) - c.low) * e,
        volume: c.volume * e,
      };
    };
    const factor = TF_MINUTES[this.timeframe];
    const src = this.sourceData?.candles;
    if (factor <= 1 || !src) return grow(full, f);

    if (!this._srcByX || this._srcByXFor !== src) {
      this._srcByX = new Map(src.map((c) => [c.x, c]));
      this._srcByXFor = src;
    }
    const t = f * factor;
    const done = Math.floor(t);
    const start = k * factor;
    const parts = [];
    for (let i = 0; i < done; i++) { const c = this._srcByX.get(start + i); if (c) parts.push(c); }
    const cur = this._srcByX.get(start + done);
    if (cur) parts.push(grow(cur, t - done));
    if (!parts.length) return grow(full, 0);
    return {
      ...full,
      open: parts[0].open,
      close: parts[parts.length - 1].close,
      high: Math.max(...parts.map((c) => c.high)),
      low: Math.min(...parts.map((c) => c.low)),
      volume: parts.reduce((a, c) => a + c.volume, 0),
    };
  }

  _restoreForming() {
    if (this._formingIdx != null && this._candles && this.candles[this._formingIdx]) {
      this._candles.setCandle(this._formingIdx, this.candles[this._formingIdx]);
    }
    this._formingIdx = null;
  }

  // ---------------------------------------------------------------- terrain

  /**
   * Builds the voxel terrain as ONE InstancedMesh (one draw call for every voxel),
   * plus the price/time axes, POC line and session volume profile.
   * @param {Array<{id:number,x:number,z:number,volume:number,normVolume:number,
   *                delta:number,price:number,timestamp:string}>} voxels
   *   x = time column index, z = price row index (both start at 0)
   */
  buildTerrain(voxels, resetCamera = true) {
    this._disposeTerrain();
    this.voxels = voxels;
    const count = voxels.length;
    if (count === 0) return null;

    // Fit row height so the chart isn't a thin strip (wide sessions, narrow price range)
    // Column width scales so 5m/15m charts are as wide on screen as a 90-bar window,
    // and row height is fitted to that window (not the whole session)
    let cols = 0, rows = 0;
    for (const v of voxels) { if (v.x > cols) cols = v.x; if (v.z > rows) rows = v.z; }
    const windowCols = Math.min(cols + 1, FOLLOW_COLS);
    this.colW = THREE.MathUtils.clamp(FOLLOW_COLS / windowCols, 1, 4);
    this.rowH = THREE.MathUtils.clamp((windowCols * this.colW) / ((rows + 1) * TARGET_ASPECT), 0.3, 2.5);

    // Price <-> row mapping (rows are evenly spaced: price = basePrice + z * rowPoints)
    const a = voxels[0];
    const b = voxels.find((v) => v.z !== a.z) || a;
    const rowPoints = b.z !== a.z ? (b.price - a.price) / (b.z - a.z) : 1;
    const basePrice = a.price - a.z * rowPoints;
    this.priceToY = (p) => ((p - basePrice) / rowPoints) * this.rowH;
    this.yToPrice = (y) => basePrice + (y / this.rowH) * rowPoints;
    this._prox.uProxRange.value = this.rowH * 3.5; // "near" = within ~3-4 price rows

    // Unit box, pivot at its back face so Z-scale grows toward the viewer
    const geometry = new THREE.BoxGeometry(this.colW - GAP, this.rowH - GAP * 0.5, 1);
    geometry.translate(0, 0, 0.5);

    const material = createVoxelMaterial();
    const mesh = new THREE.InstancedMesh(geometry, material, count);
    mesh.castShadow = true;

    const aNormVolume = new Float32Array(count);
    const aDelta = new Float32Array(count);
    const aInstanceId = new Float32Array(count);

    const matrix = new THREE.Matrix4();
    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const scale = new THREE.Vector3();

    let maxX = 0, maxRow = 0;
    for (let i = 0; i < count; i++) {
      const v = voxels[i];
      pos.set(v.x * this.colW, v.z * this.rowH, 0);
      scale.set(1, 1, MIN_DEPTH + v.normVolume * (MAX_DEPTH - MIN_DEPTH));
      matrix.compose(pos, quat, scale);
      mesh.setMatrixAt(i, matrix);

      aNormVolume[i] = v.normVolume;
      aDelta[i] = v.delta;
      // Instance index, NOT voxel.id: the raycaster reports hits[0].instanceId
      // (the index) and writes it to uHighlightId, so these must match.
      aInstanceId[i] = i;

      if (v.x > maxX) maxX = v.x;
      if (v.z > maxRow) maxRow = v.z;
    }

    geometry.setAttribute('aNormVolume', new THREE.InstancedBufferAttribute(aNormVolume, 1));
    geometry.setAttribute('aDelta', new THREE.InstancedBufferAttribute(aDelta, 1));
    geometry.setAttribute('aInstanceId', new THREE.InstancedBufferAttribute(aInstanceId, 1));
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingBox();
    mesh.computeBoundingSphere();
    this.terrainGroup.add(mesh);
    this.voxelMesh = mesh;

    // Center the chart on the origin
    const width = (maxX + 1) * this.colW;
    const height = (maxRow + 1) * this.rowH;
    this.dataRoot.position.set(-(width - this.colW) / 2, -(height - this.rowH) / 2, 0);
    this.bounds.size.set(width + PROFILE_GAP + PROFILE_LEN + LABEL_SPACE, height, MAX_DEPTH);
    this.dataRoot.position.x -= (PROFILE_GAP + PROFILE_LEN + LABEL_SPACE) / 2;
    this.bounds.center.set(0, 0, MAX_DEPTH * 0.25);

    // colStart[c] = first voxel index in column c (voxels are sorted by x)
    this.numCols = maxX + 1;
    this.colStart = new Array(this.numCols + 1).fill(count);
    for (let i = count - 1; i >= 0; i--) this.colStart[voxels[i].x] = i;
    for (let c = this.numCols - 1; c >= 0; c--) {
      if (this.colStart[c] > this.colStart[c + 1]) this.colStart[c] = this.colStart[c + 1];
    }

    this._buildPricePath(voxels, maxX);
    this._buildVolumeProfile(voxels, maxX, maxRow);
    this._buildAxes(voxels, maxX, maxRow);
    this._buildLastMarker(width);
    this._rebuildGrid(width, height);

    this._fitShadowCamera();
    if (resetCamera) this.setCameraPreset('iso', true);
    return mesh;
  }

  // ------------------------------------------------------------------- FVGs

  /**
   * One translucent box per Fair Value Gap: spans its time columns and price rows,
   * sitting just in front of the back wall like a highlighted zone on a 2D chart.
   * @param {Array<{startX:number,endX:number,minPriceZ:number,maxPriceZ:number,
   *                heightY:number,type:'bullish'|'bearish'}>} imbalances
   *   startX/endX = time columns, minPriceZ/maxPriceZ = price rows (same units as voxels),
   *   heightY = 0..1, how far the zone extends toward the viewer
   */
  buildFVGs(imbalances = []) {
    this._disposeFVGs();
    const lastCol = this.voxels.length ? Math.max(...this.voxels.map((v) => v.x)) : 0;

    for (const g of imbalances) {
      // A gap stays relevant until price fills it, so extend it to the right edge
      const endX = Math.max(g.endX, lastCol);
      const width = (endX - g.startX + 1) * this.colW;
      // Exact prices if the detector gives them, otherwise whole price rows
      const yLo = g.minPrice != null ? this.priceToY(g.minPrice) : (g.minPriceZ - 0.5) * this.rowH;
      const yHi = g.maxPrice != null ? this.priceToY(g.maxPrice) : (g.maxPriceZ + 0.5) * this.rowH;
      const height = Math.max(0.05, yHi - yLo);
      const depth = 0.1; // hugs the back wall like a shaded zone on a 2D chart

      // Unit width: _applyReveal() scales it as bars arrive during a replay
      const box = new THREE.Mesh(new THREE.BoxGeometry(1, height, depth), this._makeFVGMaterial(g.type));
      box.scale.x = width;
      box.position.set(
        (g.startX + endX) / 2 * this.colW,
        (yLo + yHi) / 2,
        depth / 2
      );
      box.renderOrder = 1;
      box.userData.fvg = g;
      this.fvgGroup.add(box);
    }
    return this.fvgGroup;
  }

  // Uses Kai's shader once it has a real main(); until then a plain translucent
  // material so the zones are still visible during integration.
  _makeFVGMaterial(type) {
    const mat = createFVGMaterial(type);
    if (mat.vertexShader.includes('main') && mat.fragmentShader.includes('main')) {
      this.fvgMaterials.push(mat);
      return mat;
    }
    mat.dispose();
    return addProximityGlow(new THREE.MeshBasicMaterial({
      color: type === 'bullish' ? 0x00ff9d : 0xff2a5f,
      transparent: true,
      opacity: 0.2,
      depthWrite: false,
      side: THREE.DoubleSide,
    }), this._prox, 2.0);
  }

  // ---------------------------------------------------------------- toggles

  toggleFVG(show) {
    this.fvgGroup.visible = !!show;
  }

  toggleGrid(show) {
    this._gridVisible = !!show;
    if (this.gridHelper) this.gridHelper.visible = this._gridVisible;
  }

  /** Turn the glow post-process on/off (e.g. for low-end machines). */
  setBloom(enabled) {
    this.bloomEnabled = !!enabled;
  }

  // ----------------------------------------------------------------- camera

  /**
   * @param {'iso'|'front'|'top'|'side'} preset
   *   front = footprint chart, side = volume vs price, top = volume over time, iso = angled 3D
   * @param {boolean} instant skip the transition
   * @param {{width:number, centerX:number}} [fit] world-space region to frame (default: whole chart)
   */
  setCameraPreset(preset, instant = false, fit = null) {
    this._preset = preset;
    if (!fit && this.numCols > FOLLOW_COLS) {
      // Long sessions: frame the newest FOLLOW_COLS bars (like a live chart) and keep
      // tracking the newest bar while playing or scrubbing. Zoom/pan out to see the rest.
      fit = this._followFit(Math.floor(Math.min(this.revealCols, this.numCols)));
      this._following = true;
      this._followCenterX = fit.centerX;
    } else if (!fit) {
      this._following = false;
    }
    const { center, size } = this.bounds;
    const fitWidth = fit ? fit.width : size.x;
    const cx = fit ? fit.centerX : center.x;
    const fov = THREE.MathUtils.degToRad(this.camera.fov);
    const tanH = Math.tan(fov / 2);
    // Usable screen width excludes the HUD side panel
    const usable = Math.max(0.4, 1 - HUD_LEFT_PX / window.innerWidth);
    const fitH = (size.y / 2) / tanH;
    const fitW = (fitWidth / 2) / (tanH * this.camera.aspect * usable);
    const dist = Math.max(fitH, fitW) * 1.0 + MAX_DEPTH * 0.6;
    // Shift the view so the chart is centered in the area right of the HUD panel
    const shiftX = -(HUD_LEFT_PX / window.innerWidth) * tanH * this.camera.aspect * dist;

    const target = new THREE.Vector3(cx, center.y, center.z);
    let position;
    let showPrice = true, showTime = true;
    switch (preset) {
      case 'front': // plain footprint chart
        target.x += shiftX;
        position = new THREE.Vector3(target.x, 0, dist);
        break;
      case 'side': // from the right at a steep angle: bar length (volume) vs price, profile in front
        target.x += shiftX * 0.5;
        position = new THREE.Vector3(target.x + dist * 0.9, dist * 0.12, dist * 0.55);
        showTime = false;
        break;
      case 'top': { // from above: time vs volume
        const d = Math.max(fitW, 30) + size.y;
        target.set(cx + shiftX, 0, MAX_DEPTH * 0.4);
        position = new THREE.Vector3(cx + shiftX, d, MAX_DEPTH * 0.4 + 0.01);
        showPrice = false;
        break;
      }
      case 'iso':
      default: // mostly front-on so it still reads like a chart, angled to show volume depth
        target.x += shiftX;
        position = new THREE.Vector3(target.x + dist * 0.4, dist * 0.22, dist * 1.08);
        break;
    }
    // CSS2DRenderer ignores parent visibility, so set it on each label
    this._showPrice = showPrice;
    this.priceAxis.children.forEach((l) => { l.visible = showPrice; });
    this.timeAxis.children.forEach((l) => { l.visible = showTime; });

    if (instant) {
      this.camera.position.copy(position);
      this.controls.target.copy(target);
      this.controls.update();
      this._tween = null;
      return;
    }
    this._tween = {
      fromPos: this.camera.position.clone(),
      fromTarget: this.controls.target.clone(),
      toPos: position,
      toTarget: target,
      t: 0,
      duration: this._nextTweenSeconds || CAMERA_TWEEN_SECONDS,
    };
    this._nextTweenSeconds = null;
  }

  resetCamera() {
    this.setCameraPreset('iso');
  }

  // World-space window over the newest FOLLOW_COLS bars (plus the axis/profile at the right edge)
  _followFit(k) {
    const win = Math.min(this.numCols, FOLLOW_COLS);
    const right = Math.max(k, win);                   // right edge column of the window
    const extra = PROFILE_GAP + PROFILE_LEN + LABEL_SPACE;
    const chartCenter = (right - win / 2 - 0.5) * this.colW + extra / 2;
    return { width: win * this.colW + extra, centerX: this.dataRoot.position.x + chartCenter };
  }

  // Slides the camera with the newest bar, like a live chart scrolling
  _stepFollow(k) {
    if (!this._following) return;
    const fit = this._followFit(k);
    const dx = fit.centerX - this._followCenterX;
    if (Math.abs(dx) < 1e-6) return;
    this._followCenterX = fit.centerX;
    this.camera.position.x += dx;
    this.controls.target.x += dx;
    if (this._tween) {
      for (const v of [this._tween.fromPos, this._tween.toPos, this._tween.fromTarget, this._tween.toTarget]) v.x += dx;
    }
  }

  _startFollow() {
    if (this.numCols <= FOLLOW_COLS) { this._following = false; return; }
    const k = Math.floor(this.revealCols);
    const fit = this._followFit(k);
    this.setCameraPreset(this._preset || 'iso', false, fit);
    this._following = true;
    this._followCenterX = fit.centerX;
  }

  // ------------------------------------------------------------------- loop

  /** Register a function to run every frame, e.g. raycaster.update(). */
  onUpdate(fn) {
    this._updateCallbacks.push(fn);
  }

  start() {
    const loop = () => {
      requestAnimationFrame(loop);
      this.update();
    };
    loop();
  }

  update() {
    const dt = this.clock.getDelta();
    const t = this.clock.elapsedTime;

    this._stepCameraTween(dt);
    this._stepPlayback(dt);

    const k = this.keyboard;
    const dx = (k.pressed('d') ? 1 : 0) - (k.pressed('a') ? 1 : 0);   // time
    const dy = (k.pressed('w') ? 1 : 0) - (k.pressed('s') ? 1 : 0);   // price
    const dz = (k.pressed('e') ? 1 : 0) - (k.pressed('q') ? 1 : 0);   // depth
    if ((dx || dy || dz) && !this._typing()) {
      this._tween = null;                                              // cancel a camera-preset tween
      const dist = this.camera.position.distanceTo(this.controls.target);
      const step = dist * 0.2 * dt * (k.pressed('shift') ? 3 : 1);
      const move = new THREE.Vector3(dx, dy, dz).multiplyScalar(step);
      this.camera.position.add(move);
      this.controls.target.add(move);                                  // keep the orbit pivot with it
    }

    this.controls.update();
    if (this.orb.group.visible) this.orb.group.getWorldPosition(this._prox.uOrbPos.value);
    else this._prox.uOrbPos.value.set(1e6, 1e6, 1e6);
    this.laser.material.uniforms.uTime.value = t;
    this._updateMeasure();
    this.keyLight.target.position.copy(this.controls.target);
    this.keyLight.position.copy(this.controls.target).add(this._keyOffset);

    if (this.voxelMesh?.material.uniforms?.uTime) this.voxelMesh.material.uniforms.uTime.value = t;
    for (const m of this.fvgMaterials) if (m.uniforms?.uTime) m.uniforms.uTime.value = t;

    for (const fn of this._updateCallbacks) fn(dt, t);

    if (this.bloomEnabled) this.composer.render(dt);
    else this.renderer.render(this.scene, this.camera);
    this.labelRenderer.render(this.scene, this.camera);
  }

  // -------------------------------------------------------------- internals

  // A glowing line through each column's highest-volume price (point of control),
  // riding on the tip of that bar, so you can follow where the real trading happened.
  _buildPricePath(voxels, maxX) {
    const cols = Array.from({ length: maxX + 1 }, () => ({ pocRow: 0, pocNorm: -1, price: 0, timestamp: '' }));
    for (const v of voxels) {
      const c = cols[v.x];
      if (v.normVolume > c.pocNorm) { c.pocNorm = v.normVolume; c.pocRow = v.z; c.price = v.price; c.timestamp = v.timestamp; }
    }
    // Columns with no data inherit the previous column's POC
    for (let i = 1; i < cols.length; i++) if (cols[i].pocNorm < 0) cols[i] = { ...cols[i - 1] };
    this._pocCols = cols;
    this._pocTube = null;
    const pts = [];
    cols.forEach((c, x) => {
      if (c.pocNorm < 0) return;
      const tip = MIN_DEPTH + c.pocNorm * (MAX_DEPTH - MIN_DEPTH);
      pts.push(new THREE.Vector3(x * this.colW, c.pocRow * this.rowH, tip + 0.15));
    });
    if (pts.length < 2) return;
    // Fraction of the line's length reached at each column, so replay can draw it partially
    const seg = [0];
    for (let i = 1; i < pts.length; i++) seg.push(seg[i - 1] + pts[i].distanceTo(pts[i - 1]));
    this._pocFrac = seg.map((d) => d / seg[seg.length - 1]);

    const tubular = pts.length * 6, radial = 6;
    const curve = new THREE.CatmullRomCurve3(pts, false, 'centripetal');
    const tube = new THREE.Mesh(
      new THREE.TubeGeometry(curve, tubular, 0.09, radial, false),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(0xffd166).multiplyScalar(1.4) })
    );
    tube.userData = { role: 'poc', tubular, radial };
    this._pocTube = tube;
    this.priceGroup.add(tube);
  }

  // Session volume profile: total volume at each price for the whole session,
  // drawn as horizontal bars to the right of the chart. Long bars = high-volume
  // nodes (likely support/resistance); the longest one (session POC) is amber.
  _buildVolumeProfile(voxels, maxX, maxRow) {
    // Shallow lit slabs with a visible gap between price levels, so orbiting the
    // profile shows its individual layers (and it doesn't bloom into a cyan blur)
    const geo = new THREE.BoxGeometry(1, this.rowH * 0.78, 1.6);
    geo.translate(0.5, 0, 0.8 + 0.4); // grows to the right from its left edge, floats off the wall
    const mesh = new THREE.InstancedMesh(geo, new THREE.MeshStandardMaterial({ roughness: 0.55, metalness: 0.1 }), maxRow + 1);
    mesh.castShadow = true;
    mesh.userData.role = 'profile';
    mesh.frustumCulled = false; // instances change size every replay step
    this.priceGroup.add(mesh);
    this._profile = { mesh, rows: maxRow + 1, x0: (maxX + 1) * this.colW + PROFILE_GAP - this.colW / 2 };

    // Session level lines across the chart: POC (solid amber), VAH/VAL (dashed cyan),
    // plus a faint band for the value area. Their labels sit next to the profile.
    const mkLine = (mat) => {
      const g = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]);
      const l = new THREE.Line(g, addProximityGlow(mat, this._prox, 2.5));
      this.levelsGroup.add(l);
      return l;
    };
    const dashed = () => new THREE.LineDashedMaterial({ color: 0x00f0ff, dashSize: 0.8, gapSize: 0.5, transparent: true, opacity: 0.8 });
    const band = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      addProximityGlow(new THREE.MeshBasicMaterial({ color: 0x00f0ff, transparent: true, opacity: 0.035, depthWrite: false }), this._prox, 1.5)
    );
    this.levelsGroup.add(band);
    const mkLabel = (text, color) => {
      const l = makeLabel(text, 0, 0, 0, 'left');
      l.element.style.color = color;
      this.priceAxis.add(l);
      return l;
    };
    this._levels = {
      poc: mkLine(new THREE.LineBasicMaterial({ color: 0xffd166 })),
      vah: mkLine(dashed()),
      val: mkLine(dashed()),
      band,
      pocLabel: mkLabel('POC', '#ffd166'),
      vahLabel: mkLabel('VAH', '#00f0ff'),
      valLabel: mkLabel('VAL', '#00f0ff'),
    };
    this._updateVolumeProfile(voxels.length, (maxX + 0.5) * this.colW);
  }

  // Recomputes the profile and session levels from the first n voxels (bars visible so far).
  // edgeX = chart-space x where the level lines stop (the newest bar).
  _updateVolumeProfile(n, edgeX) {
    const p = this._profile;
    if (!p) return;
    const totals = new Float32Array(p.rows);
    let sum = 0;
    for (let i = 0; i < n; i++) { totals[this.voxels[i].z] += this.voxels[i].volume; sum += this.voxels[i].volume; }
    let max = 0, pocRow = 0;
    for (let r = 0; r < p.rows; r++) if (totals[r] > max) { max = totals[r]; pocRow = r; }

    // Value area: grow outward from the POC, always taking the bigger neighbour, until 70% of volume
    let lo = pocRow, hi = pocRow, acc = max;
    while (acc < sum * VALUE_AREA && (lo > 0 || hi < p.rows - 1)) {
      const down = lo > 0 ? totals[lo - 1] : -1;
      const up = hi < p.rows - 1 ? totals[hi + 1] : -1;
      if (up >= down) acc += totals[++hi]; else acc += totals[--lo];
    }

    const m = new THREE.Matrix4();
    const color = new THREE.Color();
    const tealHi = new THREE.Color(0x3fb5b8);
    for (let r = 0; r < p.rows; r++) {
      const k = max > 0 ? totals[r] / max : 0;
      m.makeScale(Math.max(0.001, k * PROFILE_LEN), 1, 1).setPosition(p.x0, r * this.rowH, 0);
      p.mesh.setMatrixAt(r, m);
      if (max > 0 && r === pocRow) color.set(0xffb347);                    // amber POC
      else if (r >= lo && r <= hi) color.set(0x1f5f68).lerp(tealHi, k);    // value area: muted teal
      else color.set(0x1a2b36).lerp(tealHi, k * 0.35);                     // outside: darker
      p.mesh.setColorAt(r, color);
    }
    p.mesh.instanceMatrix.needsUpdate = true;
    if (p.mesh.instanceColor) p.mesh.instanceColor.needsUpdate = true;

    // Level lines run from the left of the chart to the newest bar
    const L = this._levels;
    const has = max > 0;
    const x0 = -this.colW / 2, x1 = edgeX ?? 0;
    const setLine = (line, y) => {
      const pos = line.geometry.attributes.position;
      pos.setXYZ(0, x0, y, 0.3);
      pos.setXYZ(1, x1, y, 0.3);
      pos.needsUpdate = true;
      line.geometry.computeBoundingSphere();
      if (line.material.isLineDashedMaterial) line.computeLineDistances();
      line.visible = has;
    };
    const yPoc = pocRow * this.rowH;
    const yVah = (hi + 0.5) * this.rowH;
    const yVal = (lo - 0.5) * this.rowH;
    setLine(L.poc, yPoc);
    setLine(L.vah, yVah);
    setLine(L.val, yVal);
    L.band.visible = has;
    L.band.scale.set(Math.max(0.01, x1 - x0), Math.max(0.01, yVah - yVal), 1);
    L.band.position.set((x0 + x1) / 2, (yVah + yVal) / 2, 0.05);

    // Labels sit just right of the profile (they move with the price axis group)
    const lx = p.x0 + PROFILE_LEN + 1.2;
    const show = has && this._showPrice !== false;
    L.pocLabel.position.set(lx, yPoc, 0);
    L.vahLabel.position.set(lx, yVah, 0);
    L.valLabel.position.set(lx, yVal, 0);
    for (const l of [L.pocLabel, L.vahLabel, L.valLabel]) l.visible = show;
    if (has) {
      const priceAt = (y) => this.yToPrice(y).toFixed(2);
      L.pocLabel.element.textContent = `POC ${priceAt(yPoc)}`;
      L.vahLabel.element.textContent = `VAH ${priceAt(yVah)}`;
      L.valLabel.element.textContent = `VAL ${priceAt(yVal)}`;
    }
  }

  // Dashed line across the chart at the newest bar's POC, with its price on the axis
  _buildLastMarker(width) {
    const g = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(-this.colW / 2, 0, 0.2),
      new THREE.Vector3(width - this.colW / 2 + PROFILE_GAP * 0.15, 0, 0.2),
    ]);
    const line = new THREE.Line(g, new THREE.LineDashedMaterial({ color: 0xffffff, dashSize: 0.6, gapSize: 0.4, transparent: true, opacity: 0.7 }));
    line.computeLineDistances();
    this.priceGroup.add(line);
    this._lastMarker = line;

    const label = makeLabel('', width - this.colW / 2 + PROFILE_GAP / 2, 0, 0.3, 'center');
    Object.assign(label.element.style, { color: '#05080f', background: '#e2e8f0', padding: '1px 4px', fontWeight: '700' });
    this.priceAxis.add(label);
    this._lastLabel = label;
  }

  // Price labels on the right (between chart and volume profile, like TradingView), time along the bottom
  _buildAxes(voxels, maxX, maxRow) {
    const priceByRow = new Map();
    const timeByCol = new Map();
    for (const v of voxels) {
      if (!priceByRow.has(v.z)) priceByRow.set(v.z, v.price);
      if (!timeByCol.has(v.x)) timeByCol.set(v.x, v.timestamp);
    }

    const rowStep = niceStep(maxRow + 1, 10);
    for (let r = 0; r <= maxRow; r += rowStep) {
      const price = priceByRow.get(r) ?? interpolatePrice(priceByRow, r);
      if (price == null) continue;
      this.priceAxis.add(makeLabel(price.toFixed(2), (maxX + 0.5) * this.colW + PROFILE_GAP / 2, r * this.rowH, 0.1, 'center'));
    }

    const colStep = niceStep(maxX + 1, 10);
    for (let x = 0; x <= maxX; x += colStep) {
      const ts = timeByCol.get(x);
      if (!ts) continue;
      this.timeAxis.add(makeLabel(String(ts).slice(0, 5), x * this.colW, -this.rowH * 2.5, 0, 'center'));
    }
  }

  // Back-wall grid: horizontal lines at price labels, vertical lines at time labels
  _rebuildGrid(width, height) {
    if (this.gridHelper) {
      this.dataRoot.remove(this.gridHelper);
      this.gridHelper.traverse((o) => { o.geometry?.dispose(); o.material?.dispose(); });
    }
    const group = new THREE.Group();
    const x0 = -this.colW, x1 = width;
    const y0 = -this.rowH, y1 = height;

    // Matte charcoal backplane that catches the candles' shadows. It stays visible
    // when GRID is off (only the lines toggle), so the depth cue doesn't disappear.
    if (this.backplane) {
      this.dataRoot.remove(this.backplane);
      this.backplane.geometry.dispose();
      this.backplane.material.dispose();
    }
    const pad = 4;
    const wall = new THREE.Mesh(
      new THREE.PlaneGeometry(x1 - x0 + pad * 2, y1 - y0 + pad * 2),
      new THREE.MeshStandardMaterial({ color: 0x111a26, roughness: 0.95, metalness: 0 })
    );
    wall.position.set((x0 + x1) / 2 - this.colW / 2, (y0 + y1) / 2 - this.rowH / 2, -0.05);
    wall.receiveShadow = true;
    this.backplane = wall;
    this.dataRoot.add(wall);

    const maxRow = Math.round(height / this.rowH) - 1;
    const maxX = Math.round(width / this.colW) - 1;
    const rowStep = niceStep(maxRow + 1, 10);
    const colStep = niceStep(maxX + 1, 10);
    const pts = [];
    for (let r = 0; r <= maxRow; r += rowStep) pts.push(x0, r * this.rowH, -0.04, x1 - this.colW / 2, r * this.rowH, -0.04);
    for (let x = 0; x <= maxX; x += colStep) pts.push(x * this.colW, y0, -0.04, x * this.colW, y1 - this.rowH / 2, -0.04);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    group.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0x1f3a52 })));

    group.visible = this._gridVisible ?? true;
    this.gridHelper = group;
    this.dataRoot.add(group);
  }

  // Key light from above-left-front casts soft shadows down-right onto the backplane;
  // hemisphere + a cool fill keep the shaded (often red) side faces readable.
  _setupLights() {
    this.scene.add(new THREE.HemisphereLight(0xbfd8ff, 0x20141c, 0.65));
    this.scene.add(new THREE.AmbientLight(0xffffff, 0.12));

    const key = new THREE.DirectionalLight(0xffffff, 1.8);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    key.shadow.bias = -0.0004;
    key.shadow.normalBias = 0.02;
    key.shadow.radius = 3;
    this.scene.add(key, key.target);
    this.keyLight = key;
    this._keyOffset = new THREE.Vector3(-35, 55, 45);

    const fill = new THREE.DirectionalLight(0x6f8fd0, 0.35);
    fill.position.set(60, 10, 40);
    this.scene.add(fill);
  }

  // Shadow camera covers the visible window (the light follows the camera target)
  _fitShadowCamera() {
    const cam = this.keyLight.shadow.camera;
    const w = Math.min(this.bounds.size.x, FOLLOW_COLS * this.colW + PROFILE_GAP + PROFILE_LEN);
    const half = Math.max(w, this.bounds.size.y) / 2 + 15;
    cam.left = -half; cam.right = half; cam.top = half; cam.bottom = -half;
    cam.near = 1; cam.far = 300;
    cam.updateProjectionMatrix();
  }

  _setupBloom() {
    this.composer = new EffectComposer(this.renderer);
    
    // MSAA
    this.composer.renderTarget1.samples = 4;
    this.composer.renderTarget2.samples = 4;

    this.composer.addPass(new RenderPass(this.scene, this.camera));
    // strength, radius, threshold: subtle, only the brightest bars and the hover glow
    this.bloomPass = new UnrealBloomPass(new THREE.Vector2(window.innerWidth, window.innerHeight), 0.3, 0.4, 0.85);
    this.composer.addPass(this.bloomPass);
    this.composer.addPass(new OutputPass());
    this.bloomEnabled = true;
  }

  _stepCameraTween(dt) {
    if (!this._tween) return;
    const tw = this._tween;
    tw.t = Math.min(1, tw.t + dt / tw.duration);
    const k = tw.t * tw.t * (3 - 2 * tw.t); // smoothstep easing
    this.camera.position.lerpVectors(tw.fromPos, tw.toPos, k);
    this.controls.target.lerpVectors(tw.fromTarget, tw.toTarget, k);
    if (tw.t >= 1) this._tween = null;
  }

  _disposeTerrain() {
    if (this.voxelMesh) {
      this.terrainGroup.remove(this.voxelMesh);
      this.voxelMesh.geometry.dispose();
      this.voxelMesh.material.dispose();
      this.voxelMesh.dispose();
      this.voxelMesh = null;
    }
    for (const grp of [this.priceGroup, this.priceAxis, this.timeAxis, this.levelsGroup]) {
      for (const o of [...grp.children]) {
        grp.remove(o);
        o.geometry?.dispose();
        o.material?.dispose();
        o.element?.remove(); // CSS2D labels
      }
    }
  }

  _disposeFVGs() {
    for (const box of [...this.fvgGroup.children]) {
      this.fvgGroup.remove(box);
      box.geometry.dispose();
      box.material.dispose();
    }
    this.fvgMaterials = [];
  }

  _onResize() {
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.renderer.setSize(w, h);
    this.composer?.setSize(w, h);
    this.labelRenderer?.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }
}

// ------------------------------------------------------------------ helpers

function makeLabel(text, x, y, z, align) {
  const el = document.createElement('div');
  el.textContent = text;
  Object.assign(el.style, {
    font: '500 11px "JetBrains Mono", monospace',
    color: '#7f8ea3',
    whiteSpace: 'nowrap',
  });
  const label = new CSS2DObject(el);
  // CSS2DObject.center is the anchor inside the label: (1, .5) = right-aligned, (0, .5) = left
  if (align === 'right') label.center.set(1, 0.5);
  else if (align === 'left') label.center.set(0, 0.5);
  label.position.set(x, y, z);
  return label;
}

// Step size that gives roughly `target` labels across `n` rows/columns
function niceStep(n, target) {
  const raw = Math.max(1, n / target);
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  for (const m of [1, 2, 5, 10]) if (m * pow >= raw) return m * pow;
  return 10 * pow;
}

function interpolatePrice(priceByRow, row) {
  // Rows without any voxel: derive from the nearest known row (rows are evenly spaced)
  let best = null;
  for (const [r, p] of priceByRow) {
    if (best === null || Math.abs(r - row) < Math.abs(best[0] - row)) best = [r, p];
  }
  if (!best) return null;
  const [r1, p1] = best;
  for (const [r2, p2] of priceByRow) {
    if (r2 !== r1) return p1 + ((p2 - p1) / (r2 - r1)) * (row - r1);
  }
  return p1;
}
