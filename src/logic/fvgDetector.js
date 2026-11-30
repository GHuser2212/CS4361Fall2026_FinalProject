// src/logic/fvgDetector.js
// Owner: Kai. Called with marketData.candles; result becomes marketData.imbalances.

/**
 * Scans candles for Fair Value Gaps (3-candle rule: the gap between candle[i-1]
 * and candle[i+1] that candle[i] jumped over).
 * @param {Array<{x:number,open:number,high:number,low:number,close:number,
 *                volume:number,delta:number,timestamp:string}>} candles
 * @returns {Array<{startX:number,endX:number,minPriceZ:number,maxPriceZ:number,
 *                  minPrice:number,maxPrice:number,heightY:number,
 *                  type:'bullish'|'bearish',filledX:number|null}>}
 */
export function detectFVGs(candles, minGap = 1.5) {
  const imbalances = [];
  
  for (let i = 1; i < candles.length - 1; i++) {
    const gap = { startX: candles[i - 1].x, endX: candles[i + 1].x, type: null, filledX: null };

    if (candles[i - 1].high < candles[i + 1].low) {
      if (candles[i + 1].low - candles[i - 1].high < minGap) {
        continue;
      }
      gap.minPrice = candles[i - 1].high;
      gap.maxPrice = candles[i + 1].low;
      gap.type = 'bullish';
    } else if (candles[i - 1].low > candles[i + 1].high) {
      if (candles[i - 1].low - candles[i + 1].high < minGap) {
        continue;
      }
      gap.minPrice = candles[i + 1].high;
      gap.maxPrice = candles[i - 1].low;
      gap.type = 'bearish';
    } else {
      continue;
    }

    gap.heightY = 0.3;

    for (let j = i + 2; j < candles.length; j++) {
      if (gap.type === 'bullish') {
        if (candles[j].low <= gap.minPrice) {
          gap.filledX = candles[j].x;
          break;
        }
      }
      if (gap.type === 'bearish') {
        if (candles[j].high >= gap.maxPrice) {
          gap.filledX = candles[j].x;
          break;
        }
      }
    }

    imbalances.push(gap);
  }

  return imbalances;
}
