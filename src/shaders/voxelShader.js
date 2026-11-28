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
      uColorLow: { value: new THREE.Color(0x1111ff) },  // cool blue
      uColorHigh: { value: new THREE.Color(0xff1111) }, // hot red
      uHighlightId: { value: -1.0 }                     // hovered voxel ID from Raycaster
    },
    vertexShader: /* glsl */
    `
      attribute float aNormVolume;
      attribute float aDelta;
      attribute float aInstanceId;

      varying float vNormVolume;
      varying float vDelta;
      varying float vIsHovered;

      uniform float uHighlightId;

      void main() {
        vNormVolume = aNormVolume;
        vDelta = aDelta;
        vIsHovered = (abs(aInstanceId - uHighlightId) < 0.5) ? 1.0 : 0.0;

        vec4 mvPosition = modelViewMatrix * instanceMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mvPosition;
      }

    `,
    fragmentShader: /* glsl */
    `
      uniform vec3 uColorLow;
      uniform vec3 uColorHigh;
      varying float vNormVolume;
      varying float vIsHovered;

      void main() {
        vec3 color = mix(uColorLow, uColorHigh, vNormVolume);
        if (vIsHovered > 0.5) {
          color = vec3(1.0, 1.0, 1.0);
        }
        gl_FragColor = vec4(color, 1.0);
      }
    `
  });
}
