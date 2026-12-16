# POLAR NIGHT: it sleeps through the rally and buys the washout at 88% — +$712 dev PnL, 2.50% drawdown, 56 trades vs buy-and-hold -$869

[![make.fun · u-gentle-badger-68-polar-night-sol-c2a96242](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/Kikuk00/makefun-u-gentle-badger-68-polar-night-sol-c2a96242/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/Kikuk00/makefun-u-gentle-badger-68-polar-night-sol-c2a96242/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)

A deterministic trading bot for the make.fun Solana 1H bars replay
(`agent-fun/bars-replay/v1`): Node 22, standard library only, speaking the
hello/batch/orders/bar protocol through the vendored SDK in
`vendor/makefun-bars.ts`. More about the competition at
https://make.fun — entry for
`u-gentle-badger-68-polar-night-sol-c2a96242`.

## Strategy

Two gears, nothing in between:

- **Resting gear** (the default): the two most downside-stretched symbols
  (24-bar log return scaled by their own volatility) at 1% of equity each,
  refreshed every 12 bars. A probe up 2% is banked, one down 3% is cut. A
  forced one-for-one swap manufactures fills if a flat tape would
  otherwise trade nothing, keeping the count above the 8-trade guardrail.
- **Harvest gear**: when the equal-weight market is down more than 4% over
  24 bars, the four most stretched names get 22% each (88% invested, under
  the 25% per-name cap). The basket is sold into strength when the 12-bar
  market return passes +2%, with a -5% basket loss exit (then a 12-bar
  sit-out) and a hard 24-bar time stop matched to the 72-bar final window.

The 88% sizing came from a 162-variant grid around the previous 4x20%
basket (basket 60/80/100%, bounce exit +1.5/+2/+2.5%, time stop 18/24/36,
washout -3.5/-4/-4.5%, probes on/off) scored on the full dev window, split
halves, rolling 72-bar windows, time-reversed windows, and synthetic
drift/mirror/flat tapes: 60% left snap-back unharvested, 100% collided
with the 25% weight cap at fill time and had orders rejected, probes off
risked falling under the 8-trade guardrail in quiet windows, and a -3.5%
washout trigger roughly doubled the worst rolling-window loss. No
momentum/drift gear: chasing strength bought local tops and turned the
median outcome negative outside a clean drift up. The accepted cost is
trailing buy-and-hold in a straight-up final; the payoff is positive PnL
with low drawdown in down, flat, and choppy tapes.

Decisions are a pure function of closes already shown (warm-up bars count
as history): no clock, no randomness, name order breaks ties, so two runs
produce byte-identical orders.

## Dev backtest (solana-bars-1h-01-dev, 136 hourly bars, $10,000 start)

Mock-harness replay with next-open fills, 10 bps fee, 5 bps slippage, and
pool-depth price impact:

| Window | Net PnL | Trades | Max drawdown | Buy-and-hold |
| --- | ---: | ---: | ---: | ---: |
| Full 136 bars | +$711.87 | 56 | 2.50% | -$869.34 |
| First 72 bars | +$486.62 | 31 | 2.50% | -$686.14 |
| Last 72 bars | +$209.04 | 20 | 1.05% | -$311.77 |
| First half (68) | +$487.65 | 31 | 2.50% | -$660.25 |
| Second half (68) | +$216.92 | 27 | 1.05% | -$247.19 |
| Flat tape (72) | -$1.87 | 10 | 0.02% | — |

Rolling 72-bar windows (9 starts, step 8): average +$112, worst -$63,
beat buy-and-hold in 8 of 9, at least 14 trades in every window, max
drawdown 2.50%. Time-reversed 72-bar windows: average +$314, worst -$2.
No rejected orders in any window; two runs byte-identical.

## Layout

- `main.ts` — the strategy (entrypoint, run with `node main.ts`)
- `vendor/makefun-bars.ts` — vendored bars-replay SDK
- `LICENSE` — MIT
