// Probe-and-harvest bot for pumpfun-replay/v2 (hello / batch / orders).
//
// Forward-return study of the dev day: momentum entries after a run-up are
// anti-predictive (median coin falls back toward launch), pressing winners
// with pyramid adds buys the top, and dip-buying dead curves bleeds. What
// survives fees and the 2-slot latency is breadth: many tiny probes on young
// curves whose recent flow is dominated by many distinct buyers, a fast
// verdict exit when a probe does not prove itself within ~60 slots, and real
// size only where the curve already holds deep real reserve (>=35 SOL, the
// graduation lane, where forward medians stay positive). Exits are a hard
// stop, a trailing stop from the post-entry peak, take-profit, flow
// reversal, staleness, or max hold. Pure function of the batches seen: no
// clock, no randomness, insertion-ordered maps only, so two runs agree byte
// for byte.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry gate: breadth of buyers, buy-dominated recent flow ----
const MIN_RESERVE_SOL = 0.5; // real SOL in the curve before we look at it
const MAX_RESERVE_SOL = 85.0;
const MIN_PRICE_MULT = 1.0; // price vs launch price
const MAX_PRICE_MULT = 12.0;
const MIN_TRADES = 10;
const MAX_AGE_SLOTS = 20000;
const FLOW_WINDOW = 24; // recent trades weighed for buy pressure
const MIN_BUY_SHARE = 0.7; // buy SOL / (buy+sell SOL) in the window
const MIN_BUYERS = 6; // distinct buyers in the window

// ---- sizing: tiny probes, real size only in the deep-reserve lane ----
const PROBE_STAKE_SOL = 0.01;
const BIG_RESERVE_SOL = 35.0;
const BIG_STAKE_SOL = 0.6;

// ---- exits ----
const HARD_STOP = 0.85; // sell all below this fraction of average entry price
const TRAIL_ARM = 1.2; // trailing stop arms once peak/entry reaches this
const TRAIL_DROP = 0.85; // sell all below this fraction of peak price
const TAKE_PROFIT = 3.0; // sell all at this multiple of average entry
const MAX_HOLD_SLOTS = 3000;
const STALE_SLOTS = 900; // no trade on the coin for this long: leave
const FLOW_EXIT_SHARE = 0.3; // recent flow flipped to mostly sells
const VERDICT_SLOTS = 60; // a probe that has not proved itself by now leaves
const VERDICT_MULT = 1.12;
const VERDICT_MAX_COST_SOL = 0.1; // verdict applies to probes, not big lane
const SLIPPAGE_BPS = 1800;

interface Coin {
  createdSlot: number;
  trades: number;
  lastTradeSlot: number;
  // ring of recent flow: [isBuy, solLamports, user]
  flow: Array<[boolean, number, string]>;
  entered: boolean;
  dead: boolean;
  entryPrice: number; // volume-weighted price paid (lamports per token unit, scaled)
  costSol: number;
  peakPrice: number;
  entrySlot: number;
  adds: number;
  selling: boolean;
}

const coins = new Map<string, Coin>();
const LAUNCH_PRICE = 30_000_000_000 / 1_073_000_000_000_000;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

function flowStats(c: Coin): { buyShare: number; buyers: number; flowSol: number } {
  let buy = 0;
  let sell = 0;
  const buyers = new Set<string>();
  for (const [isBuy, sol, user] of c.flow) {
    if (isBuy) {
      buy += sol;
      buyers.add(user);
    } else {
      sell += sol;
    }
  }
  const total = buy + sell;
  return { buyShare: total > 0 ? buy / total : 0, buyers: buyers.size, flowSol: total / SOL };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;

  // fold this slot's events into our per-coin view
  for (const e of batch.events) {
    let c = coins.get(e.mint);
    if (!c) {
      c = {
        createdSlot: e.event === 'CreateEvent' ? e.slot : slot,
        trades: 0,
        lastTradeSlot: slot,
        flow: [],
        entered: false,
        dead: false,
        entryPrice: 0,
        costSol: 0,
        peakPrice: 0,
        entrySlot: 0,
        adds: 0,
        selling: false,
      };
      coins.set(e.mint, c);
    }
    if (e.event === 'TradeEvent') {
      c.trades += 1;
      c.lastTradeSlot = e.slot;
      c.flow.push([e.is_buy, Number(BigInt(e.sol_amount)), e.user]);
      if (c.flow.length > FLOW_WINDOW) c.flow.shift();
    } else if (e.event === 'CompleteEvent') {
      c.dead = true;
    }
  }

  // learn our fills: real entry price and cost from what the harness reports
  for (const f of batch.fills) {
    const c = coins.get(f.mint);
    if (!c || f.status !== 'filled') continue;
    if (f.side === 'buy') {
      const spent = Number(BigInt(f.quote_lamports)) / SOL;
      const tokens = Number(BigInt(f.token_amount));
      if (tokens > 0) {
        const px = Number(BigInt(f.quote_lamports)) / tokens;
        const prevTokens = c.entryPrice > 0 ? (c.costSol * SOL) / c.entryPrice : 0;
        c.entryPrice = (c.costSol * SOL + Number(BigInt(f.quote_lamports))) / (prevTokens + tokens);
        void px;
      }
      c.costSol += spent;
      if (!c.entered) {
        c.entered = true;
        c.entrySlot = f.slot;
      }
    } else if (!f.client_id.startsWith('_')) {
      // our own sell filled: the round trip is over, never re-enter this coin
      c.dead = true;
      c.selling = false;
    }
  }

  const caps = state.hello.caps;
  const txFee = state.txFeeLamports();
  let free = state.freeCashLamports();
  let slotsFree = caps.max_open_positions - state.committedPositionCount();
  const orders: OrderInput[] = [];

  const room = () => orders.length < caps.max_orders_per_batch;

  // ---- exits first: free position slots before looking for entries ----
  for (const [mint, holding] of state.positions) {
    const c = coins.get(mint);
    const curve = state.curves.get(mint);
    if (!c || !curve || curve.complete || c.selling || !room()) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price > c.peakPrice) c.peakPrice = price;
    const entry = c.entryPrice > 0 ? c.entryPrice : price;
    const mult = entry > 0 ? price / entry : 1;
    const peakMult = entry > 0 ? c.peakPrice / entry : 1;
    const { buyShare, flowSol } = flowStats(c);
    const heldSlots = slot - c.entrySlot;
    const quietSlots = slot - c.lastTradeSlot;

    let leave = false;
    if (mult <= HARD_STOP) leave = true;
    else if (mult >= TAKE_PROFIT) leave = true;
    else if (peakMult >= TRAIL_ARM && price <= c.peakPrice * TRAIL_DROP) leave = true;
    else if (heldSlots > MAX_HOLD_SLOTS) leave = true;
    else if (heldSlots > VERDICT_SLOTS && mult < VERDICT_MULT && c.costSol < VERDICT_MAX_COST_SOL) leave = true;
    else if (quietSlots > STALE_SLOTS && mult < 1.15) leave = true;
    else if (flowSol > 1.2 && buyShare < FLOW_EXIT_SHARE && mult < 1.6) leave = true;

    if (leave && holding.token_amount > 0n) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      c.selling = true;
      free -= txFee;
    }
  }

  // ---- fresh entries, best flow first (deterministic order) ----
  if (slotsFree > 0 && room()) {
    const candidates: Array<{ mint: string; score: number; amount: bigint }> = [];
    for (const [mint, c] of coins) {
      if (c.entered || c.dead) continue;
      if (slot - c.createdSlot > MAX_AGE_SLOTS) continue;
      if (c.trades < MIN_TRADES) continue;
      if (slot - c.lastTradeSlot > 120) continue; // must be trading right now
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const reserveSol = Number(curve.real_quote_reserves) / SOL;
      if (reserveSol < MIN_RESERVE_SOL || reserveSol > MAX_RESERVE_SOL) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const mult = price / LAUNCH_PRICE;
      if (mult < MIN_PRICE_MULT || mult > MAX_PRICE_MULT) continue;
      const { buyShare, buyers, flowSol } = flowStats(c);
      if (buyShare < MIN_BUY_SHARE || buyers < MIN_BUYERS) continue;
      const cap = state.maxBuyLamports(mint);
      const stake = reserveSol >= BIG_RESERVE_SOL ? BIG_STAKE_SOL : PROBE_STAKE_SOL;
      const want = BigInt(Math.round(stake * SOL));
      const amount = cap < want ? cap : want;
      if (amount < BigInt(Math.round(0.005 * SOL))) continue;
      const score = buyShare * 2 + Math.min(flowSol, 8) / 4 + Math.min(reserveSol, 30) / 30 - mult / 6;
      candidates.push({ mint, score, amount });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const cand of candidates) {
      if (slotsFree <= 0 || !room()) break;
      if (free < cand.amount + txFee) continue;
      const c = coins.get(cand.mint);
      if (!c) continue;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: cand.amount,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      free -= cand.amount + txFee;
      slotsFree -= 1;
      c.entered = true; // one decision per coin, fill or not
      c.entrySlot = slot;
      c.costSol += Number(cand.amount) / SOL;
      const curve = state.curves.get(cand.mint);
      if (curve) {
        c.entryPrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        c.peakPrice = c.entryPrice;
      }
    }
  }

  return orders;
}

await runBot({ onBatch });
