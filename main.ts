// Hourly SOL/USDC Paper Trading Challenge (Dec 25) — make.fun bars-replay/v1 bot.
//
// Strategy, in five steps:
//   Step 1 (listen): speak the NDJSON line protocol by hand — read hello/batch/done
//     lines from stdin, answer every batch with exactly one reply line echoing its seq.
//   Step 2 (remember): keep the full close-price history of every symbol, plus the
//     account snapshot (cash, positions, equity) the harness reports each bar.
//   Step 3 (measure): for each symbol compute a 14-bar RSI and its trailing-day
//     return, so "oversold after a real drop" is a number, not a hunch.
//   Step 4 (decide): mean-reversion entries — buy symbols whose RSI is deeply
//     oversold (< 28) after a > 3% daily drop, 22% of equity each, at most four at
//     once, weakest RSI first; exit when RSI recovers past 55, price bounces 4%
//     off its trailing low, or a position is down 6% from cost (hard stop).
//   Step 5 (guard): respect the contest guardrails — cap every target under the
//     25% max weight, size buys only from cash on hand (sell proceeds never fund a
//     same-reply buy), and if fills are scarce late in the window, loosen the entry
//     rule so the bot still clears the 8-trade minimum instead of ranking last.
//
// The bot is deterministic: no clock, no randomness, no environment reads, no
// network, no dependencies. Orders decided on a bar fill at the next bar's open.

import { createInterface } from 'node:readline';

// ---- Step 1: wire types (only the fields this bot actually reads) ----
interface HelloSymbol { symbol: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello';
  symbols: HelloSymbol[];
  capital: { quote_units: string };
  caps: { max_orders_per_bar: number; max_weight_bps: number };
  warmup_bars?: number;
}
interface Bar { symbol: string; c: string }
interface Position { symbol: string; qty: string; cost_quote_units: string }
interface Batch {
  type: 'batch';
  seq: number;
  bars: Bar[];
  fills: { status: string }[];
  account: { cash_quote_units: string; equity_quote_units: string; positions: Position[] };
}

// ---- Step 2: state ----
const priceScale = new Map<string, number>();
const qtyScale = new Map<string, number>();
const lastRawClose = new Map<string, bigint>();
const closes = new Map<string, number[]>();
let maxOrders = 16;
let maxWeight = 0.25;
let warmupBars = 0;
let filledTrades = 0;
let orderCounter = 0;

// ---- Step 3: indicators ----
function rsi14(values: number[]): number {
  const n = 14;
  if (values.length <= n) return 50;
  let gain = 0;
  let loss = 0;
  for (let i = values.length - n; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  if (loss === 0) return 100;
  const rs = gain / loss;
  return 100 - 100 / (1 + rs);
}

function trailingReturn(values: number[], lookback: number): number {
  const back = Math.min(lookback, values.length - 1);
  if (back <= 0) return 0;
  return values[values.length - 1] / values[values.length - 1 - back] - 1;
}

function bounceFromLow(values: number[], lookback: number): number {
  const window = values.slice(-Math.min(lookback, values.length));
  const low = Math.min(...window);
  return low > 0 ? values[values.length - 1] / low - 1 : 0;
}

// ---- Step 4 + 5: decide targets, then turn them into orders ----
const ENTRY_WEIGHT = 0.22; // under the 25% cap, room for price drift
const MAX_POSITIONS = 4;
const RSI_ENTRY = 28;
const DROP_ENTRY = -0.03;
const RSI_EXIT = 55;
const BOUNCE_EXIT = 0.04;
const STOP_LOSS = -0.06;

function decide(batch: Batch): object[] {
  const equity = Number(batch.account.equity_quote_units);
  const cash = Number(batch.account.cash_quote_units);
  if (!(equity > 0)) return [];

  const heldQty = new Map<string, bigint>();
  const heldValue = new Map<string, number>();
  const heldCost = new Map<string, number>();
  for (const p of batch.account.positions) {
    const qty = BigInt(p.qty);
    if (qty <= 0n) continue;
    heldQty.set(p.symbol, qty);
    heldCost.set(p.symbol, Number(p.cost_quote_units));
    // Mark to market exactly: qty/10^qty_scale units times rawClose/10^price_scale
    // USDC each, expressed in quote units (10^6 per USDC).
    const raw = lastRawClose.get(p.symbol) ?? 0n;
    const denom = 10n ** BigInt((qtyScale.get(p.symbol) ?? 0) + (priceScale.get(p.symbol) ?? 0));
    heldValue.set(p.symbol, Number((qty * raw * 1_000_000n) / denom));
  }

  const stats = new Map<string, { rsi: number; dayRet: number; bounce: number }>();
  for (const [sym, hist] of closes) {
    if (hist.length < 15) continue;
    stats.set(sym, {
      rsi: rsi14(hist),
      dayRet: trailingReturn(hist, 24),
      bounce: bounceFromLow(hist, 25),
    });
  }

  // Targets: start from what we hold, apply exits, then add fresh entries.
  const target = new Map<string, number>();
  for (const sym of heldQty.keys()) target.set(sym, (heldValue.get(sym) ?? 0) / equity);
  for (const sym of [...target.keys()]) {
    const st = stats.get(sym);
    const cost = heldCost.get(sym) ?? 0;
    const value = heldValue.get(sym) ?? 0;
    const pnlFrac = cost > 0 ? value / cost - 1 : 0;
    if ((st && (st.rsi > RSI_EXIT || st.bounce > BOUNCE_EXIT)) || pnlFrac < STOP_LOSS) {
      target.set(sym, 0);
    }
  }

  // Guardrail insurance: late in the window with too few fills, loosen entries
  // so the 8-trade minimum is met even in a quiet, trendless final window.
  const scoredSeq = batch.seq - warmupBars;
  const desperate = scoredSeq >= 56 && filledTrades < 8;
  const loosened = scoredSeq >= 40 && filledTrades < 8;
  const rsiGate = desperate ? 60 : loosened ? 42 : RSI_ENTRY;
  const dropGate = desperate ? 1 : loosened ? 0 : DROP_ENTRY;
  const entryWeight = desperate || loosened ? 0.15 : ENTRY_WEIGHT;

  const heldCount = [...target.values()].filter((w) => w > 0.01).length;
  const candidates = [...stats.entries()]
    .filter(([sym, st]) => (target.get(sym) ?? 0) <= 0.01 && st.rsi < rsiGate && st.dayRet < dropGate)
    .sort((a, b) => a[1].rsi - b[1].rsi);
  let slots = MAX_POSITIONS - heldCount;
  for (const [sym] of candidates) {
    if (slots <= 0) break;
    target.set(sym, Math.min(entryWeight, maxWeight - 0.02));
    slots--;
  }

  // Translate targets to orders. Sells first; buys sized from cash only.
  const orders: object[] = [];
  let cashLeft = cash;
  const symbols = [...new Set([...target.keys(), ...heldQty.keys()])].sort();
  for (const sym of symbols) {
    const want = (target.get(sym) ?? 0) * equity;
    const have = heldValue.get(sym) ?? 0;
    if (have - want > 0.03 * equity && heldQty.has(sym)) {
      const frac = Math.min(1, (have - want) / have);
      const qty = (heldQty.get(sym)! * BigInt(Math.round(frac * 10000))) / 10000n;
      if (qty > 0n) {
        orders.push({ side: 'sell', client_id: `o${orderCounter++}`, symbol: sym, qty: qty.toString(), max_slippage_bps: 150 });
      }
    }
  }
  for (const sym of symbols) {
    const want = (target.get(sym) ?? 0) * equity;
    const have = heldValue.get(sym) ?? 0;
    const need = want - have;
    if (need > 0.03 * equity && cashLeft > 1_000_000) {
      const notional = Math.floor(Math.min(need, cashLeft));
      if (notional >= 1_000_000) {
        orders.push({ side: 'buy', client_id: `o${orderCounter++}`, symbol: sym, notional_quote_units: String(notional), max_slippage_bps: 150 });
        cashLeft -= notional;
      }
    }
  }
  return orders.slice(0, maxOrders);
}

// ---- Step 1 (cont.): the read/reply loop ----
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: Hello | Batch | { type: string };
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.type === 'hello') {
    const hello = msg as Hello;
    for (const s of hello.symbols) {
      priceScale.set(s.symbol, s.price_scale);
      qtyScale.set(s.symbol, s.qty_scale);
      if (!closes.has(s.symbol)) closes.set(s.symbol, []);
    }
    maxOrders = hello.caps?.max_orders_per_bar ?? maxOrders;
    maxWeight = (hello.caps?.max_weight_bps ?? 2500) / 10000;
    warmupBars = hello.warmup_bars ?? 0;
    return;
  }
  if (msg.type === 'batch') {
    const batch = msg as Batch;
    for (const bar of batch.bars) {
      const scale = priceScale.get(bar.symbol) ?? 0;
      if (!closes.has(bar.symbol)) closes.set(bar.symbol, []);
      closes.get(bar.symbol)!.push(Number(bar.c) / 10 ** scale);
      lastRawClose.set(bar.symbol, BigInt(bar.c));
    }
    for (const fill of batch.fills ?? []) {
      if (fill.status === 'filled') filledTrades++;
    }
    const warming = batch.seq < warmupBars;
    const orders = warming ? [] : decide(batch);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
  }
  // 'done' needs no reply; stdin closing ends the process.
});
