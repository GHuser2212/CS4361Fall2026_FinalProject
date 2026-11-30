// src/shaders/voxelShader.js  (SUGGESTED UPDATE for Kai, same interface as before)
// Owner: Kai. Consumed by Javier's SceneManager.buildTerrain().
//
// What changed vs the current version:
//  - Color comes from aDelta (green = buyers, red = sellers), matching the HUD legend.
//    Height/length already shows volume, so color now carries new information.
//  - Blinn-Phong lighting (A4): diffuse + a specular highlight from the half vector,
//    so faces of a bar are distinguishable and edges catch light as the camera moves.
//  - Bars brighten toward their front tip and with volume, so big nodes pop and bloom.
//  - Hover is a bright white so it glows through the bloom pass.
// Geometry note: Javier's bars are unit boxes with their back face at z = 0 and the
// front at z = 1, scaled in Z by volume. So position.z is 0..1 along the bar.
import * as THREE from 'three';

export function createVoxelMaterial() {
  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0.0 },
      uColorBull: { value: new THREE.Color(0x00ff9d) },    // HUD --bull
      uColorBear: { value: new THREE.Color(0xff2a5f) },    // HUD --bear
      uColorNeutral: { value: new THREE.Color(0x3a4a66) }, // balanced delta
      uLightDir: { value: new THREE.Vector3(-0.45, 0.65, 0.6).normalize() },
      uShininess: { value: 32.0 },
      uHighlightId: { value: -1.0 },
      uFadeColor: { value: new THREE.Color(0x05080f) },
      uVolumeColor: { value: new THREE.Color(0x555555) },
    },
    vertexShader: /* glsl */ `
      attribute float aNormVolume;
      attribute float aDelta;
      attribute float aInstanceId;

      uniform float uHighlightId;

      varying float vNormVolume;
      varying float vDelta;
      varying float vIsHovered;
      varying float vAlong;   // 0 at the back wall, 1 at the bar's front tip
      varying vec3 vNormal;   // world-space normal
      varying vec3 vWorldPos;
      varying float vViewDepth;

      void main() {
        vNormVolume = aNormVolume;
        vDelta = aDelta;
        vIsHovered = (abs(aInstanceId - uHighlightId) < 0.5) ? 1.0 : 0.0;
        vAlong = position.z;
        // Boxes are axis-aligned with no rotation, so this is a valid normal transform
        vNormal = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * normal);
        vWorldPos = (modelMatrix * instanceMatrix * vec4(position, 1.0)).xyz;

        vec4 mvPosition = modelViewMatrix * instanceMatrix * vec4(position, 1.0);
        vViewDepth = -mvPosition.z;

        gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColorBull;
      uniform vec3 uColorBear;
      uniform vec3 uColorNeutral;
      uniform vec3 uLightDir;
      uniform float uShininess;
      uniform vec3 uFadeColor;
      uniform vec3 uVolumeColor;

      varying vec3 vWorldPos;
      varying float vNormVolume;
      varying float vDelta;
      varying float vIsHovered;
      varying float vAlong;
      varying vec3 vNormal;
      varying float vViewDepth;

      void main() {
        float d = clamp(vDelta, -1.0, 1.0);
        vec3 base = d >= 0.0
          ? mix(uColorNeutral, uColorBull, smoothstep(0.0, 0.8, d))
          : mix(uColorNeutral, uColorBear, smoothstep(0.0, 0.8, -d));

        // Blinn-Phong: N.L diffuse plus specular from the half vector H = normalize(L + V)
        vec3 N = normalize(vNormal);
        vec3 L = uLightDir;
        vec3 V = normalize(cameraPosition - vWorldPos);
        vec3 H = normalize(L + V);
        float diffuse = 0.35 + 0.65 * max(dot(N, L), 0.0);
        float spec = pow(max(dot(N, H), 0.0), uShininess);

        float along = mix(0.35, 1.0, vAlong);              // darker at the wall, bright at the tip
        float strength = 0.45 + 1.2 * vNormVolume;        // big volume = brighter
        
        vec3 color = base * diffuse * along * strength + vec3(0.35) * spec;

        float rim = pow(clamp(1.0 - dot(N, V), 0.0, 1.0), 3.0);
        color += rim * 0.4 * base;

        float tint = 0.35 + 0.65 * sqrt(vNormVolume);   // median bar keeps ~60% of its color
        color = mix(uVolumeColor, color, tint);

        float lum = dot(color, vec3(0.299, 0.587, 0.114));
        color = max(mix(vec3(lum), color, 1.4), vec3(0.0));

        float depthFade = 1.0 - 0.9 * smoothstep(50.0, 300.0, vViewDepth);
        color = mix(uFadeColor, color, depthFade);
        color = pow(max(color, vec3(0.0)), vec3(1.25));

        if (vIsHovered > 0.5) color = vec3(1.6);           // >1 so bloom makes it glow

        gl_FragColor = vec4(color, 1.0);
        #include <colorspace_fragment>
      }
    `
  });
}