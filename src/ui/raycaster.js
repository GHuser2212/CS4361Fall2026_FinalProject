import * as THREE from '../../js/three.module.js';

export class VoxelRaycaster {
  constructor(camera, domElement, uiManager, onHover = null) {
    this.camera = camera;
    this.domElement = domElement;
    this.ui = uiManager;
    this.onHover = onHover;

    this.raycaster = new THREE.Raycaster();
    this.mouse = new THREE.Vector2(-999, -999);
    this.screenPos = { x: 0, y: 0 };

    this.voxelMesh = null;
    this.voxelsData = [];
    this.lastHoveredId = -1;

    this._onPointerMove = this._onPointerMove.bind(this);
    this.domElement.addEventListener('pointermove', this._onPointerMove);
  }

  setTarget(instancedMesh, voxelsArray) {
    this.voxelMesh = instancedMesh;
    this.voxelsData = voxelsArray;
    this.lastHoveredId = -1;
    this.ui.hideTooltip();
    this.onHover?.(-1);
  }

  _onPointerMove(event) {
    const rect = this.domElement.getBoundingClientRect();
    this.screenPos.x = event.clientX;
    this.screenPos.y = event.clientY;

    this.mouse.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    this.mouse.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
  }

  update() {
    if (!this.voxelMesh || !this.voxelsData.length) return;

    this.raycaster.setFromCamera(this.mouse, this.camera);
    const hits = this.raycaster.intersectObject(this.voxelMesh);

    if (hits.length > 0 && hits[0].instanceId !== undefined) {
      const id = hits[0].instanceId;
      const voxel = this.voxelsData[id];

      if (voxel) {
        this.ui.showTooltip(this.screenPos.x, this.screenPos.y, voxel);
        if (id !== this.lastHoveredId) {
          this._setShaderHighlight(id);
          this.onHover?.(id);
          this.lastHoveredId = id;
        }
        return;
      }
    }

    if (this.lastHoveredId !== -1) {
      this.ui.hideTooltip();
      this._setShaderHighlight(-1);
      this.onHover?.(-1);
      this.lastHoveredId = -1;
    }
  }

  _setShaderHighlight(id) {
    const mat = this.voxelMesh?.material;
    if (mat?.uniforms?.uHighlightId) {
      mat.uniforms.uHighlightId.value = id;
    }
  }
}