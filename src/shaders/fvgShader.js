// src/shaders/fvgShader.js
// Owner: Kai. Consumed by Javier's SceneManager.buildFVGs().
import * as THREE from 'three';

/**
 * Translucent, glowing Fair Value Gap box. Used on a plain Mesh(BoxGeometry),
 * NOT an InstancedMesh, so there is no instanceMatrix here.
 * @param {'bullish'|'bearish'} type
 */
export function createFVGMaterial(type = 'bullish') {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    uniforms: {
      uTime: { value: 0.0 },
      uColor: { value: new THREE.Color(type === 'bullish' ? 0x00ffaa : 0xff0055) },
      uOpacity: { value: 0.35 }
    },
    vertexShader: /* glsl */ `
      // TODO(Kai): vertex shader
    `,
    fragmentShader: /* glsl */ `
      // TODO(Kai): fragment shader (e.g. Fresnel glow / pulsing alpha)
    `
  });
}
