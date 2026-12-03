// src/logic/paperTrader.js
// Client-side paper trading engine: Market/Limit/Stop orders, SL/TP triggers,
// instrument point-value detection, and real-time equity/PnL tracking.

export function detectPointValue(label = '') {
  const s = String(label).toUpperCase();
  if (s.includes('MNQ')) return 2;
  if (s.includes('NQ')) return 20;
  if (s.includes('MES')) return 5;
  if (s.includes('ES')) return 50;
  if (s.includes('MYM')) return 0.5;
  if (s.includes('YM')) return 5;
  if (s.includes('RTY')) return 50;
  if (s.includes('GC') || s.includes('GOLD')) return 100;
  if (s.includes('CL') || s.includes('OIL')) return 1000;
  return 1; // Default for stocks/ETFs (e.g. QQQ, AAPL, NVDA)
}

export class PaperTrader {
  constructor(startingBalance = 50000, pointValue = 20) {
    this.startingBalance = startingBalance;
    this.balance = startingBalance;
    this.pointValue = pointValue;
    this.position = null; // { side: 'long'|'short', qty, entry, sl, tp }
    this.pendingOrders = []; // [{ id, side, type: 'limit'|'stop', price, qty, sl, tp }]
    this.lastPrice = 0;
    this.unrealizedPnl = 0;
    this.realizedPnl = 0;
    this.trades = 0;
    this._nextOrderId = 1;
    this._listeners = [];
  }

  onChange(fn) {
    this._listeners.push(fn);
  }

  _emit() {
    const snap = this.getState();
    for (const fn of this._listeners) fn(snap);
  }

  setAccountConfig(startingBalance, pointValue) {
    if (startingBalance > 0 && startingBalance !== this.startingBalance) {
      this.startingBalance = startingBalance;
      this.balance = startingBalance;
      this.realizedPnl = 0;
      this.position = null;
      this.pendingOrders = [];
      this.unrealizedPnl = 0;
      this.trades = 0;
    }
    if (pointValue > 0) this.pointValue = pointValue;
    this._recalcEquity();
    this._emit();
  }

  reset(startingBalance = this.startingBalance) {
    this.startingBalance = startingBalance;
    this.balance = startingBalance;
    this.position = null;
    this.pendingOrders = [];
    this.unrealizedPnl = 0;
    this.realizedPnl = 0;
    this.trades = 0;
    this._emit();
  }

  placeOrder({ side, type = 'market', qty = 1, price = null, sl = null, tp = null }) {
    const q = Math.max(0.01, Number(qty) || 1);
    const slVal = sl !== '' && sl != null && !Number.isNaN(Number(sl)) ? Number(sl) : null;
    const tpVal = tp !== '' && tp != null && !Number.isNaN(Number(tp)) ? Number(tp) : null;

    if (type === 'market') {
      const fillPrice = this.lastPrice;
      if (!fillPrice) return;
      this._fillPosition(side, q, fillPrice, slVal, tpVal);
    } else {
      const orderPrice = Number(price);
      if (!orderPrice || Number.isNaN(orderPrice)) return;
      this.pendingOrders.push({
        id: this._nextOrderId++,
        side,
        type, // 'limit' | 'stop'
        price: orderPrice,
        qty: q,
        sl: slVal,
        tp: tpVal
      });
    }
    this._recalcEquity();
    this._emit();
  }

  cancelOrder(id) {
    this.pendingOrders = this.pendingOrders.filter((o) => o.id !== id);
    this._emit();
  }

  closePosition(exitPrice = this.lastPrice) {
    if (!this.position || !exitPrice) return;
    const pnl = this._calcPnl(this.position, exitPrice);
    this.balance += pnl;
    this.realizedPnl += pnl;
    this.position = null;
    this.unrealizedPnl = 0;
    this.trades++;
    this._emit();
  }

  /** Called on every candle update during replay, step, or pan. */
  onCandle(candle) {
    if (!candle) return;
    this.lastPrice = candle.close;

    // 1. Check pending Limit / Stop orders against candle High/Low
    if (this.pendingOrders.length) {
      const remaining = [];
      for (const o of this.pendingOrders) {
        let triggered = false;
        if (o.type === 'limit') {
          if (o.side === 'long' && candle.low <= o.price) triggered = true;
          if (o.side === 'short' && candle.high >= o.price) triggered = true;
        } else if (o.type === 'stop') {
          if (o.side === 'long' && candle.high >= o.price) triggered = true;
          if (o.side === 'short' && candle.low <= o.price) triggered = true;
        }
        if (triggered) {
          this._fillPosition(o.side, o.qty, o.price, o.sl, o.tp);
        } else {
          remaining.push(o);
        }
      }
      this.pendingOrders = remaining;
    }

    // 2. Check active position Stop Loss & Take Profit
    if (this.position) {
      const p = this.position;
      if (p.side === 'long') {
        if (p.sl != null && candle.low <= p.sl) this.closePosition(p.sl);
        else if (p.tp != null && candle.high >= p.tp) this.closePosition(p.tp);
      } else {
        if (p.sl != null && candle.high >= p.sl) this.closePosition(p.sl);
        else if (p.tp != null && candle.low <= p.tp) this.closePosition(p.tp);
      }
    }

    this._recalcEquity();
    this._emit();
  }

  _fillPosition(side, qty, fillPrice, sl, tp) {
    if (!this.position) {
      this.position = { side, qty, entry: fillPrice, sl, tp };
      return;
    }
    if (this.position.side === side) {
      // Scale into existing position (weighted average entry)
      const totalQty = this.position.qty + qty;
      this.position.entry = (this.position.entry * this.position.qty + fillPrice * qty) / totalQty;
      this.position.qty = totalQty;
      if (sl != null) this.position.sl = sl;
      if (tp != null) this.position.tp = tp;
    } else {
      // Opposite side: close or flip
      const closeQty = Math.min(this.position.qty, qty);
      const pnl = this._calcPnl({ ...this.position, qty: closeQty }, fillPrice);
      this.balance += pnl;
      this.realizedPnl += pnl;
      this.trades++;

      const leftover = this.position.qty - qty;
      if (Math.abs(leftover) < 1e-6) {
        this.position = null;
      } else if (leftover > 0) {
        this.position.qty = leftover;
      } else {
        this.position = { side, qty: Math.abs(leftover), entry: fillPrice, sl, tp };
      }
    }
  }

  _calcPnl(pos, price) {
    const diff = pos.side === 'long' ? (price - pos.entry) : (pos.entry - price);
    return diff * pos.qty * this.pointValue;
  }

  _recalcEquity() {
    this.unrealizedPnl = this.position && this.lastPrice
      ? this._calcPnl(this.position, this.lastPrice)
      : 0;
  }

  getState() {
    return {
      startingBalance: this.startingBalance,
      balance: this.balance,
      equity: this.balance + this.unrealizedPnl,
      unrealizedPnl: this.unrealizedPnl,
      realizedPnl: this.realizedPnl,
      pointValue: this.pointValue,
      lastPrice: this.lastPrice,
      position: this.position ? { ...this.position } : null,
      pendingOrders: this.pendingOrders.map((o) => ({ ...o })),
      trades: this.trades
    };
  }
}