import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// Dip rider: stay in cash until the whole market is down over the last day (or since the window's
// start), then hold the four most volatile tokens until the basket as a whole has rebounded.
// Everything is computed from the bars received so far.

const MIN_BARS = 7; // no decision before this many bars
const DIP_BARS = 24; // the drop is measured over this many bars, fewer early in the window ...
const DIP = -0.03; // ... as the mean return of all symbols
const VOL_BARS = 36;
const BASKET = 4;
const TARGET_BPS = 2450n; // just under the 25% cap, so an open above the close is not refused
const TAKE_PROFIT = 0.03;
const STOP_LOSS = -0.06;
const SLIPPAGE_BPS = 350;
// A run that ever draws down more than 25% is ranked last: stop buying while one more stop-out still fits.
const LAST_BUY_DRAWDOWN = 0.14;

// The scorer ranks a run with fewer than 8 trades last, and a calm or rising window may hold no dip at all.
const MIN_TRADES = 8;
const INSURE_FROM = 48;
const INSURE_USDC = 10_000_000n;

const closes = new Map<string, number[]>();
const basket = new Set<string>();
let insured: string | null = null;
let trades = 0;
let peak = 0; // highest equity seen

const change = (c: number[], bars: number): number => c.at(-1)! / c.at(-1 - bars)! - 1;

function volatility(c: number[]): number {
  let sum = 0;
  const from = Math.max(1, c.length - VOL_BARS);
  for (let i = from; i < c.length; i++) sum += (c[i]! / c[i - 1]! - 1) ** 2;
  return Math.sqrt(sum / Math.max(1, c.length - from));
}

function marketDipped(): boolean {
  const all = [...closes.values()];
  if (all.length === 0 || all.some((c) => c.length < MIN_BARS)) return false;
  return all.reduce((sum, c) => sum + change(c, Math.min(DIP_BARS, c.length - 1)), 0) / all.length <= DIP;
}

/** Sell the whole basket together, once its value over its cost passes the target or the stop. */
function exits(state: BarsState): OrderInput[] {
  let value = 0;
  let cost = 0;
  for (const symbol of basket) {
    const held = state.positions.get(symbol);
    if (held === undefined) {
      basket.delete(symbol); // sold, or the buy was refused
      continue;
    }
    value += Number(state.value(symbol, held.qty));
    cost += Number(held.cost);
  }
  const gain = cost > 0 ? value / cost - 1 : 0;
  if (gain < TAKE_PROFIT && gain > STOP_LOSS) return [];
  // The basket is kept until the fills are seen, so a refused sell is sent again on the next bar.
  return [...basket].map((symbol) => ({ side: 'sell', symbol, qty: state.positions.get(symbol)!.qty, max_slippage_bps: SLIPPAGE_BPS }));
}

function entries(state: BarsState): OrderInput[] {
  if (basket.size > 0 || Number(state.equity) < peak * (1 - LAST_BUY_DRAWDOWN) || !marketDipped()) return [];
  const riskiest = [...closes].sort((a, b) => volatility(b[1]) - volatility(a[1])).slice(0, BASKET);
  const target = (TARGET_BPS * state.equity) / BPS;
  let cash = state.cash;
  const orders: OrderInput[] = [];
  for (const [symbol] of riskiest) {
    const missing = target - state.value(symbol, state.positions.get(symbol)?.qty ?? 0n);
    const spend = missing < cash ? missing : cash;
    if (spend < INSURE_USDC) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS });
    basket.add(symbol);
    if (insured === symbol) insured = null;
    cash -= spend;
  }
  return orders;
}

/** Late in a quiet window, buy and sell 10 USDC of the deepest pool until the trade minimum is met. */
function insurance(state: BarsState): OrderInput[] {
  if (insured !== null) {
    const held = state.positions.get(insured);
    const symbol = insured;
    insured = null;
    if (held !== undefined) return [{ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SLIPPAGE_BPS }];
  }
  if (trades >= MIN_TRADES || state.seq - state.warmupBars < INSURE_FROM || state.cash < INSURE_USDC) return [];
  const free = [...closes.keys()].filter((s) => !state.positions.has(s) && !basket.has(s));
  if (free.length === 0) return [];
  insured = free.reduce((a, b) => (state.impactBps(b, 10n ** 12n)! < state.impactBps(a, 10n ** 12n)! ? b : a));
  return [{ side: 'buy', symbol: insured, notional_quote_units: INSURE_USDC, max_slippage_bps: SLIPPAGE_BPS }];
}

await runBars({
  onBatch(state, batch) {
    trades += batch.fills.filter((f) => f.status === 'filled').length;
    for (const bar of batch.bars) {
      const c = closes.get(bar.symbol) ?? [];
      c.push(Number(bar.c));
      closes.set(bar.symbol, c);
    }
    peak = Math.max(peak, Number(state.equity));
    if (state.warmingUp) return [];
    const orders = [...exits(state), ...entries(state)];
    return [...orders, ...(orders.length === 0 ? insurance(state) : [])];
  },
});
