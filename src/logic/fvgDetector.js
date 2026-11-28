// src/logic/fvgDetector.js
// Owner: Kai. Called with marketData.voxels; result becomes marketData.imbalances.

/**
 * Scans voxels and returns Fair Value Gaps.
 * @param {Array<{id:number,x:number,z:number,volume:number,normVolume:number,
 *                delta:number,price:number,timestamp:string}>} voxels
 * @returns {Array<{startX:number,endX:number,minPriceZ:number,maxPriceZ:number,
 *                  heightY:number,type:'bullish'|'bearish'}>}
 */
export function detectFVGs(voxels) {
  const imbalances = [];
  // TODO(Kai): FVG detection logic
  return imbalances;
}
