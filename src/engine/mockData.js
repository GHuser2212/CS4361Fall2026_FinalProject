// src/engine/mockData.js
// Built-in realistic futures datasets for instant 1-click switching during demos,
// plus default createMockMarketData() for initial load.

const ROW_POINTS = 1.0;

export const BUILTIN_PRESETS = {
  nq_volatile: { label: 'NQ1! // NY OPEN VOLATILITY', basePrice: 18440, seed: 11, trend: 0.0, volMult: 1.15, cols: 390 },
  es_trend:    { label: 'ES1! // INSTITUTIONAL TREND', basePrice: 5280,  seed: 42, trend: 0.14, volMult: 0.9,  cols: 390 },
  nq_sweep:    { label: 'NQ1! // LIQUIDITY SWEEP',     basePrice: 20150, seed: 89, trend: -0.06, volMult: 1.4, cols: 390 },
};

export function createPresetMarketData(presetId = 'nq_volatile') {
  const cfg = BUILTIN_PRESETS[presetId] || BUILTIN_PRESETS.nq_volatile;
  return createMockMarketData(cfg.cols, cfg.seed, cfg.basePrice, cfg.trend, cfg.volMult);
}

export function createMockMarketData(columns = 390, seed = 11, basePrice = 18440, trendBias = 0.0, volMult = 1.0) {
  let s = seed;
  const rand = () => ((s = (s * 16807) % 2147483647) / 2147483647);

  let price = basePrice;
  let drift = 0;
  const raw = [];
  const bars = [];

  for (let x = 0; x < columns; x++) {
    const burst = rand() < 0.035 ? (rand() - 0.48) * 15 * volMult : 0;
    const meanRev = trendBias === 0 ? -(price - basePrice) * 0.015 : -(price - (basePrice + x * trendBias)) * 0.02;
    drift = drift * 0.82 + (rand() - 0.5) * 2.4 * volMult + trendBias + burst + meanRev;

    const open = price;
    price += drift;
    const close = price;
    const high = Math.max(open, close) + rand() * 3.5 * volMult;
    const low = Math.min(open, close) - rand() * 3.5 * volMult;

    const rowLow = Math.floor((low - basePrice) / ROW_POINTS);
    const rowHigh = Math.ceil((high - basePrice) / ROW_POINTS);
    const poc = (close - basePrice) / ROW_POINTS + (rand() - 0.5) * 3;
    const barStrength = 0.5 + rand() * 0.8 + (x % 60 < 3 ? 0.9 : 0) + (Math.abs(burst) > 0 ? 1.3 : 0);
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

  const round = (p) => Math.round(p * 4) / 4;
  const candles = bars.map((b) => ({ ...b, open: round(b.open), high: round(b.high), low: round(b.low), close: round(b.close) }));

  return { candles, voxels, imbalances: [] };
}