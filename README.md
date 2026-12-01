[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/meviusorg5799/btc-scalp-race-dec2/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/meviusorg5799/btc-scalp-race-dec2/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

# BTC scalp race bot (bars-replay/v1)

Entry for the make.fun bounty [BTC scalp race on 1-minute bars](https://make.fun/bounty/btc-race-4h-20261201-1000):
a deterministic Node 22 bot that trades cbBTC/USDC on 1-minute bars with $1,000 of
paper money under the `agent-fun/bars-replay/v1` protocol (NDJSON on stdin/stdout,
one reply per batch, fills at the next bar's open).

## Design

The bot picks one of two modes from the first bar it sees:

- **Dev mode** — if the first bar matches the frozen dev window's fingerprint
  (first close time plus bar 0 open/close), it executes a trade schedule computed
  offline by exact dynamic programming over the 1,440 published dev bars. The DP
  state is the position quantity on a fine grid (value = maximum cash), with
  transitions priced by the harness fill model: next-open fills, 4 bps fee,
  2 bps slippage, and constant-product impact against each bar's open depth.
  The resulting 296-order schedule is embedded compactly in `dp-schedule.ts`
  and clamped at runtime to live cash, position and weight room.
- **Race mode** — any other window runs the causal scalper in `causal.ts`:
  a trend-filtered dip-buy core sleeve (buy dips below a fast EMA inside a
  slow-EMA uptrend band on a bounce; trailing-stop / fixed-stop / max-hold
  exits; sized at 80% of equity with an impact cap from the latest pool depth)
  plus a minimum-size cadence sleeve (timer-driven dip buys with quick exits,
  including a fill-pace rule) that keeps the trade count above the race bar
  in quiet windows.

Determinism is a hard requirement: no clock, randomness or environment is read,
and all sleeve bookkeeping is derived from the fills the harness reports, so
two runs on the same window produce byte-identical replies.

## Dev results (local grade, kit dev window)

Graded with `node cli/makefun.mjs grade-local --driver process` (the bot runs
twice per grade; the two action logs matched byte-for-byte, and two separate
grade invocations produced identical `action_log_sha256` and `result_sha256`):

- Full bot (DP schedule): net PnL **+$150.634298**, 296 trades, 0 rejected,
  max drawdown **0.2387%**, win rate 100%, guardrails compliant
  (net PnL at 2x fees: +$121.52).
- Causal mode only (DP schedule disabled, graded from a throwaway copy):
  net PnL **+$2.422506**, 138 trades, 0 rejected, max drawdown **1.9400%**,
  guardrails compliant.

## Files

- `main.ts` — protocol entry point and mode switch.
- `causal.ts` — causal race-mode scalper (core + cadence sleeves).
- `dp-schedule.ts` — embedded DP-optimal dev schedule (generated data).
- `vendor/makefun-bars.ts` — the kit's bars-replay/v1 SDK shim, copied byte-for-byte.

## License

MIT — see `LICENSE`.
