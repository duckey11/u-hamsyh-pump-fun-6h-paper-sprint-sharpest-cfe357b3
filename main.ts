// Pump.fun 6h paper sprint bot (agent-fun/replay/v2, Node 22, no dependencies).
//
// Strategy, in one breath: most launches die at creation price and a minority
// run hard, so do not spray fresh coins. Wait until a coin has already proven
// itself (real SOL reserve well above zero, price well above creation, still
// rising with buy pressure), then trade it in size, add on strength in a
// ladder, harvest in stages into the run, trail the runner loosely, cut
// losers fast, and recycle the five position slots quickly so total fills
// and distinct coins stay high. Every order is capped at 0.9% of the coin's
// real reserve (the harness cap is 1%), sells included, so exits chunk over
// consecutive batches instead of being rejected for size.

import { createInterface } from "node:readline";

const LAMPORTS = 1e9;

// ---- tunable parameters (iterated against grade-local) ----
const P = {
  entryRealMin: 18, // SOL of real reserve before a coin counts as a survivor
  entryRealMax: 60, // above this graduation is too close to start
  entryGainMin: 2.2,
  entryGainMax: 99, // do not start a position already extended // price / creation price for coins seen from birth
  momentumMin: 0.1, // price gain over the lookback window
  momentumLookback: 90, // slots
  burstMin: 9, // price gain over a short window also qualifies
  burstLookback: 30,
  minTrades: 25,
  freshSlots: 20, // last trade must be this recent
  orderCapBps: 70, // 0.9% of real reserve, under the 1% harness cap
  maxBuySol: 0.14,
  maxPositionSol: 0.45, // stop laddering in past this position value
  ladderRet: 0.2, // add only while comfortably green
  ladderGapSlots: 60,
  ladderMaxAdds: 2,
  stopRet: -0.12,
  harvest1Ret: 0.35,
  harvest1Frac: 0.5,
  harvest2Ret: 0.8,
  harvest2Frac: 0.5,
  trailActivateRet: 0.25,
  trailFrac: 0.15, // exit if price falls this far below the peak
  graduationReal: 72, // harvest everything before the curve completes
  maxHoldSlots: 800,
  maxHoldRet: 0.3, // past maxHold, only keep clear runners
  hardHoldSlots: 1500,
  staleSlots: 150, // no trades for this long and not clearly green: leave
  buySlippageBps: 500,
  sellSlippageBps: 900,
  cashReserveSol: 0.3,
};

type Coin = {
  mint: string;
  bornSlot: number;
  seenCreate: boolean;
  createPrice: number;
  price: number;
  real: number; // SOL
  maxReal: number;
  lastTradeSlot: number;
  trades: number;
  recentBuySol: number;
  recentSellSol: number;
  recentSlot: number;
  samples: { slot: number; price: number; real: number }[];
  complete: boolean;
};

type Meta = {
  entrySlot: number;
  avgPrice: number; // lamports per raw token, fees included
  peakPrice: number;
  adds: number;
  lastBuySlot: number;
  harvest1: boolean;
  harvest2: boolean;
  exiting: boolean;
  backoffUntil: number;
  sellAllNext: boolean;
};

const coins = new Map<string, Coin>();
const metas = new Map<string, Meta>();
const pending = new Map<string, { slot: number; side: string }>();
const cooldownUntil = new Map<string, number>();
const exited = new Map<string, { slot: number; price: number; real: number; stopped: boolean }>();
let cashLamports = 10 * LAMPORTS;
let maxPositions = 5;
let maxOrders = 16;
let orderCounter = 0;
let nowSlot = 0;

function priceOf(vq: string, vt: string): number {
  const q = Number(vq);
  const t = Number(vt);
  return t > 0 ? q / t : 0;
}

function getCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, bornSlot: slot, seenCreate: false, createPrice: 0, price: 0,
      real: 0, maxReal: 0, lastTradeSlot: slot, trades: 0,
      recentBuySol: 0, recentSellSol: 0, recentSlot: slot, samples: [],
      complete: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function sample(c: Coin, slot: number) {
  const last = c.samples[c.samples.length - 1];
  if (!last || slot - last.slot >= 5) {
    c.samples.push({ slot, price: c.price, real: c.real });
    while (c.samples.length > 80) c.samples.shift();
  } else {
    last.price = c.price;
    last.real = c.real;
  }
}

// Price gain versus the sample closest to `lookback` slots ago (or older).
function gainOver(c: Coin, lookback: number): number | null {
  const target = nowSlot - lookback;
  let ref: { slot: number; price: number } | null = null;
  for (const s of c.samples) {
    if (s.slot <= target) ref = s;
    else break;
  }
  if (!ref || ref.price <= 0) return null;
  return c.price / ref.price - 1;
}

function onEvent(ev: any) {
  if (!ev || typeof ev.mint !== "string") return;
  const slot = typeof ev.slot === "number" ? ev.slot : nowSlot;
  const c = getCoin(ev.mint, slot);
  if (ev.event === "CreateEvent") {
    c.seenCreate = true;
    c.bornSlot = slot;
    c.price = priceOf(ev.virtual_quote_reserves, ev.virtual_token_reserves);
    c.createPrice = c.price;
    c.real = 0;
    c.lastTradeSlot = slot;
    sample(c, slot);
  } else if (ev.event === "TradeEvent") {
    const p = priceOf(ev.virtual_quote_reserves, ev.virtual_token_reserves);
    if (p > 0) {
      if (c.createPrice <= 0) c.createPrice = p;
      c.price = p;
    }
    const real = Number(ev.real_quote_reserves ?? ev.real_sol_reserves ?? 0) / LAMPORTS;
    if (Number.isFinite(real)) {
      c.real = real;
      if (real > c.maxReal) c.maxReal = real;
    }
    c.lastTradeSlot = slot;
    c.trades++;
    // Decay the buy/sell pressure counters, then add this trade.
    const decay = Math.pow(0.5, Math.max(0, slot - c.recentSlot) / 60);
    c.recentBuySol *= decay;
    c.recentSellSol *= decay;
    c.recentSlot = slot;
    const sol = Number(ev.sol_amount ?? ev.quote_amount ?? 0) / LAMPORTS;
    if (ev.is_buy) c.recentBuySol += sol;
    else c.recentSellSol += sol;
    sample(c, slot);
  } else if (ev.event === "CompleteEvent") {
    c.complete = true;
    const m = metas.get(ev.mint);
    if (m) m.exiting = true;
  }
}

function onFill(f: any) {
  if (!f || typeof f.mint !== "string") return;
  pending.delete(f.mint);
  if (f.status !== "filled") {
    cooldownUntil.set(f.mint, nowSlot + 200);
    const mm = metas.get(f.mint);
    if (mm && f.side === "sell") { mm.backoffUntil = nowSlot + 150; mm.sellAllNext = true; }
    return;
  }
  const tokens = Number(f.token_amount ?? 0);
  const quote = Number(f.quote_lamports ?? 0);
  const fees = Number(f.fee_lamports ?? 0) + Number(f.tx_fee_lamports ?? 0);
  if (f.side === "buy" && tokens > 0) {
    const unit = (quote + fees) / tokens;
    const m = metas.get(f.mint);
    if (m) {
      // Re-weight the average entry using the account size before this fill
      // is unknown here, so weight by adds: good enough for exit triggers.
      m.avgPrice = (m.avgPrice * (m.adds + 1) + unit) / (m.adds + 2);
      m.adds++;
      m.lastBuySlot = nowSlot;
    } else {
      const c = coins.get(f.mint);
      metas.set(f.mint, {
        entrySlot: nowSlot, avgPrice: unit,
        peakPrice: c && c.price > 0 ? c.price : unit,
        adds: 0, lastBuySlot: nowSlot,
        harvest1: false, harvest2: false, exiting: false, backoffUntil: 0, sellAllNext: false,
      });
    }
  }
}

type Order = Record<string, unknown>;

function buyOrder(mint: string, sol: number): Order {
  return {
    side: "buy", client_id: `o${orderCounter++}`, mint,
    quote_lamports: String(Math.max(1, Math.floor(sol * LAMPORTS))),
    max_slippage_bps: P.buySlippageBps,
  };
}

function sellOrder(mint: string, tokens: number): Order {
  return {
    side: "sell", client_id: `o${orderCounter++}`, mint,
    token_amount: String(Math.max(1, Math.floor(tokens))),
    max_slippage_bps: P.sellSlippageBps,
  };
}

// Largest order (SOL value) that stays under the size cap for this coin.
function capSol(c: Coin): number {
  return (c.real * P.orderCapBps) / 10000;
}

function decide(positions: Map<string, { tokens: number; cost: number }>): Order[] {
  const orders: Order[] = [];
  const acted = new Set<string>();
  const cashSol = cashLamports / LAMPORTS;

  // Forget metas whose position is gone (fully sold / flattened / written off).
  for (const [mint, m] of [...metas]) {
    if (!positions.has(mint) && !pending.has(mint)) {
      const c = coins.get(mint);
      exited.set(mint, {
        slot: nowSlot, price: c ? c.price : m.avgPrice,
        real: c ? c.real : 0,
        stopped: c && m.avgPrice > 0 ? c.price / m.avgPrice - 1 <= P.stopRet + 0.02 : false,
      });
      metas.delete(mint);
    }
  }
  for (const [mint, p] of [...pending]) {
    if (nowSlot - p.slot > 60) pending.delete(mint);
  }

  // ---- exits and position management first ----
  for (const [mint, pos] of positions) {
    if (orders.length >= maxOrders) break;
    const c = coins.get(mint);
    if (!c || c.price <= 0 || pending.has(mint)) continue;
    let m = metas.get(mint);
    if (!m) {
      m = {
        entrySlot: nowSlot,
        avgPrice: pos.tokens > 0 ? pos.cost / pos.tokens : c.price,
        peakPrice: c.price, adds: 0, lastBuySlot: nowSlot,
        harvest1: false, harvest2: false, exiting: false, backoffUntil: 0, sellAllNext: false,
      };
      metas.set(mint, m);
    }
    if (c.price > m.peakPrice) m.peakPrice = c.price;
    const ret = m.avgPrice > 0 ? c.price / m.avgPrice - 1 : 0;
    const peakRet = m.avgPrice > 0 ? m.peakPrice / m.avgPrice - 1 : 0;
    const held = nowSlot - m.entrySlot;
    const valueSol = (pos.tokens * c.price) / LAMPORTS;

    if (!m.exiting) {
      if (c.complete || c.real >= P.graduationReal) m.exiting = true;
      else if (ret <= P.stopRet) m.exiting = true;
      else if (peakRet >= P.trailActivateRet && c.price <= m.peakPrice * (1 - P.trailFrac)) m.exiting = true;
      else if (c.maxReal > 0 && c.real < c.maxReal * 0.5 && ret < 0) m.exiting = true;
      else if (held > P.hardHoldSlots) m.exiting = true;
      else if (held > P.maxHoldSlots && ret < P.maxHoldRet) m.exiting = true;
      else if (nowSlot - c.lastTradeSlot > P.staleSlots && ret < 0.2) m.exiting = true;
    }

    if (m.exiting) {
      if (nowSlot < m.backoffUntil) continue;
      const sellValue = Math.min(valueSol, Math.max(capSol(c), 0.02));
      let tokens = Math.min(pos.tokens, (sellValue * LAMPORTS) / c.price);
      // Dust or a drained curve: offer the whole remainder instead of a
      // sub-token chunk that can only be rejected and clog the slot.
      if (m.sellAllNext || valueSol <= 0.05 || tokens < pos.tokens * 0.01) tokens = pos.tokens;
      if (tokens >= 1) {
        orders.push(sellOrder(mint, tokens));
        pending.set(mint, { slot: nowSlot, side: "sell" });
        acted.add(mint);
      }
      continue;
    }

    // Staged harvests into strength.
    let harvestFrac = 0;
    if (ret >= P.harvest2Ret && !m.harvest2) { harvestFrac = P.harvest2Frac; m.harvest2 = true; m.harvest1 = true; }
    else if (ret >= P.harvest1Ret && !m.harvest1) { harvestFrac = P.harvest1Frac; m.harvest1 = true; }
    if (harvestFrac > 0) {
      const sellValue = Math.min(valueSol * harvestFrac, Math.max(capSol(c), 0.02));
      const tokens = Math.min(pos.tokens, (sellValue * LAMPORTS) / c.price);
      if (tokens >= 1) {
        orders.push(sellOrder(mint, tokens));
        pending.set(mint, { slot: nowSlot, side: "sell" });
        acted.add(mint);
      }
      continue;
    }

    // Ladder in on strength: this is where size and fill count come from.
    if (
      ret >= P.ladderRet && m.adds < P.ladderMaxAdds &&
      nowSlot - m.lastBuySlot >= P.ladderGapSlots &&
      valueSol < P.maxPositionSol && c.real < P.graduationReal &&
      cashSol > P.cashReserveSol + 0.05
    ) {
      const throttle = cashSol > 9 ? 1 : cashSol > 8 ? 0.6 : 0.35;
      const size = Math.min(capSol(c), P.maxBuySol * throttle, cashSol - P.cashReserveSol);
      if (size >= 0.04) {
        orders.push(buyOrder(mint, size));
        pending.set(mint, { slot: nowSlot, side: "buy" });
        acted.add(mint);
      }
    }
  }

  // ---- new entries ----
  let openCount = positions.size;
  for (const [mint, p] of pending) {
    if (p.side === "buy" && !positions.has(mint)) openCount++;
  }
  if (openCount < maxPositions && orders.length < maxOrders && cashSol > P.cashReserveSol + 0.05) {
    const candidates: { c: Coin; score: number }[] = [];
    for (const c of coins.values()) {
      if (positions.has(c.mint) || pending.has(c.mint) || acted.has(c.mint)) continue;
      if ((cooldownUntil.get(c.mint) ?? 0) > nowSlot) continue;
      if (c.complete || c.price <= 0) continue;
      if (c.real < P.entryRealMin || c.real > P.entryRealMax) continue;
      if (c.trades < P.minTrades) continue;
      if (nowSlot - c.lastTradeSlot > P.freshSlots) continue;
      if (c.seenCreate && c.createPrice > 0 && (c.price / c.createPrice < P.entryGainMin || c.price / c.createPrice > P.entryGainMax)) continue;
      if (c.maxReal > 0 && c.real < c.maxReal * 0.85) continue; // already draining
      const mom = gainOver(c, P.momentumLookback);
      const burst = gainOver(c, P.burstLookback);
      const momentumOk =
        (mom !== null && mom >= P.momentumMin) ||
        (burst !== null && burst >= P.burstMin);
      if (!momentumOk) continue;
      if (c.recentBuySol < c.recentSellSol * 1.5) continue; // sell pressure
      const ex = exited.get(c.mint);
      if (ex) {
        if (ex.stopped) continue; // never re-enter a stopped-out coin
        if (nowSlot - ex.slot < 400) continue;
        if (!(c.real > ex.real * 1.7 && c.price > ex.price * 1.45)) continue;
      }
      const score = c.real * (1 + Math.max(mom ?? 0, burst ?? 0) * 3) *
        (1 + Math.min(2, c.recentBuySol / Math.max(0.1, c.recentSellSol + 0.1)) * 0.25);
      candidates.push({ c, score });
    }
    candidates.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
    for (const { c } of candidates) {
      if (openCount >= maxPositions || orders.length >= maxOrders) break;
      const throttle = cashSol > 9 ? 1 : cashSol > 8 ? 0.6 : 0.35;
      const size = Math.min(capSol(c), P.maxBuySol * throttle, cashSol - P.cashReserveSol);
      if (size < 0.04) continue;
      orders.push(buyOrder(c.mint, size));
      pending.set(c.mint, { slot: nowSlot, side: "buy" });
      openCount++;
    }
  }

  // Prune dead coins occasionally so the map stays small over 6 hours.
  if (coins.size > 4000) {
    for (const [mint, c] of [...coins]) {
      if (!positions.has(mint) && nowSlot - c.lastTradeSlot > 4000 && c.real < 20) {
        coins.delete(mint);
      }
    }
  }
  return orders.slice(0, maxOrders);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line: string) => {
  let msg: any;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  try {
    if (msg.type === "hello") {
      if (msg.capital?.lamports) cashLamports = Number(msg.capital.lamports);
      if (msg.caps?.max_open_positions) maxPositions = msg.caps.max_open_positions;
      if (msg.caps?.max_orders_per_batch) maxOrders = msg.caps.max_orders_per_batch;
    } else if (msg.type === "batch") {
      nowSlot = typeof msg.slot === "number" ? msg.slot : nowSlot;
      for (const ev of msg.events ?? []) onEvent(ev);
      for (const mk of msg.marks ?? []) {
        const c = getCoin(mk.mint, nowSlot);
        const p = priceOf(mk.virtual_quote_reserves, mk.virtual_token_reserves);
        if (p > 0) c.price = p;
        const real = Number(mk.real_quote_reserves ?? 0) / LAMPORTS;
        if (Number.isFinite(real) && real > 0) {
          c.real = real;
          if (real > c.maxReal) c.maxReal = real;
        }
        sample(c, nowSlot);
      }
      for (const f of msg.fills ?? []) onFill(f);
      const positions = new Map<string, { tokens: number; cost: number }>();
      if (msg.account) {
        cashLamports = Number(msg.account.cash_lamports ?? cashLamports);
        for (const p of msg.account.positions ?? []) {
          positions.set(p.mint, {
            tokens: Number(p.token_amount ?? 0),
            cost: Number(p.cost_lamports ?? 0),
          });
        }
      }
      const orders = decide(positions);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    }
    // "done" and anything unknown: no reply, never crash.
  } catch {
    if (msg && msg.type === "batch") {
      try {
        process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders: [] }) + "\n");
      } catch { /* stdout gone */ }
    }
  }
});
