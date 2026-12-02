export class UIManager {
  constructor(callbacks = {}) {
    this.cb = callbacks;
    this.isPlaying = false;
    this.isCinematic = false;
    this.speeds = [1, 2, 4];
    this.speedIdx = 0;
    this.tooltip = document.getElementById('tooltip');
    this._bindEvents();
  }

  _bindEvents() {
    // CSV Upload
    document.getElementById('csv-upload').addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (file) {
        this.setDataStatus('HISTORICAL CSV', true);
        this.cb.onFileUpload?.(file);
        e.target.value = ''; // Allows re-uploading the same file or another CSV immediately
      }
    });

    // Built-in Dataset Preset Switcher
    document.getElementById('preset-select')?.addEventListener('change', (e) => {
      this.setDataStatus('SIMULATED', false);
      this.cb.onPresetChange?.(e.target.value);
    });

    // Visualization Mode & Timeframe Dropdowns
    document.getElementById('mode-select').addEventListener('change', (e) => {
      this.cb.onModeChange?.(e.target.value);
    });
    document.getElementById('tf-select').addEventListener('change', (e) => {
      this.cb.onTimeframeChange?.(e.target.value);
    });

    // Camera Button Group
    this._bindButtonGroup('cam-group', 'cam', (val) => this.cb.onCameraPreset?.(val));

    // Toggles & Reset
    document.getElementById('toggle-fvg').addEventListener('change', (e) => {
      this.cb.onToggleFVG?.(e.target.checked);
    });
    document.getElementById('toggle-vwap')?.addEventListener('change', (e) => {
      this.cb.onToggleVWAP?.(e.target.checked);
    });
    document.getElementById('toggle-grid').addEventListener('change', (e) => {
      this.cb.onToggleGrid?.(e.target.checked);
    });
    document.getElementById('toggle-bloom')?.addEventListener('change', (e) => {
      this.cb.onToggleBloom?.(e.target.checked);
    });
    document.getElementById('btn-reset-cam').addEventListener('click', () => {
      this.cb.onResetCamera?.();
    });

    // Cinematic Tour Button
    document.getElementById('btn-cinematic')?.addEventListener('click', () => {
      this.setCinematicUI(!this.isCinematic);
      this.cb.onCinematicToggle?.(this.isCinematic);
    });

    // Playback, Speed & Timeline
    document.getElementById('btn-play').addEventListener('click', () => {
      this.setPlayingUI(!this.isPlaying);
      this.cb.onPlaybackToggle?.(this.isPlaying);
    });

    const speedBtn = document.getElementById('btn-speed');
    if (speedBtn) {
      speedBtn.addEventListener('click', () => {
        this.speedIdx = (this.speedIdx + 1) % this.speeds.length;
        const speed = this.speeds[this.speedIdx];
        speedBtn.textContent = `${speed}X`;
        this.cb.onSpeedChange?.(speed);
      });
    }

    document.getElementById('timeline-slider').addEventListener('input', (e) => {
      this.cb.onTimelineScrub?.(Number(e.target.value));
    });

    // Chart Navigation & Axis Scale Sliders
    document.getElementById('pan-slider')?.addEventListener('input', (e) => {
      this.cb.onPanChange?.(Number(e.target.value));
    });
    document.getElementById('zoom-slider')?.addEventListener('input', (e) => {
      const val = Number(e.target.value);
      document.getElementById('zoom-val').textContent = `${(1 / val).toFixed(1)}x`;
      this.cb.onZoomChange?.(val);
    });
    document.getElementById('yscale-slider')?.addEventListener('input', (e) => {
      const val = Number(e.target.value);
      document.getElementById('yscale-val').textContent = `${val.toFixed(1)}x`;
      this.cb.onYScaleChange?.(val);
    });
    document.getElementById('btn-reset-scale')?.addEventListener('click', () => {
      this.resetNavUI(true);
      this.cb.onYScaleChange?.(1);
      this.cb.onZoomChange?.(1);
      this.cb.onPanChange?.(100);
    });

    // Zen Mode (Press H to hide/show HUD panels)
    window.addEventListener('keydown', (e) => {
      if (['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName)) return;
      if (e.key.toLowerCase() === 'h' && !e.repeat) {
        document.body.classList.toggle('zen-mode');
      }
    });
  }

  resetNavUI(includeYScale = true) {
    const pan = document.getElementById('pan-slider');
    const zoom = document.getElementById('zoom-slider');
    const yscale = document.getElementById('yscale-slider');
    if (pan) pan.value = 100;
    if (zoom) {
      zoom.value = 1;
      document.getElementById('zoom-val').textContent = '1.0x';
    }
    if (includeYScale && yscale) {
      yscale.value = 1;
      document.getElementById('yscale-val').textContent = '1.0x';
    }
  }

  setTicker(label) {
    const el = document.getElementById('ticker-tag');
    if (el) el.textContent = label;
  }

  setCinematicUI(active) {
    this.isCinematic = !!active;
    const btn = document.getElementById('btn-cinematic');
    if (btn) {
      btn.classList.toggle('cinematic-active', this.isCinematic);
      btn.textContent = this.isCinematic ? '■ STOP TOUR' : '✦ CINEMATIC';
    }
  }

  _bindButtonGroup(groupId, dataAttr, callback) {
    const group = document.getElementById(groupId);
    group.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', () => {
        group.querySelectorAll('button').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        callback(btn.dataset[dataAttr]);
      });
    });
  }

  setActiveButton(groupId, dataAttr, value) {
    const group = document.getElementById(groupId);
    if (!group) return;
    group.querySelectorAll('button').forEach((b) => {
      b.classList.toggle('active', b.dataset[dataAttr] === value);
    });
  }

  setPlayingUI(playing) {
    this.isPlaying = !!playing;
    const playBtn = document.getElementById('btn-play');
    if (playBtn) playBtn.textContent = this.isPlaying ? '❚❚ PAUSE' : '▶ PLAY';
  }

  setTimelineUI(pct, timestamp) {
    const slider = document.getElementById('timeline-slider');
    if (slider) slider.value = Math.round(pct);
    if (timestamp) {
      document.getElementById('playback-time').textContent = `${timestamp} EST`;
    }
  }

  setFPS(fps) {
    const el = document.getElementById('fps-counter');
    if (el) el.textContent = `${Math.round(fps)} FPS`;
  }

  setDataStatus(label, isLoaded = false) {
    const badge = document.getElementById('data-status-badge');
    badge.textContent = `● ${label}`;
    badge.classList.toggle('live', isLoaded);
  }

  updateStats({ open, close, high, low, totalVolume, changePct, vwap, netDelta, activeFVGs, voxelCount }) {
    const fmt = (n) => n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

    document.getElementById('stat-open').textContent = fmt(open);
    const closeEl = document.getElementById('stat-close');
    closeEl.textContent = fmt(close);
    closeEl.className = `stat-val ${close >= open ? 'bull' : 'bear'}`;
    document.getElementById('stat-high').textContent = fmt(high);
    document.getElementById('stat-low').textContent = fmt(low);
    document.getElementById('stat-vol').textContent = Math.round(totalVolume).toLocaleString();

    const chgEl = document.getElementById('stat-chg');
    if (chgEl && changePct != null) {
      chgEl.textContent = `${changePct >= 0 ? '+' : ''}${changePct.toFixed(2)}%`;
      chgEl.className = `stat-val ${changePct >= 0 ? 'bull' : 'bear'}`;
    }

    const vwapEl = document.getElementById('stat-vwap');
    if (vwapEl && vwap != null) vwapEl.textContent = fmt(vwap);

    const deltaEl = document.getElementById('stat-delta');
    if (deltaEl && netDelta != null) {
      deltaEl.textContent = `${netDelta >= 0 ? '+' : ''}${Math.round(netDelta).toLocaleString()}`;
      deltaEl.className = `stat-val ${netDelta >= 0 ? 'bull' : 'bear'}`;
    }

    const fvgEl = document.getElementById('stat-fvgs');
    if (fvgEl && activeFVGs != null) fvgEl.textContent = String(activeFVGs);

    if (voxelCount !== undefined) {
      document.getElementById('voxel-count').textContent = `${voxelCount.toLocaleString()} VOXELS`;
    }
  }

  showTooltip(screenX, screenY, voxel) {
    this.tooltip.style.left = `${screenX + 16}px`;
    this.tooltip.style.top = `${screenY - 12}px`;
    document.getElementById('tt-time').textContent = voxel.timestamp;
    const deltaEl = document.getElementById('tt-delta');
    deltaEl.textContent = `${voxel.delta >= 0 ? '+' : ''}${voxel.delta.toFixed(2)} Δ`;
    deltaEl.className = voxel.delta >= 0 ? 'bull' : 'bear';
    document.getElementById('tt-price').textContent = voxel.price.toFixed(2);
    document.getElementById('tt-vol').textContent = Math.round(voxel.volume).toLocaleString();
    this.tooltip.classList.remove('hidden');
  }

  hideTooltip() {
    this.tooltip.classList.add('hidden');
  }
}