// src/logic/fvgDetector.js
// Owner: Kai. Scans candles for Fair Value Gaps and detects iFVG (Inverted FVG) flips
// when a subsequent candle closes completely through the gap.

export function detectFVGs(candles, minGap = 1.5, maxZones = 25) {
  if (!candles || candles.length < 3) return [];

  let minP = Infinity, maxP = -Infinity;
  for (const c of candles) {
    if (c.low < minP) minP = c.low;
    if (c.high > maxP) maxP = c.high;
  }
  const adaptiveMinGap = Math.max(minGap, (maxP - minP) * 0.004);

  const imbalances = [];

  for (let i = 1; i < candles.length - 1; i++) {
    const gap = {
      startX: candles[i - 1].x,
      endX: candles[i + 1].x,
      type: null,
      filledX: null,
      invertedX: null
    };

    if (candles[i - 1].high < candles[i + 1].low) {
      const size = candles[i + 1].low - candles[i - 1].high;
      if (size < adaptiveMinGap) continue;
      gap.minPrice = candles[i - 1].high;
      gap.maxPrice = candles[i + 1].low;
      gap.size = size;
      gap.type = 'bullish';
    } else if (candles[i - 1].low > candles[i + 1].high) {
      const size = candles[i - 1].low - candles[i + 1].high;
      if (size < adaptiveMinGap) continue;
      gap.minPrice = candles[i + 1].high;
      gap.maxPrice = candles[i - 1].low;
      gap.size = size;
      gap.type = 'bearish';
    } else {
      continue;
    }

    gap.heightY = 0.3;

    // Track first wick fill (filledX) and first body close through the zone (invertedX = iFVG)
    for (let j = i + 2; j < candles.length; j++) {
      if (gap.type === 'bullish') {
        if (gap.filledX === null && candles[j].low <= gap.minPrice) {
          gap.filledX = candles[j].x;
        }
        if (candles[j].close < gap.minPrice) {
          gap.invertedX = candles[j].x;
          break;
        }
      } else {
        if (gap.filledX === null && candles[j].high >= gap.maxPrice) {
          gap.filledX = candles[j].x;
        }
        if (candles[j].close > gap.maxPrice) {
          gap.invertedX = candles[j].x;
          break;
        }
      }
    }

    imbalances.push(gap);
  }

  // Prioritize unfilled FVGs and active iFVGs, then largest gap size
  return imbalances
    .sort((a, b) => {
      const scoreA = a.filledX == null ? 2 : (a.invertedX != null ? 1 : 0);
      const scoreB = b.filledX == null ? 2 : (b.invertedX != null ? 1 : 0);
      return scoreB - scoreA || b.size - a.size;
    })
    .slice(0, maxZones);
}