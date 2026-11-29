// src/engine/mockData.js
// Temporary fake MarketData so the engine runs before Wahid's dataParser.js lands.
// One regular NQ session (09:30-16:00, 390 one-minute bars).
// Shape the parser should output:
//   { candles, voxels, imbalances }
//   candles:    one per minute { x, open, high, low, close, volume, delta, timestamp }
//   voxels:     volume at each price row per minute (footprint)
//   imbalances: FVGs (optional; Kai's detector can produce these)
// Delete this file (and its import in scene.js) once real CSV data works.

const ROW_POINTS = 1.0; // 1 price row = 1.00 NQ point (4 ticks)

export function createMockMarketData(columns = 390, seed = 11) {
  let s = seed;
  const rand = () => ((s = (s * 16807) % 2147483647) / 2147483647);

  const basePrice = 18440;
  let price = basePrice;
  let drift = 0;
  const raw = [];
  const bars = [];

  for (let x = 0; x < columns; x++) {
    // Mean-reverting walk with momentum bursts, so the session trends then chops
    const burst = rand() < 0.03 ? (rand() - 0.5) * 14 : 0;
    drift = drift * 0.82 + (rand() - 0.5) * 2.4 + burst - (price - basePrice) * 0.015;
    const open = price;
    price += drift;
    const close = price;
    const high = Math.max(open, close) + rand() * 3.5;
    const low = Math.min(open, close) - rand() * 3.5;

    const rowLow = Math.floor((low - basePrice) / ROW_POINTS);
    const rowHigh = Math.ceil((high - basePrice) / ROW_POINTS);
    const poc = (close - basePrice) / ROW_POINTS + (rand() - 0.5) * 3;
    const barStrength = 0.5 + rand() * 0.8 + (x % 60 < 3 ? 0.9 : 0) + (Math.abs(burst) > 0 ? 1.2 : 0);
    const dir = Math.sign(close - open) || 1;

    const minute = 30 + x;
    const timestamp = `${String(9 + Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}:00`;
    let barVol = 0, barDelta = 0;

    for (let row = rowLow; row <= rowHigh; row++) {
      const dist = row - poc;
      const volume = Math.round(500 * barStrength * Math.exp(-(dist * dist) / 18) * (0.6 + rand() * 0.6));
      if (volume < 8) continue;
      const rel = (row - (rowLow + rowHigh) / 2) / Math.max(1, (rowHigh - rowLow) / 2);
      const delta = Math.max(-1, Math.min(1, dir * (0.35 + 0.5 * rel * dir) + (rand() - 0.5) * 0.5));
      raw.push({ x, row, volume, delta, price: basePrice + row * ROW_POINTS, timestamp });
      barVol += volume;
      barDelta += delta * volume;
    }
    bars.push({ x, open, high, low, close, volume: barVol, delta: barVol ? barDelta / barVol : 0, timestamp });
  }

  // Shift price rows so z starts at 0, normalize volume to 0..1
  const minRow = Math.min(...raw.map((r) => r.row));
  const maxVol = Math.max(...raw.map((r) => r.volume));
  const voxels = raw.map((r, i) => ({
    id: i,
    x: r.x,
    z: r.row - minRow,
    volume: r.volume,
    normVolume: r.volume / maxVol,
    delta: r.delta,
    price: r.price,
    timestamp: r.timestamp,
  }));

  const round = (p) => Math.round(p * 4) / 4; // NQ tick
  const candles = bars.map((b) => ({ ...b, open: round(b.open), high: round(b.high), low: round(b.low), close: round(b.close) }));

  // Real 3-candle FVG rule: gap between candle[i-1] and candle[i+1] that candle[i] jumped over.
  // filledX = first later bar that trades back through the whole gap (null = still open).
  const rowOf = (p) => Math.round((p - basePrice) / ROW_POINTS) - minRow;
  const imbalances = [];
  for (let i = 1; i < candles.length - 1; i++) {
    const a = candles[i - 1], c = candles[i + 1];
    let type = null, lo, hi;
    if (c.low - a.high >= 1.5) { type = 'bullish'; lo = a.high; hi = c.low; }
    else if (a.low - c.high >= 1.5) { type = 'bearish'; lo = c.high; hi = a.low; }
    if (!type) continue;
    let filledX = null;
    for (let j = i + 2; j < candles.length; j++) {
      if ((type === 'bullish' && candles[j].low <= lo) || (type === 'bearish' && candles[j].high >= hi)) { filledX = j; break; }
    }
    imbalances.push({
      startX: i - 1, endX: i + 1,
      minPriceZ: rowOf(lo), maxPriceZ: Math.max(rowOf(lo), rowOf(hi) - 1),
      minPrice: lo, maxPrice: hi,
      heightY: 0.3, type, filledX,
    });
  }

  return { candles, voxels, imbalances };
}
