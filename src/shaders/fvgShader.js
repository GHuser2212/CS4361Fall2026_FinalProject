// src/shaders/fvgShader.js
// Owner: Kai. Translucent glowing FVG box with reactive iFVG (Inverted FVG) state flip.
import * as THREE from 'three';

/**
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
      uInvColor: { value: new THREE.Color(type === 'bullish' ? 0xbf5af2 : 0xffb347) },
      uInverted: { value: 0.0 },
      uOpacity: { value: 0.32 },
      uStrength: { value: 2.0 }
    },
    vertexShader: /* glsl */ `
      varying vec3 vNormal;
      varying vec3 vViewPos;
      varying vec2 vUv;
      varying vec3 vWorld;
      varying float vLocalX;

      void main() {
        vNormal = normalize(normalMatrix * normal);
        vViewPos = (modelViewMatrix * vec4(position, 1.0)).xyz;

        vUv = uv;
        vWorld = (modelMatrix * vec4(position, 1.0)).xyz;
        vLocalX = position.x;

        gl_Position = projectionMatrix * vec4(vViewPos, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uColor;
      uniform vec3 uInvColor;
      uniform float uInverted;
      uniform float uOpacity;

      varying vec3 vNormal;
      varying vec3 vViewPos;
      varying vec2 vUv;
      varying vec3 vWorld;
      varying float vLocalX;

      void main() {
        vec3 V = normalize(-vViewPos);
        vec3 baseColor = mix(uColor, uInvColor, uInverted);

        float fres = pow(clamp(1.0 - abs(dot(normalize(vNormal), V)), 0.0, 1.0), 2.5);
        float pulseSpeed = mix(2.0, 4.5, uInverted);
        float pulse = 0.8 + 0.2 * sin(uTime * pulseSpeed);

        float edgeDist = min(min(vUv.x, 1.0 - vUv.x), min(vUv.y, 1.0 - vUv.y));
        float edge = 1.0 - smoothstep(0.0, max(2.0 * fwidth(edgeDist), 1e-5), edgeDist);
        float alpha = pulse * (uOpacity * (0.38 + fres) + edge * 0.55);

        alpha = mix(0.05, alpha, smoothstep(-0.5, 0.5, vLocalX));

        float scanSpeed = mix(0.2, 0.55, uInverted);
        float t = (vWorld.x + vWorld.y) * 0.5 - uTime * scanSpeed;
        float line = 1.0 - smoothstep(0.0, 0.045, abs(fract(t) - 0.5));
        alpha += line * mix(0.35, 0.55, uInverted);

        vec3 color = baseColor * (1.0 + fres + edge * mix(1.0, 1.35, uInverted));
        gl_FragColor = vec4(color, alpha);
      }
    `
  });
}