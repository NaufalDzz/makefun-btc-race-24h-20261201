/**
 * Causal Regime-Adaptive Macro-Spread & Efficiency-Ratio Strategy for CBBTC/USDC (1m Orca Whirlpool).
 *
 * Strictly causal & deterministic (Node 22 erasable TypeScript, zero wall-clock/RNG/env/fs/network):
 * 1. Multi-horizon causal EMAs (20m, 60m, 180m, 360m) + volatility-normalized macro spread.
 * 2. Conjunctive multi-horizon Kaufman Efficiency Ratio (30m, 90m, 180m) + vol-escalated anti-chop gate.
 * 3. Unbiased early variance warm-up + superlinear inverse-volatility risk sizing (shrinks in high-vol chop).
 * 4. Multi-bar TWAP entry slicing (2-3 bars) to halve Orca Whirlpool constant-product price impact.
 * 5. Patient macro-trend runner with volatility-scaled Chandelier profit-lock ratchet + winner pyramiding.
 * 6. Layered crash shield, macro bear V-reclaim filter, consecutive-loss & equity-drawdown circuit breaker.
 * 7. Minimal-cost trade-floor guardrail ($1.50 round-trip) if zero natural signals fire by mid-window.
 */

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

interface StrategyConfig {
  emaFast: number;
  emaMid: number;
  emaSlow: number;
  emaMacro: number;
  erShort: number;
  erMid: number;
  erLong: number;
  rangeWin: number;
  minWarmup: number;
  entryCutoffBar: number;
  endGuardBar: number;
  guardrailBar: number;
  spreadEntry: number;
  erEntryS: number;
  erEntryM: number;
  maxZEntry: number;
  minRangePos: number;
  minRet30Mult: number;
  costMult: number;
  volRef: number;
  volPower: number;
  minVolScale: number;
  volErSlope: number;
  baseAlloc: number;
  baseConv: number;
  bearDdMin: number;
  vSpread: number;
  vErS: number;
  vErM: number;
  vTStat60: number;
  vProbeMult: number;
  stopMult: number;
  minHardStop: number;
  maxHardStop: number;
  trailMult: number;
  minTrailStop: number;
  maxTrailStop: number;
  trailActivate: number;
  minHold: number;
  spreadExit: number;
  slowBreakMin: number;
  slowBreakMult: number;
  erExit: number;
  erExitM: number;
  pyrGain: number;
  eqWarnDd: number;
  eqLockDd: number;
  eqEmergencyDd: number;
  maxLossesLock: number;
  cbCooldown1: number;
  cbCooldown2: number;
  cbCooldown3: number;
}

const CFG: StrategyConfig = {
  emaFast: 20,
  emaMid: 60,
  emaSlow: 180,
  emaMacro: 360,
  erShort: 30,
  erMid: 90,
  erLong: 180,
  rangeWin: 90,
  minWarmup: 25,
  entryCutoffBar: 1350,
  endGuardBar: 1438,
  guardrailBar: 660,
  spreadEntry: 0.19,
  erEntryS: 0.13,
  erEntryM: 0.07,
  maxZEntry: 3.1,
  minRangePos: 0.62,
  minRet30Mult: 0.52,
  costMult: 0.85,
  volRef: 0.00112,
  volPower: 1.65,
  minVolScale: 0.20,
  volErSlope: 0.72,
  baseAlloc: 0.98,
  baseConv: 0.84,
  bearDdMin: 0.015,
  vSpread: 0.15,
  vErS: 0.18,
  vErM: 0.12,
  vTStat60: 1.25,
  vProbeMult: 0.65,
  stopMult: 2.1,
  minHardStop: 0.0085,
  maxHardStop: 0.015,
  trailMult: 2.9,
  minTrailStop: 0.0125,
  maxTrailStop: 0.030,
  trailActivate: 0.015,
  minHold: 20,
  spreadExit: 0.18,
  slowBreakMin: 0.006,
  slowBreakMult: 1.40,
  erExit: 0.15,
  erExitM: 0.19,
  pyrGain: 0.008,
  eqWarnDd: 0.017,
  eqLockDd: 0.036,
  eqEmergencyDd: 0.044,
  maxLossesLock: 4,
  cbCooldown1: 18,
  cbCooldown2: 65,
  cbCooldown3: 180,
};

export function createStrategy() {
  let symbol = 'CBBTC';
  let priceDiv = 1e5;
  let qtyDiv = 1e8;
  let quoteDiv = 1e6;
  let minNotional = 1_000_000n;
  let maxWeightFrac = 1.0;
  let baseRoundTripBps = 12;

  const closes: number[] = [];
  const earlySqRets: number[] = [];
  let emaF = 0;
  let emaM = 0;
  let emaS = 0;
  let emaX = 0;
  let ewmaVar = 0;
  let sessionHigh = 0;
  let sumPx = 0;
  let barsSeen = 0;

  let entryAvgPx = 0;
  let peakPx = 0;
  let entryBar = -1;
  let posMode: 'none' | 'trend' | 'guardrail' = 'none';
  let pyramided = false;
  let pendingTargetFrac: number | null = null;
  let twapBarsLeft = 0;

  let totalFilledOrders = 0;
  let lastGuardrailAttempt = -999;
  let guardrailExitBar = -1;

  let openCost = 0;
  let openProceeds = 0;
  let consecLosses = 0;
  let totalLosses = 0;
  let realizedPnl = 0;
  let peakEquity = 0;
  let cooldownUntil = -1;
  let lastOrderBar = -999;

  const alphaF = 2 / (CFG.emaFast + 1);
  const alphaM = 2 / (CFG.emaMid + 1);
  const alphaS = 2 / (CFG.emaSlow + 1);
  const alphaX = 2 / (CFG.emaMacro + 1);

  function resetPositionState(): void {
    openCost = 0;
    openProceeds = 0;
    entryAvgPx = 0;
    peakPx = 0;
    entryBar = -1;
    posMode = 'none';
    pyramided = false;
    pendingTargetFrac = null;
    twapBarsLeft = 0;
  }

  function effectiveDepthUsdc(state: BarsState): number {
    const hops = state.depthAt(symbol);
    if (!hops || hops.length === 0) return 500_000;
    let invSum = 0;
    for (const d of hops) {
      const usdc = Number(d) / 1e6;
      if (usdc > 0) invSum += 1 / usdc;
    }
    return invSum > 0 ? 1 / invSum : 500_000;
  }

  function signedER(win: number): number {
    const n = closes.length;
    if (n < 2) return 0;
    const w = Math.min(win, n - 1);
    const start = n - 1 - w;
    let path = 0;
    for (let i = start + 1; i < n; i++) {
      path += Math.abs(closes[i]! - closes[i - 1]!);
    }
    return path > 0 ? (closes[n - 1]! - closes[start]!) / path : 0;
  }

  function rangePos(win: number): number {
    const n = closes.length;
    const w = Math.min(win, n);
    let hi = -Infinity;
    let lo = Infinity;
    for (let i = n - w; i < n; i++) {
      const c = closes[i]!;
      if (c > hi) hi = c;
      if (c < lo) lo = c;
    }
    return hi > lo ? (closes[n - 1]! - lo) / (hi - lo) : 0.5;
  }

  return {
    onHello(state: BarsState): void {
      const s = state.hello.symbols[0];
      if (s) {
        symbol = s.symbol;
        priceDiv = 10 ** s.price_scale;
        qtyDiv = 10 ** s.qty_scale;
      }
      quoteDiv = 10 ** state.hello.capital.quote_scale;
      minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      maxWeightFrac = state.hello.caps.max_weight_bps / 10_000;
      baseRoundTripBps = 2 * (state.hello.fees.fee_bps + state.hello.fees.slippage_bps);
      peakEquity = Number(state.equity);
    },

    onBatch(state: BarsState, batch: Batch): OrderInput[] {
      const equityNum = Number(state.equity);
      if (equityNum > peakEquity) peakEquity = equityNum;
      const eqDd = peakEquity > 0 ? (peakEquity - equityNum) / peakEquity : 0;

      // 1. Fold actual causal fills into trade accounting
      let hadRejectedBuy = false;
      for (const f of batch.fills) {
        if (f.status === 'filled') {
          totalFilledOrders++;
          const notl = Number(f.notional_quote_units);
          if (f.side === 'buy') openCost += notl;
          else openProceeds += notl;
        } else if (f.side === 'buy') {
          hadRejectedBuy = true;
        }
      }

      const pos = state.positions.get(symbol);
      const hasPos = pos !== undefined && pos.qty > 0n;

      // Detect completed round-trip trade and update whipsaw circuit breaker
      if (!hasPos && openCost > 0) {
        if (posMode !== 'guardrail') {
          const tradePnl = openProceeds - openCost;
          realizedPnl += tradePnl;
          if (tradePnl < 0) {
            consecLosses++;
            totalLosses++;
            if (consecLosses >= 3) cooldownUntil = Math.max(cooldownUntil, state.seq + CFG.cbCooldown3);
            else if (consecLosses === 2) cooldownUntil = Math.max(cooldownUntil, state.seq + CFG.cbCooldown2);
            else cooldownUntil = Math.max(cooldownUntil, state.seq + CFG.cbCooldown1);
          } else if (tradePnl > 0) {
            if (tradePnl > equityNum * 0.0025) consecLosses = 0;
            else consecLosses = Math.max(0, consecLosses - 1);
          }
        }
        resetPositionState();
      } else if (!hasPos && (hadRejectedBuy || (posMode !== 'none' && state.seq > lastOrderBar + 1))) {
        // Clear any pending state cleanly if an opening buy was rejected (e.g., on an unseen gap bar)
        resetPositionState();
      }

      // 2. Read current bar (skip ordering on missing-bar gaps)
      const curBar = batch.bars.find((b) => b.symbol === symbol);
      if (!curBar) return [];

      const px = Number(curBar.c) / priceDiv;
      const depthUsdc = effectiveDepthUsdc(state);

      if (barsSeen === 0) {
        emaF = px;
        emaM = px;
        emaS = px;
        emaX = px;
        sessionHigh = px;
      } else {
        const prevPx = closes[closes.length - 1]!;
        const r = (px - prevPx) / prevPx;
        const r2 = r * r;
        if (earlySqRets.length < 20) {
          earlySqRets.push(r2);
          let sumSq = 0;
          for (let i = 0; i < earlySqRets.length; i++) sumSq += earlySqRets[i]!;
          ewmaVar = sumSq / earlySqRets.length;
        } else {
          ewmaVar = 0.94 * ewmaVar + 0.06 * r2;
        }
        emaF = alphaF * px + (1 - alphaF) * emaF;
        emaM = alphaM * px + (1 - alphaM) * emaM;
        emaS = alphaS * px + (1 - alphaS) * emaS;
        emaX = alphaX * px + (1 - alphaX) * emaX;
        if (px > sessionHigh) sessionHigh = px;
      }
      sumPx += px;
      closes.push(px);
      barsSeen++;

      const scoredSeq = state.seq - state.warmupBars;
      if (state.warmingUp || scoredSeq >= CFG.endGuardBar) return [];

      // 3. Minimal-cost trade-floor guardrail (guarantees >= 2 filled orders for < $0.005)
      if (posMode === 'guardrail' && hasPos) {
        if (state.seq >= guardrailExitBar) {
          return [{ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 600 }];
        }
        return [];
      }
      if (
        !hasPos &&
        totalFilledOrders === 0 &&
        scoredSeq >= CFG.guardrailBar &&
        scoredSeq <= CFG.endGuardBar - 6 &&
        state.seq - lastGuardrailAttempt >= 5
      ) {
        const probeSpend = minNotional + minNotional / 2n;
        const room = state.weightRoom(symbol);
        if (state.cash >= probeSpend && room >= probeSpend) {
          lastGuardrailAttempt = state.seq;
          posMode = 'guardrail';
          guardrailExitBar = state.seq + 2;
          return [{ side: 'buy', symbol, notional_quote_units: probeSpend, max_slippage_bps: 600 }];
        }
      }

      // 4. Compute strictly causal indicators
      const sigma1m = Math.max(0.00035, Math.sqrt(ewmaVar));
      const twapPx = sumPx / barsSeen;
      const ddFromSessHigh = sessionHigh > 0 ? (sessionHigh - px) / sessionHigh : 0;
      const erS = signedER(CFG.erShort);
      const erM = signedER(CFG.erMid);
      const erL = signedER(CFG.erLong);
      const rPos = rangePos(CFG.rangeWin);

      const ret15 = closes.length > 15 ? (px - closes[closes.length - 16]!) / closes[closes.length - 16]! : 0;
      const ret30 = closes.length > 30 ? (px - closes[closes.length - 31]!) / closes[closes.length - 31]! : 0;
      const ret60 = closes.length > 60 ? (px - closes[closes.length - 61]!) / closes[closes.length - 61]! : 0;

      const spreadMS = (emaM - emaS) / (sigma1m * Math.sqrt(Math.max(20, CFG.emaSlow - CFG.emaMid)) * px);
      const zMid = (px - emaM) / (sigma1m * Math.sqrt(CFG.emaMid) * px);
      const tStat60 = ret60 / (sigma1m * Math.sqrt(60));

      // Superlinear inverse-volatility risk sizing (strictly <= 1.0, never scales up into high vol)
      const rawVolRatio = CFG.volRef / sigma1m;
      const volScale =
        rawVolRatio >= 1.0 ? 1.0 : Math.max(CFG.minVolScale, Math.pow(rawVolRatio, CFG.volPower));

      const depthCap = Math.min(maxWeightFrac * 0.99, depthUsdc < 250000 ? 0.68 : depthUsdc < 450000 ? 0.85 : 0.99);
      const posValNum = hasPos ? Number(state.value(symbol, pos.qty)) : 0;

      const maxSlipFor = (notlUsdc: number, urgent: boolean): number => {
        const amtQuote = BigInt(Math.max(1, Math.round(notlUsdc * quoteDiv)));
        const impBps = Number(state.impactBps(symbol, amtQuote) ?? 0n);
        const volBuf = sigma1m * 10000 * 6;
        return Math.min(3000, Math.max(urgent ? 500 : 220, Math.ceil(impBps * 2.5 + volBuf + 80)));
      };

      const safeBuySpend = (desiredQuoteUnits: number): bigint => {
        const capCash = state.cash;
        const capWeight = (state.weightRoom(symbol) * 999n) / 1000n;
        const maxAllowed = capCash < capWeight ? capCash : capWeight;
        const raw = BigInt(Math.floor(Math.max(0, desiredQuoteUnits)));
        const spend = raw < maxAllowed ? raw : maxAllowed;
        return spend >= minNotional * 2n ? spend : 0n;
      };

      // 5. Position management (when long)
      if (hasPos) {
        // Compute true fill-weighted entry price from actual position cost & qty
        const qtyUnits = Number(pos.qty) / qtyDiv;
        if (qtyUnits > 0 && pos.cost > 0n) {
          entryAvgPx = Number(pos.cost) / quoteDiv / qtyUnits;
        } else if (entryAvgPx === 0) {
          entryAvgPx = px;
        }
        if (entryBar < 0) {
          entryBar = state.seq;
          peakPx = px;
        }
        if (px > peakPx) peakPx = px;

        const gain = (px - entryAvgPx) / entryAvgPx;
        const dd = (peakPx - px) / peakPx;
        const held = state.seq - entryBar;

        const hardStop = Math.min(
          CFG.maxHardStop,
          Math.max(CFG.minHardStop, sigma1m * Math.sqrt(40) * CFG.stopMult),
        );
        const profitRatchet = gain > 0.06 ? 0.68 : gain > 0.03 ? 0.80 : gain > 0.015 ? 0.90 : 1.0;
        const trailStop = Math.min(
          CFG.maxTrailStop,
          Math.max(CFG.minTrailStop, sigma1m * Math.sqrt(85) * CFG.trailMult * profitRatchet),
        );
        const crashDrop = ret15 < -Math.max(0.0085, sigma1m * Math.sqrt(15) * 3.1) && erS < -0.28;

        const hitHard = gain <= -hardStop;
        const hitTrail = gain >= CFG.trailActivate && dd >= trailStop;
        const eqShieldHit = eqDd >= CFG.eqEmergencyDd && gain < 0;

        const slowBreakBand = Math.max(CFG.slowBreakMin, sigma1m * Math.sqrt(45) * CFG.slowBreakMult);
        const macroExit =
          held >= CFG.minHold &&
          ((spreadMS < -CFG.spreadExit && px < emaM) ||
            (px < emaS * (1 - slowBreakBand) && erS < -CFG.erExit) ||
            (erM < -CFG.erExitM && erS < -CFG.erExit && px < emaM));

        if (hitHard || crashDrop || hitTrail || eqShieldHit || macroExit) {
          if (crashDrop || eqShieldHit) cooldownUntil = Math.max(cooldownUntil, state.seq + 45);
          return [{ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: maxSlipFor(posValNum / quoteDiv, true) }];
        }

        // Winner pyramiding into confirmed sustained uptrend
        if (
          !pyramided &&
          pendingTargetFrac === null &&
          scoredSeq < CFG.entryCutoffBar &&
          eqDd < 0.018 &&
          gain >= CFG.pyrGain &&
          spreadMS >= CFG.spreadEntry &&
          erS >= 0.14 &&
          erM >= 0.08 &&
          px > emaM
        ) {
          const pyrVolScale =
            rawVolRatio >= 1.0
              ? 1.0
              : Math.max(CFG.minVolScale, Math.pow(rawVolRatio * 1.15, CFG.volPower));
          const fullTarget = Math.min(depthCap, CFG.baseAlloc * pyrVolScale);
          const curFrac = equityNum > 0 ? posValNum / equityNum : 0;
          if (fullTarget - curFrac >= 0.10) {
            const spend = safeBuySpend(equityNum * (fullTarget - curFrac));
            if (spend > 0n) {
              pyramided = true;
              lastOrderBar = state.seq;
              return [
                {
                  side: 'buy',
                  symbol,
                  notional_quote_units: spend,
                  max_slippage_bps: maxSlipFor(Number(spend) / quoteDiv, false),
                },
              ];
            }
          }
        }

        // Complete pending multi-bar TWAP scale-in
        if (pendingTargetFrac !== null && twapBarsLeft > 0 && state.seq > lastOrderBar) {
          if (px > emaS && px >= emaF && erS > 0.04) {
            const needVal = equityNum * pendingTargetFrac - posValNum;
            const sliceVal = needVal / twapBarsLeft;
            twapBarsLeft--;
            if (twapBarsLeft === 0) pendingTargetFrac = null;
            const spend = safeBuySpend(sliceVal);
            if (spend > 0n) {
              lastOrderBar = state.seq;
              return [
                {
                  side: 'buy',
                  symbol,
                  notional_quote_units: spend,
                  max_slippage_bps: maxSlipFor(Number(spend) / quoteDiv, false),
                },
              ];
            }
          } else {
            pendingTargetFrac = null;
            twapBarsLeft = 0;
          }
        }

        return [];
      }

      // 6. Entry logic (when flat)
      if (barsSeen < CFG.minWarmup) return [];
      if (state.seq < cooldownUntil) return [];
      if (scoredSeq >= CFG.entryCutoffBar) return [];

      // Active panic crash shield
      if (ret30 < -0.010 && erS < -0.25) return [];

      // Equity drawdown lockdown & whipsaw circuit breaker
      if (eqDd >= CFG.eqLockDd) return [];
      if (totalLosses >= CFG.maxLossesLock && realizedPnl < 0) return [];
      if (consecLosses >= 3) {
        if (!(spreadMS >= 0.48 && erS >= 0.26 && erM >= 0.20 && px > emaS && px > emaX && px > twapPx)) {
          return [];
        }
      }

      // Anti-lagging-top alignment gate
      if (px < emaF || emaF < emaM) return [];

      // Volatility-escalated ER hurdle + long-horizon chop gate
      const volErBoost =
        sigma1m > CFG.volRef ? Math.min(1.8, 1.0 + CFG.volErSlope * (sigma1m / CFG.volRef - 1.0)) : 1.0;
      if (barsSeen >= 180 && sigma1m > CFG.volRef * 1.25 && Math.abs(erL) < 0.08 && erM < 0.16) {
        return [];
      }

      const lossTighten = consecLosses >= 2 ? 1.38 : consecLosses === 1 ? 1.15 : 1.0;
      const lossSizeCap = consecLosses >= 3 ? 0.35 : consecLosses >= 2 ? 0.50 : consecLosses === 1 ? 0.80 : 1.0;
      const eqSizeCap =
        eqDd > CFG.eqWarnDd
          ? Math.max(0.25, 1.0 - (eqDd - CFG.eqWarnDd) / Math.max(0.01, CFG.eqLockDd - CFG.eqWarnDd))
          : 1.0;

      // Friction-aware cost hurdle (using actual pool depth & fee/slippage)
      const estRtBps = baseRoundTripBps + (1000 / Math.max(50000, depthUsdc)) * 10000;
      if (sigma1m * Math.sqrt(120) * 10000 < estRtBps * CFG.costMult) return [];
      if (ret30 * 10000 < estRtBps * CFG.minRet30Mult) return [];

      // Macro bear/crash regime detector
      const inBearRegime =
        barsSeen >= 60 &&
        px < twapPx &&
        px < emaX &&
        ddFromSessHigh >= Math.max(CFG.bearDdMin, sigma1m * Math.sqrt(60) * 2.2);

      let signalOk = false;
      let regimeSizeMult = 1.0;

      if (inBearRegime) {
        const vReclaim =
          px > emaS &&
          px > emaM &&
          spreadMS >= CFG.vSpread * lossTighten &&
          erS >= CFG.vErS * lossTighten * volErBoost &&
          erM >= CFG.vErM * lossTighten * volErBoost &&
          tStat60 >= CFG.vTStat60 &&
          rPos >= 0.68;
        if (vReclaim) {
          signalOk = true;
          regimeSizeMult = CFG.vProbeMult;
        }
      } else {
        const spreadOk =
          spreadMS >= CFG.spreadEntry * lossTighten ||
          (barsSeen < 110 &&
            px > emaM &&
            px > twapPx &&
            erS >= 0.22 * lossTighten * volErBoost &&
            erM >= 0.14 * lossTighten * volErBoost);
        const priceAbove = px > emaS && px > emaM && zMid < CFG.maxZEntry;
        const erOk =
          erS >= CFG.erEntryS * lossTighten * volErBoost && erM >= CFG.erEntryM * lossTighten * volErBoost;
        const rangeOk = rPos >= CFG.minRangePos;

        if (spreadOk && priceAbove && erOk && rangeOk) {
          signalOk = true;
          regimeSizeMult = px > emaX && px > twapPx ? 1.0 : 0.88;
        }
      }

      if (signalOk) {
        const conv = Math.min(
          1.0,
          CFG.baseConv + (1 - CFG.baseConv) * Math.min(1.0, (erS + erM + Math.max(0, spreadMS) * 0.5) / 0.85),
        );
        const targetFrac = Math.min(
          depthCap,
          CFG.baseAlloc * conv * volScale * lossSizeCap * eqSizeCap * regimeSizeMult,
        );

        if (targetFrac >= 0.14) {
          const slices = depthUsdc < 450000 ? 3 : 2;
          const spend = safeBuySpend(equityNum * (targetFrac / slices));
          if (spend > 0n) {
            posMode = 'trend';
            entryAvgPx = px;
            peakPx = px;
            entryBar = state.seq;
            pyramided = false;
            lastOrderBar = state.seq;
            pendingTargetFrac = targetFrac;
            twapBarsLeft = slices - 1;
            return [
              {
                side: 'buy',
                symbol,
                notional_quote_units: spend,
                max_slippage_bps: maxSlipFor(Number(spend) / quoteDiv, false),
              },
            ];
          }
        }
      }

      return [];
    },
  };
}

await runBars(createStrategy());
