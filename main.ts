// Pump.fun 6h Paper Sprint — autonomous paper-trading bot (agent-fun/replay/v2).
//
// The market, in one paragraph: a fresh pump.fun coin either catches a bid in
// its first moments and runs, or it bleeds back toward its creation price and
// dies there. The median coin fades; the right tail is fat. So the whole game
// is (a) entering only while the price still sits at creation, before any run
// has happened, and (b) letting the rare winner run on a trailing exit while
// cutting everything else fast. Fees set the bar: ~1.25% curve fee each way,
// ~0.000105 SOL of transaction fees per order, 2% of transactions failing —
// a round trip on a 0.02 SOL ticket costs roughly 3.5% before the coin moves.
//
// Protocol flow: one hello, then one batch per slot; the orders returned for a
// batch fill two slots later. That latency is why entry discipline matters —
// deciding to buy a coin that has already doubled means the fill lands near
// its top. Creation price is read from the CreateEvent's own reserves: by the
// time a batch is handed over, its trades are already folded into the curve,
// so the curve's price is the post-trade price and any "still near creation"
// test against it would be vacuous.
//
// Rules of the bot:
//   - Enter only coins at most 150 slots old whose price is at most +10% over
//     creation. One buy per coin, never a top-up (topping up chases a rising
//     price and pays the fee stack twice).
//   - Size each buy at the harness cap (1% of the coin's real SOL reserve),
//     at most 0.02 SOL, and skip coins whose cap is under 0.0105 SOL — the
//     guardrail wants round trips of at least 0.01 SOL on at least 20 coins.
//   - At most 5 open positions (the harness cap), which also keeps drawdown
//     far under the 50% guardrail.
//   - Exit: stop loss at -3% of cost; once a coin has peaked at +25% or more,
//     sell when it falls back to 90% of that peak; a coin that never reaches
//     +15% is sold after 50 of its own trades or 7200 slots, whichever first.
//   - Deterministic: every decision reads only the hello, the batch slot, the
//     curves and the account. No clock, no environment, no randomness, so the
//     two grading executions agree byte for byte.

import {
  runBot,
  LAMPORTS_PER_SOL,
  type BotState,
  type Batch,
  type OrderInput,
} from "./vendor/makefun-bot.ts";

// ---- tunables ----
const MAX_TICKET = 20_000_000n; // 0.02 SOL ceiling per coin; the 1%-of-reserve cap usually binds first
const MIN_TICKET = 10_500_000n; // 0.0105 SOL floor: guardrail round trips must clear 0.01 SOL
const FRESH_SLOTS = 150; // enter only this soon after creation (slots, not trades: trades burst)
const MAX_RUN = 1.1; // enter only while price <= creation * 1.10 (+8% starves the 20-coin guardrail in a 6h final; +15% buys tops)
const STOP_MULT = 0.97; // sell everything at -3% on cost (-2% and -4% both tested worse on dev)
const TRAIL_ARM = 1.25; // a winner peaking here arms the trailing exit (1.5 tested worse on dev)
const TRAIL_KEEP = 0.9; // then sell at 90% of the peak multiple
const FLAT_TRADES = 50; // flat-coin time exit: this many of its own trades ...
const FLAT_SLOTS = 7200; // ... or this many slots held ...
const FLAT_MULT = 1.15; // ... without ever reaching +15%
const SLIPPAGE_BPS = 500; // fills must stay within 5% of decision-time reserves

interface Tracked {
  bornSlot: number; // slot of the CreateEvent, -1 while unseen
  bornPrice: number; // virtual quote-per-token at creation, 0 while unknown
  trades: number; // trades seen on this mint
  bought: boolean; // a buy has been sent for this mint
  buyInFlight: boolean;
  sellInFlight: boolean;
  tradesAtBuy: number;
  slotAtBuy: number;
  peakMult: number; // best value/cost multiple since entry
}

const tracked = new Map<string, Tracked>();

// Skip-reason counters, printed to stderr at the end for tuning against the
// dev window. Diagnostics only; they never influence an order.
const why = {
  seen: 0,
  tooOld: 0,
  alreadyRan: 0,
  capTooSmall: 0,
  noCash: 0,
  noPrice: 0,
  buys: 0,
  sells: 0,
};

function spotPrice(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function multiple(state: BotState, mint: string): number {
  const holding = state.positions.get(mint);
  if (holding === undefined || holding.cost_lamports === 0n) return 0;
  const price = spotPrice(state, mint);
  if (price <= 0) return 0;
  return (Number(holding.token_amount) * price) / Number(holding.cost_lamports);
}

function track(mint: string): Tracked {
  let coin = tracked.get(mint);
  if (coin === undefined) {
    coin = {
      bornSlot: -1,
      bornPrice: 0,
      trades: 0,
      bought: false,
      buyInFlight: false,
      sellInFlight: false,
      tradesAtBuy: 0,
      slotAtBuy: 0,
      peakMult: 0,
    };
    tracked.set(mint, coin);
  }
  return coin;
}

function decide(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];

  // Fold the batch into per-coin tracking. The CreateEvent carries the true
  // creation reserves; the curve at this point already includes this batch's
  // trades, so it cannot tell us where the coin started.
  for (const event of batch.events) {
    if (event.event === "CreateEvent") {
      const coin = track(event.mint);
      if (coin.bornSlot < 0) {
        coin.bornSlot = event.slot;
        const quote = Number(BigInt(event.virtual_quote_reserves));
        const tokens = Number(BigInt(event.virtual_token_reserves));
        if (tokens > 0) coin.bornPrice = quote / tokens;
      }
    } else if (event.event === "TradeEvent") {
      const coin = track(event.mint);
      if (coin.bornSlot < 0) coin.bornSlot = event.slot;
      coin.trades += 1;
    }
  }

  // Resolve in-flight orders from this batch's fills. A rejected buy frees the
  // coin for one more attempt while it is still fresh.
  for (const fill of batch.fills) {
    const coin = tracked.get(fill.mint);
    if (coin === undefined) continue;
    if (fill.side === "buy") {
      coin.buyInFlight = false;
      if (fill.status === "rejected") coin.bought = false;
    } else {
      coin.sellInFlight = false;
    }
  }

  // Exits first: manage what we hold before spending on anything new.
  for (const [mint, holding] of state.positions) {
    const coin = tracked.get(mint);
    if (coin === undefined || !coin.bought || coin.sellInFlight) continue;
    const mult = multiple(state, mint);
    if (mult <= 0) continue;
    if (mult > coin.peakMult) coin.peakMult = mult;
    const heldTrades = coin.trades - coin.tradesAtBuy;
    const heldSlots = state.slot - coin.slotAtBuy;
    const stopped = mult <= STOP_MULT;
    const trailed = coin.peakMult >= TRAIL_ARM && mult <= coin.peakMult * TRAIL_KEEP;
    const stale =
      (heldTrades >= FLAT_TRADES || heldSlots >= FLAT_SLOTS) && mult < FLAT_MULT;
    if (stopped || trailed || stale) {
      orders.push({
        side: "sell",
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      coin.sellInFlight = true;
      why.sells += 1;
    }
  }

  // Entries: fresh coins only, one buy each, while a position slot is free.
  const positionCap = state.hello.caps.max_open_positions;
  if (state.committedPositionCount() < positionCap) {
    for (const event of batch.events) {
      if (event.event !== "CreateEvent" && event.event !== "TradeEvent") continue;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (state.committedPositionCount() >= positionCap) break;
      const coin = tracked.get(event.mint);
      if (coin === undefined || coin.bought || coin.buyInFlight) continue;
      if (state.positions.has(event.mint)) continue;
      why.seen += 1;
      if (coin.bornSlot < 0 || state.slot - coin.bornSlot > FRESH_SLOTS) {
        why.tooOld += 1;
        continue;
      }
      const price = spotPrice(state, event.mint);
      if (price <= 0 || coin.bornPrice <= 0) {
        why.noPrice += 1;
        continue;
      }
      if (price > coin.bornPrice * MAX_RUN) {
        why.alreadyRan += 1;
        continue;
      }
      const cap = state.maxBuyLamports(event.mint);
      if (cap < MIN_TICKET) {
        why.capTooSmall += 1;
        continue;
      }
      let size = MAX_TICKET < cap ? MAX_TICKET : cap;
      const free = state.freeCashLamports();
      if (size > free) size = free;
      if (size < MIN_TICKET) {
        why.noCash += 1;
        continue;
      }
      orders.push({
        side: "buy",
        mint: event.mint,
        quote_lamports: size,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      coin.bought = true;
      coin.buyInFlight = true;
      coin.tradesAtBuy = coin.trades;
      coin.slotAtBuy = state.slot;
      coin.peakMult = 0;
      why.buys += 1;
    }
  }

  return orders;
}

await runBot({
  onHello() {
    console.error("hello: pump sprint bot live, 10 SOL paper, max 5 positions");
  },
  onBatch: decide,
  onDone(state: BotState) {
    const cash = Number(state.cash) / Number(LAMPORTS_PER_SOL);
    console.error(`done: cash ${cash.toFixed(4)} SOL, coins tracked ${tracked.size}`);
    console.error(
      `why: seen=${why.seen} tooOld=${why.tooOld} alreadyRan=${why.alreadyRan} ` +
        `capTooSmall=${why.capTooSmall} noCash=${why.noCash} noPrice=${why.noPrice} ` +
        `buys=${why.buys} sells=${why.sells}`,
    );
  },
});
