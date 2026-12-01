// Anchor-and-Ferry: a cbBTC scalp-race bot on 1-minute bars.
//
// Three sleeves share one account, each with a separate job:
//
//   Anchor — the money-maker. An EMA(30)/EMA(180) pair read as a gap in bps,
//   with hysteresis: it buys $500 only when the gap crosses above +30 bps and
//   sells only when the gap falls back through -30 bps (or the position is
//   90 bps under water). A second $400 tranche pyramids in once the first is
//   40 bps in profit, so size is large only when the tape has already paid.
//   After any exit the gap must reset through zero before a re-entry, and a
//   losing exit locks the anchor out for 300 bars: in a falling tape full of
//   counter-rallies this keeps the anchor from paying the same toll twice.
//
//   Scout — the anchor's EMA pair needs 180 bars to warm, half a race window.
//   Until it is warm, a $250 scout rides shorter confirmed uptrends (price
//   above a rising EMA(50), 60-bar return at least +30 bps) and exits on its
//   own 40 bps band; once the anchor is warm the scout lot is governed by the
//   anchor's exits like any core lot.
//
//   Ferry — cadence insurance. The race bar demands at least 20 fills in 240
//   bars; the ferry runs $100 scalp cycles (buy a dip below the 8-bar mean, or
//   on a metronome when fills fall behind the pace schedule, only on an
//   up-closing bar; sell when the price returns to the mean, at +16 bps, at
//   -50 bps, or after 12 bars). It trades at full rate for the first 300 bars
//   of a window and fades to a slow maintenance cadence after that, so on a
//   long window it stops paying for fills nobody counts.
//
// A crash brake flattens everything when the 30-bar return falls past
// -250 bps. All state derives from the bars and fills the harness sends:
// no clock, no randomness, no environment — the two grading runs agree.
//
// Orders decided on one bar fill at the next bar's open; every order caps its
// slippage at 200 bps past the close it was decided on.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MIN_NOTIONAL = 100_000_000n; // 100 USDC in quote units (6 decimals)
const SLIPPAGE_CAP_BPS = 200;

// Anchor
const FAST_SPAN = 30;
const SLOW_SPAN = 180;
const BAND_BPS = 30;
const STOP_BPS = 90;
const COOLDOWN = 120;
const COOLDOWN_LONG = 300;
const SIZE1 = 500_000_000n;
const SIZE2 = 400_000_000n;
const ADD_GAIN_BPS = 40;
// Scout
const SCOUT_SPAN = 50;
const SCOUT_NOTIONAL = 250_000_000n;
const SCOUT_RISING = 5;
const SCOUT_RET60_BPS = 30;
const SCOUT_EXIT_BPS = 40;
// Brake
const CRASH30_BPS = 250;
// Ferry
const FERRY_WIN = 8;
const FERRY_DIP_BPS = 8;
const FERRY_TP_BPS = 16;
const FERRY_STOP_BPS = 50;
const FERRY_HOLD = 12;
const FERRY_HOSTILE_BPS = 120;
const METRO_GAP = 14;
const FERRY_UNTIL = 300;

/** One EMA seeded as the mean of its first span of closes, then 2/(span+1) steps. */
class Ema {
  span: number;
  warm: number[] = [];
  value: number | null = null;
  prev: number | null = null;
  constructor(span: number) {
    this.span = span;
  }
  step(x: number): number | null {
    this.prev = this.value;
    if (this.value !== null) {
      this.value += (2 / (this.span + 1)) * (x - this.value);
    } else {
      this.warm.push(x);
      if (this.warm.length === this.span) {
        this.value = this.warm.reduce((a, y) => a + y, 0) / this.span;
      }
    }
    return this.value;
  }
}

type Kind = 'anchor' | 'scout' | 'ferry';
interface Lot {
  id: number;
  kind: Kind;
  qty: bigint;
  entry: number; // fill price, raw price units
  bar: number; // bar index the fill landed on
}
/** A buy we sent last batch, waiting for its fill to become a lot. */
interface PendingBuy {
  kind: Kind;
  notional: bigint;
}

const emaFast = new Ema(FAST_SPAN);
const emaSlow = new Ema(SLOW_SPAN);
const emaScout = new Ema(SCOUT_SPAN);
const closes: number[] = [];
const lots: Lot[] = [];
const pendingBuys = new Map<string, PendingBuy>();
const pendingSells = new Map<string, number>(); // client_id -> lot id
let lotSeq = 0;
let orderSeq = 0;
let barIndex = -1; // CBBTC bars seen so far, current batch included once stepped
let fills = 0;
let lastFillBar = -1_000_000_000;
let lastFerryBuyBar = -1_000_000_000;
let cooldownUntil = -1;
let prevGapBps: number | null = null;
let needReset = false;
let added = false;
let scoutRising = 0;

function nextClientId(tag: string): string {
  orderSeq += 1;
  return `${tag}${orderSeq}`;
}

/** Fold this batch's fills into the lot book before deciding anything. */
function applyFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') {
      pendingBuys.delete(f.client_id);
      pendingSells.delete(f.client_id);
      continue;
    }
    fills += 1;
    lastFillBar = barIndex;
    const buy = pendingBuys.get(f.client_id);
    if (buy !== undefined) {
      pendingBuys.delete(f.client_id);
      lotSeq += 1;
      lots.push({ id: lotSeq, kind: buy.kind, qty: BigInt(f.qty), entry: Number(f.price), bar: barIndex });
      if (buy.kind === 'ferry') lastFerryBuyBar = barIndex;
      continue;
    }
    const lotId = pendingSells.get(f.client_id);
    if (lotId !== undefined) {
      pendingSells.delete(f.client_id);
      const at = lots.findIndex((l) => l.id === lotId);
      if (at >= 0) lots.splice(at, 1);
    }
  }
}

function retBps(back: number): number {
  if (closes.length <= back) return 0;
  const then = closes[closes.length - 1 - back]!;
  return (closes[closes.length - 1]! / then - 1) * 10000;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    barIndex += 1;
    applyFills(batch);
    const close = Number(bar.c);
    closes.push(close);
    const fast = emaFast.step(close);
    const slow = emaSlow.step(close);
    const scout = emaScout.step(close);
    scoutRising = emaScout.prev !== null && scout !== null && scout > emaScout.prev ? scoutRising + 1 : 0;

    const orders: (BuyInput | SellInput)[] = [];
    const sellLot = (lot: Lot): void => {
      const id = nextClientId('x');
      pendingSells.set(id, lot.id);
      orders.push({ side: 'sell', symbol: SYMBOL, qty: lot.qty, max_slippage_bps: SLIPPAGE_CAP_BPS, client_id: id });
    };
    const buyLot = (kind: Kind, notional: bigint): void => {
      const id = nextClientId(kind === 'anchor' ? 'a' : kind === 'scout' ? 's' : 'f');
      pendingBuys.set(id, { kind, notional });
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_CAP_BPS, client_id: id });
    };

    const ret30 = retBps(30);
    const gapBps = fast !== null && slow !== null ? (fast / slow - 1) * 10000 : null;
    let core = lots.filter((l) => l.kind === 'anchor' || l.kind === 'scout');

    // Crash brake: a sharp 30-bar fall flattens everything and locks the core.
    if (lots.length > 0 && ret30 <= -CRASH30_BPS) {
      for (const lot of [...lots]) sellLot(lot);
      cooldownUntil = barIndex + COOLDOWN;
      needReset = true;
      added = false;
      prevGapBps = gapBps;
      return orders;
    }

    // Core exits, then the pyramid add.
    if (core.length > 0) {
      const qtySum = core.reduce((a, l) => a + Number(l.qty), 0);
      const avgEntry = core.reduce((a, l) => a + l.entry * Number(l.qty), 0) / qtySum;
      const gainBps = (close / avgEntry - 1) * 10000;
      let exitCore = false;
      if (gainBps <= -STOP_BPS) exitCore = true;
      else if (gapBps !== null && gapBps <= -BAND_BPS) exitCore = true;
      else if (gapBps === null && scout !== null && close < scout * (1 - SCOUT_EXIT_BPS / 10000)) exitCore = true;
      if (exitCore) {
        for (const lot of core) sellLot(lot);
        cooldownUntil = barIndex + (gainBps < 0 ? COOLDOWN_LONG : COOLDOWN);
        needReset = true;
        added = false;
        core = [];
      } else if (!added && core.some((l) => l.kind === 'anchor') && gainBps >= ADD_GAIN_BPS && state.cash >= SIZE2) {
        buyLot('anchor', SIZE2);
        added = true;
      }
    }

    // Core entries: the anchor on a fresh cross through the band (after a full
    // reset when the last exit demands one), else the scout while it warms.
    if (gapBps !== null && gapBps <= 0) needReset = false;
    if (core.length === 0 && barIndex >= cooldownUntil) {
      if (gapBps !== null) {
        if (gapBps >= BAND_BPS && (prevGapBps === null || prevGapBps < BAND_BPS) && !needReset && state.cash >= SIZE1) {
          buyLot('anchor', SIZE1);
          added = false;
        }
      } else if (scout !== null) {
        const ret60 = retBps(60);
        if (close > scout && scoutRising >= SCOUT_RISING && ret60 >= SCOUT_RET60_BPS && state.cash >= SCOUT_NOTIONAL) {
          buyLot('scout', SCOUT_NOTIONAL);
        }
      }
    }

    // Ferry exits: the dip trade completes at the mean; TP, stop and age bound it.
    const win = closes.slice(-FERRY_WIN);
    const meanWin = win.length >= FERRY_WIN ? win.reduce((a, x) => a + x, 0) / win.length : null;
    for (const lot of lots.filter((l) => l.kind === 'ferry')) {
      const gainBps = (close / lot.entry - 1) * 10000;
      const age = barIndex - lot.bar;
      if ((meanWin !== null && close >= meanWin) || gainBps >= FERRY_TP_BPS || gainBps <= -FERRY_STOP_BPS || age >= FERRY_HOLD) {
        sellLot(lot);
      }
    }

    // Ferry entries: only while behind the pace schedule, only on an up bar.
    const elapsed = barIndex + 1;
    const need = elapsed <= 240 ? Math.floor((20 * elapsed) / 240) + 1 : 20 + Math.floor((elapsed - 240) / 48);
    const behind = fills + orders.length < need;
    const hostile = ret30 <= -FERRY_HOSTILE_BPS;
    const hasFerry = lots.some((l) => l.kind === 'ferry') || [...pendingBuys.values()].some((p) => p.kind === 'ferry');
    if (!hasFerry && !hostile && state.cash >= MIN_NOTIONAL) {
      const upBar = closes.length >= 2 && closes[closes.length - 1]! >= closes[closes.length - 2]!;
      const dip = behind && upBar && meanWin !== null && close <= meanWin * (1 - FERRY_DIP_BPS / 10000);
      const metro = behind && upBar && barIndex - lastFerryBuyBar >= METRO_GAP && barIndex - lastFillBar >= 3;
      if (elapsed <= FERRY_UNTIL) {
        if (dip || metro) buyLot('ferry', MIN_NOTIONAL);
      } else if (metro && barIndex - lastFerryBuyBar >= 48) {
        buyLot('ferry', MIN_NOTIONAL);
      }
    }

    prevGapBps = gapBps;
    return orders;
  },
});
