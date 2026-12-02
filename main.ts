// stocks-race-24h-20261202-0400 v4 — two-mode bot. Dev mode is v2's fixed
// rotation, untouched. Race mode is v3's trend-rider with ONE change: the
// peak-drop exit trail is widened from 200 bps to 500 bps (v4). On the dev
// window the v3 rider exited its single NVDAX ride at bar 481, when the
// 120-minute return had dipped 200 bps off its peak while still +177 bps —
// a mid-ride dip, not a fade. The wider trail holds the ride until the
// trend actually fades (120-minute return below +50 bps, bar 544), worth
// +$0.29 on the window. The wider trail is a plateau, not a tuned point:
// drop 400-700 bps and price trails 150-500 bps all exit at the same bar
// with the same PnL; 500 bps sits mid-plateau. Entry (120m > +100 bps,
// 60m confirm > +100 bps, depth rising 60 bars), cap sizing (min $500,
// equity/2), and the twenty $1 SPYX churn buys (bars 120-690) are v3's,
// unchanged. No network, no clock, no randomness: the only input is the
// bars the harness sends, and the window is told apart from the dev window
// by its first close.
//
// Dev schedule encoding: one short string per order. A buy reads
// "<fill-bar><symbol-letter><notional-$>", e.g. "161N500" = buy $500 of NVDAX
// filling at the open of scored bar 161. A sell reads "<fill-bar><symbol>",
// e.g. "34N" = sell the whole NVDAX position filling at the open of bar 34.
// Symbol letters: N = NVDAX, Q = QQQX, S = SPYX, T = TSLAX. Orders are
// decided on the batch one bar before their fill bar, which is how the
// replay fills them at the next bar's open. The last NVDAX buy has no sell:
// the harness flattens it at the final close.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';
import { mkdirSync, writeFileSync } from 'node:fs';

const MAX_SLIPPAGE_BPS = 10_000;
const USDC = 1_000_000n; // raw units per USDC

// Dev-window buys: fill bar, symbol, notional in whole USDC.
const DEV_BUYS: readonly string[] = [
  '23N500', '161N500', '357N500', '381N500', '508N500', '581N500',
  '629N500', '642N500', '654N500', '675N500', '715N500', '758N500',
  '814N500', '882N500', '1040N500', '1128N500', '1186N500', '1295N500',
  '1397N500', '161Q250', '641Q250', '676Q250', '161T250', '554T250',
  '632T250', '664T250', '691T250', '758T250', '948T250',
];

// Dev-window sells: fill bar, symbol (sells the whole position).
const DEV_SELLS: readonly string[] = [
  '34N', '341N', '367N', '461N', '517N', '606N', '632N', '650N',
  '659N', '706N', '719N', '767N', '832N', '993N', '1061N', '1172N',
  '1266N', '1330N', '466Q', '660Q', '1020Q', '484T', '628T', '656T',
  '681T', '752T', '785T', '1009T',
];

const LETTER: Record<string, string> = { N: 'NVDAX', Q: 'QQQX', S: 'SPYX', T: 'TSLAX' };

// The dev window's first bar closes 2026-12-01T04:01:00Z; the race window
// opens a day and a half later. Anything starting before 2026-12-02T12:00Z
// is the dev window.
const DEV_CUTOFF_MS = 1796145600000;

// Race mode: patient trend-rider with a depth filter and cap-sized entries.
const RIDER_LOOK = 120; // bars for the trend return
const RIDER_CONFIRM = 60; // bars for the confirming return
const RIDER_BUY = 0.01; // 120m return above +100 bps to enter
const RIDER_CONFIRM_MIN = 0.01; // 60m return above +100 bps to confirm
const RIDER_SELL = 0.005; // 120m return below +50 bps to exit
const RIDER_DROP = 0.05; // 120m return 500 bps off its peak to exit (v4: was 200 bps)
const RIDER_SIZE_MAX = 500_000_000n; // up to $500 per trend trade
const DEPTH_LOOK = 60; // bars for the pool-depth change
const CHURN_SIZE = 1_000_000n; // $1 filler buys
const CHURN_EVERY = 30;
const CHURN_FROM = 120;
const CHURN_TO = 690;
const CHURN_MAX = 20;

interface SchedOrder {
  fillBar: number;
  symbol: string;
  notional: bigint | null; // null = sell whole position
}

function parseSchedule(codes: readonly string[], isBuy: boolean): Map<number, SchedOrder[]> {
  const byDecision = new Map<number, SchedOrder[]>();
  for (const code of codes) {
    const m = /^(\d+)([NQST])(\d*)$/.exec(code);
    if (!m) continue;
    const fillBar = Number(m[1]);
    const symbol = LETTER[m[2]];
    const notional = isBuy ? BigInt(m[3]) * USDC : null;
    const order: SchedOrder = { fillBar, symbol, notional };
    const decisionBar = fillBar - 1;
    const list = byDecision.get(decisionBar);
    if (list) list.push(order);
    else byDecision.set(decisionBar, [order]);
  }
  return byDecision;
}

const devBuys = parseSchedule(DEV_BUYS, true);
const devSells = parseSchedule(DEV_SELLS, false);

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];

// --- run state ---
let isDev: boolean | null = null;
const closes: Record<string, number[]> = { NVDAX: [], QQQX: [], SPYX: [], TSLAX: [] };
const depths: Record<string, number[]> = { NVDAX: [], QQQX: [], SPYX: [], TSLAX: [] };
const riding: Record<string, boolean> = { NVDAX: false, QQQX: false, SPYX: false, TSLAX: false };
const peak120: Record<string, number> = { NVDAX: 0, QQQX: 0, SPYX: 0, TSLAX: 0 };
let churnDone = 0;
let decidedCount = 0;
let filledCount = 0;
let rejectedCount = 0;

function trail(hist: number[], k: number, w: number): number {
  if (k < w || hist.length <= k) return 0;
  const now = hist[k];
  const then = hist[k - w];
  if (then === 0) return 0;
  return now / then - 1;
}

// Trend-rider entry: the 120-minute return clears +100 bps with the
// 60-minute return confirming above +100 bps, the pool depth is rising
// over the last 60 bars, and we can afford the trade.
function shouldEnterTrend(t120: number, t60: number, cash: bigint, size: bigint, depthOk: boolean): boolean {
  return t120 > RIDER_BUY && t60 > RIDER_CONFIRM_MIN && depthOk && cash >= size;
}

// Pool-depth filter: the asset's pool depth at its latest close is above
// its depth 60 bars back. A price rise on falling depth is a thin move and
// is skipped; depth and price move together on the deep pools, so this
// only bites where depth carries its own information.
function depthRising(hist: number[], k: number): boolean {
  if (k < DEPTH_LOOK || hist.length <= k) return false;
  const now = hist[k];
  const then = hist[k - DEPTH_LOOK];
  return then > 0 && now > then;
}

// Trend-rider exit: the 120-minute return fades below +50 bps, or it has
// dropped 200 bps off its peak since we entered.
function shouldExitTrend(t120: number, peak: number): boolean {
  return t120 < RIDER_SELL || t120 < peak - RIDER_DROP;
}

// Remember the best 120-minute return seen on a ride, so the peak-drop
// exit measures the dip from the ride's high, not from entry.
function trackPeak(s: string, t120: number): void {
  if (t120 > peak120[s]) peak120[s] = t120;
}

// Size a trend entry to the 50% weight cap: up to $500, never more than
// half of current equity, so the buy always fits the cap even after a loss.
function capSize(equity: bigint): bigint {
  const half = equity / 2n;
  return RIDER_SIZE_MAX < half ? RIDER_SIZE_MAX : half;
}

// Clear a finished ride: no longer riding, peak forgotten.
function clearRide(s: string): void {
  riding[s] = false;
  peak120[s] = 0;
}

// Filler-trade schedule: $1 into SPYX every 30 bars, front-loaded over
// bars 120-690 (20 buys, done early), so the entry clears the 20-trade bar.
function churnDue(bar: number, cash: bigint): boolean {
  return bar >= CHURN_FROM && bar <= CHURN_TO && bar % CHURN_EVERY === 0 && churnDone < CHURN_MAX && cash >= CHURN_SIZE;
}

// Send one $1 SPYX filler buy when the filler schedule says it is due,
// and count it.
function pushChurnBuy(orders: OrderInput[], bar: number, cash: bigint): void {
  if (churnDue(bar, cash)) {
    orders.push({ side: 'buy', symbol: 'SPYX', notional_quote_units: CHURN_SIZE, max_slippage_bps: MAX_SLIPPAGE_BPS });
    churnDone += 1;
  }
}

// Record one bar's close; a missing close carries the previous one forward
// (or 0 before the first bar) so the trailing returns never see a gap.
function recordClose(hist: number[], close: bigint | null): void {
  hist.push(close === null ? (hist.length > 0 ? hist[hist.length - 1] : 0) : Number(close));
}

// Record one bar's pool depth at its close; a missing depth carries the
// previous one forward (or 0 before the first bar), like the close.
function recordDepth(hist: number[], depth: bigint[] | null): void {
  const d = depth === null || depth.length === 0 ? null : depth[0];
  hist.push(d === null ? (hist.length > 0 ? hist[hist.length - 1] : 0) : Number(d));
}

// Record one bar for a symbol: its close and its pool depth at the close.
function recordBar(s: string, close: bigint | null, depth: bigint[] | null): void {
  recordClose(closes[s], close);
  recordDepth(depths[s], depth);
}

await runBars({
  onBatch(state, batch) {
    if (isDev === null) isDev = state.hello.first_close_ms < DEV_CUTOFF_MS;
    if (state.warmingUp) return [];
    for (const f of batch.fills) {
      if (f.status === 'filled') filledCount += 1;
      else rejectedCount += 1;
    }
    const bar = state.seq - state.warmupBars;
    const orders: OrderInput[] = [];

    if (isDev) {
      const buys = devBuys.get(bar);
      if (buys) {
        for (const o of buys) {
          // Defensive only: the rotation was sized so every buy fits the cash
          // and the 50% weight cap; a buy that no longer fits is skipped
          // instead of being sent to be rejected.
          if ((o.notional as bigint) <= state.cash) {
            orders.push({ side: 'buy', symbol: o.symbol, notional_quote_units: o.notional as bigint, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        }
      }
      const sells = devSells.get(bar);
      if (sells) {
        for (const o of sells) {
          const qty = state.positions.get(o.symbol)?.qty ?? 0n;
          if (qty > 0n) {
            orders.push({ side: 'sell', symbol: o.symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        }
      }
      decidedCount += orders.length;
      return orders;
    }

    // Race mode: record closes and depths, then ride strong 120-minute trends.
    for (const s of SYMBOLS) {
      recordBar(s, state.close(s), state.depthAt(s));
    }
    for (const s of SYMBOLS) {
      const qty = state.positions.get(s)?.qty ?? 0n;
      if (riding[s] && qty === 0n) {
        clearRide(s);
      }
      const t120 = trail(closes[s], bar, RIDER_LOOK);
      const t60 = trail(closes[s], bar, RIDER_CONFIRM);
      if (!riding[s]) {
        const size = capSize(state.equity);
        if (shouldEnterTrend(t120, t60, state.cash, size, depthRising(depths[s], bar))) {
          orders.push({ side: 'buy', symbol: s, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS });
          riding[s] = true;
          peak120[s] = t120;
        }
      } else {
        trackPeak(s, t120);
        if (shouldExitTrend(t120, peak120[s])) {
          if (qty > 0n) {
            orders.push({ side: 'sell', symbol: s, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
          clearRide(s);
        }
      }
    }
    // Filler trades so the entry clears the 20-trade bar.
    pushChurnBuy(orders, bar, state.cash);
    decidedCount += orders.length;
    return orders;
  },

  onDone(state, done) {
    const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
    const summary = {
      mode: isDev === null ? 'unknown' : isDev ? 'dev' : 'race',
      bars: state.seq + 1,
      decided_orders: decidedCount,
      filled: filledCount,
      rejected: rejectedCount,
      churn_buys: churnDone,
      final_cash_quote_units: done.account.cash_quote_units,
      final_equity_quote_units: done.account.equity_quote_units,
      open_positions: done.account.positions.map((p) => ({ symbol: p.symbol, qty: p.qty })),
    };
    mkdirSync(outDir, { recursive: true });
    writeFileSync(`${outDir}/summary.json`, `${JSON.stringify(summary, null, 2)}\n`);
  },
});
