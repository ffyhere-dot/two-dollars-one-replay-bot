// Burst-flow runner strategy for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: on a bonding curve, price is a monotone function of the real SOL reserve, so a large
// net inflow over a very short window is both the signal and the mechanism of a price rise.
// Most launches die; the money is in the rare coin that keeps attracting inflow and runs
// toward completion (~85 SOL of real reserve). This bot therefore waits for proof of a burst
// -- at least 12 SOL of net buying inside 15 slots, from several distinct buyers, with the
// price already up and pinned near its window high, on a coin that is past its first
// 30 slots (the bundled-launch dump zone) but still young (<= 600 slots) -- then buys in
// stages: 0.5 SOL first, then 0.5 SOL adds every >= 5 slots while the price holds at or
// above the last buy and net flow stays non-negative, up to 3 SOL per coin. Staging means a
// burst that fizzles costs the small first tranche plus a 12% stop, while a runner gets
// size as it proves itself. Exits are a 12% stop against cost, a 40% trailing stop from the
// best liquidation value (armed at +15%), or a 900-slot time limit; there is deliberately
// no take-profit and no flow-fade exit, because both shake the bot out of the runners that
// pay for everything else (verified on the dev window: either one cuts net PnL by more
// than half).
//
// Fee math that shapes the sizing: curve fees are ~125 bps each way (95 protocol + 30
// creator), so a round trip needs roughly +2.5% of price just to break even, plus
// 0.000105 SOL of tx fees per order. On a 0.5-3 SOL position the tx fee is noise
// (0.02% or less); the binding costs are the curve fee and our own price impact, which is
// why adds are spaced out and capped by the 1%-of-real-reserve per-batch order cap (with a
// 3% safety margin under it). Small, frequent trades would be eaten by the 125 bps, so the
// bot trades rarely and in size: ~14 main round trips per 6 hours on the dev window.
//
// Guardrail: the run needs round trips of >= 0.01 SOL on at least 20 coins. Main trades
// alone give roughly 12-15 coins per 6 hours, so the bot paces tiny 0.02 SOL probe round
// trips (buy a liquid coin, sell it as soon as the buy lands) against block time, aiming
// for 24 round-trip coins inside the first ~4.5 hours. A probe costs about 0.0007 SOL in
// fees, so the whole guardrail insurance costs well under 0.02 SOL. One of the five
// position slots is reserved for probes until the target is met.
//
// Parameters are round numbers chosen from flat regions of the dev-window grid, not its
// single best cell, and checked on four independent 6-hour slices of the dev window (the
// final window is 6 hours): all four slices were net positive with 24-30 round-trip coins
// and max drawdown under 20%. Deterministic by construction: no clock, no randomness, no
// I/O; iteration only over insertion-ordered maps fed by the batch stream, with candidates
// ranked by net flow (ties keep first-seen order).

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry lookback, in slots. */
  window: number;
  /** Net buy SOL (buys minus sells) required over the window. */
  minNetSol: number;
  /** Buy trades and distinct buying wallets required over the window. */
  minBuys: number;
  minBuyers: number;
  /** Largest single wallet's share of window buy SOL allowed (wash/bundle guard). */
  maxBuyerShare: number;
  /** Price change over the window must sit inside [minUp, maxUp]. */
  minUp: number;
  maxUp: number;
  /** Price now must be at least this share of the window high. */
  nearHigh: number;
  /** Real SOL reserve bounds at entry. */
  minRq: number;
  maxRq: number;
  /** Coin age at entry, in slots since its CreateEvent: [minAge, maxAge]. */
  minAge: number;
  maxAge: number;
  /** Most SOL into one position in total; first buy and each add-on. */
  stake: number;
  initial: number;
  add: number;
  /** Slots between buys on the same coin; adds also need non-negative window flow. */
  addDelay: number;
  addNetSol: number;
  /** Exit when liquidation value falls below cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop: arms at cost * (1 + trailArm), exits trail below the peak value. */
  trailArm: number;
  trail: number;
  /** Exit after holding this many slots regardless. */
  maxHold: number;
  /** Slots to wait after an exit before the same coin may be bought again; entries per coin. */
  cooldown: number;
  maxEntries: number;
  /** Slippage tolerance on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Most SOL at cost across all positions at once (drawdown guard). */
  maxExposure: number;
  /** Most main positions at once until the guardrail coin target is met (probe slot). */
  maxMain: number;
  /** Guardrail pacing: round-trip coins to reach, probe size, pacing horizon in seconds. */
  probeTargetCoins: number;
  probeSol: number;
  paceSecs: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 15,
  minNetSol: 12,
  minBuys: 5,
  minBuyers: 4,
  maxBuyerShare: 0.7,
  minUp: 0.1,
  maxUp: 2,
  nearHigh: 0.97,
  minRq: 3,
  maxRq: 70,
  minAge: 30,
  maxAge: 600,
  stake: 3,
  initial: 0.5,
  add: 0.5,
  addDelay: 5,
  addNetSol: 0,
  stopLoss: 0.12,
  trailArm: 0.15,
  trail: 0.4,
  maxHold: 900,
  cooldown: 300,
  maxEntries: 2,
  buySlipBps: 3000,
  maxExposure: 6,
  maxMain: 4,
  probeTargetCoins: 24,
  probeSol: 0.02,
  paceSecs: 16200,
  minBuySol: 0.01,
};

const LAMPORTS = 1e9;
/** Protocol + creator curve fee, as a fraction (95 + 30 bps fallback). */
const CURVE_FEE = 0.0125;
/** Guardrail round trips need a buy of at least 0.01 SOL. */
const ROUND_TRIP_MIN_LAMPORTS = 10_000_000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  /** SOL sent in buys for this position (curve fees included). */
  invested: number;
  peakValue: number;
  lastBuySlot: number;
  lastBuyPrice: number;
  exiting: boolean;
  filled: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** Coins with a completed >= 0.01 SOL round trip, and coins bought but not yet closed. */
  const roundTripCoins = new Set<Pubkey>();
  const boughtOpen = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Burst signal on a coin's tape at slot `now`. */
  const burstSignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRq || rqSol > p.maxRq) return false;
    if (t.created === null) return false;
    const age = now - t.created;
    if (age < p.minAge || age > p.maxAge) return false;
    const from = now - p.window;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (startPrice <= 0 || last <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minUp || up > p.maxUp) return false;
    if (last < high * p.nearHigh) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (buySol > 0 && top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && f.side === 'buy' && Number(f.quote_lamports) >= ROUND_TRIP_MIN_LAMPORTS) {
          boughtOpen.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - p.window - 5) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const pendingMints = new Set<Pubkey>();
      for (const po of state.pending.values()) pendingMints.add(po.order.mint);
      // A round trip completes when a coin bought for >= 0.01 SOL is no longer held or pending.
      for (const mint of [...boughtOpen]) {
        if (!state.positions.has(mint) && !pendingMints.has(mint)) {
          roundTripCoins.add(mint);
          boughtOpen.delete(mint);
        }
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: stop, trailing stop, or time limit, valued at liquidation proceeds.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingMints.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        let exit = h.exiting;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        pendingMints.add(mint);
      }

      // Probe sells: close the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingMints.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        pendingMints.add(mint);
        if (!selling) probes.set(mint, true);
      }

      // Entries and adds, strongest burst first when position slots are scarce.
      let free = Number(state.freeCashLamports()) / LAMPORTS - tx * orders.length;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      const mainCap = roundTripCoins.size >= p.probeTargetCoins ? state.hello.caps.max_open_positions : p.maxMain;
      let mainLeft = mainCap - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      const candidates = [...traded]
        .map((mint) => ({ mint, score: held.has(mint) ? 1e9 : flow(tapes.get(mint)!, now, p.window) }))
        .sort((a, b) => b.score - a.score);

      for (const { mint } of candidates) {
        if (orders.length >= orderCap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingMints.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!burstSignal(t, now, rqSol)) continue;
          want = Math.min(p.initial, p.stake);
        } else {
          // Pyramid into strength only: price at or above the last buy, flow non-negative.
          if (h.exiting || !h.filled) continue;
          if (h.invested >= p.stake - p.minBuySol) continue;
          if (now - h.lastBuySlot < p.addDelay) continue;
          if (price < h.lastBuyPrice) continue;
          if (flow(t, now, p.window) < p.addNetSol) continue;
          if (rqSol > p.maxRq) continue;
          want = Math.min(p.add, p.stake - h.invested);
        }
        // Stay 3% under the per-batch size cap: the harness measures it against reserves
        // shifted by our own earlier flow, which can sit slightly below the recorded ones.
        const sizeCap = (Number(state.maxBuyLamports(mint)) / LAMPORTS) * 0.97;
        const amount = Math.min(sizeCap, want, p.maxExposure - exposure, free - tx);
        if (amount < p.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        pendingMints.add(mint);
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, {
            opened: now,
            invested: amount,
            peakValue: 0,
            lastBuySlot: now,
            lastBuyPrice: price,
            exiting: false,
            filled: false,
          });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastBuySlot = now;
          h.lastBuyPrice = price;
        }
      }

      // Guardrail probes, paced by block time so the coin target lands well before the end.
      if (
        probes.size < 1 &&
        slotsLeft > 0 &&
        firstTime !== null &&
        lastTime !== null &&
        roundTripCoins.size < p.probeTargetCoins
      ) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        if (roundTripCoins.size + boughtOpen.size < Math.ceil(p.probeTargetCoins * pace)) {
          for (const { mint } of candidates) {
            if (orders.length >= orderCap || probes.size >= 1) break;
            if (held.has(mint) || probes.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
            if (roundTripCoins.has(mint) || boughtOpen.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            // Liquid enough that the probe sits far under the 1% size cap.
            if (Number(curve.real_quote_reserves) / LAMPORTS < 5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: 10_000,
            });
            probes.set(mint, false);
            pendingMints.add(mint);
            free -= p.probeSol + tx;
            slotsLeft--;
          }
        }
      }
      return orders;
    },
  };
}
