export class UIManager {
  constructor(callbacks = {}) {
    this.cb = callbacks;
    this.isPlaying = false;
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
      }
    });

    // Visualization Mode
    document.getElementById('mode-select').addEventListener('change', (e) => {
      this.cb.onModeChange?.(e.target.value);
    });

    // Timeframe & Camera Button Groups
    this._bindButtonGroup('tf-group', 'tf', (val) => this.cb.onTimeframeChange?.(val));
    this._bindButtonGroup('cam-group', 'cam', (val) => this.cb.onCameraPreset?.(val));

    // Toggles & Reset
    document.getElementById('toggle-fvg').addEventListener('change', (e) => {
      this.cb.onToggleFVG?.(e.target.checked);
    });
    document.getElementById('toggle-grid').addEventListener('change', (e) => {
      this.cb.onToggleGrid?.(e.target.checked);
    });
    document.getElementById('btn-reset-cam').addEventListener('click', () => {
      this.cb.onResetCamera?.();
    });

    // Playback & Timeline
    const playBtn = document.getElementById('btn-play');
    playBtn.addEventListener('click', () => {
      this.isPlaying = !this.isPlaying;
      playBtn.textContent = this.isPlaying ? '❚❚ PAUSE' : '▶ PLAY';
      this.cb.onPlaybackToggle?.(this.isPlaying);
    });

    document.getElementById('timeline-slider').addEventListener('input', (e) => {
      this.cb.onTimelineScrub?.(Number(e.target.value));
    });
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

  setDataStatus(label, isLoaded = false) {
    const badge = document.getElementById('data-status-badge');
    badge.textContent = `● ${label}`;
    badge.classList.toggle('live', isLoaded);
  }

  updateStats({ open, close, high, low, totalVolume, voxelCount }) {
    document.getElementById('stat-open').textContent = open.toLocaleString();
    const closeEl = document.getElementById('stat-close');
    closeEl.textContent = close.toLocaleString();
    closeEl.className = `stat-val ${close >= open ? 'bull' : 'bear'}`;
    document.getElementById('stat-high').textContent = high.toLocaleString();
    document.getElementById('stat-low').textContent = low.toLocaleString();
    document.getElementById('stat-vol').textContent = totalVolume.toLocaleString();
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
    document.getElementById('tt-vol').textContent = voxel.volume.toLocaleString();
    this.tooltip.classList.remove('hidden');
  }

  hideTooltip() {
    this.tooltip.classList.add('hidden');
  }
}