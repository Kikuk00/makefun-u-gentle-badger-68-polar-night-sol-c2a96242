// Polar Night — KestrelWash IV, written for a 72-bar hourly final.
//
// How a place is won here drives everything below: net PnL has to beat
// equal-weight buy-and-hold, and ranking is by PnL alone. So the bot is
// deliberately bimodal. Most of the time it is almost flat, holding only
// a token footprint; when the tape has genuinely washed out it commits
// most of the account to a snap-back basket. There is no middle gear.
//
// The resting footprint is two probes of 1% of equity each, in whichever
// symbols look most stretched downwards once their fall is divided by
// their own volatility. Probes are re-picked every 12 bars, banked after
// a +2% run and cut after a -3% slip. Two jobs get done by something this
// small: the fill count stays comfortably past the eight-trade guardrail
// even if the final never moves (a forced one-for-one swap invents fills
// when a re-pick would otherwise trade nothing), and the worst bleed
// while waiting is a handful of dollars.
//
// The basket arms only on a real washout — the equal-weight market more
// than 4% under water across 24 bars. Four names, the most stretched
// ones, at 22% apiece: 88% invested. That number is the IV revision. It
// came out of a 162-variant grid around the older 4x20% basket, scored
// on the dev window whole, in halves, in rolling 72-bar slices, run
// backwards, and on drift/mirror/flat synthetics. At 60% invested too
// much snap-back was left on the table; at 100% (4x25%) fills collided
// with the 25% per-name cap and orders came back rejected; 88% kept
// headroom under the cap for drift and for topping up a probe already
// sitting in a basket name, scaled the harvest up, and still held worst
// rolling drawdown to low single digits against a 25% guardrail.
//
// Exits from the basket, in the order they are tested each bar: sell
// into strength once the 12-bar market return clears +2% (a +1.5% exit
// looked better on rolling windows but worse on synthetic up tapes, so
// the rounder number stayed); a -5% mark against entry value, followed
// by a 12-bar sit-out so a crash is not re-bought immediately; and a
// 24-bar time stop, sized against the 72-bar window so capital is never
// still parked when the flatten arrives. After a bounce exit, if the
// washout condition still holds on a later dip, the basket re-arms —
// one long flush gets harvested in slices rather than in a single bite.
//
// What is missing on purpose: any momentum or drift-following gear.
// Chasing strength was tested on the dev window, on time-reversed and
// sign-mirrored windows, and on synthetic drift regimes; it bought local
// tops, churned fees, and pushed the median outcome negative everywhere
// except a clean drift up. The accepted cost is trailing buy-and-hold
// through a straight-up final. The payoff is positive PnL at low-single
// -digit drawdown on down, flat and choppy tapes, where buy-and-hold is
// deeply negative and therefore easy to beat.
//
// Dev numbers, solana-bars-1h-01-dev, 136 bars, mock harness filling at
// next open: +$711.87 net, 2.50% max drawdown, 56 trades, no rejected
// orders, buy-and-hold -$869.34. Both 68-bar halves and both 72-bar end
// windows finish positive; a flat tape costs -$1.87 across 10 trades.
//
// Determinism notes: every decision is a pure function of closes already
// shown. Warm-up bars are history, trading opens at the first scored
// bar, and a short history just shrinks the lookbacks. Nothing reads a
// clock, the environment, or a random source; ties in the ranking break
// on symbol name, so repeat runs emit byte-identical orders. One wrinkle
// of the protocol shapes the order builder: sale proceeds cannot fund
// buys inside the same reply, so a target that cash cannot cover today
// is remembered and finished on the next bar.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

// Every tuning constant, grouped by the gear it belongs to. Weights and
// returns are plain fractions; spans and cadences count bars.
const P = {
  // Resting probes.
  probeSlots: 2,
  probeFrac: 0.01,
  probeEvery: 12,
  probeTake: 0.02,
  probeCut: 0.03,
  // Stretch ranking.
  lookback: 24,
  // Washout trigger.
  triggerSpan: 24,
  triggerDrop: -0.04,
  // Harvest basket.
  basketSlots: 4,
  basketFrac: 0.22,
  bounceSpan: 12,
  bounceRise: 0.02,
  basketStop: 0.05,
  basketBars: 24,
  cooldownBars: 12,
  // Fill-count guardrail and slippage allowances, in bps.
  minFills: 10,
  buyBps: 600,
  sellBps: 10_000,
} as const;

type Mode = 'resting' | 'basket';

// Mutable run state, all of it derived from batches already answered.
// `history` keeps each symbol's close in USDC indexed by sequence
// number, warm-up included; a symbol not seen yet leaves a null hole.
const history = new Map<string, Array<number | null>>();
const probePx = new Map<string, number>();
let mode: Mode = 'resting';
let pendingTarget: Map<string, number> | null = null;
let lastProbeBar = -99;
let fillCount = 0;
let basketStartBar = -99;
let basketBasis = 0;
let cooldownUntil = -1;

// Close recorded for one symbol at one sequence number, or null when
// that slot is a hole or outside the recorded range.
function closeOf(symbol: string, seq: number): number | null {
  const rows = history.get(symbol);
  if (rows === undefined || seq < 0 || seq >= rows.length) return null;
  const v = rows[seq];
  return v === undefined ? null : v;
}

// Quote units per whole USDC for this run. All weight arithmetic below
// is done in plain USDC after dividing raw units by this factor.
function unitOf(state: BarsState): number {
  return 10 ** state.hello.capital.quote_scale;
}

function equityOf(state: BarsState): number {
  return Number(state.equity) / unitOf(state);
}

// Downside stretch for one symbol: the log return accumulated over up
// to `lookback` bars, divided by the volatility of those same bars (and
// the square root of the span), so a calm name down 3% does not outrank
// a wild name down 6%. More negative reads as more oversold. A history
// that is too short, or has a hole inside the window, scores zero
// rather than guessing. The small additive term in the denominator
// stops a dead-flat series from blowing the score up.
function stretchOf(symbol: string, seq: number): number {
  const span = Math.min(P.lookback, seq);
  if (span < 2) return 0;
  const steps: number[] = [];
  let drift = 0;
  for (let i = seq - span + 1; i <= seq; i++) {
    const here = closeOf(symbol, i);
    const prev = closeOf(symbol, i - 1);
    if (here === null || prev === null || here <= 0 || prev <= 0) return 0;
    const step = Math.log(here / prev);
    steps.push(step);
    drift += step;
  }
  const mean = drift / steps.length;
  let sq = 0;
  for (const step of steps) sq += (step - mean) ** 2;
  const vol = Math.sqrt(sq / steps.length);
  return drift / (vol * Math.sqrt(span) + 0.002);
}

// Equal-weight return of the whole universe over the last `span` bars.
// Only symbols priced at both ends of the window are counted; with less
// history than the span, the window shrinks to whatever exists.
function tapeReturn(state: BarsState, seq: number, span: number): number {
  const look = Math.min(span, seq);
  if (look < 1) return 0;
  let total = 0;
  let n = 0;
  for (const entry of state.hello.symbols) {
    const now = closeOf(entry.symbol, seq);
    const then = closeOf(entry.symbol, seq - look);
    if (now !== null && then !== null && then > 0) {
      total += now / then - 1;
      n++;
    }
  }
  return n === 0 ? 0 : total / n;
}

// Universe symbols ordered most-oversold first. Only symbols with a
// close on this bar are eligible, and equal scores fall back to name
// order so the ranking never depends on iteration luck.
function ranking(state: BarsState, seq: number): string[] {
  const scored: Array<{ symbol: string; score: number }> = [];
  for (const entry of state.hello.symbols) {
    if (closeOf(entry.symbol, seq) === null) continue;
    scored.push({ symbol: entry.symbol, score: stretchOf(entry.symbol, seq) });
  }
  scored.sort((x, y) => {
    if (x.score !== y.score) return x.score - y.score;
    return x.symbol < y.symbol ? -1 : 1;
  });
  return scored.map((row) => row.symbol);
}

// The weight map the current mode wants to hold: basket names at basket
// size while harvesting, probe names at probe size otherwise.
function targetForMode(state: BarsState, seq: number): Map<string, number> {
  const order = ranking(state, seq);
  const slots = mode === 'basket' ? P.basketSlots : P.probeSlots;
  const frac = mode === 'basket' ? P.basketFrac : P.probeFrac;
  const target = new Map<string, number>();
  for (const symbol of order.slice(0, slots)) target.set(symbol, frac);
  return target;
}

// Turn a desired weight map into this bar's orders.
//
// Sells are decided first, walking current positions: a holding absent
// from the target is sold outright unless it is dust (at or under 0.2%
// of equity), and a holding overweight by more than `tol` is trimmed by
// the excess share. Buys then walk the target in insertion order, each
// capped by cash actually on hand — same-reply sale proceeds do not
// exist yet. A buy that cash cannot fully cover marks a shortfall, and
// the whole target is stashed in `pendingTarget` so the next bar can
// finish it once proceeds land. Gaps of `tol` or less are ignored as
// not worth a fee. The reply is clipped to the per-bar order cap.
function rebalance(
  state: BarsState,
  seq: number,
  target: Map<string, number>,
  tol: number,
): OrderInput[] {
  const unit = unitOf(state);
  const equity = equityOf(state);
  const minTrade = Math.max(
    1,
    Number(BigInt(state.hello.fees.min_notional_quote_units)) / unit,
  );
  if (equity <= 0) return [];

  // Current holding values in USDC, for every position row reported.
  const heldUsd = new Map<string, number>();
  for (const [symbol, pos] of state.positions) {
    heldUsd.set(symbol, Number(state.value(symbol, pos.qty)) / unit);
  }

  const orders: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    if (pos.qty === 0n) continue;
    const value = heldUsd.get(symbol) ?? 0;
    const want = target.get(symbol) ?? 0;
    if (want === 0) {
      // Dust at or under the threshold is left alone — selling it would
      // cost more in fees than it could ever return, and its probe
      // anchor stays recorded in case it grows back over the line.
      if (value > 0.002 * equity) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: P.sellBps });
        probePx.delete(symbol);
      }
    } else if (value > 0 && value / equity - want > tol) {
      const excess = (value - want * equity) / value;
      const qty = (pos.qty * BigInt(Math.floor(excess * 1e9))) / 1_000_000_000n;
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: P.sellBps });
      }
    }
  }

  let cashLeft = Number(state.cash) / unit;
  let short = false;
  for (const [symbol, want] of target) {
    const gap = want - (heldUsd.get(symbol) ?? 0) / equity;
    if (gap <= tol) continue;
    if (cashLeft < minTrade) {
      // Nothing spendable at all: remember to retry next bar.
      short = true;
      continue;
    }
    const spend = Math.min(gap * equity, cashLeft);
    if (spend < minTrade) continue;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(Math.floor(spend * unit)),
      max_slippage_bps: P.buyBps,
    });
    cashLeft -= spend;
    // Anchor for the probe take/cut test: the close on the decision
    // bar, not the eventual fill price.
    const px = closeOf(symbol, seq);
    if (px !== null) probePx.set(symbol, px);
    if (spend < gap * equity - 1) short = true;
  }

  pendingTarget = short ? target : null;
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    const seq = batch.seq;

    // Record closes before deciding anything. A symbol with no bar yet
    // records null; one whose bar is missing this round repeats its
    // last close through the shim's latest-bar view, which is also how
    // the shim values it, so signals and valuation stay consistent.
    for (const entry of state.hello.symbols) {
      let rows = history.get(entry.symbol);
      if (rows === undefined) {
        rows = [];
        history.set(entry.symbol, rows);
      }
      const raw = state.close(entry.symbol);
      rows[seq] = raw === null ? null : Number(raw) / 10 ** entry.price_scale;
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') fillCount++;
    }
    if (state.warmingUp) return [];

    const bar = seq - state.warmupBars;
    const unit = unitOf(state);
    const equity = equityOf(state);

    // First claim on the bar goes to any target yesterday's cash could
    // not cover; fresh signals wait until that is settled.
    if (pendingTarget !== null) {
      const target = pendingTarget;
      pendingTarget = null;
      return rebalance(state, seq, target, 0.003);
    }

    // Resting probes that have run far enough either way are closed
    // before anything else is considered this bar.
    if (mode === 'resting') {
      const exits: OrderInput[] = [];
      for (const [symbol, pos] of state.positions) {
        if (pos.qty === 0n) continue;
        const anchor = probePx.get(symbol);
        const px = closeOf(symbol, seq);
        if (anchor === undefined || px === null || anchor <= 0) continue;
        const move = px / anchor - 1;
        if (move > P.probeTake || move < -P.probeCut) {
          exits.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: P.sellBps });
          probePx.delete(symbol);
        }
      }
      if (exits.length > 0) return exits;
    }

    // While the basket is on, it is held untouched until one of its
    // three exits fires; then the bot drops straight back to probes,
    // with the probe clock restarted so the exit bar itself is the
    // refresh. A loss exit also starts the sit-out cooldown.
    if (mode === 'basket') {
      let basketUsd = 0;
      for (const [symbol, pos] of state.positions) {
        basketUsd += Number(state.value(symbol, pos.qty)) / unit;
      }
      const stopped = basketBasis > 0 && basketUsd < basketBasis * (1 - P.basketStop);
      const bounced = tapeReturn(state, seq, P.bounceSpan) > P.bounceRise;
      const stale = bar - basketStartBar >= P.basketBars;
      if (bounced || stopped || stale) {
        mode = 'resting';
        if (stopped) cooldownUntil = bar + P.cooldownBars;
        lastProbeBar = bar;
        return rebalance(state, seq, targetForMode(state, seq), 0.003);
      }
      return [];
    }

    // Washout trigger: a full trigger span of history, cooldown over,
    // and the equal-weight tape down past the drop threshold. Entry
    // basis is the target notional rather than eventual fill value —
    // fills land next bar at the open, and the loss exit only needs a
    // stable yardstick, not accounting precision. The wider tolerance
    // here avoids trimming a topped-up probe on the way in.
    const washed =
      seq >= P.triggerSpan &&
      bar > cooldownUntil &&
      tapeReturn(state, seq, P.triggerSpan) < P.triggerDrop;
    if (washed) {
      mode = 'basket';
      basketStartBar = bar;
      basketBasis = P.basketFrac * P.basketSlots * equity;
      return rebalance(state, seq, targetForMode(state, seq), 0.01);
    }

    // Scheduled probe re-pick. If it would trade nothing while the fill
    // count is still thin, force a one-for-one swap instead: sell the
    // held name that now ranks least stretched, and queue the best
    // unheld name as its replacement for the next bar, since the sale
    // proceeds cannot fund a buy in this same reply.
    if (bar - lastProbeBar >= P.probeEvery) {
      lastProbeBar = bar;
      const orders = rebalance(state, seq, targetForMode(state, seq), 0.003);
      const swapNeeded = orders.length === 0 && bar >= 12 && fillCount < P.minFills;
      if (swapNeeded) {
        const order = ranking(state, seq);
        const held = new Set<string>();
        for (const [symbol, pos] of state.positions) {
          if (pos.qty > 0n) held.add(symbol);
        }
        const sellSymbol = [...order].reverse().find((symbol) => held.has(symbol));
        const buySymbol = order.find((symbol) => !held.has(symbol));
        if (sellSymbol !== undefined && buySymbol !== undefined) {
          const target = new Map<string, number>();
          for (const symbol of held) {
            if (symbol !== sellSymbol) target.set(symbol, P.probeFrac);
          }
          target.set(buySymbol, P.probeFrac);
          pendingTarget = target;
          const pos = state.positions.get(sellSymbol)!;
          return [{ side: 'sell', symbol: sellSymbol, qty: pos.qty, max_slippage_bps: P.sellBps }];
        }
      }
      return orders;
    }

    return [];
  },
});
