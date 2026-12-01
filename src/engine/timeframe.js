// src/engine/timeframe.js
// Re-buckets 1-minute MarketData into 5m / 15m columns on the client, so the TF
// buttons work without re-parsing the CSV. Same { voxels, imbalances } shape in and out.

export const TF_MINUTES = {
  '1m': 1,
  '5m': 5,
  '15m': 15,
  '30m': 30,
  '1h': 60,
  '1d': 1440,
  '1w': 10080,
  '1mo': 43200
};

/**
 * @param {{voxels: Array, imbalances: Array}} data  1-minute data (voxel.x = minute index)
 * @param {number} factor  minutes per new column (1, 5, 15)
 */
export function aggregateTimeframe(data, factor) {
  if (factor <= 1) return data;

  // Sum volume per (new column, price row); delta becomes a volume-weighted average
  const cells = new Map();
  for (const v of data.voxels) {
    const x = Math.floor(v.x / factor);
    const key = x * 100000 + v.z;
    let c = cells.get(key);
    if (!c) {
      c = { x, z: v.z, volume: 0, deltaSum: 0, price: v.price, timestamp: v.timestamp, firstX: v.x };
      cells.set(key, c);
    }
    c.volume += v.volume;
    c.deltaSum += v.delta * v.volume;
    if (v.x < c.firstX) { c.firstX = v.x; c.timestamp = v.timestamp; }
  }

  const merged = [...cells.values()].sort((a, b) => a.x - b.x || a.z - b.z);
  // Every cell in a column should show the column's open time
  const colTime = new Map();
  for (const c of merged) {
    const t = colTime.get(c.x);
    if (!t || c.firstX < t.firstX) colTime.set(c.x, c);
  }
  const maxVol = Math.max(...merged.map((c) => c.volume), 1);

  const voxels = merged.map((c, i) => ({
    id: i,
    x: c.x,
    z: c.z,
    volume: c.volume,
    normVolume: c.volume / maxVol,
    delta: c.volume ? c.deltaSum / c.volume : 0,
    price: c.price,
    timestamp: colTime.get(c.x).timestamp,
  }));

  // Gaps keep their price rows; their time span shrinks to the new columns.
  // (Once Kai's detectFVGs is real, it's better to re-run it on the new voxels.)
  const imbalances = (data.imbalances || []).map((g) => ({
    ...g,
    startX: Math.floor(g.startX / factor),
    endX: Math.floor(g.endX / factor),
    filledX: g.filledX == null ? null : Math.floor(g.filledX / factor),
  }));

  // Candles: open of the first bar, close of the last, extreme high/low, summed volume
  let candles;
  if (data.candles) {
    const groups = new Map();
    for (const c of data.candles) {
      const x = Math.floor(c.x / factor);
      const g = groups.get(x);
      if (!g) {
        groups.set(x, { ...c, x, _first: c.x, _last: c.x, _dv: c.delta * c.volume });
      } else {
        if (c.x < g._first) { g._first = c.x; g.open = c.open; g.timestamp = c.timestamp; }
        if (c.x > g._last) { g._last = c.x; g.close = c.close; }
        g.high = Math.max(g.high, c.high);
        g.low = Math.min(g.low, c.low);
        g.volume += c.volume;
        g._dv += c.delta * c.volume;
      }
    }
    candles = [...groups.values()]
      .sort((a, b) => a.x - b.x)
      .map(({ _first, _last, _dv, ...c }) => ({ ...c, delta: c.volume ? _dv / c.volume : 0 }));
  }

  return { candles, voxels, imbalances };
}
