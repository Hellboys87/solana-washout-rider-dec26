// Hourly Solana Trading Bot Sprint (Dec 26) — agent-fun/bars-replay/v1.
//
// Mean-reversion washout buyer for hourly bars (FARTCOIN, JITOSOL, POPCAT, RAY,
// SOL, WETH, WIF): after the hello, each batch carries one bar per symbol and
// the orders decided on that bar fill at the next bar's open. The bot buys
// deep 24h washouts once the last bar stops crashing, pyramids once into a
// held position that washes out further, and keeps a strict trend-rider mode
// as bull-regime insurance. Exits are take-profit / stop / trailing / time.
// Fully deterministic: no clock, no environment, no Math.random.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ---- tuning constants (fractions are of equity unless noted) ----
const SLIPPAGE_BPS = 300; // generous: impact is modelled in price anyway
const MIN_NOTIONAL = 100_000_000; // $100 in micro-USDC; skip dust buys
const MAX_POSITIONS = 4; // our own cap, below the harness cap of 10
const MAX_EXPOSURE = 0.98; // total position value after buys, fraction of equity

const TAKE_PROFIT = 0.05; // exit at +5% vs average cost
const STOP_LOSS = -0.07; // exit at -7% vs average cost
const TIME_STOP_BARS = 30; // exit after 30 bars held
const TRAIL_ARM = 0.03; // trailing arms once peak is +3% over cost...
const TRAIL_GIVEBACK = 0.98; // ...and exits on a 2% fall from that peak

const WASHOUT_DROP24 = -0.05; // main entry: 24h drop of at least 5%
const WASHOUT_SIZE = 0.24;
// Early entry is insurance, not the core edge: it only stops the bot sitting
// idle through day one if a true capitulation happens before 24h history
// exists. Backtests showed the looser thresholds cost dev PnL by catching a
// continuing first-day slide, so demand stronger evidence of a genuine
// washout (-8% over 12h or -7% over 6h) before spending even the small size.
const EARLY_DROP12 = -0.08; // first-day entries need an extreme washout
const EARLY_DROP6 = -0.07;
const EARLY_SIZE = 0.12;
const ADD_DIP = -0.025; // pyramid: held position 2.5% under water...
const ADD_DROP24 = -0.0425; // ...inside a still-deep 24h washout
const ADD_DROP12 = -0.06; // (12h version while 24h history is missing)
const ADD_SIZE = 0.1;
// Trend rider is likewise bull-regime insurance: it only stops the bot
// sitting in cash through a rising final window while buy-and-hold sets the
// prize bar. At +3.5%/12h it cost dev PnL by buying local tops inside a
// downtrend, so require a stronger +4.5% run (with the same broad breadth)
// and trim the size to 12% — insurance should be cheap when it misfires.
const TREND_RET12 = 0.045; // trend rider: +4.5% over 12h, broad breadth
const TREND_SIZE = 0.12;
const TREND_MAX_EXPOSURE = 0.4;
const STABLE = 0.995; // stabilisation: last bar fell no more than 0.5%

// ---- per-symbol memory kept across batches ----
interface HeldMeta {
  entrySeq: number; // seq of the bar where the position first appeared
  peak: number; // highest close seen since entry
  adds: number; // pyramid adds already sent for this position
}

interface Candidate {
  symbol: string;
  score: number; // higher buys first
  sizeFrac: number; // target notional as a fraction of equity
  isAdd: boolean; // pyramid add to a held position (uses no new slot)
}

const closes = new Map<string, number[]>(); // close history per symbol
const opens = new Map<string, number[]>(); // open history per symbol
const heldMeta = new Map<string, HeldMeta>();
const cooldownUntil = new Map<string, number>(); // seq through which re-entry is blocked
let filledTrades = 0; // filled orders reported back in batch fills
let lastFallbackSellSeq = -100; // throttle for the activity-guardrail sell

function history(map: Map<string, number[]>, symbol: string): number[] {
  let arr = map.get(symbol);
  if (arr === undefined) {
    arr = [];
    map.set(symbol, arr);
  }
  return arr;
}

// Return over the last `bars` bars, or null without enough history.
function dropOver(symbol: string, bars: number): number | null {
  const h = closes.get(symbol);
  if (h === undefined || h.length <= bars) return null;
  return h[h.length - 1] / h[h.length - 1 - bars] - 1;
}

// Not still crashing: the latest close held within 0.5% of the previous one.
function stabilised(symbol: string): boolean {
  const h = closes.get(symbol);
  if (h === undefined || h.length < 2) return false;
  return h[h.length - 1] >= h[h.length - 2] * STABLE;
}

function lastClose(symbol: string): number {
  const h = closes.get(symbol);
  return h === undefined || h.length === 0 ? 0 : h[h.length - 1];
}

// Average entry price in USDC per unit, from the position's cost and qty.
function avgCost(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  const info = state.symbols.get(symbol);
  if (pos === undefined || info === undefined || pos.qty === 0n) return 0;
  return Number(pos.cost) / 1e6 / (Number(pos.qty) / 10 ** info.qty_scale);
}

// Current position value as a fraction of equity.
function weightOf(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (pos === undefined || state.equity === 0n) return 0;
  return Number(state.value(symbol, pos.qty)) / Number(state.equity);
}

function inCooldown(symbol: string, seq: number): boolean {
  return seq <= (cooldownUntil.get(symbol) ?? -1);
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const seq = state.seq;

  // Record this bar's prices and count fills before deciding anything, so
  // history is complete even on warm-up batches where orders are refused.
  for (const bar of batch.bars) {
    const info = state.symbols.get(bar.symbol);
    if (info === undefined) continue;
    const scale = 10 ** info.price_scale;
    history(closes, bar.symbol).push(Number(bar.c) / scale);
    history(opens, bar.symbol).push(Number(bar.o) / scale);
  }
  for (const fill of batch.fills) {
    if (fill.status === 'filled') filledTrades++;
  }
  if (state.warmingUp) return [];

  const equity = Number(state.equity);
  if (equity <= 0) return [];

  // Refresh held-position bookkeeping: new positions get an entry stamp and
  // peak, vanished ones are forgotten, peaks track the latest close.
  for (const symbol of [...heldMeta.keys()]) {
    if (!state.positions.has(symbol)) heldMeta.delete(symbol);
  }
  for (const symbol of state.positions.keys()) {
    const close = lastClose(symbol);
    const meta = heldMeta.get(symbol);
    if (meta === undefined) {
      heldMeta.set(symbol, { entrySeq: seq, peak: close, adds: 0 });
    } else if (close > meta.peak) {
      meta.peak = close;
    }
  }

  const orders: OrderInput[] = [];
  const selling = new Set<string>();

  // ---- exits: full-quantity sells on profit, stop, trailing, or age ----
  for (const [symbol, pos] of state.positions) {
    const meta = heldMeta.get(symbol);
    const avg = avgCost(state, symbol);
    const close = lastClose(symbol);
    if (meta === undefined || avg <= 0 || close <= 0) continue;
    const ret = close / avg - 1;
    const trailing =
      meta.peak / avg - 1 >= TRAIL_ARM && close <= meta.peak * TRAIL_GIVEBACK;
    if (
      ret >= TAKE_PROFIT ||
      ret <= STOP_LOSS ||
      seq - meta.entrySeq >= TIME_STOP_BARS ||
      trailing
    ) {
      orders.push({
        side: 'sell',
        symbol,
        qty: pos.qty,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      selling.add(symbol);
      cooldownUntil.set(symbol, seq + 1); // rest one bar before re-entry
    }
  }

  // ---- buy candidates ----
  const candidates: Candidate[] = [];
  let sawDipCandidate = false; // any washout/early candidate this bar

  for (const symbol of state.symbols.keys()) {
    if (selling.has(symbol) || !stabilised(symbol)) continue;
    const histLen = closes.get(symbol)?.length ?? 0;
    const drop24 = dropOver(symbol, 24);
    const held = state.positions.has(symbol);

    if (held) {
      // Pyramid add: one extra tranche into a deeper washout.
      const meta = heldMeta.get(symbol);
      const avg = avgCost(state, symbol);
      if (meta === undefined || meta.adds >= 1 || avg <= 0) continue;
      if (lastClose(symbol) / avg - 1 > ADD_DIP) continue;
      const deepEnough =
        drop24 !== null
          ? drop24 <= ADD_DROP24
          : (dropOver(symbol, 12) ?? 0) <= ADD_DROP12;
      if (!deepEnough) continue;
      const score = -(drop24 ?? dropOver(symbol, 12) ?? 0);
      candidates.push({ symbol, score, sizeFrac: ADD_SIZE, isAdd: true });
      continue;
    }

    if (inCooldown(symbol, seq)) continue;

    if (histLen > 24) {
      // Main signal: a stabilised 24h washout of 5% or more.
      if (drop24 !== null && drop24 <= WASHOUT_DROP24) {
        candidates.push({
          symbol,
          score: -drop24,
          sizeFrac: WASHOUT_SIZE,
          isAdd: false,
        });
        sawDipCandidate = true;
      }
    } else if (state.positions.size < 2) {
      // First day (no 24h history yet): insurance only — extreme washouts
      // on stronger evidence (-8%/12h or -7%/6h), small size, and only
      // while fewer than two positions are open. Anything shallower is
      // more likely a slide still in progress than a capitulation.
      const drop12 = dropOver(symbol, 12);
      const drop6 = dropOver(symbol, 6);
      const qualifies =
        (drop12 !== null && drop12 <= EARLY_DROP12) ||
        (drop6 !== null && drop6 <= EARLY_DROP6);
      if (qualifies) {
        const score = Math.max(-(drop12 ?? 0), -(drop6 ?? 0));
        candidates.push({ symbol, score, sizeFrac: EARLY_SIZE, isAdd: false });
        sawDipCandidate = true;
      }
    }
  }

  // Trend rider: bull-regime insurance, only when no dip candidate showed
  // up, exposure is light, breadth is up (at least 6 of 7 symbols positive
  // over 12h), and the symbol itself is above its 24h mean with a strong
  // +4.5% 12h run. The higher bar and smaller 12% size keep this from
  // buying local tops in a downtrend while still participating if the
  // final window turns into a genuine bull run.
  let exposure = 0;
  for (const symbol of state.positions.keys()) exposure += weightOf(state, symbol);
  if (!sawDipCandidate && exposure < TREND_MAX_EXPOSURE) {
    let breadthUp = 0;
    for (const symbol of state.symbols.keys()) {
      if ((dropOver(symbol, 12) ?? 0) > 0) breadthUp++;
    }
    if (breadthUp >= 6) {
      for (const symbol of state.symbols.keys()) {
        if (state.positions.has(symbol) || selling.has(symbol)) continue;
        if (inCooldown(symbol, seq)) continue;
        const h = closes.get(symbol);
        if (h === undefined || h.length <= 24) continue;
        const ret12 = dropOver(symbol, 12);
        if (ret12 === null || ret12 < TREND_RET12) continue;
        let mean24 = 0;
        for (let i = h.length - 24; i < h.length; i++) mean24 += h[i];
        mean24 /= 24;
        if (lastClose(symbol) <= mean24) continue;
        // Score below every washout candidate (those are all positive).
        candidates.push({
          symbol,
          score: -1 + ret12,
          sizeFrac: TREND_SIZE,
          isAdd: false,
        });
      }
    }
  }

  // ---- select buys: best score first, respecting slots, cash, exposure ----
  candidates.sort((a, b) => b.score - a.score);
  let slots = MAX_POSITIONS - (state.positions.size - selling.size);
  let cashLeft = Number(state.cash); // sells never fund same-bar buys
  let exposureValue = exposure * equity; // micro-USDC already invested

  for (const cand of candidates) {
    if (!cand.isAdd && slots <= 0) continue;
    const room = Number(state.weightRoom(cand.symbol)) * 0.99;
    const notional = Math.floor(
      Math.min(
        cand.sizeFrac * equity,
        room,
        cashLeft * 0.98,
        MAX_EXPOSURE * equity - exposureValue,
      ),
    );
    if (notional < MIN_NOTIONAL) continue;
    orders.push({
      side: 'buy',
      symbol: cand.symbol,
      notional_quote_units: BigInt(notional),
      max_slippage_bps: SLIPPAGE_BPS,
    });
    cashLeft -= notional;
    exposureValue += notional;
    if (cand.isAdd) {
      const meta = heldMeta.get(cand.symbol);
      if (meta !== undefined) meta.adds++;
    } else {
      slots--;
    }
  }

  // ---- fallback activity: keep the >=8-trades guardrail reachable ----
  if (orders.length === 0) {
    if (seq >= 44 && filledTrades < 6 && state.positions.size === 0) {
      // Buy the deepest available dip, even a shallow one.
      let bestSymbol: string | null = null;
      let bestDrop = -0.01; // require at least a 1% dip
      for (const symbol of state.symbols.keys()) {
        if (inCooldown(symbol, seq)) continue;
        const drop = dropOver(symbol, 24) ?? dropOver(symbol, 6);
        if (drop !== null && drop <= bestDrop) {
          bestDrop = drop;
          bestSymbol = symbol;
        }
      }
      if (bestSymbol !== null) {
        const notional = Math.floor(
          Math.min(
            0.15 * equity,
            Number(state.weightRoom(bestSymbol)) * 0.99,
            Number(state.cash) * 0.98,
          ),
        );
        if (notional >= MIN_NOTIONAL) {
          orders.push({
            side: 'buy',
            symbol: bestSymbol,
            notional_quote_units: BigInt(notional),
            max_slippage_bps: SLIPPAGE_BPS,
          });
        }
      }
    } else if (
      seq >= 60 &&
      filledTrades < 8 &&
      state.positions.size > 0 &&
      seq - lastFallbackSellSeq >= 6
    ) {
      // Bank a trade: sell the oldest held position in full.
      let oldest: string | null = null;
      let oldestSeq = Infinity;
      for (const symbol of state.positions.keys()) {
        const entry = heldMeta.get(symbol)?.entrySeq ?? seq;
        if (entry < oldestSeq) {
          oldestSeq = entry;
          oldest = symbol;
        }
      }
      if (oldest !== null) {
        const pos = state.positions.get(oldest);
        if (pos !== undefined) {
          orders.push({
            side: 'sell',
            symbol: oldest,
            qty: pos.qty,
            max_slippage_bps: SLIPPAGE_BPS,
          });
          cooldownUntil.set(oldest, seq + 1);
          lastFallbackSellSeq = seq;
        }
      }
    }
  }

  return orders;
}

await runBars({ onBatch });
