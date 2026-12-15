// Pump.fun 6H paper sprint bot.
//
// Idea, in one paragraph: most bonding curves go nowhere, signals are
// everywhere, and the round-trip cost here is steep (about 125 bps of
// curve fees on each side plus a fixed priority fee per order), so a bot
// that trades often bleeds fees no matter which way it leans. This bot is
// therefore deliberately picky and early: it only buys brand-new curves
// where broad, heavy buy flow (many distinct buyers, real SOL volume,
// buys taking most of it, no single whale dominating) has already lifted
// the price a solid step and is still lifting it in the last half-minute.
// That is the one place the payoff is asymmetric enough to clear fees: a
// young runner can pay for many small stopped-out losses. A global entry
// budget paces trades across the window. Exits bank strength, cut losers,
// and trail. A pacing rule relaxes the entry bar only if the bot falls
// behind on the 20-coin round-trip guardrail.
//
// Everything is a function of the hello / batch / orders stream: the only
// clock is the slot number in each batch, and there is no randomness.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- tuning constants (slots are ~0.4s, so 150 slots is about a minute) ----
const FLOW_WINDOW = 375; // ~2.5 min of trades behind the momentum read
const FAST_WINDOW = 75; // ~30s, used to check the move is still alive
const MAX_AGE_SLOTS = 600; // only brand-new curves: the lottery end of the curve
const MIN_REAL_SOL = 0.8; // some real demand must already be in
const MAX_REAL_SOL = 12; // still early; past this the easy multiple is gone
const MIN_MOMENTUM = 0.10; // price up at least 10% since the window opened
const MAX_MOMENTUM = 1.2; // up more than 120% already: chasing, skip
const MIN_BUY_SHARE = 0.75; // buys must take >=75% of recent SOL volume
const MIN_WINDOW_VOLUME_SOL = 1.2; // real money must be moving, not dust
const MIN_TRADES = 10;
const MIN_BUYERS = 7;
const MAX_SINGLE_BUY_SHARE = 0.5; // one whale is not broad demand
const BASE_SIZE_SOL = 0.18; // usually trimmed by the 100bps-of-reserve cap
const MIN_SIZE_SOL = 0.03; // over the 0.01 SOL round-trip bar
const MAX_SIZE_SOL = 0.25;
const TAKE_PROFIT = 0.5; // a runner pays for many small losses
const STOP_LOSS = -0.15; // early curves swing hard; give it room, then leave
const TRAIL_ARM = 0.2; // once up 20%, protect the gain
const TRAIL_GIVEBACK = 0.12; // exit if it falls 12 points from the peak gain
const MAX_HOLD_SLOTS = 3600; // ~24 min hard cap on any position
const STALE_HOLD_SLOTS = 600; // ~4 min with nothing to show: rotate out
const ENTRY_GAP_SLOTS = 150; // at most one new entry per ~minute
const COOLDOWN_SLOTS = 600; // do not re-enter a mint right after leaving it
const TARGET_COINS = 24; // guardrail is 20; aim a little past it
const WINDOW_SLOTS = 54000; // 6 hours at ~0.4s per slot, for pacing only

interface TradeTick {
  slot: number;
  price: number; // virtual SOL per token, scaled; only ratios matter
  sol: number;
  isBuy: boolean;
  user: string;
}

interface CoinMemory {
  ticks: TradeTick[];
  lastTradeSlot: number;
  cooldownUntil: number;
  roundTrips: number;
  creator: string | null;
}

interface PositionMemory {
  entrySlot: number;
  peakGain: number;
  sellSent: boolean;
}

const coins = new Map<string, CoinMemory>();
const held = new Map<string, PositionMemory>();
const boughtMints = new Set<string>();
let firstSlot = -1;
let completedCoins = 0;
let entriesSent = 0;
let lastEntrySlot = -1_000_000;

function coinMemory(mint: string): CoinMemory {
  let m = coins.get(mint);
  if (m === undefined) {
    m = { ticks: [], lastTradeSlot: -1, cooldownUntil: -1, roundTrips: 0, creator: null };
    coins.set(mint, m);
  }
  return m;
}

// Fold this batch's events into per-coin tick history. The SDK state already
// tracks latest reserves; what it does not keep is the path, which is what
// momentum and flow imbalance are computed from.
function absorbEvents(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      coinMemory(e.mint).creator = e.creator;
      continue;
    }
    if (e.event !== 'TradeEvent') continue;
    const vSol = Number(BigInt(e.virtual_quote_reserves));
    const vTok = Number(BigInt(e.virtual_token_reserves));
    if (vSol <= 0 || vTok <= 0) continue;
    const m = coinMemory(e.mint);
    m.ticks.push({
      slot: e.slot,
      price: vSol / vTok,
      sol: Number(BigInt(e.quote_amount)) / SOL,
      isBuy: e.is_buy,
      user: e.user,
    });
    m.lastTradeSlot = e.slot;
    // Keep a little more than the flow window so the anchor tick exists.
    const cutoff = e.slot - FLOW_WINDOW - 150;
    while (m.ticks.length > 0 && m.ticks[0].slot < cutoff) m.ticks.shift();
  }
}

// Learn from fills: when our buy lands, remember when; when our sell lands,
// the coin counts toward the guardrail and goes on cooldown.
function absorbFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      boughtMints.add(f.mint);
      if (!held.has(f.mint)) {
        held.set(f.mint, { entrySlot: batch.slot, peakGain: 0, sellSent: false });
      }
    } else {
      held.delete(f.mint);
      const m = coinMemory(f.mint);
      m.roundTrips += 1;
      m.cooldownUntil = batch.slot + COOLDOWN_SLOTS;
      if (m.roundTrips === 1) completedCoins += 1;
    }
  }
  // Positions the harness closed for us (curve completed) leave `held` too.
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) {
      const pendingBuy = [...state.pending.values()].some(
        (p) => p.order.side === 'buy' && p.order.mint === mint,
      );
      if (!pendingBuy) held.delete(mint);
    }
  }
}

// Estimated SOL we would get for selling the whole position right now:
// constant-product proceeds off the virtual reserves, less the ~125 bps
// curve fee. This is the number exits are judged on, not the spot price.
function estimatedSellSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  const pos = state.positions.get(mint);
  if (curve === undefined || pos === undefined) return 0;
  const vSol = Number(curve.virtual_quote_reserves) / SOL;
  const vTok = Number(curve.virtual_token_reserves);
  const tokens = Number(pos.token_amount);
  if (vSol <= 0 || vTok <= 0 || tokens <= 0) return 0;
  const gross = (vSol * tokens) / (vTok + tokens);
  return gross * (1 - 0.0125);
}

interface Signal {
  mint: string;
  score: number;
  realSol: number;
  fresh: boolean; // never round-tripped yet: counts toward the guardrail
}

// How far behind the guardrail pace are we? 0 = on pace, 1 = badly behind.
// Pacing assumes a ~6h window; being wrong about the exact length only
// changes how early the bar relaxes, never whether trades are sane.
function urgency(slot: number): number {
  if (firstSlot < 0) return 0;
  const elapsed = Math.max(0, slot - firstSlot);
  const expected = Math.min(TARGET_COINS, (elapsed / WINDOW_SLOTS) * TARGET_COINS * 1.6);
  const behind = expected - completedCoins;
  if (behind <= 0) return 0;
  return Math.min(1, behind / 8);
}

function evaluate(state: BotState, mint: string, slot: number, urg: number): Signal | null {
  const curve = state.curves.get(mint);
  const m = coins.get(mint);
  if (curve === undefined || m === undefined || curve.complete) return null;
  // Pacing urgency widens the young-curve window: qualifying for the
  // guardrail matters more than purity late in a short final window.
  const maxAge = MAX_AGE_SLOTS * (1 + 5 * urg);
  if (curve.created_slot === null || slot - curve.created_slot > maxAge) return null;
  if (slot < m.cooldownUntil) return null;
  if (slot - m.lastTradeSlot > 25) return null; // must be trading right now

  const realSol = Number(curve.real_quote_reserves) / SOL;
  if (realSol < MIN_REAL_SOL * (1 - 0.4 * urg) || realSol > MAX_REAL_SOL * (1 + 2.5 * urg)) return null;

  const windowTicks = m.ticks.filter((t) => t.slot >= slot - FLOW_WINDOW);
  if (windowTicks.length < MIN_TRADES - Math.floor(5 * urg)) return null;
  const anchor = windowTicks[0];
  const last = windowTicks[windowTicks.length - 1];
  if (last.slot - anchor.slot < FLOW_WINDOW * 0.45) return null; // need a real history
  const momentum = last.price / anchor.price - 1;

  let buySol = 0;
  let sellSol = 0;
  let biggestBuy = 0;
  const buyers = new Set<string>();
  for (const t of windowTicks) {
    if (t.isBuy) {
      buySol += t.sol;
      if (t.sol > biggestBuy) biggestBuy = t.sol;
      buyers.add(t.user);
    } else {
      sellSol += t.sol;
    }
  }
  const totalSol = buySol + sellSol;
  if (totalSol < MIN_WINDOW_VOLUME_SOL * (1 - 0.5 * urg)) return null;
  const buyShare = buySol / totalSol;
  // A creator already selling into the launch is the classic rug tell.
  if (m.creator !== null && windowTicks.some((t) => !t.isBuy && t.user === m.creator)) return null;
  if (buyers.size < MIN_BUYERS - Math.floor(4 * urg)) return null;
  if (biggestBuy / Math.max(buySol, 1e-9) > MAX_SINGLE_BUY_SHARE + 0.2 * urg) return null;

  // The move must still be alive in the fast window, not already fading.
  const fastTicks = windowTicks.filter((t) => t.slot >= slot - FAST_WINDOW);
  if (fastTicks.length < 3) return null;
  const fastMove = fastTicks[fastTicks.length - 1].price / fastTicks[0].price - 1;
  if (fastMove < 0.005) return null;

  // Entry bar, relaxed only by pacing urgency.
  const minMomentum = MIN_MOMENTUM * (1 - 0.6 * urg);
  const minBuyShare = MIN_BUY_SHARE - 0.14 * urg;
  if (momentum < minMomentum || momentum > MAX_MOMENTUM) return null;
  if (buyShare < minBuyShare) return null;

  // Score: momentum, flow quality and volume, a bonus for fresh coins
  // while the guardrail is unmet, mild preference for deeper curves.
  const fresh = m.roundTrips === 0 && !boughtMints.has(mint);
  let score =
    momentum * 2 + (buyShare - 0.5) + Math.min(0.15, totalSol / 40) + Math.min(0.1, realSol / 500);
  if (fresh && completedCoins < TARGET_COINS) score += 0.25;
  return { mint, score, realSol, fresh };
}

function exitOrders(state: BotState, slot: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, pos] of state.positions) {
    const mem = held.get(mint);
    if (mem === undefined || mem.sellSent) continue;
    const costSol = Number(pos.cost_lamports) / SOL;
    if (costSol <= 0) continue;
    const gain = estimatedSellSol(state, mint) / costSol - 1;
    if (gain > mem.peakGain) mem.peakGain = gain;
    const age = slot - mem.entrySlot;

    let leave = false;
    if (gain >= TAKE_PROFIT) leave = true;
    else if (gain <= STOP_LOSS) leave = true;
    else if (mem.peakGain >= TRAIL_ARM && gain <= mem.peakGain - TRAIL_GIVEBACK) leave = true;
    else if (age >= MAX_HOLD_SLOTS) leave = true;
    else if (age >= STALE_HOLD_SLOTS && gain < 0.03) leave = true;

    if (leave) {
      mem.sellSent = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: 900,
      });
    }
  }
  return orders;
}

function entryOrders(state: BotState, slot: number, slotsLeft: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const maxOpen = state.hello.caps.max_open_positions;
  let committed = state.committedPositionCount();
  if (committed >= maxOpen) return orders;
  // Global pacing: one entry at a time, and a budget that grows with the
  // window (about 36 entries over 6 hours) so fees cannot eat the book.
  // Falling behind on the guardrail loosens the budget, never removes it.
  const urg0 = urgency(slot);
  if (slot - lastEntrySlot < ENTRY_GAP_SLOTS * (1 - 0.75 * urg0)) return orders;
  const elapsed = firstSlot < 0 ? 0 : slot - firstSlot;
  const budget = 8 + elapsed / 1100 + urg0 * 22;
  if (entriesSent >= budget) return orders;

  const urg = urgency(slot);
  const signals: Signal[] = [];
  for (const mint of coins.keys()) {
    if (state.positions.has(mint) || held.has(mint)) continue;
    const s = evaluate(state, mint, slot, urg);
    if (s !== null) signals.push(s);
  }
  signals.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  let freeCash = Number(state.freeCashLamports()) / SOL;
  for (const s of signals) {
    if (committed >= maxOpen || orders.length >= slotsLeft) break;
    // Size with liquidity: deeper curve, slightly bigger clip; always under
    // the per-batch cap the harness enforces (100 bps of real reserve).
    let sizeSol = Math.min(MAX_SIZE_SOL, Math.max(MIN_SIZE_SOL, BASE_SIZE_SOL * (0.6 + s.realSol / 40)));
    const capSol = Number(state.maxBuyLamports(s.mint)) / SOL;
    sizeSol = Math.min(sizeSol, capSol * 0.92);
    if (sizeSol < 0.012) continue; // must clear the 0.01 round-trip bar
    if (sizeSol > freeCash - 0.01) continue; // keep a fee buffer
    orders.push({
      side: 'buy',
      mint: s.mint,
      quote_lamports: BigInt(Math.floor(sizeSol * SOL)),
      max_slippage_bps: 600,
    });
    committed += 1;
    freeCash -= sizeSol;
    entriesSent += 1;
    lastEntrySlot = slot;
    break; // one new entry per batch at most; the next batch re-ranks
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    absorbEvents(batch);
    absorbFills(state, batch);
    const exits = exitOrders(state, batch.slot);
    const room = state.hello.caps.max_orders_per_batch - exits.length;
    const entries = room > 0 ? entryOrders(state, batch.slot, room) : [];
    return [...exits, ...entries];
  },
});
