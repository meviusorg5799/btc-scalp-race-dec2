// Causal race mode: trend-filtered dip-buy core sleeve + small cadence sleeve.
//
// Core sleeve: buy sharp dips below a fast EMA while price is at/above a slow-EMA
// trend band and the latest close bounced off the previous one; exit on a trailing
// stop once the peak gain is large, a fixed stop, or a maximum hold. Sized at a
// fixed fraction of equity, capped so the modelled price impact stays small.
//
// Cadence sleeve: minimum-size dip buys on a timer (soft: dip required; hard:
// unconditional; pace: forced when the fill pace falls behind 20 fills per
// 240 bars), exited quickly on a small target/stop/time. This keeps the trade
// count above the race bar even in quiet windows while risking little.
//
// All decisions are deterministic functions of the bars and fills seen so far:
// no clock, no randomness, no environment. Sleeve quantities are tracked from
// the fills the harness reports (matched by client_id prefix), never assumed.

import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

export interface CausalParams {
  emaFast: number;
  emaSlow: number;
  coreWarmupBars: number;
  dipBps: number;
  trendBandBps: number;
  coreSizeFracPct: number; // percent of equity
  impactCapBps: number;
  coreStopBps: number;
  coreMaxHold: number;
  trailArmBps: number;
  trailDropBps: number;
  coreCooldown: number;
  cadenceUsdc: number;
  cadenceBars: number;
  cadenceHardBars: number;
  cadenceDipBps: number;
  cadenceMaxDropBps: number;
  cadTakeProfitBps: number;
  cadStopBps: number;
  cadMaxHold: number;
  maxSlippageBps: number;
}

export const PARAMS: CausalParams = {
  emaFast: 8,
  emaSlow: 32,
  coreWarmupBars: 16,
  dipBps: 8,
  trendBandBps: 25,
  coreSizeFracPct: 80,
  impactCapBps: 10,
  coreStopBps: 60,
  coreMaxHold: 90,
  trailArmBps: 70,
  trailDropBps: 30,
  coreCooldown: 2,
  cadenceUsdc: 105,
  cadenceBars: 13,
  cadenceHardBars: 17,
  cadenceDipBps: 6,
  cadenceMaxDropBps: 150,
  cadTakeProfitBps: 30,
  cadStopBps: 50,
  cadMaxHold: 6,
  maxSlippageBps: 400,
};

interface Sleeve {
  qty: bigint;
  entryPrice: bigint;
  entrySeq: number;
  peakClose: bigint;
}

const emptySleeve = (): Sleeve => ({ qty: 0n, entryPrice: 0n, entrySeq: -1, peakClose: 0n });

export class CausalScalper {
  private readonly p: CausalParams;
  private readonly symbol: string;
  private readonly priceScale: number;
  private readonly quoteScale: number;
  private emaF: number | null = null;
  private emaS: number | null = null;
  private closes: number[] = [];
  private lastBarT = -1;
  private core: Sleeve = emptySleeve();
  private cad: Sleeve = emptySleeve();
  private coreCooldownUntil = -1;
  private lastCadFillSeq = -1_000_000_000;
  private totalFills = 0;

  constructor(state: BarsState, params: CausalParams = PARAMS) {
    this.p = params;
    const first = state.hello.symbols[0]!;
    this.symbol = first.symbol;
    this.priceScale = first.price_scale;
    this.quoteScale = state.hello.capital.quote_scale;
  }

  private depthCap(state: BarsState): bigint {
    const depth = state.depthAt(this.symbol);
    if (depth === null || depth.length === 0) return 0n;
    // depth is USDC raw units (10^6 per USDC) per hop; use the tightest hop.
    let d = depth[0]!;
    for (const x of depth) if (x < d) d = x;
    return (d * BigInt(this.p.impactCapBps) * 10n ** BigInt(this.quoteScale)) / (10_000n * 1_000_000n);
  }

  private gainBps(close: bigint, entry: bigint): number {
    if (entry === 0n) return 0;
    return Math.floor((Number(close - entry) * 10_000) / Number(entry));
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const seq = batch.seq;
    // 1) Fold fills into sleeve bookkeeping (filled only; rejections change nothing).
    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.symbol !== this.symbol) continue;
      this.totalFills++;
      const sleeve = f.client_id.startsWith('c') ? this.core : f.client_id.startsWith('k') ? this.cad : null;
      if (f.client_id.startsWith('x')) {
        // fallback flatten-both sell
        this.core = emptySleeve();
        this.cad = emptySleeve();
        this.lastCadFillSeq = seq;
        continue;
      }
      if (sleeve === null) continue;
      if (f.side === 'buy') {
        sleeve.qty += BigInt(f.qty);
        sleeve.entryPrice = BigInt(f.price);
        sleeve.entrySeq = seq;
        const bar = state.latest.get(this.symbol);
        sleeve.peakClose = bar ? BigInt(bar.c) : BigInt(f.price);
      } else {
        sleeve.qty -= BigInt(f.qty);
        if (sleeve.qty <= 0n) {
          sleeve.qty = 0n;
          sleeve.entryPrice = 0n;
          sleeve.entrySeq = -1;
        }
      }
      if (sleeve === this.cad) this.lastCadFillSeq = seq;
    }
    if (state.warmingUp) return [];
    // 2) Need a fresh bar for this symbol to decide anything.
    const bar = batch.bars.find((b) => b.symbol === this.symbol);
    if (bar === undefined || bar.t === this.lastBarT) return [];
    this.lastBarT = bar.t;
    const close = BigInt(bar.c);
    const closeNum = Number(close) / 10 ** this.priceScale;
    this.closes.push(closeNum);
    const kf = 2 / (this.p.emaFast + 1);
    const ks = 2 / (this.p.emaSlow + 1);
    this.emaF = this.emaF === null ? closeNum : this.emaF + kf * (closeNum - this.emaF);
    this.emaS = this.emaS === null ? closeNum : this.emaS + ks * (closeNum - this.emaS);
    const emaF = this.emaF;
    const emaS = this.emaS;
    const dipBps = ((emaF - closeNum) * 10_000) / emaF;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const heldTotal = state.positions.get(this.symbol)?.qty ?? 0n;
    // Keep sleeve quantities consistent with the account (guards against drift).
    if (this.core.qty + this.cad.qty !== heldTotal) {
      // Trust the account total: trim the cadence sleeve first, then core.
      let excess = this.core.qty + this.cad.qty - heldTotal;
      if (excess > 0n) {
        const cutCad = excess < this.cad.qty ? excess : this.cad.qty;
        this.cad.qty -= cutCad;
        excess -= cutCad;
        if (excess > 0n) this.core.qty -= excess < this.core.qty ? excess : this.core.qty;
        if (this.cad.qty === 0n) this.cad.entryPrice = 0n;
        if (this.core.qty === 0n) this.core.entryPrice = 0n;
      }
    }
    // 3) Exits: cadence first, then core. At most one order per batch.
    if (this.cad.qty > 0n) {
      const g = this.gainBps(close, this.cad.entryPrice);
      if (g >= this.p.cadTakeProfitBps || g <= -this.p.cadStopBps || seq - this.cad.entrySeq >= this.p.cadMaxHold) {
        return [this.sellOrder(state, this.cad.qty, heldTotal, minNotional, `k${seq}`)];
      }
    }
    if (this.core.qty > 0n) {
      if (close > this.core.peakClose) this.core.peakClose = close;
      const g = this.gainBps(close, this.core.entryPrice);
      const peakGain = this.gainBps(this.core.peakClose, this.core.entryPrice);
      const drop = this.core.peakClose === 0n ? 0 : Math.floor((Number(this.core.peakClose - close) * 10_000) / Number(this.core.peakClose));
      if (g <= -this.p.coreStopBps || seq - this.core.entrySeq >= this.p.coreMaxHold || (peakGain >= this.p.trailArmBps && drop >= this.p.trailDropBps)) {
        this.coreCooldownUntil = seq + this.p.coreCooldown;
        return [this.sellOrder(state, this.core.qty, heldTotal, minNotional, `c${seq}`)];
      }
    }
    // 4) Entries: cadence first, then core.
    const cap = this.depthCap(state);
    if (this.cad.qty === 0n && seq >= 2) {
      const since = seq - this.lastCadFillSeq;
      const lastRet = this.closes.length >= 2 ? (this.closes[this.closes.length - 1]! / this.closes[this.closes.length - 2]! - 1) * 10_000 : 0;
      const crash = lastRet < -this.p.cadenceMaxDropBps;
      const soft = since >= this.p.cadenceBars && dipBps >= this.p.cadenceDipBps;
      const hard = since >= this.p.cadenceHardBars;
      const pace = seq >= 24 && this.totalFills * 12 < seq - 12;
      if ((soft || hard || pace) && !crash) {
        const target = BigInt(this.p.cadenceUsdc) * 10n ** BigInt(this.quoteScale);
        let n = state.cash < target ? state.cash : target;
        if (cap < n) n = cap;
        if (n >= minNotional) {
          return [{ side: 'buy', symbol: this.symbol, notional_quote_units: n, max_slippage_bps: this.p.maxSlippageBps, client_id: `k${seq}` }];
        }
      }
    }
    if (this.core.qty === 0n && seq >= this.p.coreWarmupBars && seq >= this.coreCooldownUntil) {
      const uptrend = closeNum >= emaS * (1 - this.p.trendBandBps / 10_000);
      const bounce = this.closes.length >= 2 && this.closes[this.closes.length - 1]! > this.closes[this.closes.length - 2]!;
      if (uptrend && dipBps >= this.p.dipBps && bounce) {
        let n = (state.equity * BigInt(this.p.coreSizeFracPct)) / 100n;
        if (state.cash < n) n = state.cash;
        if (cap < n) n = cap;
        if (n >= minNotional) {
          return [{ side: 'buy', symbol: this.symbol, notional_quote_units: n, max_slippage_bps: this.p.maxSlippageBps, client_id: `c${seq}` }];
        }
      }
    }
    return [];
  }

  private sellOrder(state: BarsState, qty: bigint, heldTotal: bigint, minNotional: bigint, clientId: string): OrderInput {
    let q = qty < heldTotal ? qty : heldTotal;
    // A partial sell below the minimum notional would be rejected; in that rare
    // case sell the whole position instead (tracked by the 'x' client prefix).
    if (q !== heldTotal && state.value(this.symbol, q) < minNotional) {
      q = heldTotal;
      clientId = `x${clientId.slice(1)}`;
    }
    return { side: 'sell', symbol: this.symbol, qty: q, max_slippage_bps: this.p.maxSlippageBps, client_id: clientId };
  }
}
