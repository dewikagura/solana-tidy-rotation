// Tidy Rotation v1 — vol-adjusted multi-horizon momentum, breadth-scaled exposure.
// Deterministic: no clock, no randomness; decisions only from bar history.
import { runBars } from './vendor/makefun-bars.ts';

const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const REBALANCE_EVERY = 6;
const TOP_N = 3;
const MAX_WEIGHT = 0.24;
const MIN_ORDER_USDC = 50;

const history = new Map<string, number[]>();
let peakEquity = 0;
let lastRebalance = -100;

function ret(prices: number[], hours: number): number {
  if (prices.length <= hours) return 0;
  const past = prices[prices.length - 1 - hours];
  return past > 0 ? prices[prices.length - 1] / past - 1 : 0;
}

function hourlyVol(prices: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, prices.length - 24); i < prices.length; i++) {
    if (prices[i - 1] > 0) rets.push(Math.log(prices[i] / prices[i - 1]));
  }
  if (rets.length < 4) return 0.02;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

function score(prices: number[]): number {
  const momentum = 0.5 * ret(prices, 6) + 0.3 * ret(prices, 12) + 0.2 * ret(prices, 24);
  return momentum / (hourlyVol(prices) * Math.sqrt(12));
}

await runBars({
  onBatch(state: any, batch: any) {
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const price = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      if (!(price > 0)) continue;
      const series = history.get(bar.symbol) ?? [];
      series.push(price);
      if (series.length > 96) series.shift();
      history.set(bar.symbol, series);
    }
    if (state.warmingUp) return [];
    const equity = Number(state.equity) / 1e6;
    if (equity > peakEquity) peakEquity = equity;
    const ready = SYMBOLS.every((s) => (history.get(s)?.length ?? 0) >= 25);
    if (!ready) return [];
    if (state.seq - lastRebalance < REBALANCE_EVERY) return [];
    lastRebalance = state.seq;

    const scored = SYMBOLS.map((symbol) => {
      const prices = history.get(symbol)!;
      return { symbol, score: score(prices), ret12: ret(prices, 12) };
    }).sort((a, b) => b.score - a.score);

    const breadth = scored.filter((s) => s.ret12 > 0).length / SYMBOLS.length;
    const median12 = [...scored].sort((a, b) => a.ret12 - b.ret12)[3].ret12;
    let exposure = median12 < -0.02 ? 0.3 : 0.25 + 0.75 * breadth;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    if (drawdown > 0.08) exposure *= 0.5;
    if (drawdown > 0.15) exposure = 0.1;

    const held = new Set([...state.positions.keys()]);
    const picks: typeof scored = [];
    for (const candidate of scored) {
      if (picks.length >= TOP_N) break;
      if (candidate.score <= 0 && picks.length > 0) break;
      picks.push(candidate);
    }
    // Hysteresis: keep an incumbent whose score is within 15% of the weakest pick.
    if (picks.length === TOP_N) {
      const weakest = picks[TOP_N - 1];
      const incumbent = scored.find(
        (s) => held.has(s.symbol) && !picks.includes(s) && s.score > 0 && s.score >= weakest.score * 0.85,
      );
      if (incumbent && !held.has(weakest.symbol)) picks[TOP_N - 1] = incumbent;
    }

    const totalScore = picks.reduce((a, p) => a + Math.max(p.score, 0.01), 0);
    const targets = new Map<string, number>();
    for (const pick of picks) {
      const weight = Math.min(MAX_WEIGHT, (exposure * Math.max(pick.score, 0.01)) / totalScore);
      targets.set(pick.symbol, weight * equity);
    }

    const orders: any[] = [];
    // Sells first: exits and trims.
    for (const [symbol, position] of state.positions) {
      const meta = state.symbols.get(symbol);
      const prices = history.get(symbol);
      if (!meta || !prices?.length) continue;
      const value = Number(state.value(symbol, position.qty)) / 1e6;
      const target = targets.get(symbol) ?? 0;
      if (value - target > Math.max(MIN_ORDER_USDC, equity * 0.03)) {
        const sellFraction = Math.min(1, (value - target) / value);
        const qty = (position.qty * BigInt(Math.round(sellFraction * 10000))) / 10000n;
        if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: 300 });
      }
    }
    // Buys with cash on hand (sell proceeds do not fund same-reply buys).
    let cash = Number(state.cash) / 1e6;
    for (const pick of picks) {
      const position = state.positions.get(pick.symbol);
      const value = position ? Number(state.value(pick.symbol, position.qty)) / 1e6 : 0;
      const need = (targets.get(pick.symbol) ?? 0) - value;
      const spend = Math.min(need, cash * 0.98);
      if (spend >= MIN_ORDER_USDC) {
        orders.push({
          side: 'buy',
          symbol: pick.symbol,
          notional_quote_units: BigInt(Math.floor(spend * 1e6)),
          max_slippage_bps: 300,
        });
        cash -= spend;
      }
    }
    return orders.slice(0, 16);
  },
});
