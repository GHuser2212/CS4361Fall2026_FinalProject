// src/engine/effects.js
// Owner: Javier. Effects that reuse techniques from the course assignments:
//   A1 - the "orb": a moving light source + a per-fragment proximity test
//        (A1 turned teapot fragments green near the orb; here level lines and FVG
//        zones light up when the current price is near them)
//   A3 - the laser: a cylinder aimed with lookAt() from the orb to a target, using a
//        pulsing shader (A3 bonus), positioned in world space from data-space points
import * as THREE from '../../js/three.module.js';
import { CSS2DObject } from '../../js/renderers/CSS2DRenderer.js';

/**
 * A1 proximity test, injected into a built-in material (MeshBasic / LineBasic /
 * LineDashed). The vertex shader passes the fragment's world position; the fragment
 * shader measures its distance to the orb and brightens (and un-fades) the color
 * inside the sensor range. Horizontal distance is weighted less than vertical,
 * because what matters is "is price at this level", not "is it at this exact bar".
 * @param {THREE.Material} material
 * @param {{uOrbPos:{value:THREE.Vector3}, uProxRange:{value:number}}} shared uniforms (same objects for every material)
 * @param {number} strength  how much brighter at full proximity
 */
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

/** A1 orb: small emissive sphere with a point light, parked at the current price. */
export function createOrb() {
  const group = new THREE.Group();
  const sphere = new THREE.Mesh(
    new THREE.SphereGeometry(0.42, 24, 16),
    // >1 so the bloom pass picks it up as a glow
    new THREE.MeshBasicMaterial({ color: new THREE.Color(0xfff1d6).multiplyScalar(2.2) })
  );
  const light = new THREE.PointLight(0xffe2b0, 60, 22, 1.6);
  group.add(sphere, light);
  group.visible = false;
  return { group, sphere, light };
}

/**
 * A3 laser: unit cylinder along +Z (0..1), so mesh.lookAt(target) aims it and
 * scale.z = distance stretches it to the target. The shader pulses bands along it.
 */
export function createLaser() {
  const geo = new THREE.CylinderGeometry(0.11, 0.11, 1, 10, 1, true);
  geo.rotateX(Math.PI / 2);     // cylinder axis Y -> Z
  geo.translate(0, 0, 0.5);     // starts at the origin, ends at z = 1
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
        vAlong = position.z; // 0 at the orb, 1 at the target
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uColor;
      uniform float uLength;
      varying float vAlong;
      void main() {
        // Bands every ~1.2 world units travelling from the orb to the target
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
  /** Aim from -> to (world space); the label sits near the orb end (the tooltip is at the target). */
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
