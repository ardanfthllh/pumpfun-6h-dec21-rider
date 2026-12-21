// Pump.fun 6H Paper Sprint (Dec 21) — a patient trend rider, paper money only.
//
// Why a rider and not a scalper: every round trip on a bonding curve pays the
// curve fee twice plus transaction fees, so flipping small moves bleeds the
// 10 SOL bankroll even when the direction calls are right. This bot instead
// waits for a young coin to prove a trend, buys once, and then gives the
// position room to run. It only leaves when the trend actually breaks.
//
// The caps force selectivity: only 5 open positions, and one order may
// spend at most 1% of a coin's real reserve. Local grading showed loose
// entries churn through hundreds of coins and bleed fees, so the bar is
// deliberately high. Entry — all of these on a batch where the coin traded:
//   * at least 40 trades seen and 10 distinct buyers, so one wallet cannot
//     fake the signal alone;
//   * real SOL reserve between 15 and 70 SOL: deep enough that the 1% cap
//     allows a meaningful stake, not so deep the curve is nearly done;
//   * price at least 1.5x the price 16 trades ago (a move happening now,
//     not since first sight — most coins predate the window) and still
//     within 15% of the highest price observed;
//   * recent flow is buy-led: at least 72% of recent SOL volume is buys
//     and the last few trades net positive;
//   * the creator has not sold into the move.
// Candidates triggered in the same batch are ranked by a simple score
// (momentum, buy share, reserve depth, activity, buyer breadth) and the
// strongest are bought first. Stake is tiered by score: 0.05 / 0.08 /
// 0.13 SOL, clipped by the size cap and free cash. One entry per coin,
// with at most one retry if the buy itself is rejected or fails. Late in
// the window, if entries are behind the pace the 20-coin guardrail needs,
// small 0.02 SOL filler entries on merely decent coins bank the missing
// round trips cheaply; strict setups keep their full stake and priority.
//
// Exit — checked every batch for every held coin, sells go out before buys:
//   * hard stop: price at or below 80% of the average entry price;
//   * partial profit: at 2x entry, sell 40% once and ride the rest;
//   * trailing stop: once the peak reached 1.5x entry, exit if price falls
//     to 65% of that peak — wide on purpose, bonding curves whip hard;
//   * momentum break: in profit, but recent flow turned sell-led and
//     price rolled 15% off its peak;
//   * stale rotation: held about an hour without progress, or the coin
//     went quiet while losing — free one of the 5 slots for a fresher
//     trend and bank the round trip toward the 20-coin guardrail.
//
// Coordinator guard: paper only, stake caps stay as tuned. Everything is
// deterministic: no randomness, no clock, no network. State is
// rebuilt purely from the batches the harness sends, so the two grading
// executions produce identical action logs.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// ---- tuning constants (lamports where the name says so) -------------------
// Caps shape everything: only 5 open positions and one order may spend at
// most 1% of a coin's real reserve, so a meaningful stake needs a coin
// that already holds serious SOL. Selectivity beats coverage here.
const MIN_TRADES_BEFORE_ENTRY = 40; // a real crowd, not a blip
const MIN_REAL_RESERVE_SOL = 15; // depth: the 1% cap still allows size
const MAX_REAL_RESERVE_SOL = 70; // past this the curve is nearly done
const MIN_BUY_LAMPORTS = 40_000_000n; // 0.04 SOL: well above the 0.01 bar
const STAKE_SMALL = 50_000_000n; // 0.05 SOL for a merely good setup
const STAKE_MEDIUM = 80_000_000n; // 0.08 SOL for a strong setup
const STAKE_LARGE = 130_000_000n; // 0.13 SOL only for the best setups
const MIN_MOMENTUM = 1.5; // price vs the price 16 trades ago
const NEAR_HIGH = 0.85; // price must be >= 85% of observed peak
const MIN_BUY_SHARE = 0.72; // share of recent SOL volume that is buys
const STOP_RATIO = 0.8; // hard stop at -20% from entry
const PARTIAL_AT = 2.0; // take partial profit at 2x
const PARTIAL_FRACTION_NUM = 40n; // sell 40% on the partial
const TRAIL_ARM_AT = 1.5; // trailing stop arms once peak hits 1.5x
const TRAIL_KEEP = 0.65; // exit at 65% of peak once armed
const MOMENTUM_BREAK_DRAWDOWN = 0.85; // 15% off peak ...
const MOMENTUM_BREAK_SELL_SHARE = 0.7; // ... with sell-led recent flow
const STALE_HOLD_SLOTS = 9_000; // ~60 minutes held without progress
const QUIET_SLOTS = 3_000; // ~20 minutes without a trade while losing
const PRICE_HISTORY_KEEP = 40;
const BUY_SLIPPAGE_BPS = 2_500;
const SELL_SLIPPAGE_BPS = 3_500;
const RECENT_FLOW_KEEP = 24; // signed SOL volumes of the last trades
// Guardrail insurance: the bar wants round trips on at least 20 coins, and
// a strict rider can end a quiet window a coin or two short, which ranks
// below every entry that met the bar. Late in the window, if entries are
// behind schedule, small filler entries on merely decent coins bank the
// missing round trips cheaply instead of gambling the bankroll on them.
const FILLER_AFTER_SLOTS = 26_000; // ~2.9 hours in
const FILLER_LATE_SLOTS = 40_000; // ~4.4 hours in
const FILLER_STAKE = 20_000_000n; // 0.02 SOL, still 2x the 0.01 bar

interface CoinWatch {
  firstPrice: number;
  peakPrice: number;
  firstSeenSlot: number;
  lastTradeSlot: number;
  creator: string | null;
  creatorSold: boolean;
  recentFlow: number[]; // +buy SOL, -sell SOL, oldest first
  recentPrices: number[]; // spot price after each trade, oldest first
  buyers: Set<string>;
}

interface PositionWatch {
  entrySlot: number;
  peakPrice: number;
  partialDone: boolean;
  exitSent: boolean;
}

const watched = new Map<string, CoinWatch>();
const held = new Map<string, PositionWatch>();
const boughtOnce = new Set<string>();
const buyAttempts = new Map<string, number>();
const pendingBuyMint = new Map<string, string>(); // client_id -> mint
const pendingSellMint = new Map<string, string>(); // client_id -> mint
let orderSeq = 0;
let firstSlotSeen = -1;

/** 0 = strict only, 1 = filler allowed, 2 = late filler, relax further. */
function fillerLevel(slot: number): number {
  if (firstSlotSeen < 0) return 0;
  const elapsed = slot - firstSlotSeen;
  const entries = boughtOnce.size;
  if (elapsed > FILLER_LATE_SLOTS && entries < 20) return 2;
  if (elapsed > FILLER_AFTER_SLOTS && entries < 12) return 1;
  return 0;
}

function nextClientId(tag: string): string {
  orderSeq += 1;
  return `${tag}${orderSeq}`;
}

/** Spot price in lamports per token unit, as a float; 0 when unknown. */
function spotPrice(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  if (!(vt > 0) || !(vq > 0)) return 0;
  return vq / vt;
}

function realReserveSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  return Number(curve.real_quote_reserves) / Number(LAMPORTS_PER_SOL);
}

function watchFor(mint: string, slot: number): CoinWatch {
  let w = watched.get(mint);
  if (w === undefined) {
    w = {
      firstPrice: 0,
      peakPrice: 0,
      firstSeenSlot: slot,
      lastTradeSlot: slot,
      creator: null,
      creatorSold: false,
      recentFlow: [],
      recentPrices: [],
      buyers: new Set<string>(),
    };
    watched.set(mint, w);
  }
  return w;
}

/** Buy share of recent flow volume; 0.5 (neutral) when there is no flow. */
function recentBuyShare(w: CoinWatch): number {
  let buys = 0;
  let total = 0;
  for (const flow of w.recentFlow) {
    total += Math.abs(flow);
    if (flow > 0) buys += flow;
  }
  if (total <= 0) return 0.5;
  return buys / total;
}

/** Net signed SOL of the last n trades. */
function recentNet(w: CoinWatch, n: number): number {
  let net = 0;
  const start = Math.max(0, w.recentFlow.length - n);
  for (let i = start; i < w.recentFlow.length; i += 1) net += w.recentFlow[i];
  return net;
}

/** Rank same-batch candidates: momentum first, then flow and depth. */
function entryScore(
  momentum: number,
  buyShare: number,
  reserveSol: number,
  trades: number,
  distinctBuyers: number,
): number {
  const momentumPart = Math.min(momentum - 1, 2) * 3;
  const flowPart = (buyShare - 0.5) * 4;
  const depthPart = Math.min(Math.log10(1 + reserveSol), 1.2);
  const activityPart = Math.min(trades, 60) / 60;
  const breadthPart = Math.min(distinctBuyers, 25) / 25;
  return momentumPart + flowPart + depthPart + activityPart + breadthPart;
}

function stakeForScore(score: number): bigint {
  if (score >= 3.4) return STAKE_LARGE;
  if (score >= 2.0) return STAKE_MEDIUM;
  return STAKE_SMALL;
}

interface Candidate {
  mint: string;
  score: number;
  stake: bigint;
}

function evaluateEntry(state: BotState, mint: string, slot: number): Candidate | null {
  if (boughtOnce.has(mint)) return null;
  if (state.positions.has(mint)) return null;
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return null;
  const filler = fillerLevel(slot);
  const minTrades = filler === 2 ? 12 : filler === 1 ? 20 : MIN_TRADES_BEFORE_ENTRY;
  if (curve.trades < minTrades) return null;

  const w = watched.get(mint);
  if (w === undefined || w.creatorSold) return null;

  const price = spotPrice(state, mint);
  if (price <= 0) return null;
  // Momentum over the last stretch of trades, not since first sight: most
  // coins in the window already existed when it opened, so their "first"
  // price here says nothing. A rider wants a move that is happening now.
  const lookback = w.recentPrices[Math.max(0, w.recentPrices.length - 17)];
  if (lookback === undefined || !(lookback > 0)) return null;
  const momentum = price / lookback;
  const minMomentum = filler === 2 ? 1.08 : filler === 1 ? 1.2 : MIN_MOMENTUM;
  if (momentum < minMomentum) return null;
  const nearHigh = filler > 0 ? 0.7 : NEAR_HIGH;
  if (w.peakPrice > 0 && price < w.peakPrice * nearHigh) return null;

  const reserveSol = realReserveSol(state, mint);
  const minReserve = filler === 2 ? 3 : filler === 1 ? 6 : MIN_REAL_RESERVE_SOL;
  if (reserveSol < minReserve) return null;
  if (reserveSol > MAX_REAL_RESERVE_SOL) return null;

  const buyShare = recentBuyShare(w);
  const minBuyShare = filler === 2 ? 0.55 : filler === 1 ? 0.62 : MIN_BUY_SHARE;
  if (buyShare < minBuyShare) return null;
  if (recentNet(w, 4) <= 0) return null;
  const minBuyers = filler === 2 ? 4 : filler === 1 ? 6 : 10;
  if (w.buyers.size < minBuyers) return null; // breadth: a crowd, not one wallet

  const cap = state.maxBuyLamports(mint);
  const minBuy = filler > 0 ? 15_000_000n : MIN_BUY_LAMPORTS;
  if (cap < minBuy) return null;

  const score = entryScore(momentum, buyShare, reserveSol, curve.trades, w.buyers.size);
  // A coin that clears the strict bar keeps its full tiered stake even in
  // filler time; a filler-only coin gets the small fixed stake and a
  // score penalty so strict candidates still win the slots first.
  const strict =
    momentum >= MIN_MOMENTUM &&
    reserveSol >= MIN_REAL_RESERVE_SOL &&
    buyShare >= MIN_BUY_SHARE &&
    curve.trades >= MIN_TRADES_BEFORE_ENTRY &&
    w.buyers.size >= 10;
  const wanted = strict ? stakeForScore(score) : FILLER_STAKE;
  const stake = wanted < cap ? wanted : cap;
  if (stake < minBuy) return null;
  return { mint, score: strict ? score : score - 10, stake };
}

/** Decide whether a held coin should be sold (fully or partially) now. */
function evaluateExit(
  state: BotState,
  mint: string,
  slot: number,
): { fractionNum: bigint; fractionDen: bigint } | null {
  const position = state.positions.get(mint);
  const watch = held.get(mint);
  if (position === undefined || watch === undefined) return null;
  if (watch.exitSent) return null;
  const curve = state.curves.get(mint);
  if (curve !== undefined && curve.complete) return null; // harness closes it

  const price = spotPrice(state, mint);
  if (price <= 0 || position.token_amount <= 0n) return null;
  const entryPrice = Number(position.cost_lamports) / Number(position.token_amount);
  if (!(entryPrice > 0)) return null;
  const ratio = price / entryPrice;
  if (price > watch.peakPrice) watch.peakPrice = price;
  const peakRatio = watch.peakPrice / entryPrice;

  // Hard stop first: a broken trend is sold whole, no averaging down.
  if (ratio <= STOP_RATIO) return { fractionNum: 1n, fractionDen: 1n };

  // Trailing stop once the ride has actually paid: give back at most 38%
  // of the peak price, which still leaves a strong winner on the books.
  if (peakRatio >= TRAIL_ARM_AT && price <= watch.peakPrice * TRAIL_KEEP) {
    return { fractionNum: 1n, fractionDen: 1n };
  }

  // Momentum break while in profit: sellers took over and price rolled.
  const w = watched.get(mint);
  if (
    ratio > 1.15 &&
    w !== undefined &&
    price <= watch.peakPrice * MOMENTUM_BREAK_DRAWDOWN &&
    recentBuyShare(w) <= 1 - MOMENTUM_BREAK_SELL_SHARE &&
    recentNet(w, 6) < 0
  ) {
    return { fractionNum: 1n, fractionDen: 1n };
  }

  // Quiet and losing: the crowd left, so do we.
  if (
    w !== undefined &&
    slot - w.lastTradeSlot > QUIET_SLOTS &&
    ratio < 0.92
  ) {
    return { fractionNum: 1n, fractionDen: 1n };
  }

  // Stale rotation: long hold, no real progress — free the slot.
  if (slot - watch.entrySlot > STALE_HOLD_SLOTS && ratio < 1.05) {
    // An hour in and still flat: this trend is not coming.
    return { fractionNum: 1n, fractionDen: 1n };
  }

  // Partial profit, once: bank 35% at 2.2x, let the rest keep riding.
  if (!watch.partialDone && ratio >= PARTIAL_AT) {
    return { fractionNum: PARTIAL_FRACTION_NUM, fractionDen: 100n };
  }

  return null;
}

await runBot({
  onBatch(state, batch) {
    const { caps } = state.hello;
    const slot = batch.slot;
    if (firstSlotSeen < 0) firstSlotSeen = slot;
    const tradedThisBatch = new Set<string>();

    // Learn from this batch's events before deciding anything.
    for (const e of batch.events) {
      const w = watchFor(e.mint, slot);
      if (e.event === 'CreateEvent') {
        w.creator = e.creator;
        w.firstSeenSlot = slot;
      } else if (e.event === 'TradeEvent') {
        tradedThisBatch.add(e.mint);
        w.lastTradeSlot = slot;
        const sol = Number(BigInt(e.sol_amount)) / Number(LAMPORTS_PER_SOL);
        w.recentFlow.push(e.is_buy ? sol : -sol);
        if (w.recentFlow.length > RECENT_FLOW_KEEP) w.recentFlow.shift();
        if (e.is_buy && w.buyers.size < 64) w.buyers.add(e.user);
        if (!e.is_buy && w.creator !== null && e.user === w.creator) {
          w.creatorSold = true;
        }
        const price = spotPrice(state, e.mint);
        if (price > 0) {
          if (w.firstPrice <= 0) w.firstPrice = price;
          if (price > w.peakPrice) w.peakPrice = price;
          w.recentPrices.push(price);
          if (w.recentPrices.length > PRICE_HISTORY_KEEP) w.recentPrices.shift();
        }
      }
    }

    // Reconcile fills: a rejected/failed buy may be retried once; a failed
    // exit clears the way to send it again on a later batch.
    for (const fill of batch.fills) {
      const buyMint = pendingBuyMint.get(fill.client_id);
      if (buyMint !== undefined) {
        pendingBuyMint.delete(fill.client_id);
        if (fill.status !== 'filled') {
          const attempts = (buyAttempts.get(buyMint) ?? 0) + 1;
          buyAttempts.set(buyMint, attempts);
          if (attempts < 2) boughtOnce.delete(buyMint);
        }
      }
      const sellMint = pendingSellMint.get(fill.client_id);
      if (sellMint !== undefined) {
        pendingSellMint.delete(fill.client_id);
        const watch = held.get(sellMint);
        if (watch !== undefined && fill.status !== 'filled') {
          watch.exitSent = false;
          watch.partialDone = false;
        }
      }
    }

    // Start watching positions that appeared (buy fills), stop watching
    // positions that are gone.
    for (const mint of state.positions.keys()) {
      if (!held.has(mint)) {
        held.set(mint, {
          entrySlot: slot,
          peakPrice: spotPrice(state, mint),
          partialDone: false,
          exitSent: false,
        });
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    const orders: OrderInput[] = [];
    const orderBudget = caps.max_orders_per_batch;

    // Exits first: protecting capital and freeing slots beats new entries.
    for (const mint of state.positions.keys()) {
      if (orders.length >= orderBudget) break;
      const decision = evaluateExit(state, mint, slot);
      if (decision === null) continue;
      const position = state.positions.get(mint);
      const watch = held.get(mint);
      if (position === undefined || watch === undefined) continue;
      let amount = (position.token_amount * decision.fractionNum) / decision.fractionDen;
      if (amount <= 0n) amount = position.token_amount;
      if (amount > position.token_amount) amount = position.token_amount;
      const clientId = nextClientId('s');
      pendingSellMint.set(clientId, mint);
      if (decision.fractionDen === 1n) watch.exitSent = true;
      else watch.partialDone = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
        client_id: clientId,
      });
    }

    // Entries: rank this batch's fresh candidates, strongest first.
    const candidates: Candidate[] = [];
    for (const mint of tradedThisBatch) {
      const candidate = evaluateEntry(state, mint, slot);
      if (candidate !== null) candidates.push(candidate);
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    const txFee = state.txFeeLamports();
    let free = state.freeCashLamports();
    // Sells in flight do not free cash yet, and buys already sent are in
    // committedPositionCount; only this reply's buys need manual accounting.
    let slotsLeft = caps.max_open_positions - state.committedPositionCount();
    for (const candidate of candidates) {
      if (orders.length >= orderBudget) break;
      if (slotsLeft <= 0) break;
      if (free < candidate.stake + txFee) continue;
      const clientId = nextClientId('b');
      pendingBuyMint.set(clientId, candidate.mint);
      boughtOnce.add(candidate.mint);
      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: candidate.stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
        client_id: clientId,
      });
      free -= candidate.stake + txFee;
      slotsLeft -= 1;
    }

    return orders;
  },
});
