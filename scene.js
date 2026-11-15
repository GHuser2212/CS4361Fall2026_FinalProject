// None of this will work right now but I don't know what to remove yet

import {
  setup,
  createScene,
  loadAndPlaceGLB,
  loadAndPlaceOBJ,
} from "./js/setup.js";
import * as THREE from "./js/three.module.js";
import { SourceLoader } from "./js/SourceLoader.js";
import { THREEx } from "./js/KeyboardState.js";

// Setup the renderer
const { renderer, canvas } = setup();

// Load shaders
const shaderFiles = [
];

new SourceLoader().load(shaderFiles, function (shaders) {
});

let scenes = [];
for () {
  // Create the scene
  const { scene, camera, worldFrame } = createScene(canvas, renderer);

  scenes.push({ scene, camera });
}

// Replace with whatever the keyboard is actually used for
const keyboard = new THREEx.KeyboardState();
function checkKeyboard() {
  if (keyboard.pressed("1")) mode = shaders.BLINNPHONG.key;
  else if (keyboard.pressed("2")) mode = shaders.TOON.key;
  else if (keyboard.pressed("3")) mode = shaders.DOTS.key;
  else if (keyboard.pressed("4")) mode = shaders.PBR.key;

  if (keyboard.pressed("W")) spherePosition.value.z -= 0.3;
  else if (keyboard.pressed("S")) spherePosition.value.z += 0.3;

  if (keyboard.pressed("A")) spherePosition.value.x -= 0.3;
  else if (keyboard.pressed("D")) spherePosition.value.x += 0.3;

  if (keyboard.pressed("E")) spherePosition.value.y -= 0.3;
  else if (keyboard.pressed("Q")) spherePosition.value.y += 0.3;

  sphereLight.position.set(
    spherePosition.value.x,
    spherePosition.value.y,
    spherePosition.value.z
  );

  // The following tells three.js that some uniforms might have changed
  sphereMaterial.needsUpdate = true;
  blinnPhongMaterial.needsUpdate = true;
  helmetPBRMaterial.needsUpdate = true;
  toonMaterial.needsUpdate = true;
  dotsMaterial.needsUpdate = true;
}


// Setup update callback
function update() {
  checkKeyboard();

  // Requests the next update call, this creates a loop
  requestAnimationFrame(update);
  const { scene, camera } = scenes[mode];
  renderer.render(scene, camera);
}

// Start the animation loop.
update();
