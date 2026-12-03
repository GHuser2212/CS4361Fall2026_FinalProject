// src/engine/sceneManager.js
// Owner: Javier. Core Three.js scene, InstancedMesh terrain, iFVG zones, 3D VWAP ribbon,
// OHLC-snapping volumetric crosshair, GPU volume particles, 3D trade lines, and right-edge clipping.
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
import { addProximityGlow, createOrb, createLaser, createCrosshair, createVolumeParticles } from './effects.js';
import { THREEx } from '../../js/KeyboardState.js';

const COL_W = 1.0;
const ROW_H = 0.6;
const TARGET_ASPECT = 2.6;
const GAP = 0.12;
const MIN_DEPTH = 0.15;
const MAX_DEPTH = 14.0;
const CANDLE_MAX_DEPTH = 10.0;
const VALUE_AREA = 0.7;
const BG_COLOR = 0x05080f;
const CAMERA_TWEEN_SECONDS = 0.6;
const PROFILE_GAP = 7.0;
const PROFILE_LEN = 12.0;
const REPLAY_SECONDS = 30;
const FOLLOW_COLS = 90;
const LABEL_SPACE = 10.0;
const HUD_LEFT_PX = 250;

export class SceneManager {
  constructor(renderer, canvas) {
    this.renderer = renderer;
    this.canvas = canvas;
    this.renderer.setClearColor(BG_COLOR);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.localClippingEnabled = true;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(BG_COLOR);

    this.camera = new THREE.PerspectiveCamera(28, window.innerWidth / window.innerHeight, 0.1, 5000);
    this.camera.position.set(0, 20, 120);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.screenSpacePanning = true;

    this.controls.addEventListener('start', () => {
      this._panTargetCols = null;
      this._zoomTargetDist = null;
      this._tween = null;
      if (this.cinematic) this.setCinematic(false);
    });

    this.labelRenderer = new CSS2DRenderer();
    Object.assign(this.labelRenderer.domElement.style, {
      position: 'fixed', inset: '0', pointerEvents: 'none', zIndex: '5',
    });
    document.body.appendChild(this.labelRenderer.domElement);

    this._setupLights();

    this.dataRoot = new THREE.Group();
    this.terrainGroup = new THREE.Group();
    this.fvgGroup = new THREE.Group();
    this.priceGroup = new THREE.Group();
    this.priceAxis = new THREE.Group();
    this.timeAxis = new THREE.Group();
    this.gridHelper = null;
    this.candleGroup = new THREE.Group();
    this.heatmapGroup = new THREE.Group();
    this.levelsGroup = new THREE.Group();
    this.vwapGroup = new THREE.Group();
    this.particleGroup = new THREE.Group();
    this.tradeLinesGroup = new THREE.Group();

    this.dataRoot.add(
      this.candleGroup, this.heatmapGroup, this.levelsGroup,
      this.vwapGroup, this.particleGroup, this.tradeLinesGroup
    );
    this.dataRoot.add(this.terrainGroup, this.fvgGroup, this.priceGroup, this.priceAxis, this.timeAxis);
    this.scene.add(this.dataRoot);

    this._rightClipPlane = new THREE.Plane(new THREE.Vector3(-1, 0, 0), Infinity);
    this._currentEdgeCol = 0;

    this._prox = { uOrbPos: { value: new THREE.Vector3(1e6, 1e6, 1e6) }, uProxRange: { value: 2.5 } };
    this.orb = createOrb();
    this.dataRoot.add(this.orb.group);

    this.crosshair = createCrosshair();
    this.dataRoot.add(this.crosshair.group);

    this.laser = createLaser();
    this.scene.add(this.laser.mesh, this.laser.label);
    this._measureIdx = -1;
    this._measureHitPoint = null;
    this._setupKeyboard();

    this.voxelMesh = null;
    this.voxels = [];
    this.rowH = ROW_H;
    this.colW = COL_W;
    this._chartWidth = 40;
    this._chartHeight = 30;

    this.sourceData = null;
    this.mode = 'candle';
    this.timeframe = '5m';
    this.numCols = 0;
    this.colStart = [];
    this.revealCols = 0;
    this.playing = false;
    this.cinematic = false;
    this._cinematicTime = 0;
    this._vwapVisible = true;
    this.playbackSpeed = 1;
    this._lastRevealK = -1;
    this._listeners = { rebuild: [], progress: [], playbackEnd: [], playState: [], cinematic: [] };
    this.fvgMaterials = [];
    this._particles = null;
    this._vwapTube = null;
    this.bounds = { center: new THREE.Vector3(), size: new THREE.Vector3(40, 30, MAX_DEPTH) };

    this._tween = null;
    this._targetScaleY = 1;
    this._panTargetCols = null;
    this._zoomTargetDist = null;
    this._updateCallbacks = [];
    this.clock = new THREE.Clock();

    this._setupBloom();
    this._onResize = this._onResize.bind(this);
    window.addEventListener('resize', this._onResize);
    this._onResize();
  }

  // ------------------------------------------------------------ data / TF

  loadMarketData(data) {
    this.sourceData = data;
    this.revealCols = Infinity;
    this._panTargetCols = null;
    this.setCinematic(false);
    return this._applyData(true);
  }

  // Swap in new data (e.g. a live-feed tick) without resetting the camera, timeframe,
  // pan or play state. The view stays pinned to the newest bar.
  updateMarketData(data) {
    if (!this.sourceData) return this.loadMarketData(data);
    this.sourceData = data;
    return this._applyData(false, 100);
  }

  setTimeframe(tf) {
    if (!TF_MINUTES[tf] || !this.sourceData) return;
    this.timeframe = tf;
    this.playing = false;
    this.setCinematic(false);
    this._panTargetCols = null;
    this._emitPlayState();
    this.revealCols = Infinity;
    this._applyData(false, 100);
    this.setCameraPreset(this._preset || 'iso', true);
  }

  onRebuild(fn) { this._listeners.rebuild.push(fn); }

  _applyData(resetCamera, keepPct = null) {
    const agg = aggregateTimeframe(this.sourceData, TF_MINUTES[this.timeframe]);
    const voxels = [...agg.voxels]
      .sort((a, b) => a.x - b.x || a.z - b.z)
      .map((v, i) => ({ ...v, id: i }));

    const candles = [...(agg.candles || deriveCandles(voxels))].sort((a, b) => a.x - b.x);

    this.buildTerrain(voxels, resetCamera);
    this._buildModeLayers(candles);
    this._buildVWAPRibbon(candles);
    this._buildParticles(candles);
    this.buildFVGs(detectFVGs(candles));

    this.revealCols = keepPct == null ? Math.min(this.revealCols, this.numCols) : (keepPct / 100) * this.numCols;
    this._lastRevealK = -1;
    this._applyReveal();

    this._emitRebuild();
    return this.getRaycastTarget().mesh;
  }

  getLatestCandle() {
    if (!this.candles?.length) return null;
    const k = Math.max(1, Math.min(this.numCols, Math.floor(this.revealCols + 1e-6)));
    const nc = this._candleStart ? this._candleStart[k] : this.candles.length;
    return nc > 0 ? this.candles[nc - 1] : null;
  }

  getVisibleStats() {
    if (!this.candles?.length) return null;
    const k = Math.max(1, Math.min(this.numCols, Math.floor(this.revealCols + 1e-6)));
    const nc = this._candleStart ? this._candleStart[k] : this.candles.length;
    if (nc <= 0) return null;

    const open = this.candles[0].open;
    const close = this.candles[nc - 1].close;
    let high = -Infinity, low = Infinity, totalVolume = 0, pvSum = 0, netDelta = 0;

    for (let i = 0; i < nc; i++) {
      const bar = this.candles[i];
      if (bar.high > high) high = bar.high;
      if (bar.low < low) low = bar.low;
      const typical = (bar.high + bar.low + bar.close) / 3;
      totalVolume += bar.volume;
      pvSum += typical * bar.volume;
      netDelta += (bar.delta || 0) * bar.volume;
    }

    let activeFVGs = 0;
    for (const box of this.fvgGroup.children) {
      const g = box.userData.fvg;
      if (k > g.endX && (g.filledX == null || g.filledX >= k)) activeFVGs++;
    }

    return {
      open,
      close,
      high,
      low,
      totalVolume,
      changePct: open ? ((close - open) / open) * 100 : 0,
      vwap: totalVolume ? pvSum / totalVolume : close,
      netDelta,
      activeFVGs,
      voxelCount: this.colStart[k] ?? this.voxels.length
    };
  }

  /** Draws 3D horizontal lines on the chart for active Entry, Stop Loss, and Take Profit. */
  setTradeLines({ entry, sl, tp } = {}) {
    for (const o of [...this.tradeLinesGroup.children]) {
      this.tradeLinesGroup.remove(o);
      o.geometry?.dispose();
      o.material?.dispose();
      o.element?.remove();
    }
    if (!this.priceToY || !this.numCols) return;

    const width = this._chartWidth;
    const addLine = (price, color, labelText) => {
      if (price == null || Number.isNaN(price)) return;
      const y = this.priceToY(price);
      const geo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(-this.colW / 2, y, STANDOFF + 2.0),
        new THREE.Vector3(width, y, STANDOFF + 2.0)
      ]);
      const mat = new THREE.LineDashedMaterial({
        color,
        dashSize: 1.0,
        gapSize: 0.5,
        clippingPlanes: [this._rightClipPlane]
      });
      const line = new THREE.Line(geo, mat);
      line.computeLineDistances();
      this.tradeLinesGroup.add(line);

      const lbl = makeLabel(`${labelText} ${price.toFixed(2)}`, (this._currentEdgeCol - 0.5) * this.colW, y, STANDOFF + 2.2, 'right');
      Object.assign(lbl.element.style, {
        color: '#05080f',
        background: `#${new THREE.Color(color).getHexString()}`,
        padding: '1px 5px',
        fontWeight: '700'
      });
      this.tradeLinesGroup.add(lbl);
    };

    if (entry != null) addLine(entry, 0x00f0ff, 'ENTRY');
    if (sl != null) addLine(sl, 0xff2a5f, 'SL');
    if (tp != null) addLine(tp, 0x00ff9d, 'TP');
  }

  // -------------------------------------------------------------- modes

  setMode(mode) {
    if (!['candle', 'voxel', 'heatmap'].includes(mode)) return;
    this.mode = mode;
    this._applyMode();
    this._emitRebuild();
  }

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

  _buildVWAPRibbon(candles) {
    this.vwapGroup.traverse((o) => { o.geometry?.dispose(); o.material?.dispose(); });
    this.vwapGroup.clear();
    this._vwapTube = null;
    if (!candles || candles.length < 2) return;

    let pvSum = 0, volSum = 0;
    const pts = [];
    for (const c of candles) {
      const typical = (c.high + c.low + c.close) / 3;
      pvSum += typical * c.volume;
      volSum += c.volume;
      const vwap = volSum > 0 ? pvSum / volSum : c.close;
      pts.push(new THREE.Vector3(c.x * this.colW, this.priceToY(vwap), STANDOFF + CANDLE_MAX_DEPTH * 0.65));
    }

    const seg = [0];
    for (let i = 1; i < pts.length; i++) seg.push(seg[i - 1] + pts[i].distanceTo(pts[i - 1]));
    const totalLen = seg[seg.length - 1] || 1;
    this._vwapFrac = seg.map((d) => d / totalLen);

    const tubular = Math.min(1800, pts.length * 4), radial = 6;
    const curve = new THREE.CatmullRomCurve3(pts, false, 'centripetal');
    const tube = new THREE.Mesh(
      new THREE.TubeGeometry(curve, tubular, 0.14, radial, false),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(0x00f0ff).multiplyScalar(1.55) })
    );
    tube.userData = { tubular, radial };
    this._vwapTube = tube;
    this.vwapGroup.add(tube);
    this.vwapGroup.visible = this._vwapVisible;
  }

  _buildParticles(candles) {
    this.particleGroup.traverse((o) => { o.geometry?.dispose(); o.material?.dispose(); });
    this.particleGroup.clear();
    this._particles = createVolumeParticles(candles, { priceToY: this.priceToY, colW: this.colW });
    if (this._particles) this.particleGroup.add(this._particles.points);
  }

  // ---------------------------------------------------------------- replay & cinematic

  setPlaying(playing) {
    this._panTargetCols = null;
    const restart = playing && this.revealCols >= this.numCols;
    if (restart) {
      this.revealCols = 0;
      this._applyReveal();
    }
    this.playing = !!playing;
    if (!this.playing) return;
    if (restart) {
      const angle = this._preset && this._preset !== 'front' ? this._preset : 'iso';
      this.setCameraPreset('front', true);
      this._nextTweenSeconds = 3.0;
      this.setCameraPreset(angle);
    } else {
      this._startFollow();
    }
  }

  setCinematic(active) {
    this.cinematic = !!active;
    if (this.cinematic) {
      this._cinematicTime = 0;
      if (!this.playing) {
        this.setPlaying(true);
        this._emitPlayState();
      }
      this._tween = null;
    }
    for (const fn of this._listeners.cinematic) fn(this.cinematic);
  }

  onCinematicChange(fn) { this._listeners.cinematic.push(fn); }

  setPlaybackSpeed(mult) { this.playbackSpeed = Math.max(0.1, mult); }

  setTimelineProgress(pct) {
    this._panTargetCols = null;
    this._restoreForming();
    this.revealCols = (Math.max(0, Math.min(100, pct)) / 100) * this.numCols;
    this._applyReveal();
  }

  getProgress() {
    return this.numCols ? (Math.min(this.revealCols, this.numCols) / this.numCols) * 100 : 100;
  }

  onProgress(fn) { this._listeners.progress.push(fn); }
  onPlaybackEnd(fn) { this._listeners.playbackEnd.push(fn); }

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

    if (this._pocTube) {
      const frac = k <= 1 ? 0 : this._pocFrac[Math.min(k - 1, this._pocFrac.length - 1)];
      const { tubular, radial } = this._pocTube.userData;
      this._pocTube.geometry.setDrawRange(0, Math.floor(frac * tubular) * radial * 6);
    }

    if (this._vwapTube && this._vwapFrac) {
      const frac = nc <= 1 ? 0 : this._vwapFrac[Math.min(nc - 1, this._vwapFrac.length - 1)];
      const { tubular, radial } = this._vwapTube.userData;
      this._vwapTube.geometry.setDrawRange(0, Math.floor(frac * tubular) * radial * 6);
    }

    if (this._particles) {
      this._particles.material.uniforms.uMaxCol.value = k;
    }

    const edgeCol = Math.max(k, Math.min(this.numCols, FOLLOW_COLS));
    this._currentEdgeCol = edgeCol;
    this._updateVolumeProfile(this.colStart[k], (Math.max(k, 1) - 0.5) * this.colW);

    // Rolling window: show only the 8 most recent FVGs relative to current bar k
    const MAX_VISIBLE_FVGS = 8;
    const eligibleFVGs = [];
    for (const box of this.fvgGroup.children) {
      const g = box.userData.fvg;
      if (k > g.endX) {
        eligibleFVGs.push(box);
      } else {
        box.visible = false;
      }
    }

    eligibleFVGs.sort((a, b) => b.userData.fvg.endX - a.userData.fvg.endX);

    for (let i = 0; i < eligibleFVGs.length; i++) {
      const box = eligibleFVGs[i];
      if (i >= MAX_VISIBLE_FVGS) {
        box.visible = false;
        continue;
      }
      box.visible = true;
      const g = box.userData.fvg;
      const inverted = g.invertedX != null && g.invertedX < k;
      const filled = g.filledX != null && g.filledX < k;
      const end = (filled && !inverted) ? g.filledX : Math.max(g.endX, k - 1);
      const width = Math.max(1, end - g.startX + 1) * this.colW;
      box.scale.x = width;
      box.position.x = g.startX * this.colW - this.colW / 2 + width / 2;

      if (box.material.uniforms?.uInverted) {
        box.material.uniforms.uInverted.value = inverted ? 1.0 : 0.0;
        box.material.uniforms.uOpacity.value = inverted ? 0.34 : (filled ? 0.12 : 0.30);
      } else if (box.material.isMeshBasicMaterial) {
        box.material.opacity = filled ? 0.07 : 0.2;
      }
    }

    for (const l of this.timeAxis.children) {
      l.visible = (this._showTime !== false) && (l.userData.col < edgeCol);
    }

    const edgeShift = (edgeCol - this.numCols) * this.colW;
    this.priceAxis.position.x = edgeShift;
    if (this._profile) this._profile.mesh.position.x = edgeShift;
    const pos = this._lastMarker.geometry.attributes.position;
    pos.setX(1, (edgeCol - 0.5) * this.colW + PROFILE_GAP * 0.15);
    pos.needsUpdate = true;
    this._lastMarker.computeLineDistances();
    this._stepFollow(k);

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
    for (const fn of this._listeners.progress) fn(pct, ts, last);
  }

  _stepPlayback(dt) {
    if (!this.playing || !this.numCols) return;
    this.revealCols += dt * (this.numCols / REPLAY_SECONDS) * this.playbackSpeed;
    if (this.revealCols >= this.numCols) {
      if (this.cinematic) {
        this.revealCols = 1;
        this._applyReveal();
        return;
      }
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

  // ------------------------------------------------- orb / laser / OHLC crosshair / keyboard

  _placeOrb(col, price) {
    this.orb.group.position.set(col * this.colW, this.priceToY(price), STANDOFF + CANDLE_MAX_DEPTH * 0.55);
    this.orb.group.visible = true;
    this._orbCol = col;
    this._orbPrice = price;
  }

  setMeasureTarget(index, hitPoint = null) {
    this._measureIdx = index == null ? -1 : index;
    this._measureHitPoint = hitPoint ? hitPoint.clone() : null;
  }

  _updateMeasure() {
    const i = this._measureIdx;
    if (i < 0 || !this.orb.group.visible) {
      this.laser.hide();
      this.crosshair.hide();
      return;
    }
    const rec = this.mode === 'candle' ? this.candles[i] : this.voxels[i];
    if (!rec) {
      this.laser.hide();
      this.crosshair.hide();
      return;
    }

    let price = this.mode === 'candle' ? rec.close : rec.price;
    let snapTag = '';

    // Snap crosshair & laser to the nearest of Open, High, Low, Close on the hovered candle
    if (this.mode === 'candle' && this._measureHitPoint) {
      const localHit = this.dataRoot.worldToLocal(this._measureHitPoint.clone());
      const levels = [
        { tag: 'H', p: rec.high },
        { tag: 'L', p: rec.low },
        { tag: 'O', p: rec.open },
        { tag: 'C', p: rec.close },
      ];
      let best = levels[3];
      let bestDist = Infinity;
      for (const lv of levels) {
        const d = Math.abs(this.priceToY(lv.p) - localHit.y);
        if (d < bestDist) {
          bestDist = d;
          best = lv;
        }
      }
      price = best.p;
      snapTag = `${best.tag} ${price.toFixed(2)} · `;
    }

    const localX = rec.x * this.colW;
    const localY = this.priceToY(price);

    const visibleWidth = (this._currentEdgeCol || this.numCols) * this.colW;
    this.crosshair.setAt(localX, localY, visibleWidth, this._chartHeight, MAX_DEPTH * 0.9);

    const to = this.dataRoot.localToWorld(new THREE.Vector3(localX, localY, STANDOFF + 1.0));
    const from = this.orb.group.getWorldPosition(new THREE.Vector3());
    const move = this._orbPrice - price;
    const bars = this._orbCol - rec.x;
    const mins = bars * TF_MINUTES[this.timeframe];
    const ago = mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`;
    const text = `${snapTag}${move >= 0 ? '+' : ''}${move.toFixed(2)} pts \u00b7 ${bars} bars (${ago})`;
    this.laser.aim(from, to, text, move >= 0 ? '#00ff9d' : '#ff2a5f');
  }

  onPlayStateChange(fn) { this._listeners.playState.push(fn); }
  _emitPlayState() { for (const fn of this._listeners.playState) fn(this.playing); }

  _typing() {
    return ['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName);
  }

  _setupKeyboard() {
    this.keyboard = new THREEx.KeyboardState();
    const typing = () => this._typing();
    window.addEventListener('keydown', (e) => {
      if (typing() || !this.numCols) return;
      if (e.code === 'Space') {
        e.preventDefault();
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
    if (this.cinematic) this.setCinematic(false);
    this._panTargetCols = null;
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
    // Source bar size in minutes (5 for a 5-minute CSV); x is in minutes either way
    const step = Math.max(1, this.sourceData?.meta?.stepMinutes ?? 1);
    if (factor <= step || !src) return grow(full, f);

    // Source bars grouped by column, in time order
    if (!this._srcByCol || this._srcByColFor !== src || this._srcByColFactor !== factor) {
      this._srcByCol = new Map();
      for (const c of [...src].sort((a, b) => a.x - b.x)) {
        const col = Math.floor(c.x / factor);
        if (!this._srcByCol.has(col)) this._srcByCol.set(col, []);
        this._srcByCol.get(col).push(c);
      }
      this._srcByColFor = src;
      this._srcByColFactor = factor;
    }
    const t = f * factor; // minutes elapsed in this column
    const start = k * factor;
    const parts = [];
    for (const c of this._srcByCol.get(k) || []) {
      const m = c.x - start;
      if (m + step <= t) parts.push(c);
      else if (m <= t) parts.push(grow(c, (t - m) / step));
      else break;
    }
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

  buildTerrain(voxels, resetCamera = true) {
    this._disposeTerrain();
    this.voxels = voxels;
    const count = voxels.length;
    if (count === 0) return null;

    let cols = 0, rows = 0;
    for (const v of voxels) { if (v.x > cols) cols = v.x; if (v.z > rows) rows = v.z; }
    const windowCols = Math.min(cols + 1, FOLLOW_COLS);
    this.colW = THREE.MathUtils.clamp(FOLLOW_COLS / windowCols, 1, 4);
    this.rowH = THREE.MathUtils.clamp((windowCols * this.colW) / ((rows + 1) * TARGET_ASPECT), 0.3, 2.5);

    const a = voxels[0];
    const b = voxels.find((v) => v.z !== a.z) || a;
    const rowPoints = b.z !== a.z ? (b.price - a.price) / (b.z - a.z) : 1;
    const basePrice = a.price - a.z * rowPoints;
    this.priceToY = (p) => ((p - basePrice) / rowPoints) * this.rowH;
    this.yToPrice = (y) => basePrice + (y / this.rowH) * rowPoints;
    this._prox.uProxRange.value = this.rowH * 3.5;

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

    const width = (maxX + 1) * this.colW;
    const height = (maxRow + 1) * this.rowH;
    this._chartWidth = width;
    this._chartHeight = height;

    this.dataRoot.position.set(-(width - this.colW) / 2, -(height - this.rowH) / 2, 0);
    this.bounds.size.set(width + PROFILE_GAP + PROFILE_LEN + LABEL_SPACE, height, MAX_DEPTH);
    this.dataRoot.position.x -= (PROFILE_GAP + PROFILE_LEN + LABEL_SPACE) / 2;
    this.bounds.center.set(0, 0, MAX_DEPTH * 0.25);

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

  buildFVGs(imbalances = []) {
    this._disposeFVGs();
    const lastCol = this.voxels.length ? Math.max(...this.voxels.map((v) => v.x)) : 0;

    for (const g of imbalances) {
      const endX = Math.max(g.endX, lastCol);
      const width = (endX - g.startX + 1) * this.colW;
      const yLo = g.minPrice != null ? this.priceToY(g.minPrice) : (g.minPriceZ - 0.5) * this.rowH;
      const yHi = g.maxPrice != null ? this.priceToY(g.maxPrice) : (g.maxPriceZ + 0.5) * this.rowH;
      const height = Math.max(0.05, yHi - yLo);
      const depth = 0.1;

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

  toggleVWAP(show) {
    this._vwapVisible = !!show;
    this.vwapGroup.visible = this._vwapVisible;
  }

  setBloom(enabled) {
    this.bloomEnabled = !!enabled;
  }

  // ----------------------------------------------------------------- camera

  setCameraPreset(preset, instant = false, fit = null) {
    this._preset = preset;
    this._panTargetCols = null;
    this._zoomTargetDist = null;
    if (this.cinematic) this.setCinematic(false);

    if (!fit && this.numCols > FOLLOW_COLS) {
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
    const usable = Math.max(0.4, 1 - HUD_LEFT_PX / window.innerWidth);
    const fitH = (size.y / 2) / tanH;
    const fitW = (fitWidth / 2) / (tanH * this.camera.aspect * usable);
    const dist = Math.max(fitH, fitW) * 1.0 + MAX_DEPTH * 0.6;
    const shiftX = -(HUD_LEFT_PX / window.innerWidth) * tanH * this.camera.aspect * dist;

    const target = new THREE.Vector3(cx, center.y, center.z);
    let position;
    let showPrice = true, showTime = true;
    switch (preset) {
      case 'front':
        target.x += shiftX;
        position = new THREE.Vector3(target.x, 0, dist);
        break;
      case 'side':
        target.x += shiftX * 0.5;
        position = new THREE.Vector3(target.x + dist * 0.9, dist * 0.12, dist * 0.55);
        showTime = false;
        break;
      case 'top': {
        const d = Math.max(fitW, 30) + size.y;
        target.set(cx + shiftX, 0, MAX_DEPTH * 0.4);
        position = new THREE.Vector3(cx + shiftX, d, MAX_DEPTH * 0.4 + 0.01);
        showPrice = false;
        break;
      }
      case 'iso':
      default:
        target.x += shiftX;
        position = new THREE.Vector3(target.x + dist * 0.4, dist * 0.22, dist * 1.08);
        break;
    }
    this._showPrice = showPrice;
    this._showTime = showTime;
    this.priceAxis.children.forEach((l) => { l.visible = showPrice; });
    this.timeAxis.children.forEach((l) => {
      l.visible = showTime && (l.userData.col < (this._currentEdgeCol || this.numCols));
    });

    this._baseZoomDist = position.distanceTo(target);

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

  setPanProgress(pct) {
    if (!this.numCols) return;
    if (this.playing) {
      this.playing = false;
      this._emitPlayState();
    }
    if (this.cinematic) this.setCinematic(false);
    this._tween = null;

    const minCols = this.numCols > FOLLOW_COLS ? FOLLOW_COLS : 1;
    const t = Math.max(0, Math.min(100, pct)) / 100;
    this._panTargetCols = THREE.MathUtils.lerp(minCols, this.numCols, t);

    if (this.numCols > FOLLOW_COLS) {
      this._following = true;
      this._followCenterX = this._followFit(Math.floor(Math.min(this.revealCols, this.numCols))).centerX;
    }
  }

  setZoomLevel(mult) {
    this._tween = null;
    if (!this._baseZoomDist) {
      this._baseZoomDist = this.camera.position.distanceTo(this.controls.target) || 100;
    }
    this._zoomTargetDist = Math.max(5, this._baseZoomDist * mult);
  }

  setYScale(scaleY) {
    if (scaleY != null) this._targetScaleY = scaleY;
  }

  _followFit(k) {
    const win = Math.min(this.numCols, FOLLOW_COLS);
    const right = Math.max(k, win);
    const extra = PROFILE_GAP + PROFILE_LEN + LABEL_SPACE;
    const chartCenter = (right - win / 2 - 0.5) * this.colW + extra / 2;
    return { width: win * this.colW + extra, centerX: this.dataRoot.position.x + chartCenter };
  }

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

    const ease = 1 - Math.exp(-7 * dt);
    this.dataRoot.scale.y += (this._targetScaleY - this.dataRoot.scale.y) * ease;

    if (this._panTargetCols !== null) {
      this.revealCols += (this._panTargetCols - this.revealCols) * ease;
      if (Math.abs(this._panTargetCols - this.revealCols) < 0.05) {
        this.revealCols = this._panTargetCols;
        this._panTargetCols = null;
      }
      this._applyReveal();
    }

    if (this._zoomTargetDist !== null) {
      const dir = new THREE.Vector3().subVectors(this.camera.position, this.controls.target);
      const curDist = dir.length();
      if (curDist > 1e-4) {
        const nextDist = curDist + (this._zoomTargetDist - curDist) * ease;
        dir.normalize().multiplyScalar(nextDist);
        this.camera.position.copy(this.controls.target).add(dir);
        if (Math.abs(this._zoomTargetDist - nextDist) < 0.05) this._zoomTargetDist = null;
      }
    }

    if (this.cinematic) {
      this._cinematicTime += dt;
      const dist = this._baseZoomDist || 120;
      const azim = Math.sin(this._cinematicTime * 0.35) * 0.55;
      const elev = 0.16 + Math.sin(this._cinematicTime * 0.22) * 0.12;
      const desired = new THREE.Vector3(
        this.controls.target.x + Math.sin(azim) * dist * 1.05,
        this.controls.target.y + Math.sin(elev) * dist * 0.9,
        this.controls.target.z + Math.cos(azim) * dist * 1.05
      );
      this.camera.position.lerp(desired, 1 - Math.exp(-2.5 * dt));
    }

    const k = this.keyboard;
    const dx = (k.pressed('d') ? 1 : 0) - (k.pressed('a') ? 1 : 0);
    const dy = (k.pressed('w') ? 1 : 0) - (k.pressed('s') ? 1 : 0);
    const dz = (k.pressed('e') ? 1 : 0) - (k.pressed('q') ? 1 : 0);
    if ((dx || dy || dz) && !this._typing()) {
      this._tween = null;
      this._panTargetCols = null;
      this._zoomTargetDist = null;
      if (this.cinematic) this.setCinematic(false);
      const dist = this.camera.position.distanceTo(this.controls.target);
      const step = dist * 0.2 * dt * (k.pressed('shift') ? 3 : 1);
      const move = new THREE.Vector3(dx, dy, dz).multiplyScalar(step);
      this.camera.position.add(move);
      this.controls.target.add(move);
    }

    this.controls.update();

    if (this.numCols) {
      this.dataRoot.updateMatrixWorld();
      const edgeLocalX = (this._currentEdgeCol - 0.5) * this.colW + PROFILE_GAP * 0.25;
      const edgeWorldX = this.dataRoot.localToWorld(new THREE.Vector3(edgeLocalX, 0, 0)).x;
      this._rightClipPlane.constant = edgeWorldX;
    }

    if (this.orb.group.visible) this.orb.group.getWorldPosition(this._prox.uOrbPos.value);
    else this._prox.uOrbPos.value.set(1e6, 1e6, 1e6);
    this.laser.material.uniforms.uTime.value = t;
    if (this._particles) this._particles.material.uniforms.uTime.value = t;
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

  _buildPricePath(voxels, maxX) {
    const cols = Array.from({ length: maxX + 1 }, () => ({ pocRow: 0, pocNorm: -1, price: 0, timestamp: '' }));
    for (const v of voxels) {
      const c = cols[v.x];
      if (v.normVolume > c.pocNorm) { c.pocNorm = v.normVolume; c.pocRow = v.z; c.price = v.price; c.timestamp = v.timestamp; }
    }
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

  _buildVolumeProfile(voxels, maxX, maxRow) {
    const geo = new THREE.BoxGeometry(1, this.rowH * 0.78, 1.6);
    geo.translate(0.5, 0, 0.8 + 0.4);
    const mesh = new THREE.InstancedMesh(geo, new THREE.MeshStandardMaterial({ roughness: 0.55, metalness: 0.1 }), maxRow + 1);
    mesh.castShadow = true;
    mesh.userData.role = 'profile';
    mesh.frustumCulled = false;
    this.priceGroup.add(mesh);
    this._profile = { mesh, rows: maxRow + 1, x0: (maxX + 1) * this.colW + PROFILE_GAP - this.colW / 2 };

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

  _updateVolumeProfile(n, edgeX) {
    const p = this._profile;
    if (!p) return;
    const totals = new Float32Array(p.rows);
    let sum = 0;
    for (let i = 0; i < n; i++) { totals[this.voxels[i].z] += this.voxels[i].volume; sum += this.voxels[i].volume; }
    let max = 0, pocRow = 0;
    for (let r = 0; r < p.rows; r++) if (totals[r] > max) { max = totals[r]; pocRow = r; }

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
      if (max > 0 && r === pocRow) color.set(0xffb347);
      else if (r >= lo && r <= hi) color.set(0x1f5f68).lerp(tealHi, k);
      else color.set(0x1a2b36).lerp(tealHi, k * 0.35);
      p.mesh.setColorAt(r, color);
    }
    p.mesh.instanceMatrix.needsUpdate = true;
    if (p.mesh.instanceColor) p.mesh.instanceColor.needsUpdate = true;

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
      const lbl = makeLabel(String(ts).slice(0, 5), x * this.colW, -this.rowH * 2.5, 0, 'center');
      lbl.userData.col = x;
      this.timeAxis.add(lbl);
    }
  }

  _rebuildGrid(width, height) {
    if (this.gridHelper) {
      this.dataRoot.remove(this.gridHelper);
      this.gridHelper.traverse((o) => { o.geometry?.dispose(); o.material?.dispose(); });
    }
    const group = new THREE.Group();
    const x0 = -this.colW, x1 = width;
    const y0 = -this.rowH, y1 = height;

    if (this.backplane) {
      this.dataRoot.remove(this.backplane);
      this.backplane.geometry.dispose();
      this.backplane.material.dispose();
    }
    const pad = 4;
    const wall = new THREE.Mesh(
      new THREE.PlaneGeometry(x1 - x0 + pad * 2, y1 - y0 + pad * 2),
      new THREE.MeshStandardMaterial({
        color: 0x111a26,
        roughness: 0.95,
        metalness: 0,
        clippingPlanes: [this._rightClipPlane]
      })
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
    group.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({
      color: 0x1f3a52,
      clippingPlanes: [this._rightClipPlane]
    })));

    group.visible = this._gridVisible ?? true;
    this.gridHelper = group;
    this.dataRoot.add(group);
  }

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
    this.composer.renderTarget1.samples = 4;
    this.composer.renderTarget2.samples = 4;
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloomPass = new UnrealBloomPass(new THREE.Vector2(window.innerWidth, window.innerHeight), 0.3, 0.4, 0.85);
    this.composer.addPass(this.bloomPass);
    this.composer.addPass(new OutputPass());
    this.bloomEnabled = true;
  }

  _stepCameraTween(dt) {
    if (!this._tween) return;
    const tw = this._tween;
    tw.t = Math.min(1, tw.t + dt / tw.duration);
    const k = tw.t * tw.t * (3 - 2 * tw.t);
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
        o.element?.remove();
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
  if (align === 'right') label.center.set(1, 0.5);
  else if (align === 'left') label.center.set(0, 0.5);
  label.position.set(x, y, z);
  return label;
}

function niceStep(n, target) {
  const raw = Math.max(1, n / target);
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  for (const m of [1, 2, 5, 10]) if (m * pow >= raw) return m * pow;
  return 10 * pow;
}

function interpolatePrice(priceByRow, row) {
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