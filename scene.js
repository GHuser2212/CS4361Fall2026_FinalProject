// scene.js
// Entry point: creates the renderer + SceneManager, loads data, starts the loop.
// The engine is exposed as window.omniEngine so the HUD script in scene.html can wire to it.
import { setup } from "./js/setup.js";
import { SceneManager } from "./src/engine/sceneManager.js";
import { createMockMarketData } from "./src/engine/mockData.js";

const { renderer, canvas } = setup();
const engine = new SceneManager(renderer, canvas);

// Fake data until Wahid's dataParser.js is in. Swap this for the parser output.
engine.loadMarketData(createMockMarketData());

engine.start();

window.omniEngine = engine;
