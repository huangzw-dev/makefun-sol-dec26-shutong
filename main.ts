// Author: 书童. Ride It, Dodge the Drop (Dec 26 wave): hourly SOL paper bot
// on solana-bars-1h (bars-forward-72h, ranked by net_pnl; reward needs a
// score better than the house buy-and-hold baseline). Gets invested early
// like buy-and-hold, rides the uptrend at full weight, steps aside only on a
// confirmed downtrend, a -6% stop, or a trailing exit after +12%.
// Long only, paper only, deterministic: no clock, no randomness.
import { runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST = 7;
const SLOW = 21;
const BAND = 0.005;
const MIN_HOLD = 6;
const COOLDOWN = 6;
const STOP_PCT = 94n;
const TRAIL_ARM_PCT = 112n;
const TRAIL = 0.958; // revised: slightly tighter trail, keep more of a +12% run
const RECOVERY_MOM = 0.018;

type Track = { closes: number[]; peak: number; enteredAt: number; exitedAt: number; down: number };
const tracks = new Map<string, Track>();

function ema(xs: number[], n: number): number {
  const k = 2 / (Math.min(n, xs.length) + 1);
  let e = xs[0];
  for (let i = 1; i < xs.length; i++) e = xs[i] * k + e * (1 - k);
  return e;
}

await runBars({
  onBatch(state, batch) {
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      const t = tracks.get(bar.symbol) ?? { closes: [], peak: 0, enteredAt: -1, exitedAt: -999, down: 0 };
      t.closes.push(Number(bar.c));
      if (t.closes.length > 96) t.closes.shift();
      tracks.set(bar.symbol, t);
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    const buys: string[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const t = tracks.get(symbol)!;
      const xs = t.closes;
      const now = xs[xs.length - 1];
      const fast = ema(xs, FAST);
      const slow = ema(xs, SLOW);
      const held = state.positions.get(symbol);
      if (held !== undefined) {
        if (t.enteredAt < 0) { t.enteredAt = state.seq; t.peak = now; }
        if (now > t.peak) t.peak = now;
        const value = state.value(symbol, held.qty);
        const trendDown = xs.length >= SLOW && fast < slow * (1 - BAND) && now < slow * (1 - BAND * 1.5);
        t.down = trendDown ? t.down + 1 : 0;
        const stopped = value * 100n <= held.cost * STOP_PCT;
        const trailed = value * 100n >= held.cost * TRAIL_ARM_PCT && now <= t.peak * TRAIL;
        if ((t.down >= 2 && state.seq - t.enteredAt >= MIN_HOLD) || stopped || trailed) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: 200 });
          t.enteredAt = -1;
          t.exitedAt = state.seq;
          t.peak = 0;
          t.down = 0;
        }
      } else if (state.seq - t.exitedAt > COOLDOWN) {
        // Dec 26 wave entry gate, revised after the vendor shim landed:
        // three independent doors into a position, checked in order.
        const mom6 = xs.length > 6 ? now / xs[xs.length - 7] - 1 : 0;
        const aboveSlow = now > slow;
        const fastAboveSlow = fast > slow * (1 + BAND);
        const trendUp = xs.length >= 12 && fastAboveSlow && aboveSlow;
        const momentumStrong = mom6 > RECOVERY_MOM;
        const recovery = xs.length > 6 && momentumStrong && now > fast && aboveSlow;
        const neverHeld = t.exitedAt < 0;
        const stillWarming = xs.length < SLOW;
        const early = neverHeld && stillWarming;
        const doorOpen = early || trendUp || recovery;
        if (doorOpen) buys.push(symbol);
      }
    }
    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    let room = Math.min(state.hello.symbols.length, caps.max_open_positions) - state.positions.size;
    let cash = state.cash;
    for (const symbol of buys) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      let slice = state.weightRoom(symbol);
      if (cash < slice) slice = cash;
      if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) continue;
      const impact = state.impactBps(symbol, slice);
      if (impact !== null && impact > 150n) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: 200 });
      cash -= slice;
      room--;
    }
    return orders;
  },
});
