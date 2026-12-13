// EXIT BEFORE THE CREATOR BLINKS
// Most pump.fun deaths are one wallet: the creator (or one whale) sells
// into the crowd. This bot only buys dips on coins where the creator has
// never sold, no single sell has dwarfed the flow, and a broad crowd of
// distinct buyers is absorbing the retrace. The first creator sell, whale
// sell or flow flip while held is an unconditional exit — no debate.
import { runBot, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const TICKET = 300_000_000n;         // 0.30 SOL, above the round-trip bar
const MIN_TICKET = 25_000_000n;
const TAKE_PROFIT = 1.34;
const STOP_LOSS = 0.86;
const MAX_HOLD_SLOTS = 1100;
const BAN_SLOTS = 2400;              // a coin that blinked stays banned

interface Watch {
  creator: string;
  bornSlot: number;
  firstPrice: number;
  peakPrice: number;
  lastPrice: number;
  trades: number;
  buyers: Set<string>;
  sellers: Set<string>;
  buySol: number;
  sellSol: number;
  flowBuy: number;
  flowSell: number;
  largestSell: number;
  creatorSold: boolean;
  lastTradeSlot: number;
}
interface PositionMeta {
  entryPrice: number;
  entrySlot: number;
  peakPrice: number;
  exiting: boolean;
}

const watch = new Map<string, Watch>();
const positions = new Map<string, PositionMeta>();
const bannedUntil = new Map<string, number>();
const tradedMints = new Set<string>();
let seq = 0;
let startSlot = -1;

function newWatch(creator: string, slot: number): Watch {
  return {
    creator, bornSlot: slot, firstPrice: 0, peakPrice: 0, lastPrice: 0,
    trades: 0, buyers: new Set(), sellers: new Set(), buySol: 0, sellSol: 0,
    flowBuy: 0, flowSell: 0, largestSell: 0, creatorSold: false,
    lastTradeSlot: slot,
  };
}

function ingest(batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const event of batch.events) {
    touched.add(event.mint);
    if (event.event === 'CreateEvent') {
      if (!watch.has(event.mint)) watch.set(event.mint, newWatch(event.creator, event.slot));
      continue;
    }
    if (event.event !== 'TradeEvent') continue;
    let coin = watch.get(event.mint);
    if (!coin) {
      coin = newWatch(event.creator, event.slot);
      watch.set(event.mint, coin);
    }
    const sol = Number(event.quote_amount) / 1e9;
    const price = Number(event.virtual_quote_reserves) /
      Math.max(1, Number(event.virtual_token_reserves));
    if (coin.firstPrice === 0) coin.firstPrice = price;
    coin.lastPrice = price;
    coin.peakPrice = Math.max(coin.peakPrice, price);
    coin.trades++;
    coin.lastTradeSlot = event.slot;
    coin.flowBuy *= 0.92;
    coin.flowSell *= 0.92;
    if (event.is_buy) {
      coin.buySol += sol;
      coin.flowBuy += sol;
      coin.buyers.add(event.user);
    } else {
      coin.sellSol += sol;
      coin.flowSell += sol;
      coin.sellers.add(event.user);
      coin.largestSell = Math.max(coin.largestSell, sol);
      if (event.user === coin.creator) coin.creatorSold = true;
    }
  }
  return touched;
}

// The blink test, shared by entry refusal and held-position exit.
function blinked(coin: Watch): boolean {
  return coin.creatorSold ||
    coin.largestSell >= 2.0 ||
    (coin.sellSol > 0 && coin.largestSell / coin.sellSol > 0.45 && coin.largestSell >= 0.8);
}

function dipScore(coin: Watch, slot: number, realSol: number): number {
  if (blinked(coin)) return -1;
  if (startSlot < 0) startSlot = slot;
  const hungry = tradedMints.size < 24 && slot - startSlot > 20000;
  const crowd = hungry ? 8 : 13;
  if (coin.buyers.size < crowd || coin.trades < (hungry ? 16 : 24)) return -1;
  if (coin.sellers.size > coin.buyers.size * 0.8) return -1;   // crowd, not churn
  if (slot - coin.bornSlot < 150) return -1;                   // survived infancy
  if (slot - coin.lastTradeSlot > 90) return -1;
  if (realSol < 4) return -1;
  const run = coin.lastPrice / Math.max(coin.firstPrice, 1e-18);
  if (run < 1.25 || run > 4) return -1;
  const retrace = coin.lastPrice / Math.max(coin.peakPrice, 1e-18);
  if (retrace < 0.58 || retrace > 0.90) return -1;             // a dip, not a death
  const flow = coin.flowBuy / Math.max(0.001, coin.flowSell);
  if (flow < 1.35) return -1;                                  // absorption turning up
  return flow * (coin.buyers.size / 16) * (1.05 - retrace) *
    Math.min(1.5, realSol / 10);
}

await runBot({
  onBatch(state, batch) {
    const touched = ingest(batch);
    const orders: OrderInput[] = [];

    for (const [mint, holding] of state.positions) {
      const meta = positions.get(mint);
      if (!meta || meta.exiting) continue;
      const curve = state.curves.get(mint);
      const price = curve && curve.virtual_token_reserves > 0n
        ? Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves)
        : meta.entryPrice;
      meta.peakPrice = Math.max(meta.peakPrice, price);
      const ratio = price / meta.entryPrice;
      const coin = watch.get(mint);
      const flowFlip = coin !== undefined &&
        coin.flowSell > coin.flowBuy * 2.2 && ratio < 1.06;
      if (ratio >= TAKE_PROFIT || ratio <= STOP_LOSS ||
          (coin !== undefined && blinked(coin)) || flowFlip ||
          batch.slot - meta.entrySlot >= MAX_HOLD_SLOTS) {
        meta.exiting = true;
        bannedUntil.set(mint, batch.slot + BAN_SLOTS);
        orders.push({
          side: 'sell', mint, token_amount: holding.token_amount,
          max_slippage_bps: 1500, client_id: `g${++seq}`,
        });
      }
    }
    for (const mint of [...positions.keys()]) {
      if (!state.positions.has(mint)) positions.delete(mint);
    }

    let slotsFree = Math.max(0,
      state.hello.caps.max_open_positions - state.committedPositionCount());
    if (slotsFree > 0) {
      const ranked: { mint: string; score: number }[] = [];
      for (const mint of touched) {
        if (positions.has(mint) || state.positions.has(mint)) continue;
        if ((bannedUntil.get(mint) ?? 0) > batch.slot) continue;
        const coin = watch.get(mint);
        const curve = state.curves.get(mint);
        if (!coin || !curve || curve.complete) continue;
        const score = dipScore(coin, batch.slot,
          Number(curve.real_quote_reserves) / 1e9);
        if (score > 0) ranked.push({ mint, score });
      }
      ranked.sort((a, b) => b.score - a.score);
      let free = state.freeCashLamports();
      for (const { mint } of ranked) {
        if (slotsFree <= 0) break;
        const cap = state.maxBuyLamports(mint) * 95n / 100n;
        let size = TICKET;
        if (cap < size) size = cap;
        if (free / 6n < size) size = free / 6n;
        if (size < MIN_TICKET) continue;
        free -= size + state.txFeeLamports();
        slotsFree--;
        const curve = state.curves.get(mint);
        const price = curve && curve.virtual_token_reserves > 0n
          ? Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves)
          : 0;
        positions.set(mint, {
          entryPrice: price, entrySlot: batch.slot, peakPrice: price, exiting: false,
        });
        tradedMints.add(mint);
        orders.push({
          side: 'buy', mint, quote_lamports: size,
          max_slippage_bps: 800, client_id: `d${++seq}`,
        });
      }
    }
    // Bound memory over six hours of launches: forget coins silent for
    // 4,000 slots that we neither hold nor recently banned.
    if (watch.size > 4000) {
      for (const [mint, coin] of watch) {
        if (batch.slot - coin.lastTradeSlot > 4000 &&
            !positions.has(mint) && !state.positions.has(mint)) {
          watch.delete(mint);
        }
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
