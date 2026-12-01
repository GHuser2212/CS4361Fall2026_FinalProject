// src/logic/fvgDetector.js
// Owner: Kai. Scans candles for Fair Value Gaps and filters out noise on large datasets.

export function detectFVGs(candles, minGap = 1.5, maxZones = 25) {
  if (!candles || candles.length < 3) return [];

  // Scale minimum gap with the dataset's total price range so multi-week 1M CSVs don't flood the chart
  let minP = Infinity, maxP = -Infinity;
  for (const c of candles) {
    if (c.low < minP) minP = c.low;
    if (c.high > maxP) maxP = c.high;
  }
  const adaptiveMinGap = Math.max(minGap, (maxP - minP) * 0.004);

  const imbalances = [];

  for (let i = 1; i < candles.length - 1; i++) {
    const gap = { startX: candles[i - 1].x, endX: candles[i + 1].x, type: null, filledX: null };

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

    for (let j = i + 2; j < candles.length; j++) {
      if (gap.type === 'bullish' && candles[j].low <= gap.minPrice) {
        gap.filledX = candles[j].x;
        break;
      }
      if (gap.type === 'bearish' && candles[j].high >= gap.maxPrice) {
        gap.filledX = candles[j].x;
        break;
      }
    }

    imbalances.push(gap);
  }

  // Keep only the largest zones (prioritizing unfilled ones) so the chart stays readable
  return imbalances
    .sort((a, b) => (a.filledX == null ? -1 : 1) - (b.filledX == null ? -1 : 1) || b.size - a.size)
    .slice(0, maxZones);
}