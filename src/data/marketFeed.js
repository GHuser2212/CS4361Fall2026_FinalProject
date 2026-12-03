// src/data/marketFeed.js
// Live NQ / ES futures and US stocks / ETFs, polled from Yahoo Finance through server.py.
//
// What is possible for free (checked Dec 2026):
//   NQ=F, ES=F (CME futures)  about 10 minutes delayed. Real-time CME data is licensed and paid.
//   QQQ, SPY (and any US stock) real-time, during market hours (09:30-16:00 New York).
//   QQQ tracks the Nasdaq-100 like NQ, SPY tracks the S&P 500 like ES.
// Yahoo blocks browser requests from other sites, so the page asks the local server
// (python3 server.py, route /api/yahoo) to fetch it. VS Code Live Server can't do this.
//
// Same interface as LiveFeed (liveFeed.js), so the HUD treats both alike:
//   const feed = new MarketFeed({ symbol: 'NQ', onData(data, info) {...}, onStatus(s) {...} });
//   feed.start();  ...  feed.stop();
// onStatus states: connecting, live, closed (no new bars: market shut), reconnecting, error, stopped.

import { buildMarketData, formatTimestamp } from './dataParser.js';

export const MARKET_SYMBOLS = {
  NQ: { label: 'NQ1!', yahoo: 'NQ=F', delayMinutes: 10 },
  ES: { label: 'ES1!', yahoo: 'ES=F', delayMinutes: 10 },
  QQQ: { label: 'QQQ', yahoo: 'QQQ', delayMinutes: 0 },
  SPY: { label: 'SPY', yahoo: 'SPY', delayMinutes: 0 },
};

/** True for symbols this feed handles: the table above, or any Yahoo ticker as "yahoo:AAPL". */
export const isMarketSymbol = (s) => String(s).toUpperCase() in MARKET_SYMBOLS || /^yahoo:/i.test(s);

const MINUTE = 60000;
const API = '/api/yahoo';
const SESSION_GAP_MINUTES = 30; // a longer pause than this is a session break (night, weekend)

async function getJSON(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 9000);
  try {
    const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
    if (!res.ok) {
      let detail = '';
      try { detail = (await res.json())?.error ?? ''; } catch { /* not JSON (e.g. Live Server's 404 page) */ }
      throw Object.assign(new Error(detail || `HTTP ${res.status}`), { status: res.status });
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Yahoo chart JSON -> sorted 1-minute bars. Yahoo's trailing "current price" point is merged into its minute. */
export function yahooToBars(json) {
  const r = json?.chart?.result?.[0];
  if (!r) throw new Error(json?.chart?.error?.description || 'no data from Yahoo');
  const ts = r.timestamp || [];
  const q = r.indicators?.quote?.[0] || {};
  const bars = [];
  for (let i = 0; i < ts.length; i++) {
    const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i];
    if (![o, h, l, c].every(Number.isFinite)) continue;
    const time = Math.floor((ts[i] * 1000) / MINUTE) * MINUTE;
    const volume = Number.isFinite(q.volume?.[i]) ? q.volume[i] : 0;
    const last = bars[bars.length - 1];
    if (last && time < last.time) continue;
    if (last && time === last.time) {
      last.high = Math.max(last.high, h);
      last.low = Math.min(last.low, l);
      last.close = c;
      last.volume += volume;
      continue;
    }
    bars.push({ time, open: o, high: h, low: l, close: c, volume, zoned: true });
  }
  return { bars, meta: r.meta ?? {} };
}

/**
 * Shorten session breaks so the chart has no long empty stretch. Each bar keeps its
 * minute within the half hour, so 5M / 15M / 30M buckets still line up with the real clock
 * (1H buckets start on the half hour after a 09:30 stock open, like most stock charts).
 */
function closeSessionGaps(bars) {
  let shift = 0;
  return bars.map((b, i) => {
    if (i > 0 && (b.time - bars[i - 1].time) / MINUTE > SESSION_GAP_MINUTES) {
      let v = bars[i - 1].time - shift + MINUTE;
      const want = Math.floor(b.time / MINUTE) % 30;
      while (Math.floor(v / MINUTE) % 30 !== want) v += MINUTE;
      shift = b.time - v;
    }
    return shift ? { ...b, time: b.time - shift } : b;
  });
}

/** Keep about `keep` bars, starting on a full hour (or quarter hour) so buckets line up. */
function trimWindow(bars, keep) {
  if (bars.length <= keep) return bars;
  const maxCut = bars.length - keep;
  const minuteOf = (i) => Math.floor(bars[i].time / MINUTE) % 60;
  for (const step of [60, 15]) {
    for (let i = maxCut; i >= Math.max(0, maxCut - 59); i--) if (minuteOf(i) % step === 0) return bars.slice(i);
  }
  return bars.slice(maxCut);
}

export class MarketFeed {
  /**
   * @param {object} o
   * @param {string} [o.symbol='NQ']       key of MARKET_SYMBOLS, or "yahoo:<ticker>"
   * @param {number} [o.windowBars=360]    1-minute bars kept on the chart (6 h of trading)
   * @param {number} [o.pollMs=5000]       how often to ask for new bars
   * @param {(data:object, info:object)=>void} o.onData
   * @param {(s:{state:string, provider?:string, message?:string})=>void} [o.onStatus]
   */
  constructor({ symbol = 'NQ', windowBars = 360, pollMs = 5000, onData, onStatus } = {}) {
    const key = String(symbol).toUpperCase();
    const ticker = key.replace(/^YAHOO:/, '');
    this.sym = MARKET_SYMBOLS[key] ?? { label: ticker, yahoo: ticker, delayMinutes: null };
    this.symbolKey = key;
    this.windowBars = windowBars;
    this.pollMs = pollMs;
    this.onData = onData ?? (() => {});
    this.onStatus = onStatus ?? (() => {});
    this.bars = [];
    this.stopped = true;
    this._state = null;
    this._sent = 0;
    this._fails = 0;
    this._busy = false;
  }

  get label() { return this.sym.label; }

  /** Shown in the status badge, e.g. "YAHOO · 10M DELAY". */
  get providerLabel() {
    return this.sym.delayMinutes ? `YAHOO · ${this.sym.delayMinutes}M DELAY` : 'YAHOO';
  }

  async start() {
    this.stopped = false;
    this.onStatus({ state: 'connecting' });
    try {
      const json = await getJSON(`${API}?symbol=${encodeURIComponent(this.sym.yahoo)}&interval=1m&range=5d`);
      if (this.stopped) return;
      const { bars, meta } = yahooToBars(json);
      if (!bars.length) throw new Error(`no 1-minute bars for ${this.sym.yahoo}`);
      this.meta = meta;
      this.bars = trimWindow(bars, this.windowBars);
      this._emit();
      this._updateState(true);
      this._timer = setInterval(() => this._poll(), this.pollMs);
    } catch (err) {
      if (this.stopped) return;
      this.stopped = true;
      this.onStatus({ state: 'error', message: this._explain(err) });
    }
  }

  stop() {
    this.stopped = true;
    clearInterval(this._timer);
    this.onStatus({ state: 'stopped' });
  }

  /** MarketData for the current window (x in minutes, session breaks shortened, labels in real time). */
  snapshot() {
    const data = buildMarketData(closeSessionGaps(this.bars), {
      intervalMinutes: 1,
      xMode: 'time',
      symbol: this.sym.label,
      source: 'YAHOO',
    });
    const multiDay = this.bars[this.bars.length - 1].time - this.bars[0].time > 20 * 3600 * 1000;
    const labelAtX = new Map();
    data.candles.forEach((c, i) => {
      c.timestamp = formatTimestamp(this.bars[i].time, { intervalMinutes: 1, multiDay });
      labelAtX.set(c.x, c.timestamp);
    });
    for (const v of data.voxels) v.timestamp = labelAtX.get(v.x) ?? v.timestamp;
    data.meta.live = true;
    data.meta.delayMinutes = this.sym.delayMinutes;
    return data;
  }

  // -------------------------------------------------------------- internals

  async _poll() {
    if (this.stopped || this._busy) return;
    this._busy = true;
    try {
      const last = this.bars[this.bars.length - 1].time;
      const from = Math.floor(Math.max(last - 2 * MINUTE, Date.now() - 6 * 24 * 60 * MINUTE) / 1000);
      const to = Math.floor(Date.now() / 1000) + 60;
      const json = await getJSON(`${API}?symbol=${encodeURIComponent(this.sym.yahoo)}&interval=1m&period1=${from}&period2=${to}`);
      if (this.stopped) return;
      let changed = false;
      for (const b of yahooToBars(json).bars) changed = this._upsert(b) || changed;
      const recovered = this._fails > 0;
      this._fails = 0;
      if (changed) this._emit();
      this._updateState(recovered);
    } catch (err) {
      if (this.stopped) return;
      // Keep polling (that is the retry); tell the HUD after a few misses in a row
      if (++this._fails === 3) {
        this._state = 'reconnecting';
        this.onStatus({ state: 'reconnecting', provider: this.providerLabel, message: this._explain(err) });
      }
    } finally {
      this._busy = false;
    }
  }

  /** "live" while new bars keep arriving, "closed" when the newest bar is old (market shut). */
  _updateState(force = false) {
    const age = Date.now() - this.bars[this.bars.length - 1].time;
    const allowed = ((this.sym.delayMinutes ?? 0) + 6) * MINUTE;
    const state = age > allowed ? 'closed' : 'live';
    if (state === this._state && !force) return;
    this._state = state;
    this.onStatus({ state, provider: this.providerLabel });
  }

  _emit() {
    let data;
    try { data = this.snapshot(); } catch (err) { console.warn('[marketFeed]', err); return; }
    const last = this.bars[this.bars.length - 1];
    this.onData(data, {
      first: this._sent++ === 0,
      provider: this.providerLabel,
      symbol: this.sym.label,
      lastPrice: last?.close,
      lastTime: last?.time,
    });
  }

  /** Add or replace a bar; returns true if anything changed. */
  _upsert(bar) {
    const bars = this.bars;
    const last = bars[bars.length - 1];
    if (!last || bar.time > last.time) {
      bars.push(bar);
      if (bars.length > this.windowBars + 60) this.bars = trimWindow(bars, this.windowBars);
      return true;
    }
    for (let i = bars.length - 1; i >= 0 && bars[i].time >= bar.time; i--) {
      if (bars[i].time !== bar.time) continue;
      const o = bars[i];
      if (o.open === bar.open && o.high === bar.high && o.low === bar.low && o.close === bar.close && o.volume === bar.volume) return false;
      bars[i] = bar;
      return true;
    }
    return false;
  }

  _explain(err) {
    if (err?.status === 404) {
      return 'Live futures/stocks need the local server. In the project folder run:  python3 server.py  ' +
        'then open http://127.0.0.1:5501/scene.html (VS Code Live Server cannot reach Yahoo).';
    }
    if (err?.name === 'AbortError') return 'Yahoo did not answer in time.';
    return `Yahoo: ${err?.message || err}`;
  }
}
