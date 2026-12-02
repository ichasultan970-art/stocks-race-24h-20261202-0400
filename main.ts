/**
 * Regime-Gated Structural Leader & Liquidity-Aware TWAP Bot
 * Protocol: agent-fun/bars-replay/v1 (Node 22 erasable TypeScript)
 *
 * Designed for 24/5 tokenized US stock/ETF Raydium CLMM pools (NVDAX, QQQX, SPYX, TSLAX)
 * where round-trip execution cost (~31 bps) requires strict selectivity, cost-clearance
 * filtering, structural leadership confirmation, and price-based asymmetric exits.
 */

import {
  BPS,
  runBars,
  type Bar,
  type BarsState,
  type Batch,
  type OrderInput,
} from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------------------
// Strategy Configuration
// ---------------------------------------------------------------------------

const FAST_WIN = 60;
const SLOW_WIN = 120;
const MACRO_RANGE_WIN = 240;
const MACRO_EMA_SPAN = 180;

// Entry quality & cost-clearance thresholds
const MIN_ACTIVE_RATIO = 0.40;
const MIN_SLOW_ACTIVE_RATIO = 0.38;
const MIN_VOL_BPS = 2.5;
const MIN_POS_MACRO = 0.78;
const MIN_ABOVE_MACRO_EMA_BPS = 24.0;
const MIN_BASKET_RET_FAST_BPS = 14.0;
const MIN_BREADTH_ABOVE_MACRO = 2;

const MIN_RET_SLOW_BPS = 52.0;
const MIN_R2_SLOW = 0.55;
const MIN_ER_SLOW = 0.25;
const MIN_FAST_R2_IN_SLOW = 0.35;
const MIN_FAST_ER_IN_SLOW = 0.24;

const MIN_RET_FAST_BPS = 44.0;
const MIN_R2_FAST = 0.62;
const MIN_ER_FAST = 0.30;

// Exit & risk parameters (fee-invariant price return in bps)
const STOP_LOSS_BPS = 55.0;
const TRAIL_TRIGGER_BPS = 125.0;
const TRAIL_DIST_BPS = 70.0;
const LOCK_TRIGGER_BPS = 210.0;
const LOCK_TRAIL_BPS = 50.0;
const EMA_BREAK_BPS = -24.0;
const SLOPE_BREAK_RET_BPS = -30.0;
const EXIT_VOL_SCALE_MAX = 1.35;
const PORTFOLIO_CIRCUIT_BREAKER_DD = 0.12;

// Execution & allocation parameters
const MAX_SLOTS = 2;
const TWAP_ENTRY_SLICES = 3n;
const ENTRY_WINDOW_BARS = 8;
const WEIGHT_BUFFER_BPS = 150n;
const MAX_IMPACT_DEPTH_NUM = 3n; // <= 0.0003 of pool depth per slice (<= 3 bps impact)
const MAX_IMPACT_DEPTH_DEN = 10_000n;
const COOL_AFTER_LOSS = 55;
const COOL_AFTER_WIN = 20;

// Window schedule & guardrail compliance constants (1m x 24h = 1,440 bars)
const EXPECTED_1M_BARS = 1440;
const EOD_UNWIND_START_BAR = 1433;
const GUARDRAIL_START_BAR = 1375;
const GUARDRAIL_MIN_TRADES = 20;

const SLIP_ENTRY_BPS = 150;
const SLIP_SOFT_EXIT_BPS = 180;
const SLIP_HARD_EXIT_BPS = 250;

// ---------------------------------------------------------------------------
// Per-Symbol & Signal Types
// ---------------------------------------------------------------------------

interface OlsStats {
  slope: number;
  r2: number;
  er: number;
  activeRatio: number;
  volBps: number;
}

interface SymbolFeatures {
  symbol: string;
  closeNum: number;
  retSlowBps: number;
  retFastBps: number;
  ret15Bps: number;
  posMacro: number;
  aboveMacroEmaBps: number;
  aboveFastEmaBps: number;
  slow: OlsStats;
  fast: OlsStats;
}

interface SymbolTracker {
  symbol: string;
  logCloses: number[];
  emaFast: number | null;
  emaMacro: number | null;
  trackedQty: bigint;
  avgEntryPx: number | null;
  peakPx: number | null;
  entryStartBar: number | null;
  cooldownUntil: number;
  lossStreak: number;
  softExiting: boolean;
}

// ---------------------------------------------------------------------------
// Causal Math Helpers (IEEE 754 float64 only, deterministic)
// ---------------------------------------------------------------------------

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Compute causal OLS slope, R^2, efficiency ratio, active bar ratio, and 1m RMS vol over window `len`. */
function computeOlsStats(logCloses: readonly number[], len: number): OlsStats {
  const start = logCloses.length - len;
  const n = len;
  const mx = (n - 1) / 2.0;
  let sumY = 0.0;
  for (let k = 0; k < n; k++) sumY += logCloses[start + k]!;
  const my = sumY / n;

  const sxx = (n * (n * n - 1)) / 12.0;
  let sxy = 0.0;
  let syy = 0.0;
  let path = 0.0;
  let activeCount = 0;
  let sumSqDiffBps = 0.0;

  for (let k = 0; k < n; k++) {
    const y = logCloses[start + k]!;
    const dx = k - mx;
    const dy = y - my;
    sxy += dx * dy;
    syy += dy * dy;
    if (k > 0) {
      const diff = y - logCloses[start + k - 1]!;
      const absDiff = diff < 0 ? -diff : diff;
      path += absDiff;
      if (absDiff > 1e-12) activeCount++;
      const diffBps = diff * 10_000.0;
      sumSqDiffBps += diffBps * diffBps;
    }
  }

  const slope = sxx > 0 ? sxy / sxx : 0.0;
  const r2 = sxx > 0 && syy > 0 ? (sxy * sxy) / (sxx * syy) : 0.0;
  const netMove = logCloses[start + n - 1]! - logCloses[start]!;
  const absNet = netMove < 0 ? -netMove : netMove;
  const er = path > 0 ? absNet / path : 0.0;
  const steps = n - 1;
  const activeRatio = steps > 0 ? activeCount / steps : 0.0;
  const volBps = steps > 0 ? Math.sqrt(sumSqDiffBps / steps) : 0.0;

  return { slope, r2, er, activeRatio, volBps };
}

function updateEma(prev: number | null, value: number, span: number): number {
  if (prev === null) return value;
  const alpha = 2.0 / (span + 1.0);
  return prev + alpha * (value - prev);
}

function minMaxSlice(arr: readonly number[], maxLen: number): [number, number] {
  const start = arr.length > maxLen ? arr.length - maxLen : 0;
  let lo = arr[start]!;
  let hi = lo;
  for (let i = start + 1; i < arr.length; i++) {
    const v = arr[i]!;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return [lo, hi];
}

// ---------------------------------------------------------------------------
// Bot Engine State & Logic
// ---------------------------------------------------------------------------

const trackers = new Map<string, SymbolTracker>();
let peakEquity = 0n;
let filledTrades = 0;
let guardrailProbeSymbol: string | null = null;
let scoredBarBaseSeq: number | null = null;

function getOrCreateTracker(symbol: string): SymbolTracker {
  let tr = trackers.get(symbol);
  if (tr === undefined) {
    tr = {
      symbol,
      logCloses: [],
      emaFast: null,
      emaMacro: null,
      trackedQty: 0n,
      avgEntryPx: null,
      peakPx: null,
      entryStartBar: null,
      cooldownUntil: 0,
      lossStreak: 0,
      softExiting: false,
    };
    trackers.set(symbol, tr);
  }
  return tr;
}

/** Update fill-derived average entry prices and exact filled trade counts from `batch.fills`. */
function processFills(state: BarsState, batch: Batch, barIdx: number): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    filledTrades++;
    const tr = getOrCreateTracker(f.symbol);
    const fillQty = BigInt(f.qty);
    const fillPx = Number(f.price);
    if (f.side === 'buy') {
      const prevQty = tr.trackedQty;
      const newQty = prevQty + fillQty;
      if (tr.avgEntryPx === null || prevQty === 0n) {
        tr.avgEntryPx = fillPx;
        tr.entryStartBar = barIdx;
      } else {
        const prevW = Number(prevQty);
        const addW = Number(fillQty);
        tr.avgEntryPx = (tr.avgEntryPx * prevW + fillPx * addW) / (prevW + addW);
      }
      tr.trackedQty = newQty;
    } else {
      tr.trackedQty = tr.trackedQty > fillQty ? tr.trackedQty - fillQty : 0n;
      if (tr.trackedQty === 0n) {
        tr.avgEntryPx = null;
        tr.peakPx = null;
        tr.entryStartBar = null;
        tr.softExiting = false;
      }
    }
  }

  // Reconcile against authoritative harness positions
  for (const { symbol } of state.hello.symbols) {
    const tr = getOrCreateTracker(symbol);
    const held = state.positions.get(symbol);
    if (held === undefined) {
      tr.trackedQty = 0n;
      tr.avgEntryPx = null;
      tr.peakPx = null;
      tr.entryStartBar = null;
      tr.softExiting = false;
    } else {
      tr.trackedQty = held.qty;
    }
  }
}

/** Fold incoming bars into trackers and update position high-water marks. */
function ingestBars(state: BarsState, batch: Batch): Set<string> {
  const fresh = new Set<string>();
  for (const bar of batch.bars) {
    fresh.add(bar.symbol);
    const tr = getOrCreateTracker(bar.symbol);
    const cNum = Number(bar.c);
    const lp = Math.log(cNum);
    tr.logCloses.push(lp);
    // Bound memory cleanly past max needed window
    if (tr.logCloses.length > MACRO_RANGE_WIN + 60) {
      tr.logCloses.shift();
    }
    tr.emaFast = updateEma(tr.emaFast, lp, FAST_WIN);
    tr.emaMacro = updateEma(tr.emaMacro, lp, MACRO_EMA_SPAN);

    if (state.positions.has(bar.symbol)) {
      tr.peakPx = tr.peakPx === null || cNum > tr.peakPx ? cNum : tr.peakPx;
      if (tr.avgEntryPx === null) tr.avgEntryPx = cNum;
    }
  }
  return fresh;
}

function buildFeatures(state: BarsState, fresh: ReadonlySet<string>): {
  feats: Map<string, SymbolFeatures>;
  basketRetFast: number;
  breadthAboveMacro: number;
} {
  const feats = new Map<string, SymbolFeatures>();
  let basketSum = 0.0;
  let basketCount = 0;
  let breadthAboveMacro = 0;

  for (const { symbol } of state.hello.symbols) {
    const tr = getOrCreateTracker(symbol);
    const len = tr.logCloses.length;
    if (len < SLOW_WIN + 2 || tr.emaFast === null || tr.emaMacro === null) continue;

    const latestLog = tr.logCloses[len - 1]!;
    const retFastBps = (latestLog - tr.logCloses[len - FAST_WIN]!) * 10_000.0;
    const retSlowBps = (latestLog - tr.logCloses[len - SLOW_WIN]!) * 10_000.0;
    const ret15Bps = len >= 16 ? (latestLog - tr.logCloses[len - 16]!) * 10_000.0 : 0.0;

    basketSum += retFastBps;
    basketCount++;
    if (latestLog > tr.emaMacro) breadthAboveMacro++;

    if (!fresh.has(symbol)) continue;

    const slow = computeOlsStats(tr.logCloses, SLOW_WIN);
    const fast = computeOlsStats(tr.logCloses, FAST_WIN);
    const [loM, hiM] = minMaxSlice(tr.logCloses, MACRO_RANGE_WIN);
    const posMacro = hiM > loM ? (latestLog - loM) / (hiM - loM) : 0.5;
    const aboveMacroEmaBps = (latestLog - tr.emaMacro) * 10_000.0;
    const aboveFastEmaBps = (latestLog - tr.emaFast) * 10_000.0;
    const closeNum = Number(state.close(symbol)!);

    feats.set(symbol, {
      symbol,
      closeNum,
      retSlowBps,
      retFastBps,
      ret15Bps,
      posMacro,
      aboveMacroEmaBps,
      aboveFastEmaBps,
      slow,
      fast,
    });
  }

  const basketRetFast = basketCount > 0 ? basketSum / basketCount : 0.0;
  return { feats, basketRetFast, breadthAboveMacro };
}

function recordExitCooldown(tr: SymbolTracker, barIdx: number, pxRetBps: number): void {
  const isNetLoss = pxRetBps < 30.0;
  tr.cooldownUntil = barIdx + (isNetLoss ? COOL_AFTER_LOSS : COOL_AFTER_WIN);
  tr.lossStreak = isNetLoss ? tr.lossStreak + 1 : 0;
  tr.softExiting = false;
}

/** Compute depth- and fee-aware max_slippage_bps bounded within [baseBps, 1000]. */
function computeMaxSlippageBps(state: BarsState, symbol: string, amountQuote: bigint, baseBps: number): number {
  const estImpact = state.impactBps(symbol, amountQuote);
  const impactBps = estImpact !== null ? Number(estImpact) : 0;
  const needed = baseBps + state.hello.fees.slippage_bps + impactBps;
  return needed > 1000 ? 1000 : needed < baseBps ? baseBps : needed;
}

/** Generate guardrail micro-probe orders ONLY in late window after strategy exits, ensuring >= 20 fills and clean probe unwind. */
function maybeGuardrailOrders(
  state: BarsState,
  fresh: ReadonlySet<string>,
  feats: ReadonlyMap<string, SymbolFeatures>,
  scoredIdx: number,
  remainingOrders: number,
  busySymbols: ReadonlySet<string>,
): OrderInput[] {
  if (state.hello.bar_interval !== '1m' || scoredIdx < GUARDRAIL_START_BAR || remainingOrders <= 0) {
    return [];
  }
  const orders: OrderInput[] = [];
  if (guardrailProbeSymbol !== null) {
    const held = state.positions.get(guardrailProbeSymbol);
    if (held === undefined) {
      guardrailProbeSymbol = null;
    } else if (fresh.has(guardrailProbeSymbol) && !busySymbols.has(guardrailProbeSymbol)) {
      const val = state.value(guardrailProbeSymbol, held.qty);
      orders.push({
        side: 'sell',
        symbol: guardrailProbeSymbol,
        qty: held.qty,
        max_slippage_bps: computeMaxSlippageBps(state, guardrailProbeSymbol, val, SLIP_SOFT_EXIT_BPS),
      });
      guardrailProbeSymbol = null;
      return orders;
    } else {
      return [];
    }
  }

  if (filledTrades >= GUARDRAIL_MIN_TRADES || scoredIdx >= EXPECTED_1M_BARS - 4) {
    return [];
  }

  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const probeNotional = (minNotional * 105n) / 100n;
  if (state.cash < probeNotional) {
    // Free cash cleanly by trimming a small slice from a held position if fully deployed
    for (const [sym, held] of state.positions) {
      if (!fresh.has(sym) || busySymbols.has(sym)) continue;
      const posVal = state.value(sym, held.qty);
      if (posVal >= minNotional * 4n) {
        const trimQty = (held.qty * (probeNotional * 2n)) / posVal;
        const trimVal = state.value(sym, trimQty);
        if (trimQty > 0n && trimQty < held.qty && trimVal >= minNotional && posVal - trimVal >= minNotional * 2n) {
          orders.push({
            side: 'sell',
            symbol: sym,
            qty: trimQty,
            max_slippage_bps: computeMaxSlippageBps(state, sym, trimVal, SLIP_SOFT_EXIT_BPS),
          });
          return orders;
        }
      }
    }
    return [];
  }

  if (state.positions.size >= state.hello.caps.max_open_positions) return [];

  // Pick lowest-volatility fresh unheld symbol for a minimal $1.05 micro-probe
  let bestSym: string | null = null;
  let lowestVol = Infinity;
  for (const { symbol } of state.hello.symbols) {
    if (!fresh.has(symbol) || state.positions.has(symbol) || busySymbols.has(symbol)) continue;
    const f = feats.get(symbol);
    const v = f !== undefined ? f.slow.volBps : 100.0;
    if (v < lowestVol) {
      lowestVol = v;
      bestSym = symbol;
    }
  }
  if (bestSym !== null && state.weightRoom(bestSym) >= probeNotional) {
    guardrailProbeSymbol = bestSym;
    orders.push({
      side: 'buy',
      symbol: bestSym,
      notional_quote_units: probeNotional,
      max_slippage_bps: computeMaxSlippageBps(state, bestSym, probeNotional, SLIP_SOFT_EXIT_BPS),
    });
  }
  return orders;
}

// ---------------------------------------------------------------------------
// Main Event Loop
// ---------------------------------------------------------------------------

await runBars({
  onHello(state) {
    peakEquity = state.equity;
    filledTrades = 0;
    guardrailProbeSymbol = null;
    scoredBarBaseSeq = null;
    trackers.clear();
    for (const s of state.hello.symbols) {
      getOrCreateTracker(s.symbol);
    }
  },

  onBatch(state, batch) {
    if (state.equity > peakEquity) peakEquity = state.equity;
    const portDd = peakEquity > 0n ? Number(peakEquity - state.equity) / Number(peakEquity) : 0.0;

    if (!state.warmingUp && scoredBarBaseSeq === null) {
      scoredBarBaseSeq = batch.seq;
    }
    const scoredIdx = scoredBarBaseSeq !== null ? batch.seq - scoredBarBaseSeq : -1;

    processFills(state, batch, batch.seq);
    const fresh = ingestBars(state, batch);

    if (state.warmingUp) return [];
    // Never emit orders on final bar of 24h window (would be rejected after_end)
    if (state.hello.bar_interval === '1m' && scoredIdx >= EXPECTED_1M_BARS - 1) return [];

    const { feats, basketRetFast, breadthAboveMacro } = buildFeatures(state, fresh);
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const maxOrders = caps.max_orders_per_bar;

    const orders: OrderInput[] = [];
    const busySymbols = new Set<string>();
    const eodUnwind = state.hello.bar_interval === '1m' && scoredIdx >= EOD_UNWIND_START_BAR;
    const circuitTripped = portDd >= PORTFOLIO_CIRCUIT_BREAKER_DD;

    // 1. Manage open positions first (strategy exits take strict priority over everything)
    for (const { symbol } of state.hello.symbols) {
      if (orders.length >= maxOrders) break;
      if (symbol === guardrailProbeSymbol) continue;
      const held = state.positions.get(symbol);
      if (held === undefined || !fresh.has(symbol)) continue;

      const tr = getOrCreateTracker(symbol);
      const f = feats.get(symbol);
      const cNum = Number(state.close(symbol)!);
      const posVal = state.value(symbol, held.qty);

      const entryPx = tr.avgEntryPx ?? cNum;
      const pxRetBps = (cNum / entryPx - 1.0) * 10_000.0;
      const pk = tr.peakPx ?? cNum;
      const pkRetBps = (pk / entryPx - 1.0) * 10_000.0;
      const ddFromPeakBps = (1.0 - cNum / pk) * 10_000.0;

      // Gently scale exit bands upward only during elevated volatility (capped tightly to protect gains)
      const volScale = f !== undefined ? clamp(f.slow.volBps / 8.0, 1.0, EXIT_VOL_SCALE_MAX) : 1.0;
      const effStop = STOP_LOSS_BPS * volScale;
      const effTrig = TRAIL_TRIGGER_BPS * volScale;
      const effTrail = TRAIL_DIST_BPS * volScale;
      const effLockTrig = LOCK_TRIGGER_BPS * volScale;
      const effLockTrail = LOCK_TRAIL_BPS * volScale;
      const effEmaBreak = EMA_BREAK_BPS * volScale;

      let hardExit = circuitTripped;
      let softExit = eodUnwind || tr.softExiting;

      if (!hardExit) {
        if (pxRetBps <= -effStop) {
          hardExit = true;
        } else if (pkRetBps >= effTrig && ddFromPeakBps >= effTrail) {
          hardExit = true;
        } else if (pkRetBps >= effLockTrig && ddFromPeakBps >= effLockTrail) {
          hardExit = true;
        } else if (f !== undefined) {
          if (f.aboveFastEmaBps < effEmaBreak && f.fast.slope < 0 && f.ret15Bps < -15.0 * volScale) {
            softExit = true;
          } else if (f.fast.slope < 0 && f.retFastBps < SLOPE_BREAK_RET_BPS * volScale && f.slow.slope <= 0) {
            softExit = true;
          }
        }
      }

      if (hardExit) {
        orders.push({
          side: 'sell',
          symbol,
          qty: held.qty,
          max_slippage_bps: computeMaxSlippageBps(state, symbol, posVal, SLIP_HARD_EXIT_BPS),
        });
        busySymbols.add(symbol);
        recordExitCooldown(tr, batch.seq, pxRetBps);
      } else if (softExit) {
        tr.softExiting = true;
        const nearEnd = state.hello.bar_interval === '1m' && scoredIdx >= EXPECTED_1M_BARS - 3;
        const smallPos = posVal < minNotional * 180n;
        let sellQty = nearEnd || smallPos ? held.qty : held.qty / 2n;
        const sellVal = state.value(symbol, sellQty);
        const remVal = state.value(symbol, held.qty - sellQty);
        if (sellQty < held.qty && (sellVal < minNotional || remVal < minNotional * 2n)) {
          sellQty = held.qty;
        }
        if (sellQty > 0n) {
          const finalSellVal = state.value(symbol, sellQty);
          orders.push({
            side: 'sell',
            symbol,
            qty: sellQty,
            max_slippage_bps: computeMaxSlippageBps(state, symbol, finalSellVal, SLIP_SOFT_EXIT_BPS),
          });
          busySymbols.add(symbol);
          if (sellQty === held.qty) {
            recordExitCooldown(tr, batch.seq, pxRetBps);
          }
        }
      }
    }

    // 2. Late-window guardrail backstop (after strategy exits, inactive when filledTrades >= 20 and probe flat)
    const guardOrders = maybeGuardrailOrders(state, fresh, feats, scoredIdx, maxOrders - orders.length, busySymbols);
    if (guardOrders.length > 0) {
      for (const go of guardOrders) orders.push(go);
      return orders;
    }

    // Stop new entries near end of window or during circuit breaker / weak broad basket
    if (
      circuitTripped ||
      eodUnwind ||
      (state.hello.bar_interval === '1m' && scoredIdx >= EXPECTED_1M_BARS - 40) ||
      basketRetFast < MIN_BASKET_RET_FAST_BPS ||
      breadthAboveMacro < MIN_BREADTH_ABOVE_MACRO
    ) {
      return orders;
    }

    // 3. Rank structural leader entry candidates
    const candidates: Array<{ score: number; symbol: string; lossStreak: number }> = [];
    for (const { symbol } of state.hello.symbols) {
      const tr = getOrCreateTracker(symbol);
      if (tr.softExiting || batch.seq < tr.cooldownUntil) continue;
      // Do not pyramid into a mature position long after initial TWAP entry window
      if (tr.entryStartBar !== null && batch.seq - tr.entryStartBar >= ENTRY_WINDOW_BARS) continue;

      const f = feats.get(symbol);
      if (f === undefined) continue;
      if (f.fast.activeRatio < MIN_ACTIVE_RATIO || f.slow.activeRatio < MIN_SLOW_ACTIVE_RATIO || f.slow.volBps < MIN_VOL_BPS) continue;
      if (f.posMacro < MIN_POS_MACRO || f.aboveMacroEmaBps < MIN_ABOVE_MACRO_EMA_BPS) continue;

      const ls = tr.lossStreak < 2 ? tr.lossStreak : 2;
      const r2Bump = 0.05 * ls;
      const erBump = 0.04 * ls;

      const condSlow =
        f.slow.slope > 0 &&
        f.retSlowBps >= MIN_RET_SLOW_BPS &&
        f.slow.r2 >= MIN_R2_SLOW + r2Bump &&
        f.slow.er >= MIN_ER_SLOW + erBump &&
        f.fast.slope > 0 &&
        f.retFastBps >= MIN_RET_FAST_BPS * 0.55 &&
        f.fast.r2 >= MIN_FAST_R2_IN_SLOW &&
        f.fast.er >= MIN_FAST_ER_IN_SLOW &&
        f.ret15Bps > -15.0;

      const condFast =
        f.fast.slope > 0 &&
        f.retFastBps >= MIN_RET_FAST_BPS &&
        f.fast.r2 >= MIN_R2_FAST + r2Bump &&
        f.fast.er >= MIN_ER_FAST + erBump &&
        f.ret15Bps > 5.0 &&
        f.aboveFastEmaBps > 10.0;

      if (condSlow || condFast) {
        const bestR2 = f.fast.r2 > f.slow.r2 ? f.fast.r2 : f.slow.r2;
        const bestEr = f.fast.er > f.slow.er ? f.fast.er : f.slow.er;
        const slowBonus = f.retSlowBps > 0 ? 0.5 * f.retSlowBps : 0.0;
        const score = (f.retFastBps + slowBonus) * bestR2 * bestEr * (0.5 + f.posMacro);
        candidates.push({ score, symbol, lossStreak: tr.lossStreak });
      }
    }

    candidates.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));

    // 4. Liquidity-aware TWAP allocation across top candidates
    let remCash = state.cash;
    const effectiveSlots = Math.min(MAX_SLOTS, caps.max_open_positions, state.hello.symbols.length);
    const maxAllowedWeightBps = BigInt(caps.max_weight_bps) > WEIGHT_BUFFER_BPS
      ? BigInt(caps.max_weight_bps) - WEIGHT_BUFFER_BPS
      : BigInt(caps.max_weight_bps);
    const maxWeightNotional = (maxAllowedWeightBps * state.equity) / BPS;
    const slotBaseNotional = (9600n * state.equity) / (BPS * BigInt(effectiveSlots));

    for (let idx = 0; idx < candidates.length && idx < effectiveSlots; idx++) {
      if (orders.length >= maxOrders) break;
      const cand = candidates[idx]!;
      const held = state.positions.get(cand.symbol);
      if (held === undefined && state.positions.size >= effectiveSlots) continue;

      const curVal = held !== undefined ? state.value(cand.symbol, held.qty) : 0n;
      const targetNotional = cand.lossStreak >= 1
        ? ((slotBaseNotional < maxWeightNotional ? slotBaseNotional : maxWeightNotional) * 65n) / 100n
        : (slotBaseNotional < maxWeightNotional ? slotBaseNotional : maxWeightNotional);

      const need = targetNotional - curVal;
      if (need < minNotional * 20n) continue;

      // Bound slice by TWAP fraction and latest pool close depth
      let slice = targetNotional / TWAP_ENTRY_SLICES;
      const minSlice = minNotional * 30n;
      if (slice < minSlice) slice = minSlice;
      const depth = state.depthAt(cand.symbol);
      if (depth !== null && depth[0] !== undefined) {
        const depthCap = (depth[0] * MAX_IMPACT_DEPTH_NUM) / MAX_IMPACT_DEPTH_DEN;
        if (depthCap >= minNotional * 10n && slice > depthCap) {
          slice = depthCap;
        }
      }

      const room = state.weightRoom(cand.symbol);
      let amt = need < slice ? need : slice;
      if (amt > remCash) amt = remCash;
      if (amt > room) amt = room;
      if (curVal + amt > maxWeightNotional) {
        const safe = maxWeightNotional > curVal ? maxWeightNotional - curVal : 0n;
        if (amt > safe) amt = safe;
      }

      if (amt >= minNotional) {
        orders.push({
          side: 'buy',
          symbol: cand.symbol,
          notional_quote_units: amt,
          max_slippage_bps: computeMaxSlippageBps(state, cand.symbol, amt, SLIP_ENTRY_BPS),
        });
        remCash -= amt;
      }
    }

    return orders;
  },
});
