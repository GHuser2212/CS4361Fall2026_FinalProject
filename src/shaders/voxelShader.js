// src/shaders/voxelShader.js
// Owner: Kai. Consumed by Javier's SceneManager.buildTerrain().
import * as THREE from 'three';

/**
 * Per-instance attributes (set by Javier as InstancedBufferAttribute, 1 float each):
 *   aNormVolume  - 0..1, drives color (and Y-scale on the CPU side)
 *   aDelta       - -1..+1, sell/buy pressure
 *   aInstanceId  - matches voxel.id, compared against uHighlightId for hover
 * Built-ins available to ShaderMaterial: position, normal, instanceMatrix,
 * modelViewMatrix, projectionMatrix, modelMatrix (do NOT redeclare them).
 */
export function createVoxelMaterial() {
  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0.0 },
      uColorLow: { value: new THREE.Color(0x0a2e5c) },  // cool blue
      uColorHigh: { value: new THREE.Color(0xff2a2a) }, // hot red
      uHighlightId: { value: -1.0 }                     // hovered voxel ID from Raycaster
    },
    vertexShader: /* glsl */ `
      // TODO(Kai): vertex shader
    `,
    fragmentShader: /* glsl */ `
      // TODO(Kai): fragment shader
    `
  });
}
