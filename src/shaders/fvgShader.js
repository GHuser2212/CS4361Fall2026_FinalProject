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
      varying vec3 vNormal;
      varying vec3 vViewPos;
      varying vec2 vUv;

      void main() {
        vNormal = normalize(normalMatrix * normal);
        vViewPos = (modelViewMatrix * vec4(position, 1.0)).xyz;

        vUv = uv;

        gl_Position = projectionMatrix * vec4(vViewPos, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uColor;
      uniform float uOpacity;

      varying vec3 vNormal;
      varying vec3 vViewPos;
      varying vec2 vUv;

      void main() {
        vec3 V = normalize(-vViewPos);

        float fres = pow(1.0 - abs(dot(normalize(vNormal), V)), 2.5);
        float pulse = 0.8 + 0.2 * sin(uTime * 2.0);

        float edgeDist = min(min(vUv.x, 1.0 - vUv.x), min(vUv.y, 1.0 - vUv.y));
        float edge = 1.0 - smoothstep(0.0, 0.04, edgeDist); // 1 on the border, 0 past ~4% in
        float alpha = pulse * (uOpacity * (0.4 + fres) + edge * 0.6);
        gl_FragColor = vec4(uColor * (1.0 + fres + edge), alpha);
      }
    `
  });
}
