// src/engine/effects.js
// Owner: Javier. Visual & GPU shader effects:
//   - A1 proximity glow + price orb
//   - A3 pulsing measuring laser
//   - 3D volumetric hover crosshair (price plane + time beam)
//   - GPU volume-spike particle system (order-flow sparks)
import * as THREE from '../../js/three.module.js';
import { CSS2DObject } from '../../js/renderers/CSS2DRenderer.js';

export function addProximityGlow(material, shared, strength = 2.0) {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uOrbPos = shared.uOrbPos;
    shader.uniforms.uProxRange = shared.uProxRange;
    shader.uniforms.uProxStrength = { value: strength };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vProxWorld;')
      .replace('#include <project_vertex>', `#include <project_vertex>
        vProxWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        varying vec3 vProxWorld;
        uniform vec3 uOrbPos;
        uniform float uProxRange;
        uniform float uProxStrength;`)
      .replace('#include <opaque_fragment>', `#include <opaque_fragment>
        {
          vec2 d = vec2((vProxWorld.x - uOrbPos.x) * 0.12, vProxWorld.y - uOrbPos.y);
          float near = 1.0 - smoothstep(0.0, uProxRange, length(d));
          gl_FragColor.rgb *= 1.0 + uProxStrength * near;
          gl_FragColor.a = min(1.0, gl_FragColor.a * (1.0 + 2.5 * near));
        }`);
  };
  material.customProgramCacheKey = () => 'proximity-glow';
  return material;
}

export function createOrb() {
  const group = new THREE.Group();
  const sphere = new THREE.Mesh(
    new THREE.SphereGeometry(0.42, 24, 16),
    new THREE.MeshBasicMaterial({ color: new THREE.Color(0xfff1d6).multiplyScalar(2.2) })
  );
  const light = new THREE.PointLight(0xffe2b0, 60, 22, 1.6);
  group.add(sphere, light);
  group.visible = false;
  return { group, sphere, light };
}

export function createLaser() {
  const geo = new THREE.CylinderGeometry(0.11, 0.11, 1, 10, 1, true);
  geo.rotateX(Math.PI / 2);
  geo.translate(0, 0, 0.5);
  const material = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: {
      uTime: { value: 0 },
      uColor: { value: new THREE.Color(0x00f0ff) },
      uLength: { value: 1 },
    },
    vertexShader: /* glsl */ `
      varying float vAlong;
      void main() {
        vAlong = position.z;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uColor;
      uniform float uLength;
      varying float vAlong;
      void main() {
        float pulse = 0.5 + 0.5 * sin(vAlong * uLength * 5.0 - uTime * 9.0);
        float fade = smoothstep(0.0, 0.08, vAlong) * smoothstep(1.0, 0.92, vAlong);
        gl_FragColor = vec4(uColor * (0.9 + 1.4 * pulse), (0.35 + 0.5 * pulse) * fade);
      }`,
  });
  const mesh = new THREE.Mesh(geo, material);
  mesh.visible = false;
  mesh.renderOrder = 2;

  const el = document.createElement('div');
  Object.assign(el.style, {
    font: '600 11px "JetBrains Mono", monospace',
    padding: '2px 6px',
    background: 'rgba(5,8,15,0.85)',
    border: '1px solid rgba(0,240,255,0.5)',
    whiteSpace: 'nowrap',
  });
  const label = new CSS2DObject(el);
  label.visible = false;

  const tmp = new THREE.Vector3();
  function aim(from, to, text, color) {
    const len = from.distanceTo(to);
    if (len < 1e-3) { hide(); return; }
    mesh.position.copy(from);
    mesh.lookAt(to);
    mesh.scale.set(1, 1, len);
    material.uniforms.uLength.value = len;
    material.uniforms.uColor.value.set(color);
    mesh.visible = true;
    label.position.copy(tmp.copy(to).sub(from).multiplyScalar(0.3).add(from));
    el.textContent = text;
    el.style.color = color;
    el.style.borderColor = color;
    label.visible = true;
  }
  function hide() {
    mesh.visible = false;
    label.visible = false;
  }
  return { mesh, label, material, aim, hide };
}

/**
 * 3D Volumetric Crosshair: translucent horizontal price plane + vertical time beam
 * that snaps to whichever candle/voxel the mouse hovers over.
 */
export function createCrosshair() {
  const group = new THREE.Group();
  const mat = new THREE.MeshBasicMaterial({
    color: 0x00f0ff,
    transparent: true,
    opacity: 0.14,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });

  // Horizontal price slice (width x depth)
  const hPlane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);
  hPlane.rotation.x = -Math.PI / 2;

  // Vertical time slice (depth x height)
  const vPlane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);
  vPlane.rotation.y = Math.PI / 2;

  // Crisp glowing intersection line along Z
  const lineMat = new THREE.LineBasicMaterial({ color: 0x00f0ff, transparent: true, opacity: 0.75 });
  const hLineGeo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(-0.5, 0, 0), new THREE.Vector3(0.5, 0, 0)]);
  const hLine = new THREE.Line(hLineGeo, lineMat);

  group.add(hPlane, vPlane, hLine);
  group.visible = false;
  group.renderOrder = 3;

  function setAt(x, y, chartWidth, chartHeight, depth = 12) {
    hPlane.scale.set(chartWidth, depth, 1);
    hPlane.position.set(chartWidth / 2 - 0.5, y, depth / 2);

    vPlane.scale.set(depth, chartHeight, 1);
    vPlane.position.set(x, chartHeight / 2 - 0.5, depth / 2);

    hLine.scale.set(chartWidth, 1, 1);
    hLine.position.set(chartWidth / 2 - 0.5, y, 0.25);

    group.visible = true;
  }

  function hide() {
    group.visible = false;
  }

  return { group, setAt, hide };
}

/**
 * GPU Volume-Spike Particle System: emits glowing order-flow sparks from the highest-volume
 * candles (green rising for buy delta, red falling for sell delta).
 */
export function createVolumeParticles(candles, { priceToY, colW }) {
  if (!candles?.length) return null;

  // Pick top ~18% highest-volume candles as emitters
  const sortedVols = candles.map((c) => c.volume).sort((a, b) => a - b);
  const threshold = sortedVols[Math.floor(sortedVols.length * 0.82)] || 0;
  const emitters = candles.filter((c) => c.volume >= threshold);
  const perEmitter = 12;
  const total = emitters.length * perEmitter;
  if (total === 0) return null;

  const positions = new Float32Array(total * 3);
  const aCol = new Float32Array(total);
  const aSeed = new Float32Array(total);
  const aDir = new Float32Array(total);

  let idx = 0;
  for (const c of emitters) {
    const dir = (c.delta ?? (c.close - c.open)) >= 0 ? 1 : -1;
    const baseY = priceToY(c.close);
    for (let k = 0; k < perEmitter; k++) {
      positions[idx * 3] = c.x * colW + (Math.random() - 0.5) * colW * 0.7;
      positions[idx * 3 + 1] = baseY + (Math.random() - 0.5) * 0.8;
      positions[idx * 3 + 2] = 1.5 + Math.random() * 6.5;
      aCol[idx] = c.x;
      aSeed[idx] = Math.random();
      aDir[idx] = dir;
      idx++;
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('aCol', new THREE.BufferAttribute(aCol, 1));
  geometry.setAttribute('aSeed', new THREE.BufferAttribute(aSeed, 1));
  geometry.setAttribute('aDir', new THREE.BufferAttribute(aDir, 1));

  const material = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: {
      uTime: { value: 0 },
      uMaxCol: { value: candles.length },
      uBullColor: { value: new THREE.Color(0x00ff9d) },
      uBearColor: { value: new THREE.Color(0xff2a5f) },
    },
    vertexShader: /* glsl */ `
      attribute float aCol;
      attribute float aSeed;
      attribute float aDir;
      uniform float uTime;
      uniform float uMaxCol;
      varying float vAlpha;
      varying float vDir;

      void main() {
        vDir = aDir;
        if (aCol >= uMaxCol) {
          vAlpha = 0.0;
          gl_PointSize = 0.0;
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          return;
        }
        float life = fract(uTime * (0.28 + aSeed * 0.25) + aSeed * 6.2831);
        vec3 pos = position;
        pos.y += aDir * life * 4.5;
        pos.z += sin(uTime * 2.0 + aSeed * 12.0) * 0.35;

        vAlpha = sin(life * 3.14159) * 0.85;
        vec4 mvPosition = modelViewMatrix * vec4(pos, 1.0);
        gl_PointSize = clamp((160.0 / -mvPosition.z) * (0.6 + 0.6 * aSeed), 1.5, 6.0);
        gl_Position = projectionMatrix * mvPosition;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uBullColor;
      uniform vec3 uBearColor;
      varying float vAlpha;
      varying float vDir;

      void main() {
        if (vAlpha <= 0.01) discard;
        vec2 c = gl_PointCoord - 0.5;
        float r = length(c);
        if (r > 0.5) discard;
        float glow = pow(1.0 - r * 2.0, 1.8);
        vec3 col = vDir >= 0.0 ? uBullColor : uBearColor;
        gl_FragColor = vec4(col * 1.5, glow * vAlpha);
      }
    `
  });

  const points = new THREE.Points(geometry, material);
  points.frustumCulled = false;
  points.renderOrder = 4;
  return { points, material };
}