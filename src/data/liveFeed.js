// src/data/liveFeed.js
// Owner: Wahid (Data).
//
// Real-time 1-minute bars from public exchange feeds (no API key, works from the browser):
//   1. Binance      REST backfill + kline WebSocket. Has taker-buy volume -> real order-flow delta.
//   2. Binance.US   same API, used when Binance.com is blocked (HTTP 451 in some regions).
//   3. Coinbase     REST backfill + trade ("matches") WebSocket; delta built from trade sides.
// The first provider that answers is used; if the socket drops it reconnects and refills the gap.
//
// Why crypto and not NQ/ES: CME futures quotes are licensed. Every real-time NQ/ES source needs a
// paid key (and most block browser requests), so a static site can't stream them for free. A paid
// feed can be added as another provider below without touching the engine.
//
// Usage:
//   const feed = new LiveFeed({ symbol: 'BTC', onData(data, info) {...}, onStatus(s) {...} });
//   feed.start();  ...  feed.stop();
// onData gets the same MarketData object as the CSV parser ({ candles, voxels, imbalances, meta }).

import { buildMarketData } from './dataParser.js';

export const LIVE_SYMBOLS = {
  BTC: { label: 'BTC/USDT', binance: 'BTCUSDT', coinbase: 'BTC-USD' },
  ETH: { label: 'ETH/USDT', binance: 'ETHUSDT', coinbase: 'ETH-USD' },
  SOL: { label: 'SOL/USDT', binance: 'SOLUSDT', coinbase: 'SOL-USD' },
};

const MINUTE = 60000;

// ------------------------------------------------------------------ providers

const binanceLike = (name, rest, ws) => ({
  name,
  async backfill(sym, limit, endTime) {
    const url = `${rest}/api/v3/klines?symbol=${sym.binance}&interval=1m&limit=${Math.min(1000, limit)}` +
      (endTime ? `&endTime=${endTime}` : '');
    const rows = await getJSON(url);
    // [openTime, open, high, low, close, volume, closeTime, quoteVol, trades, takerBuyBase, ...]
    return rows.map((k) => ({
      time: k[0], open: +k[1], high: +k[2], low: +k[3], close: +k[4],
      volume: +k[5], buyVolume: +k[9], zoned: true,
    }));
  },
  connect(sym, onBar) {
    const sock = new WebSocket(`${ws}/ws/${sym.binance.toLowerCase()}@kline_1m`);
    sock.onmessage = (ev) => {
      const k = JSON.parse(ev.data)?.k;
      if (!k) return;
      onBar({
        time: k.t, open: +k.o, high: +k.h, low: +k.l, close: +k.c,
        volume: +k.v, buyVolume: +k.V, zoned: true,
      }, 'replace');
    };
    return sock;
  },
});

const coinbase = {
  name: 'COINBASE',
  async backfill(sym, limit, endTime) {
    // 300 candles per request, newest first: [time(s), low, high, open, close, volume]
    const out = [];
    let end = endTime ?? Date.now();
    while (out.length < limit) {
      const n = Math.min(300, limit - out.length);
      const start = end - n * MINUTE;
      const url = `https://api.exchange.coinbase.com/products/${sym.coinbase}/candles?granularity=60` +
        `&start=${new Date(start).toISOString()}&end=${new Date(end).toISOString()}`;
      const rows = await getJSON(url);
      if (!rows.length) break;
      for (const r of rows) out.push({ time: r[0] * 1000, low: r[1], high: r[2], open: r[3], close: r[4], volume: r[5], zoned: true });
      end = start;
    }
    return out.sort((a, b) => a.time - b.time);
  },
  connect(sym, onBar) {
    const sock = new WebSocket('wss://ws-feed.exchange.coinbase.com');
    sock.onopen = () => sock.send(JSON.stringify({ type: 'subscribe', product_ids: [sym.coinbase], channels: ['matches'] }));
    sock.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.type !== 'match' && m.type !== 'last_match') return;
      const price = +m.price, size = +m.size;
      // "side" is the resting (maker) order. A resting sell means the aggressor bought.
      onBar({ time: Math.floor(Date.parse(m.time) / MINUTE) * MINUTE, price, size, takerBuy: m.side === 'sell' }, 'trade');
    };
    return sock;
  },
};

export const PROVIDERS = {
  binance: binanceLike('BINANCE', 'https://api.binance.com', 'wss://stream.binance.com:9443'),
  binanceus: binanceLike('BINANCE.US', 'https://api.binance.us', 'wss://stream.binance.us:9443'),
  coinbase,
};

async function getJSON(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// ------------------------------------------------------------------ feed

export class LiveFeed {
  /**
   * @param {object} o
   * @param {string} [o.symbol='BTC']        key of LIVE_SYMBOLS
   * @param {string[]} [o.providers]         order to try
   * @param {number} [o.windowBars=360]      minutes of history kept on the chart (6 h)
   * @param {number} [o.throttleMs=1000]     at most one onData per this many ms
   * @param {(data:object, info:object)=>void} o.onData
   * @param {(s:{state:string, provider?:string, message?:string})=>void} [o.onStatus]
   */
  constructor({ symbol = 'BTC', providers = ['binance', 'binanceus', 'coinbase'], windowBars = 360, throttleMs = 1000, onData, onStatus } = {}) {
    this.sym = LIVE_SYMBOLS[symbol] ?? LIVE_SYMBOLS.BTC;
    this.symbolKey = symbol;
    this.order = providers;
    this.windowBars = windowBars;
    this.throttleMs = throttleMs;
    this.onData = onData ?? (() => {});
    this.onStatus = onStatus ?? (() => {});
    this.bars = [];
    this.provider = null;
    this.stopped = true;
    this._dirty = false;
    this._sent = 0;
    this._retry = 0;
    this._lastMsg = 0;
  }

  get label() { return this.sym.label; }

  async start() {
    this.stopped = false;
    this.onStatus({ state: 'connecting' });
    const errors = [];
    for (const key of this.order) {
      const p = PROVIDERS[key];
      if (!p) continue;
      try {
        const bars = await p.backfill(this.sym, this.windowBars + 60);
        if (this.stopped) return;
        if (!bars.length) throw new Error('no data');
        this.provider = p;
        this.providerKey = key;
        this.bars = alignToHour(bars, this.windowBars);
        this._emit();
        this._connect();
        this._timer = setInterval(() => this._tick(), this.throttleMs);
        return;
      } catch (err) {
        errors.push(`${p.name}: ${err.message || err}`);
      }
    }
    this.stopped = true;
    this.onStatus({ state: 'error', message: `No live feed reachable (${errors.join('; ')})` });
  }

  stop() {
    this.stopped = true;
    clearInterval(this._timer);
    clearTimeout(this._reconnectTimer);
    if (this.sock) {
      this.sock.onclose = null;
      try { this.sock.close(); } catch { /* already closed */ }
    }
    this.sock = null;
    this.onStatus({ state: 'stopped' });
  }

  /** Build MarketData from the current window. x = minutes since the first (hour-aligned) bar. */
  snapshot() {
    const data = buildMarketData(this.bars, {
      intervalMinutes: 1,
      xMode: 'time',
      symbol: this.sym.label,
      source: this.provider?.name,
    });
    data.meta.live = true;
    return data;
  }

  // -------------------------------------------------------------- internals

  _connect() {
    if (this.stopped) return;
    const sock = this.provider.connect(this.sym, (msg, kind) => {
      this._lastMsg = Date.now();
      if (kind === 'trade') this._applyTrade(msg);
      else this._upsert(msg);
      this._dirty = true;
    });
    this.sock = sock;
    this._lastMsg = Date.now();
    sock.onopen = ((orig) => (ev) => {
      orig?.(ev);
      this._retry = 0;
      this.onStatus({ state: 'live', provider: this.provider.name });
    })(sock.onopen);
    sock.onerror = () => { /* onclose follows */ };
    sock.onclose = () => {
      if (this.stopped) return;
      this._scheduleReconnect();
    };
  }

  _scheduleReconnect() {
    if (this.stopped) return;
    if (this.sock) { this.sock.onclose = null; try { this.sock.close(); } catch { /* ignore */ } }
    this.sock = null;
    const wait = Math.min(15000, 1000 * 2 ** this._retry++);
    this.onStatus({ state: 'reconnecting', provider: this.provider.name, message: `retry in ${Math.round(wait / 1000)}s` });
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = setTimeout(async () => {
      try {
        // Refill whatever we missed while disconnected
        const last = this.bars[this.bars.length - 1]?.time ?? Date.now();
        const missed = Math.ceil((Date.now() - last) / MINUTE) + 2;
        const fresh = await this.provider.backfill(this.sym, Math.min(this.windowBars + 60, missed));
        for (const b of fresh) this._upsert(b);
        this._dirty = true;
      } catch { /* the socket will still bring new bars */ }
      this._connect();
    }, wait);
  }

  _tick() {
    if (this.stopped) return;
    // Watchdog: Binance pushes every ~2 s; quiet for 30 s means a dead socket
    if (this.sock && Date.now() - this._lastMsg > 30000) this._scheduleReconnect();
    if (this._dirty) this._emit();
  }

  _emit() {
    this._dirty = false;
    let data;
    try { data = this.snapshot(); } catch (err) { console.warn('[liveFeed]', err); return; }
    const last = this.bars[this.bars.length - 1];
    this.onData(data, { first: this._sent++ === 0, provider: this.provider.name, symbol: this.sym.label, lastPrice: last?.close, lastTime: last?.time });
  }

  _upsert(bar) {
    const bars = this.bars;
    const last = bars[bars.length - 1];
    if (!last || bar.time > last.time) {
      bars.push(bar);
      this._trim();
      return;
    }
    for (let i = bars.length - 1; i >= 0 && bars[i].time >= bar.time; i--) {
      if (bars[i].time === bar.time) { bars[i] = bar; return; }
    }
  }

  _applyTrade({ time, price, size, takerBuy }) {
    const last = this.bars[this.bars.length - 1];
    if (last && time === last.time) {
      last.high = Math.max(last.high, price);
      last.low = Math.min(last.low, price);
      last.close = price;
      last.volume += size;
      // REST bars have no buy volume; only bars we built from trades get real delta
      if (Number.isFinite(last.buyVolume)) last.buyVolume += takerBuy ? size : 0;
    } else if (!last || time > last.time) {
      this.bars.push({ time, open: price, high: price, low: price, close: price, volume: size, buyVolume: takerBuy ? size : 0, zoned: true });
      this._trim();
    }
  }

  /** Keep windowBars..windowBars+60 bars and always start on a full hour, so 5M/15M/1H buckets line up with the clock. */
  _trim() {
    if (this.bars.length <= this.windowBars + 60) return;
    this.bars = alignToHour(this.bars, this.windowBars);
  }
}

/** Drop oldest bars so at least `keep` remain and the first one starts on the hour. */
function alignToHour(bars, keep) {
  const maxCut = Math.max(0, bars.length - keep);
  let cut = maxCut;
  for (let i = maxCut; i >= Math.max(0, maxCut - 59); i--) {
    if (Math.floor(bars[i].time / MINUTE) % 60 === 0) { cut = i; break; }
  }
  return bars.slice(cut);
}
