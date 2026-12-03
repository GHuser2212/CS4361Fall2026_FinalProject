import * as THREE from '../../js/three.module.js';

export class VoxelRaycaster {
  constructor(camera, canvas, uiManager, onHoverChange = null) {
    this.camera = camera;
    this.canvas = canvas;
    this.ui = uiManager;
    this.onHoverChange = onHoverChange;

    this.raycaster = new THREE.Raycaster();
    this.mouse = new THREE.Vector2(-999, -999);
    this.screenX = 0;
    this.screenY = 0;
    this.isInside = false;

    this.mesh = null;
    this.records = [];
    this.lastHoveredId = -1;

    this._bindMouse();
  }

  setTarget(mesh, records) {
    this.mesh = mesh;
    this.records = records || [];
    this.lastHoveredId = -1;
    this._setHoverUniform(-1);
    this.onHoverChange?.(-1, null);
  }

  _bindMouse() {
    this.canvas.addEventListener('pointermove', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      this.screenX = e.clientX;
      this.screenY = e.clientY;
      this.mouse.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      this.mouse.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      this.isInside = true;
    });

    this.canvas.addEventListener('pointerleave', () => {
      this.isInside = false;
      this.ui?.hideTooltip();
      this._setHoverUniform(-1);
      if (this.lastHoveredId !== -1) {
        this.lastHoveredId = -1;
        this.onHoverChange?.(-1, null);
      }
    });
  }

  _setHoverUniform(id) {
    const u = this.mesh?.material?.uniforms?.uHoveredId;
    if (u) u.value = id;
  }

  update() {
    if (!this.isInside || !this.mesh || !this.mesh.visible) return;

    this.raycaster.setFromCamera(this.mouse, this.camera);
    const hits = this.raycaster.intersectObject(this.mesh, false);

    if (hits.length > 0 && hits[0].instanceId !== undefined) {
      const id = hits[0].instanceId;
      const rec = this.records[id];
      if (rec) {
        this._setHoverUniform(id);
        this.lastHoveredId = id;
        this.ui?.showTooltip(this.screenX, this.screenY, rec);
        this.onHoverChange?.(id, hits[0].point);
        return;
      }
    }

    if (this.lastHoveredId !== -1) {
      this.lastHoveredId = -1;
      this._setHoverUniform(-1);
      this.ui?.hideTooltip();
      this.onHoverChange?.(-1, null);
    }
  }
}