// src/data/dataParser.js
// Owner: Wahid (Data).
//
// Turns OHLCV bars into the MarketData object the engine takes:
//   { candles, voxels, imbalances, meta }
//
//   candles    one per bar: { x, open, high, low, close, volume, delta, timestamp }
//   voxels     volume-at-price cells: { id, x, z, volume, normVolume, delta, price, timestamp }
//              (same shape as src/engine/mockData.js; price = basePrice + z * rowStep)
//   imbalances Fair Value Gaps from Kai's detectFVGs (the engine re-runs it per timeframe)
//   meta       what the parser found: symbol, interval, timeframe, delta source, row counts...
//
// Two entry points:
//   parseMarketCSV(fileOrText, opts)  CSV upload / sample files (uses Papa Parse)
//   buildMarketData(bars, opts)       any bar array, also used by the live feed (liveFeed.js)
//
// x is "minutes from the first bar" with gaps (nights, weekends) closed up, so the engine's
// 5M / 15M / 1H buttons group bars correctly whatever the file's own bar size is.

import { TF_MINUTES } from '../engine/timeframe.js';
import { detectFVGs } from '../logic/fvgDetector.js';

const MAX_BARS = 20000;          // keep the most recent N bars of huge files
const DISPLAY_ZONE = 'America/New_York'; // HUD labels say "EST"

// ------------------------------------------------------------------ column names

// Header cells are lowercased with everything but letters/digits removed before lookup,
// so "Close Price", "<CLOSE>", "close_price" and "ClosePrice" all match "closeprice".
const COLUMN_ALIASES = {
  datetime: ['datetime', 'timestamp', 'time', 'ts', 'opentime', 'date', 'gmttime', 'localtime', 'datetimeutc', 'timeutc', 'starttime', 'bartime', 'period'],
  date: ['date', 'day', 'tradedate'],
  clock: ['time', 'clock', 'hour'],
  open: ['open', 'o', 'openprice', 'first'],
  high: ['high', 'h', 'highprice', 'max'],
  low: ['low', 'l', 'lowprice', 'min'],
  close: ['close', 'c', 'closeprice', 'last', 'lastprice', 'price', 'settle', 'adjclose'],
  volume: ['volume', 'vol', 'v', 'totalvolume', 'tickvolume', 'tickvol', 'basevolume', 'qty', 'quantity', 'contracts', 'size'],
  buyVolume: ['buyvolume', 'buyvol', 'askvolume', 'askvol', 'takerbuybasevolume', 'takerbuyvolume', 'takerbuybase', 'upvolume', 'buys'],
  sellVolume: ['sellvolume', 'sellvol', 'bidvolume', 'bidvol', 'downvolume', 'sells'],
  delta: ['delta', 'volumedelta', 'netdelta', 'bardelta', 'orderflowdelta'],
};

const normHeader = (h) => String(h ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

function findColumn(headers, aliases, taken) {
  for (const a of aliases) {
    const i = headers.indexOf(a);
    if (i !== -1 && !taken.has(i)) return i;
  }
  return -1;
}

function mapColumns(headers) {
  const taken = new Set();
  const pick = (key) => {
    const i = findColumn(headers, COLUMN_ALIASES[key], taken);
    if (i !== -1) taken.add(i);
    return i;
  };
  // OHLC first so "price" / "last" etc. don't get grabbed by something else
  const cols = { open: pick('open'), high: pick('high'), low: pick('low'), close: pick('close') };
  cols.volume = pick('volume');
  cols.buyVolume = pick('buyVolume');
  cols.sellVolume = pick('sellVolume');
  cols.delta = pick('delta');

  // Separate "Date" + "Time" columns (NinjaTrader, MetaTrader, many brokers)
  const dateIdx = findColumn(headers, COLUMN_ALIASES.date, taken);
  const clockIdx = findColumn(headers, COLUMN_ALIASES.clock, new Set([...taken, dateIdx]));
  if (dateIdx !== -1 && clockIdx !== -1 && dateIdx !== clockIdx) {
    cols.date = dateIdx;
    cols.clock = clockIdx;
    cols.time = -1;
  } else {
    cols.time = pick('datetime');
  }
  return cols;
}

// ------------------------------------------------------------------ numbers & times

/** "1,234.50", "$18,400", " 18400.25 " -> number; anything else -> NaN */
export function toNumber(v) {
  if (typeof v === 'number') return v;
  if (v == null) return NaN;
  const s = String(v).trim().replace(/[$,\s]/g, '');
  if (s === '') return NaN;
  return Number(s);
}

const pad2 = (n) => String(n).padStart(2, '0');

/**
 * Parse one time cell. Returns { ms, zoned } or null.
 *   zoned = true  -> the value is a real instant (unix time, ISO with Z/offset)
 *   zoned = false -> wall-clock text with no zone ("2024-01-02 09:30"); we keep the clock as written
 * Wall-clock values are stored as if they were UTC and shown in UTC, so the chart shows the
 * same time that is in the file instead of shifting it to the viewer's timezone.
 */
export function parseTime(value) {
  if (value == null || value === '') return null;

  // Unix seconds / milliseconds / Excel serial days
  const num = typeof value === 'number' ? value : (/^\s*\d+(\.\d+)?\s*$/.test(String(value)) && !/^\s*\d{8}\s*$/.test(String(value)) ? Number(value) : NaN);
  if (Number.isFinite(num)) {
    if (num > 1e11) return { ms: num, zoned: true };            // ms
    if (num > 1e8) return { ms: num * 1000, zoned: true };      // seconds
    if (num > 20000 && num < 80000) {                           // Excel serial date
      return { ms: Math.round((num - 25569) * 86400000), zoned: false };
    }
    return null;
  }

  const s = String(value).trim();
  let m;

  // 2024-01-02, 2024.01.02, 2024/01/02 [T or space] 09:30[:00[.000]] [Z|+hh:mm|-hhmm]
  m = s.match(/^(\d{4})[-./](\d{1,2})[-./](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?\s*(Z|[+-]\d{2}:?\d{2}|UTC|GMT)?$/i);
  if (m) {
    const [, y, mo, d, hh = 0, mi = 0, ss = 0, zone] = m;
    const wall = Date.UTC(+y, +mo - 1, +d, +hh, +mi, +ss);
    if (!zone) return { ms: wall, zoned: false };
    if (/^(Z|UTC|GMT)$/i.test(zone)) return { ms: wall, zoned: true };
    const sign = zone[0] === '-' ? -1 : 1;
    const digits = zone.slice(1).replace(':', '');
    const offMin = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4)));
    return { ms: wall - offMin * 60000, zoned: true };
  }

  // 01/02/2024 09:30[:00] [AM|PM]  (US month/day/year)
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?$/i);
  if (m) {
    let [, mo, d, y, hh = 0, mi = 0, ss = 0, ampm] = m;
    y = +y < 100 ? 2000 + +y : +y;
    hh = +hh;
    if (ampm) hh = (hh % 12) + (ampm.toUpperCase() === 'PM' ? 12 : 0);
    return { ms: Date.UTC(y, +mo - 1, +d, hh, +mi, +ss), zoned: false };
  }

  // 20240102 093000 / 20240102 0930 / 20240102  (NinjaTrader export)
  m = s.match(/^(\d{4})(\d{2})(\d{2})(?:[\sT]+(\d{2})(\d{2})(\d{2})?)?$/);
  if (m) {
    const [, y, mo, d, hh = 0, mi = 0, ss = 0] = m;
    return { ms: Date.UTC(+y, +mo - 1, +d, +hh, +mi, +ss), zoned: false };
  }

  // Time of day only: 09:30 / 09:30:00 / 9:30 AM (no date -> day 0; sorted by file order)
  m = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i);
  if (m) {
    let [, hh, mi, ss = 0, ampm] = m;
    hh = +hh;
    if (ampm) hh = (hh % 12) + (ampm.toUpperCase() === 'PM' ? 12 : 0);
    return { ms: ((hh * 60 + +mi) * 60 + +ss) * 1000, zoned: false, timeOnly: true };
  }

  // Last resort: whatever the browser understands ("Jan 2 2024 9:30", RFC 2822, ...)
  const t = Date.parse(s);
  if (Number.isFinite(t)) return { ms: t, zoned: /(Z|GMT|UTC|[+-]\d{2}:?\d{2})\s*$/i.test(s) };
  return null;
}

/** Cached Intl formatters: building one per bar is slow for big files. */
const formatters = new Map();
function partsFor(ms, zone) {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, year: '2-digit', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    formatters.set(zone, f);
  }
  const p = {};
  for (const { type, value } of f.formatToParts(new Date(ms))) p[type] = value;
  return p;
}

/**
 * Label used by the tooltip, the time axis (first 5 chars) and the playback readout.
 *   intraday, one day : "09:35:00"
 *   intraday, many    : "09:35 12/01"
 *   daily and up      : "12/01/26"
 */
export function formatTimestamp(ms, { intervalMinutes = 1, multiDay = false, zone = DISPLAY_ZONE } = {}) {
  if (ms == null || !Number.isFinite(ms)) return '';
  const p = partsFor(ms, zone);
  if (intervalMinutes >= 1440) return `${p.month}/${p.day}/${p.year}`;
  if (multiDay) return `${p.hour}:${p.minute} ${p.month}/${p.day}`;
  return `${p.hour}:${p.minute}:${p.second}`;
}

// ------------------------------------------------------------------ interval detection

/** Median spacing between bars, in minutes (null if there are no times). */
export function detectIntervalMinutes(bars) {
  const diffs = [];
  for (let i = 1; i < bars.length; i++) {
    const a = bars[i - 1].time, b = bars[i].time;
    if (a == null || b == null) continue;
    const d = (b - a) / 60000;
    if (d > 0) diffs.push(d);
  }
  if (!diffs.length) return null;
  diffs.sort((a, b) => a - b);
  return diffs[Math.floor(diffs.length / 2)];
}

/**
 * Map a bar size to the engine's timeframe keys.
 *   exact  -> the TF button that matches the file (5-minute file -> '5m')
 *   else   -> the smallest TF that is at least one bar wide, so nothing is mislabeled
 */
export function matchTimeframe(minutes) {
  if (!minutes) return { key: '1m', stepMinutes: 1, exact: false };
  const entries = Object.entries(TF_MINUTES).sort((a, b) => a[1] - b[1]);
  for (const [key, tf] of entries) {
    const tol = key === '1mo' ? 0.12 : key === '1w' ? 0.05 : 0.08; // months are 28-31 days
    if (Math.abs(minutes - tf) / tf <= tol) return { key, stepMinutes: tf, exact: true };
  }
  const step = Math.max(1, Math.round(minutes));
  const up = entries.find(([, tf]) => tf >= step) || entries[entries.length - 1];
  return { key: up[0], stepMinutes: step, exact: false };
}

// ------------------------------------------------------------------ delta & voxels

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * Bar delta normalized to [-1, 1] (= net aggressive volume / volume).
 * Real order flow when the source has it, otherwise an estimate from where the bar closed.
 */
export function barDelta(bar) {
  const vol = bar.volume;
  if (Number.isFinite(bar.delta) && vol > 0) return { delta: clamp(bar.delta / vol, -1, 1), real: true };
  if (Number.isFinite(bar.buyVolume) && Number.isFinite(bar.sellVolume) && bar.buyVolume + bar.sellVolume > 0) {
    return { delta: clamp((bar.buyVolume - bar.sellVolume) / (bar.buyVolume + bar.sellVolume), -1, 1), real: true };
  }
  if (Number.isFinite(bar.buyVolume) && vol > 0) {
    return { delta: clamp((2 * bar.buyVolume - vol) / vol, -1, 1), real: true };
  }
  // Estimate: average of the close-location value ((C-L)-(H-C))/(H-L) and body/range.
  const range = bar.high - bar.low;
  if (!(range > 0)) return { delta: 0, real: false };
  const clv = ((bar.close - bar.low) - (bar.high - bar.close)) / range;
  const body = (bar.close - bar.open) / range;
  return { delta: clamp(0.5 * clv + 0.5 * body, -1, 1), real: false };
}

/** 1, 2, 2.5, 5 x 10^n step that is at least `raw` (works for NQ, BTC, EURUSD, penny stocks). */
export function niceStep(raw) {
  if (!(raw > 0)) return 1;
  const base = Math.pow(10, Math.floor(Math.log10(raw)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * base >= raw - 1e-12) return m * base;
  return 10 * base;
}

/**
 * Normalized bars -> MarketData.
 * bars: [{ time (ms|null), open, high, low, close, volume, buyVolume?, sellVolume?, delta? }]
 * opts:
 *   intervalMinutes  bar size (auto-detected when omitted)
 *   xMode            'index' (default: gaps closed up) or 'time' (x = minutes since bars[0], live feed)
 *   targetRows       number of price rows across the whole chart (auto)
 *   zone             display timezone for zoned times
 *   symbol, source   copied into meta
 */
export function buildMarketData(bars, opts = {}) {
  if (!bars?.length) throw new Error('No bars to build.');

  const interval = opts.intervalMinutes ?? detectIntervalMinutes(bars) ?? 1;
  const tf = matchTimeframe(interval);
  const hasTime = bars[0].time != null;
  const zone = opts.zone ?? DISPLAY_ZONE;
  const firstT = bars[0].time, lastT = bars[bars.length - 1].time;
  const multiDay = hasTime && tf.stepMinutes < 1440 && (lastT - firstT) > 20 * 3600 * 1000;

  // Price grid
  let minP = Infinity, maxP = -Infinity;
  for (const b of bars) {
    if (b.low < minP) minP = b.low;
    if (b.high > maxP) maxP = b.high;
  }
  const targetRows = opts.targetRows ?? (bars.length > 1500 ? 30 : bars.length > 600 ? 40 : 50);
  const rowStep = niceStep(Math.max((maxP - minP) / targetRows, Math.abs(maxP) * 1e-7, 1e-9));
  const basePrice = Math.floor(minP / rowStep) * rowStep;
  const rowOf = (p) => Math.round((p - basePrice) / rowStep);

  const candles = [];
  const rawVoxels = [];
  let realDelta = 0;
  let maxCell = 0;

  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const x = opts.xMode === 'time' && hasTime
      ? Math.round((b.time - firstT) / 60000)
      : i * tf.stepMinutes;
    const timestamp = hasTime
      ? formatTimestamp(b.time, { intervalMinutes: tf.stepMinutes, multiDay, zone: b.zoned === false ? 'UTC' : zone })
      : syntheticClock(i);
    const volume = Number.isFinite(b.volume) && b.volume > 0 ? b.volume : 0;
    const { delta, real } = barDelta({ ...b, volume });
    if (real) realDelta++;

    candles.push({ x, open: b.open, high: b.high, low: b.low, close: b.close, volume, delta, timestamp });

    // Volume at price: spread the bar's volume over its rows, heavier near the body and the
    // typical price, so each bar has its own little profile (and a POC) instead of a flat bar.
    const zLo = rowOf(b.low), zHi = Math.max(zLo, rowOf(b.high));
    const bodyLo = rowOf(Math.min(b.open, b.close)), bodyHi = rowOf(Math.max(b.open, b.close));
    const center = (b.high + b.low + b.close) / 3;
    const sigma = Math.max(1, (zHi - zLo + 1) / 2.5);
    const weights = [];
    let wSum = 0;
    for (let z = zLo; z <= zHi; z++) {
      const dz = (basePrice + z * rowStep - center) / rowStep;
      const w = Math.exp(-(dz * dz) / (2 * sigma * sigma)) * (z >= bodyLo && z <= bodyHi ? 1 : 0.6);
      weights.push(w);
      wSum += w;
    }
    const span = Math.max(1, (zHi - zLo) / 2);
    const fallbackVol = volume > 0 ? volume : 1; // keep a visible cell when the file has no volume
    for (let z = zLo, k = 0; z <= zHi; z++, k++) {
      const cellVol = (fallbackVol * weights[k]) / (wSum || 1);
      if (cellVol > maxCell) maxCell = cellVol;
      // Buyers lift the top of a bar, sellers hit the bottom: shade delta by position.
      const rel = (z - (zLo + zHi) / 2) / span;
      rawVoxels.push({
        x, z,
        volume: cellVol,
        delta: clamp(delta + 0.3 * rel, -1, 1),
        price: basePrice + z * rowStep,
        timestamp,
      });
    }
  }

  const voxels = rawVoxels.map((v, id) => ({ ...v, id, normVolume: maxCell ? v.volume / maxCell : 0 }));

  let imbalances = [];
  try { imbalances = detectFVGs(candles); } catch (e) { console.warn('[dataParser] detectFVGs failed', e); }

  return {
    candles,
    voxels,
    imbalances,
    meta: {
      symbol: opts.symbol ?? null,
      source: opts.source ?? null,
      bars: bars.length,
      intervalMinutes: interval,
      timeframe: tf.key,          // set engine.timeframe to this before loadMarketData
      exactTimeframe: tf.exact,
      stepMinutes: tf.stepMinutes,
      rowStep,
      basePrice,
      deltaSource: realDelta === 0 ? 'estimated' : realDelta === bars.length ? 'order-flow' : 'mixed',
      firstTime: firstT ?? null,
      lastTime: lastT ?? null,
      multiDay,
    },
  };
}

function syntheticClock(i) {
  const minute = 9 * 60 + 30 + i;
  return `${pad2(Math.floor(minute / 60) % 24)}:${pad2(minute % 60)}:00`;
}

// ------------------------------------------------------------------ CSV

const isNumericCell = (v) => Number.isFinite(toNumber(v));

/** Turn Papa's raw rows (arrays) into normalized bars + a report of what was skipped. */
export function rowsToBars(rows) {
  rows = rows.filter((r) => Array.isArray(r) && r.some((c) => String(c ?? '').trim() !== ''));
  if (!rows.length) throw new Error('The file is empty.');

  // Header row? Any non-numeric, non-date cell in row 0 means yes.
  const first = rows[0];
  const hasHeader = first.some((c) => !isNumericCell(c) && !parseTime(c));
  let cols;
  if (hasHeader) {
    cols = mapColumns(first.map(normHeader));
    rows = rows.slice(1);
  } else {
    cols = guessHeaderless(first);
  }

  if (cols.open === -1 && cols.close === -1) {
    throw new Error('Could not find price columns. Expected headers like: time, open, high, low, close, volume.');
  }

  const bars = [];
  let skipped = 0, zonedCount = 0, timeOnly = false;
  for (const r of rows) {
    const get = (i) => (i >= 0 ? r[i] : undefined);
    let close = toNumber(get(cols.close));
    let open = toNumber(get(cols.open));
    let high = toNumber(get(cols.high));
    let low = toNumber(get(cols.low));
    // Close-only files (e.g. a price series): make flat bars
    if (!Number.isFinite(open)) open = close;
    if (!Number.isFinite(close)) close = open;
    if (!Number.isFinite(open) || !Number.isFinite(close)) { skipped++; continue; }
    if (!Number.isFinite(high)) high = Math.max(open, close);
    if (!Number.isFinite(low)) low = Math.min(open, close);
    // Repair swapped / inconsistent highs and lows
    const hi = Math.max(high, low, open, close);
    const lo = Math.min(high, low, open, close);

    let t = null;
    if (cols.time >= 0) t = parseTime(get(cols.time));
    else if (cols.date >= 0) t = parseTime(`${String(get(cols.date)).trim()} ${String(get(cols.clock) ?? '').trim()}`) ?? parseTime(get(cols.date));
    if (t?.zoned) zonedCount++;
    if (t?.timeOnly) timeOnly = true;

    bars.push({
      time: t ? t.ms : null,
      zoned: t ? t.zoned : undefined,
      open, high: hi, low: lo, close,
      volume: toNumber(get(cols.volume)),
      buyVolume: toNumber(get(cols.buyVolume)),
      sellVolume: toNumber(get(cols.sellVolume)),
      delta: toNumber(get(cols.delta)),
    });
  }
  if (!bars.length) throw new Error('No rows had usable prices.');

  // Times: if some rows have no time, drop the time column altogether (bars keep file order)
  const timed = bars.filter((b) => b.time != null).length;
  if (timed < bars.length * 0.9) {
    for (const b of bars) b.time = null;
  } else if (timed < bars.length) {
    skipped += bars.length - timed;
    for (let i = bars.length - 1; i >= 0; i--) if (bars[i].time == null) bars.splice(i, 1);
  }

  let reversed = false, duplicates = 0;
  if (bars[0].time != null) {
    if (timeOnly) {
      // Clock times only: roll past midnight in file order
      let dayAdd = 0;
      for (let i = 1; i < bars.length; i++) {
        if (bars[i].time + dayAdd < bars[i - 1].time - 6 * 3600000) dayAdd += 86400000;
        bars[i].time += dayAdd;
      }
    } else {
      // Newest-first exports (many brokers) -> oldest first; then sort and drop duplicate times
      if (bars[0].time > bars[bars.length - 1].time) { bars.reverse(); reversed = true; }
      bars.sort((a, b) => a.time - b.time);
      for (let i = bars.length - 1; i > 0; i--) {
        if (bars[i].time === bars[i - 1].time) { bars.splice(i - 1, 1); duplicates++; }
      }
    }
  }

  let trimmed = 0;
  if (bars.length > MAX_BARS) {
    trimmed = bars.length - MAX_BARS;
    bars.splice(0, trimmed);
  }

  return { bars, report: { hasHeader, skipped, reversed, duplicates, trimmed, zoned: zonedCount > 0, columns: cols } };
}

/** No header: guess the layout from the first row. */
function guessHeaderless(row) {
  const n = row.length;
  const none = { buyVolume: -1, sellVolume: -1, delta: -1, date: -1, clock: -1 };
  const isTime = (c) => !!parseTime(c) && !(isNumericCell(c) && Math.abs(toNumber(c)) < 1e8);
  // MetaTrader: 2024.01.02,09:30,O,H,L,C,V
  if (n >= 6 && isTime(row[0]) && /^\d{1,2}:\d{2}/.test(String(row[1]).trim())) {
    return { ...none, time: -1, date: 0, clock: 1, open: 2, high: 3, low: 4, close: 5, volume: n > 6 ? 6 : -1 };
  }
  // time,O,H,L,C[,V]
  if (n >= 5 && isTime(row[0])) {
    return { ...none, time: 0, open: 1, high: 2, low: 3, close: 4, volume: n > 5 ? 5 : -1 };
  }
  // O,H,L,C[,V]
  if (n >= 4) return { ...none, time: -1, open: 0, high: 1, low: 2, close: 3, volume: n > 4 ? 4 : -1 };
  throw new Error('Could not work out the columns. Add a header row: time,open,high,low,close,volume');
}

/** "NQ1_1m_2026-12-01_RTH.csv" -> "NQ1 1M 2026 12 01 RTH" */
export function symbolFromFilename(name = '') {
  const clean = String(name).replace(/\.(csv|txt)$/i, '').replace(/[_-]+/g, ' ').trim().toUpperCase();
  return clean || 'CUSTOM';
}

/**
 * Parse a CSV File / Blob / string into MarketData.
 * @param {File|Blob|string} input
 * @param {{ name?: string, papa?: object, intervalMinutes?: number }} opts
 * @returns {Promise<{candles, voxels, imbalances, meta}>}
 */
export function parseMarketCSV(input, opts = {}) {
  const Papa = opts.papa ?? globalThis.Papa;
  if (!Papa) return Promise.reject(new Error('Papa Parse is not loaded.'));
  const name = opts.name ?? input?.name ?? 'data.csv';

  return new Promise((resolve, reject) => {
    Papa.parse(input, {
      header: false,
      dynamicTyping: false,   // we convert ourselves ("1,234.5" and leading zeros in times)
      skipEmptyLines: 'greedy',
      complete: (results) => {
        try {
          const { bars, report } = rowsToBars(results.data);
          const data = buildMarketData(bars, {
            intervalMinutes: opts.intervalMinutes,
            symbol: opts.symbol ?? symbolFromFilename(name),
            source: name,
          });
          data.meta.report = report;
          data.meta.parseErrors = results.errors?.length ?? 0;
          resolve(data);
        } catch (err) {
          reject(err);
        }
      },
      error: (err) => reject(err),
    });
  });
}

/** Fetch a CSV from the site (e.g. data/samples/...) and parse it. Needs an http server. */
export async function loadMarketCSVFromUrl(url, opts = {}) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not load ${url} (${res.status})`);
  const text = await res.text();
  return parseMarketCSV(text, { name: url.split('/').pop(), ...opts });
}
