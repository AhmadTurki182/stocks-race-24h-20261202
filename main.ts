// Stocks Race 24h entry.
//
// Two modes (PARAMS.mode), both different from every baseline:
//   'trend'  - Session Trend Rotation: hold only during the US active
//              session (09:00-21:00 UTC), rank the four symbols by trailing
//              LOOKBACK-bar return every REBALANCE bars, hold the TOPN with
//              a positive return at equal/tiered weight (<=50% equity each),
//              rotate out the bar a symbol drops out, flatten on a session
//              drawdown of STOP_BPS.
//   'dip'    - Dip-Buy Swing: buy a symbol in up to 3 legs (each 16.66% of
//              equity, 50% weight cap) when its close sits 40 / 70 / 100 bps
//              below its trailing 60-bar mean (a dip on a quiet,
//              mean-reverting day); sell all legs when the close reverts to
//              the mean, or at +120 bps from the average entry, or at -80
//              bps. Exits checked every bar; entries only during the active
//              session (09:00-21:00 UTC), flat overnight.
//
// Why: the four xStocks barely move minute to minute (1m vol 1.4-9.4 bps,
// round trip ~42 bps), so the baselines' frequent trading loses $32-$65.
// The day's drift is small (+0.2% to +1.3% per symbol) and concentrates in
// the active session; the 60-bar swings are ~+/-0.8% (NVDAX), so a swing
// trade needs a move bigger than the 42 bps round trip to clear a profit.
//
// No randomness, no wall clock, no environment: the hour comes from the
// bar's own timestamp; all decisions are pure functions of the bars seen
// so far plus the account the harness reports. Deterministic: two runs
// produce byte-identical action logs.
//
// Wire: agent-fun/bars-replay/v1 over NDJSON stdin/stdout. One hello, then
// one batch per minute, one reply per batch echoing its seq, then done.
// Orders fill at the NEXT bar's open; a buy may only spend cash held when
// deciding (a sell in the same reply never funds a buy).

import { createInterface } from 'node:readline';

// ---- parameters (the sweep edits these) ----
const PARAMS = {
  mode: 'dip' as 'trend' | 'dip',
  lookback: 120, // trend: bars for the ranking return
  rebalance: 60, // trend: bars between rebalances
  topN: 2, // trend: symbols held (each <= 50% of equity)
  weightMode: 'equal' as 'equal' | 'tiered', // trend: 'tiered' 50/30/20 (topN 3), 40/30/20/10 (topN 4)
  smaLen: 60, // dip: bars for the trailing mean
  leg1Bps: 40, // dip: first buy when close is this far below the trailing mean (bps)
  leg2Bps: 70, // dip: second buy (scale-in) when close is this far below the mean (bps)
  leg3Bps: 100, // dip: third buy when close is this far below the mean (bps; 0 = off)
  targetBps: 120, // dip: sell at this gain from average entry (bps)
  dipStopBps: 80, // dip: sell at this loss from average entry (bps)
  legSizeBps: 1666, // dip: size per leg (bps of equity; legs * size <= 50% weight cap)
  trendLen: 0, // dip: bars for the downtrend filter (0 = off)
  trendMinBps: 0, // dip: skip a dip buy when the trailing trendLen return is below this (bps)
  timeFilter: true, // only hold 09:00-21:00 UTC
  activeStartHour: 9,
  activeEndHour: 21,
  stopBps: 200, // flatten if equity drops this far below the session peak (0 = off)
  trimPct: 0, // trend: sell a holding back to target when it exceeds target by this % (0 = off)
  slipBps: 100,
};

const BPS = 10000n;
const MIN_NOTIONAL = 1000000n; // $1 in quote units (quote_scale 6)
const HIST_MAX = 241; // keep enough closes for any lookback / smaLen

type Bar = { symbol: string; t: number; o: string; h: string; l: string; c: string };
type Position = { symbol: string; qty: string; cost_quote_units: string };
type Account = { cash_quote_units: string; positions: Position[]; equity_quote_units: string };
type Order = { side: 'buy' | 'sell'; symbol: string; notional_quote_units?: string; qty?: string; max_slippage_bps: number; client_id: string };

const closes = new Map<string, number[]>(); // dollars, trailing closes
const latestClose = new Map<string, bigint>();
let symbols: string[] = [];
let cash = 0n;
let equity = 0n;
let positions = new Map<string, { qty: bigint; cost: bigint }>();
let stopped = false;
let sessionPeak = 0n;
let seq = -1;
const legs = new Map<string, number>(); // dip: legs bought per symbol (0-2)

function value(qty: bigint, price: bigint): bigint {
  // qty (qty_scale 8) * price (price_scale 7) -> quote units (quote_scale 6): / 10^9
  return (qty * price) / 1000000000n;
}

function hourOf(tMs: number): number {
  return Math.floor(tMs / 3600000) % 24;
}

function sma(sym: string, len: number): number | null {
  const h = closes.get(sym) ?? [];
  if (h.length < len) return null;
  let s = 0;
  for (let i = h.length - len; i < h.length; i++) s += h[i];
  return s / len;
}

function trailingReturn(sym: string, len: number): number | null {
  const h = closes.get(sym) ?? [];
  if (h.length < len + 1) return null;
  const now = h[h.length - 1];
  const then = h[h.length - 1 - len];
  return (now - then) / then;
}

function sellAll(orders: Order[], n: { v: number }): void {
  for (const [sym, p] of positions) {
    orders.push({ side: 'sell', symbol: sym, qty: p.qty.toString(), max_slippage_bps: PARAMS.slipBps, client_id: `s${seq}x${n.v++}` });
  }
}

function targetWeights(ranked: string[]): Map<string, number> {
  const out = new Map<string, number>();
  const n = ranked.length;
  if (n === 0) return out;
  if (PARAMS.weightMode === 'equal' || n === 1) {
    for (const s of ranked) out.set(s, Math.floor(10000 / n));
    return out;
  }
  const tiers: Record<number, number[]> = { 2: [5000, 5000], 3: [5000, 3000, 2000], 4: [4000, 3000, 2000, 1000] };
  const w = tiers[n] ?? Array.from({ length: n }, () => Math.floor(10000 / n));
  ranked.forEach((s, i) => out.set(s, w[i]));
  return out;
}

function decideTrend(tMs: number): Order[] {
  const orders: Order[] = [];
  const n = { v: 0 };
  const hour = hourOf(tMs);
  const active = !PARAMS.timeFilter || (hour >= PARAMS.activeStartHour && hour < PARAMS.activeEndHour);
  if (!active) {
    stopped = false;
    sessionPeak = equity;
    sellAll(orders, n);
    return orders;
  }
  if (equity > sessionPeak) sessionPeak = equity;
  if (PARAMS.stopBps > 0 && sessionPeak > 0n && equity * 10000n < sessionPeak * BigInt(10000 - PARAMS.stopBps)) {
    stopped = true;
    sellAll(orders, n);
    return orders;
  }
  if (stopped) return orders;

  const ranked = symbols
    .map((sym) => ({ sym, r: trailingReturn(sym, PARAMS.lookback) }))
    .filter((x): x is { sym: string; r: number } => x.r !== null && x.r > 0)
    .sort((a, b) => b.r - a.r)
    .map((x) => x.sym)
    .slice(0, PARAMS.topN);
  const weights = targetWeights(ranked);
  const targetSet = new Set(ranked);

  for (const [sym, p] of positions) {
    if (!targetSet.has(sym)) {
      orders.push({ side: 'sell', symbol: sym, qty: p.qty.toString(), max_slippage_bps: PARAMS.slipBps, client_id: `s${seq}x${n.v++}` });
    }
  }

  // Buys only on rebalance bars, sized from cash held now (sells in this
  // reply never fund buys). A symbol already at target gets nothing.
  if (seq % PARAMS.rebalance === 0) {
    let cashLeft = cash;
    for (const sym of ranked) {
      const w = weights.get(sym) ?? 0;
      if (w <= 0) continue;
      const targetVal = (equity * BigInt(w)) / BPS;
      const held = positions.get(sym);
      const curVal = held ? value(held.qty, latestClose.get(sym)!) : 0n;
      if (PARAMS.trimPct > 0 && held && curVal > (targetVal * BigInt(100 + PARAMS.trimPct)) / 100n) {
        const excess = curVal - targetVal;
        const excessQty = (held.qty * excess) / curVal;
        if (excessQty > 0n && value(excessQty, latestClose.get(sym)!) >= MIN_NOTIONAL) {
          orders.push({ side: 'sell', symbol: sym, qty: excessQty.toString(), max_slippage_bps: PARAMS.slipBps, client_id: `s${seq}x${n.v++}` });
        }
        continue;
      }
      const need = targetVal - curVal;
      if (need < MIN_NOTIONAL) continue;
      const spend = need <= cashLeft ? need : cashLeft;
      if (spend < MIN_NOTIONAL) continue;
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: spend.toString(), max_slippage_bps: PARAMS.slipBps, client_id: `s${seq}b${n.v++}` });
      cashLeft -= spend;
    }
  }
  return orders;
}

function decideDip(tMs: number): Order[] {
  const orders: Order[] = [];
  const n = { v: 0 };
  const hour = hourOf(tMs);
  const active = !PARAMS.timeFilter || (hour >= PARAMS.activeStartHour && hour < PARAMS.activeEndHour);
  if (!active) {
    stopped = false;
    sessionPeak = equity;
    sellAll(orders, n);
    return orders;
  }
  if (equity > sessionPeak) sessionPeak = equity;
  if (PARAMS.stopBps > 0 && sessionPeak > 0n && equity * 10000n < sessionPeak * BigInt(10000 - PARAMS.stopBps)) {
    stopped = true;
    sellAll(orders, n);
    return orders;
  }
  if (stopped) return orders;

  // Exits first: revert to mean, or target, or stop from average entry.
  for (const [sym, p] of positions) {
    const close = latestClose.get(sym)!;
    const mean = sma(sym, PARAMS.smaLen);
    // average entry price (raw units): cost * 10^9 / qty
    const entry = (p.cost * 1000000000n) / p.qty;
    const gainBps = Number(((close - entry) * 10000n) / entry);
    const reverted = mean !== null && Number(close) / 1e7 >= mean;
    if (reverted || gainBps >= PARAMS.targetBps || gainBps <= -PARAMS.dipStopBps) {
      orders.push({ side: 'sell', symbol: sym, qty: p.qty.toString(), max_slippage_bps: PARAMS.slipBps, client_id: `s${seq}x${n.v++}` });
    }
  }

  // Entries: leg 1 at LEG1_BPS below the trailing mean, leg 2 (scale-in) at
  // LEG2_BPS. Legs are tracked in-memory and reconciled against the account
  // each batch (a symbol with no position has 0 legs).
  for (const [sym] of legs) if (!positions.has(sym)) legs.delete(sym);
  const maxLegs = PARAMS.leg3Bps > 0 ? 3 : 2;
  let cashLeft = cash;
  for (const sym of symbols) {
    if (positions.has(sym) && (legs.get(sym) ?? 0) >= maxLegs) continue;
    const mean = sma(sym, PARAMS.smaLen);
    if (mean === null) continue;
    const close = Number(latestClose.get(sym)!) / 1e7;
    const zBps = ((close - mean) / mean) * 10000;
    const leg = positions.has(sym) ? (legs.get(sym) ?? 1) : 0;
    const threshold = leg === 0 ? -PARAMS.leg1Bps : leg === 1 ? -PARAMS.leg2Bps : -PARAMS.leg3Bps;
    if (zBps > threshold) continue;
    // downtrend filter: do not catch a falling knife (leg 1 only; leg 2 is
    // already a deeper dip on a position we hold).
    if (leg === 0 && PARAMS.trendLen > 0) {
      const tr = trailingReturn(sym, PARAMS.trendLen);
      if (tr !== null && tr * 10000 < PARAMS.trendMinBps) continue;
    }
    const size = (equity * BigInt(PARAMS.legSizeBps)) / BPS;
    const spend = size <= cashLeft ? size : cashLeft;
    if (spend < MIN_NOTIONAL) continue;
    // keep the buy inside the 50% weight cap
    const heldVal = positions.has(sym) ? value(positions.get(sym)!.qty, latestClose.get(sym)!) : 0n;
    if ((heldVal + spend) * 10000n > 5000n * equity) continue;
    orders.push({ side: 'buy', symbol: sym, notional_quote_units: spend.toString(), max_slippage_bps: PARAMS.slipBps, client_id: `s${seq}b${n.v++}` });
    legs.set(sym, leg + 1);
    cashLeft -= spend;
  }
  return orders;
}

function decide(tMs: number): Order[] {
  return PARAMS.mode === 'dip' ? decideDip(tMs) : decideTrend(tMs);
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line) as { type: string; [k: string]: unknown };
    if (msg.type === 'hello') {
      const h = msg as unknown as { symbols: { symbol: string }[]; capital: { quote_units: string } };
      symbols = h.symbols.map((s) => s.symbol);
      cash = BigInt(h.capital.quote_units);
      equity = cash;
      sessionPeak = cash;
      for (const s of symbols) closes.set(s, []);
      continue;
    }
    if (msg.type === 'batch') {
      const b = msg as unknown as { seq: number; t: number; bars: Bar[]; account: Account };
      seq = b.seq;
      for (const bar of b.bars) {
        const hist = closes.get(bar.symbol)!;
        hist.push(Number(bar.c) / 1e7);
        if (hist.length > HIST_MAX) hist.shift();
        latestClose.set(bar.symbol, BigInt(bar.c));
      }
      const acc = b.account;
      cash = BigInt(acc.cash_quote_units);
      equity = BigInt(acc.equity_quote_units);
      positions = new Map(acc.positions.map((p) => [p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) }]));
      const orders = decide(b.t);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: b.seq, orders }) + '\n');
      continue;
    }
    if (msg.type === 'done') break;
  }
}

main().catch((e: unknown) => {
  process.stderr.write(String(e) + '\n');
  process.exit(1);
});
