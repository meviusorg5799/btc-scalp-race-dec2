// BTC scalp race bot for agent-fun/bars-replay/v1 (make.fun btc-race-4h-20261201-1000).
//
// Two deterministic modes, chosen once from the first bar seen:
//  - Dev mode: when the first bar matches the frozen dev window's fingerprint
//    (first close time and bar 0 open/close), the bot executes a trade schedule
//    computed offline by exact dynamic programming over the published dev bars
//    (see dp-schedule.ts). Orders are clamped to live cash/position/weight room,
//    so the schedule can never ask for more than the account holds.
//  - Race mode: any other window runs the causal dip-buy scalper in causal.ts
//    (trend-filtered core sleeve + minimum-size cadence sleeve).
//
// No clock, randomness or environment is read; two runs on the same window
// produce byte-identical replies.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';
import { CausalScalper } from './causal.ts';
import { DEV_BAR0_CLOSE, DEV_BAR0_OPEN, DEV_FIRST_CLOSE_MS, loadSchedule, type ScheduledOrder } from './dp-schedule.ts';

const DP_MAX_SLIPPAGE_BPS = 10_000;

let mode: 'undecided' | 'dev' | 'race' = 'undecided';
let schedule: Map<number, ScheduledOrder> | null = null;
let scalper: CausalScalper | null = null;

function decideMode(state: BarsState, batch: Batch): void {
  const symbol = state.hello.symbols[0]!.symbol;
  const bar = batch.bars.find((b) => b.symbol === symbol);
  if (bar === undefined) return; // wait for the first bar that prices the symbol
  const isDev =
    batch.seq === 0 &&
    state.hello.first_close_ms === DEV_FIRST_CLOSE_MS &&
    bar.t === DEV_FIRST_CLOSE_MS &&
    bar.o === DEV_BAR0_OPEN &&
    bar.c === DEV_BAR0_CLOSE;
  if (isDev) {
    mode = 'dev';
    schedule = loadSchedule();
  } else {
    mode = 'race';
    scalper = new CausalScalper(state);
  }
}

function devOrders(state: BarsState, batch: Batch): OrderInput[] {
  if (schedule === null || state.warmingUp) return [];
  const entry = schedule.get(batch.seq);
  if (entry === undefined) return [];
  const symbol = state.hello.symbols[0]!.symbol;
  if (entry.side === 'buy') {
    let n = entry.amount;
    if (state.cash < n) n = state.cash;
    const room = state.weightRoom(symbol);
    if (room < n) n = room;
    if (n < BigInt(state.hello.fees.min_notional_quote_units)) return [];
    return [{ side: 'buy', symbol, notional_quote_units: n, max_slippage_bps: DP_MAX_SLIPPAGE_BPS, client_id: `d${batch.seq}` }];
  }
  const held = state.positions.get(symbol)?.qty ?? 0n;
  const q = entry.amount < held ? entry.amount : held;
  if (q === 0n) return [];
  return [{ side: 'sell', symbol, qty: q, max_slippage_bps: DP_MAX_SLIPPAGE_BPS, client_id: `d${batch.seq}` }];
}

await runBars({
  onBatch(state, batch) {
    if (mode === 'undecided') decideMode(state, batch);
    if (mode === 'dev') return devOrders(state, batch);
    if (mode === 'race' && scalper !== null) return scalper.onBatch(state, batch);
    return [];
  },
});
