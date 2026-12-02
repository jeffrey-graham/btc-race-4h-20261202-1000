// StrataScalp: Clean-sheet 4-Quadrant Regime & Dual-Alpha 1-minute cbBTC Scalp Strategy.
// Combines:
//   1. Adaptive Local-Linear Kalman Drift + Blended Parkinson/Close Dual-Horizon Volatility
//   2. Lo-MacKinlay Variance Ratio VR(50,8) + Kaufman Signed Efficiency Ratio Regime Matrix
//   3. Pillar A (REVERT): Concentrated Elastic Liquidity-Flush Snapback with Bear-Waterfall Gate
//   4. Pillar B (TREND):  Adaptive Donchian Breakout with Anti-Climax Cap & 2-Tranche Scaling
//   5. Zero-DQ Adaptive Compliance Pacing + Partial Trim/Reload on Winning Trends + DD Governor

import type { BarsState, Batch, Bot, OrderInput } from '../vendor/makefun-bars.ts';
import {
  URGENT_MAX_SLIPPAGE_BPS,
  buildDepthAwareExitOrder,
  buildFullSellOrder,
  buildSafeBuyOrder,
  buildSafePartialSellOrder,
  clampSlippageBps,
  estimateRoundTripBps,
  quoteUnitsToUsdc,
  usdcToQuoteUnits,
} from './execution.ts';
import { SignalEngine, parseBarSample } from './filters.ts';
import {
  DEFAULT_CONFIG,
  type PaceStyle,
  type PositionMode,
  type SignalSnapshot,
  type StrataConfig,
} from './types.ts';

export class StrataScalpStrategy implements Bot {
  private readonly cfg: StrataConfig;
  private readonly signals = new SignalEngine();

  private symbol = 'CBBTC';
  private priceScale = 5;
  private qtyScale = 8;
  private quoteScale = 6;
  private feeBps = 4;
  private slippageBps = 2;
  private minNotionalUsdc = 100.0;

  private peakEquityUsdc = 1000.0;
  private filledTrades = 0;

  private mode: PositionMode | null = null;
  private pendingMode: PositionMode | null = null;
  private paceStyle: PaceStyle = 'IMP';
  private entryPrice = 0;
  private entrySeq = -1;
  private peakPrice = 0;
  private tranches = 0;
  private scaleInDone = false;
  private pendingScaleIn = false;
  private openCashFlowUsdc = 0;

  private revCooldownUntil = -1;
  private trendCooldownUntil = -1;
  private revConsecLosses = 0;
  private trendConsecLosses = 0;
  private pendingTrim = false;
  private pendingReload = false;
  private reloadEligibleSeq = -1;
  private lastConfirmedTrimSeq = -999;
  private lastValidSnap: SignalSnapshot | null = null;

  constructor(config: Partial<StrataConfig> = {}) {
    this.cfg = Object.freeze({ ...DEFAULT_CONFIG, ...config });
  }

  onHello(state: BarsState): void {
    const preferred =
      state.hello.symbols.find((s) => s.symbol === 'CBBTC') ?? state.hello.symbols[0];
    if (preferred !== undefined) {
      this.symbol = preferred.symbol;
      this.priceScale = preferred.price_scale;
      this.qtyScale = preferred.qty_scale;
    }
    this.quoteScale = state.hello.capital.quote_scale;
    this.feeBps = state.hello.fees.fee_bps;
    this.slippageBps = state.hello.fees.slippage_bps;
    this.minNotionalUsdc = quoteUnitsToUsdc(
      BigInt(state.hello.fees.min_notional_quote_units),
      this.quoteScale,
    );
    this.peakEquityUsdc = quoteUnitsToUsdc(state.equity, this.quoteScale);
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const scoredSeq = batch.seq - state.warmupBars;

    // 1. Reconcile authoritative fills from previous bar's orders first
    this.reconcileFills(state, batch, scoredSeq);

    // 2. Track portfolio high-water mark & drawdown (only during scored window)
    const equityUsdc = quoteUnitsToUsdc(state.equity, this.quoteScale);
    if (!state.warmingUp && equityUsdc > this.peakEquityUsdc) {
      this.peakEquityUsdc = equityUsdc;
    }
    const drawdown =
      this.peakEquityUsdc > 0 ? Math.max(0, (this.peakEquityUsdc - equityUsdc) / this.peakEquityUsdc) : 0;

    // 3. Parse and ingest current bar if present and structurally valid
    const rawBar = batch.bars.find((b) => b.symbol === this.symbol);
    let snap: SignalSnapshot | null = null;
    if (rawBar !== undefined) {
      const sample = parseBarSample(rawBar, this.priceScale);
      if (sample !== null) {
        snap = this.signals.push(batch.seq, sample, this.cfg.donchianEntryMaxWin);
        this.lastValidSnap = snap;
      }
    }

    // 4. Warm-up phase: update indicators only, emit zero orders
    if (state.warmingUp || scoredSeq < 0) {
      return [];
    }

    const pos = state.positions.get(this.symbol);
    const heldQty = pos?.qty ?? 0n;
    const cashUsdc = quoteUnitsToUsdc(state.cash, this.quoteScale);

    // 5. Update peak mark price when holding on a valid bar
    if (heldQty > 0n && snap !== null) {
      if (snap.close > this.peakPrice) this.peakPrice = snap.close;
    }

    // 6. Hard portfolio drawdown circuit breaker (always highest priority when holding)
    if (drawdown >= this.cfg.hardDrawdownHalt && heldQty > 0n) {
      const depthNow = snap?.depthUsdc ?? this.lastValidSnap?.depthUsdc ?? 0;
      const sell = buildDepthAwareExitOrder(state, this.symbol, depthNow, URGENT_MAX_SLIPPAGE_BPS);
      return sell !== null ? [sell] : [];
    }

    // 7. Compute deterministic race-window compliance pacing urgency
    const remNeeded = Math.max(0, this.cfg.targetTrades - this.filledTrades);
    const remBarsToDeadline = this.cfg.complianceDeadlineSeq - scoredSeq;
    const hardPace =
      remNeeded > 0 &&
      scoredSeq < this.cfg.complianceHardStopSeq &&
      remBarsToDeadline <= remNeeded * 2 + 6;
    const criticalDeadline = remBarsToDeadline <= remNeeded * 2 + 2;
    const paceRampEnd = this.cfg.complianceDeadlineSeq - 6;
    const paceRampSpan = Math.max(1, paceRampEnd - 35);
    const scheduledTrades =
      scoredSeq <= paceRampEnd
        ? Math.ceil((this.cfg.targetTrades * Math.max(0, scoredSeq - 35)) / paceRampSpan)
        : this.cfg.targetTrades;
    const gentlePace =
      remNeeded > 0 &&
      scoredSeq >= 45 &&
      scoredSeq <= this.cfg.complianceDeadlineSeq + 2 &&
      this.filledTrades < scheduledTrades;

    // 8. Missing or corrupt bar handling: stay calm unless hard compliance deadline requires action
    if (snap === null) {
      if (hardPace && scoredSeq < this.cfg.complianceHardStopSeq) {
        if (heldQty > 0n) {
          const sell = buildFullSellOrder(state, this.symbol, URGENT_MAX_SLIPPAGE_BPS);
          return sell !== null ? [sell] : [];
        }
        const fallbackOrder = this.buildComplianceBuy(state, cashUsdc, 0, true, criticalDeadline);
        if (fallbackOrder !== null) {
          this.pendingMode = 'PACE';
          this.paceStyle = 'IMP';
          return [fallbackOrder];
        }
      }
      return [];
    }

    // 9. Manage open position
    if (heldQty > 0n) {
      const order = this.managePosition(
        state,
        snap,
        scoredSeq,
        heldQty,
        cashUsdc,
        drawdown,
        hardPace,
        gentlePace,
      );
      return order !== null ? [order] : [];
    }

    // 10. Flat: evaluate alpha regimes or compliance pacing
    const entry = this.evaluateFlatEntry(
      state,
      snap,
      scoredSeq,
      cashUsdc,
      drawdown,
      hardPace,
      gentlePace,
      remNeeded,
      remBarsToDeadline,
      criticalDeadline,
    );
    return entry !== null ? [entry] : [];
  }

  private reconcileFills(state: BarsState, batch: Batch, scoredSeq: number): void {
    const pos = state.positions.get(this.symbol);
    const heldQtyNow = pos?.qty ?? 0n;

    for (let i = 0; i < batch.fills.length; i++) {
      const f = batch.fills[i]!;
      if (f.symbol !== this.symbol) continue;
      if (f.status !== 'filled') continue;
      if (f.client_id.startsWith('_')) continue;

      this.filledTrades += 1;
      const fillPrice = Number(BigInt(f.price)) / 10 ** this.priceScale;
      const notionalUsdc = quoteUnitsToUsdc(BigInt(f.notional_quote_units), this.quoteScale);

      if (f.side === 'buy') {
        this.openCashFlowUsdc -= notionalUsdc;
        if (this.mode === null || this.tranches === 0) {
          this.mode = this.pendingMode ?? 'PACE';
          this.entryPrice = fillPrice;
          this.entrySeq = scoredSeq;
          this.peakPrice = fillPrice;
          this.tranches = 1;
          this.scaleInDone = false;
        } else {
          this.tranches += 1;
          if (this.pendingScaleIn) this.scaleInDone = true;
          if (this.pendingReload) this.reloadEligibleSeq = -1;
          if (pos !== undefined && pos.qty > 0n) {
            const qtyAsset = Number(pos.qty) / 10 ** this.qtyScale;
            const costUsdc = quoteUnitsToUsdc(pos.cost, this.quoteScale);
            if (qtyAsset > 0 && costUsdc > 0) {
              this.entryPrice = costUsdc / qtyAsset;
            }
          }
          if (fillPrice > this.peakPrice) this.peakPrice = fillPrice;
        }
      } else {
        this.openCashFlowUsdc += notionalUsdc;
        if (heldQtyNow > 0n) {
          // Confirm partial trim ONLY when an actual compliance trim sell fills and position stays open
          if (this.mode === 'TREND' && this.pendingTrim) {
            this.reloadEligibleSeq = scoredSeq;
            this.lastConfirmedTrimSeq = scoredSeq;
          }
        } else {
          const closedMode = this.mode ?? 'PACE';
          const realizedUsdc = this.openCashFlowUsdc;
          if (closedMode === 'REVERT') {
            if (realizedUsdc < -0.2) {
              this.revConsecLosses += 1;
              this.revCooldownUntil = scoredSeq + 18 * this.revConsecLosses;
            } else {
              this.revConsecLosses = 0;
              this.revCooldownUntil = scoredSeq + 6;
            }
          } else if (closedMode === 'TREND') {
            if (realizedUsdc < -0.2) {
              this.trendConsecLosses += 1;
              this.trendCooldownUntil = scoredSeq + 14 * this.trendConsecLosses;
            } else {
              this.trendConsecLosses = 0;
              this.trendCooldownUntil = scoredSeq + 6;
            }
          }
          this.mode = null;
          this.entryPrice = 0;
          this.entrySeq = -1;
          this.peakPrice = 0;
          this.tranches = 0;
          this.scaleInDone = false;
          this.reloadEligibleSeq = -1;
          this.openCashFlowUsdc = 0;
        }
      }
    }

    // Always clear single-bar pending flags once the previous batch's fills have resolved
    this.pendingMode = null;
    this.pendingScaleIn = false;
    this.pendingTrim = false;
    this.pendingReload = false;

    // Expire unfulfilled reload eligibility after its 3-bar window
    if (this.reloadEligibleSeq >= 0 && scoredSeq - this.reloadEligibleSeq > 3) {
      this.reloadEligibleSeq = -1;
    }

    // Defensive sync if position was flattened externally or state disagrees
    if (heldQtyNow === 0n && this.mode !== null) {
      this.mode = null;
      this.entryPrice = 0;
      this.entrySeq = -1;
      this.peakPrice = 0;
      this.tranches = 0;
      this.scaleInDone = false;
      this.reloadEligibleSeq = -1;
      this.openCashFlowUsdc = 0;
    }
  }

  private managePosition(
    state: BarsState,
    snap: SignalSnapshot,
    scoredSeq: number,
    heldQty: bigint,
    cashUsdc: number,
    drawdown: number,
    hardPace: boolean,
    gentlePace: boolean,
  ): OrderInput | null {
    const closeBi = state.close(this.symbol);
    if (closeBi === null || closeBi <= 0n) return null;

    const heldValUsdc = quoteUnitsToUsdc(state.value(this.symbol, heldQty, closeBi), this.quoteScale);
    const holdBars = this.entrySeq >= 0 ? Math.max(0, scoredSeq - this.entrySeq) : 0;
    const gainBps = this.entryPrice > 0 ? ((snap.close / this.entryPrice) - 1.0) * 10_000 : 0;
    const peakGainBps = this.entryPrice > 0 ? ((this.peakPrice / this.entryPrice) - 1.0) * 10_000 : 0;
    const rtEst = estimateRoundTripBps(heldValUsdc, snap.depthUsdc, this.feeBps, this.slippageBps);

    // 1. Hard compliance deadline: trim winning trend or close outright
    if (hardPace && scoredSeq < this.cfg.complianceHardStopSeq) {
      if (this.mode === 'TREND' && heldValUsdc >= 250.0 && gainBps > -15.0) {
        const trimTarget = usdcToQuoteUnits(this.minNotionalUsdc + 4.0, this.quoteScale);
        const minRemain = usdcToQuoteUnits(this.minNotionalUsdc + 30.0, this.quoteScale);
        const partial = buildSafePartialSellOrder(
          state,
          this.symbol,
          trimTarget,
          minRemain,
          URGENT_MAX_SLIPPAGE_BPS,
        );
        if (partial !== null) {
          this.pendingTrim = true;
          return partial;
        }
      }
      return buildFullSellOrder(state, this.symbol, URGENT_MAX_SLIPPAGE_BPS);
    }

    // 2. PACE position exit
    if (this.mode === 'PACE') {
      const maxHold = this.paceStyle === 'DIP' ? 5 : 2;
      if (
        gainBps >= Math.max(18.0, rtEst + 3.0) ||
        gainBps <= -20.0 ||
        holdBars >= maxHold ||
        (this.paceStyle === 'IMP' && holdBars >= 1 && snap.bodyBps <= 1.0)
      ) {
        return buildFullSellOrder(state, this.symbol, URGENT_MAX_SLIPPAGE_BPS);
      }
      return null;
    }

    // 3. REVERT position management
    if (this.mode === 'REVERT') {
      const stopBps = -Math.min(68.0, Math.max(rtEst * 2.1, snap.sigmaSlowBps * 5.8, 42.0));
      const tpBps = Math.max(rtEst * 4.4, snap.sigmaSlowBps * 10.5, 86.0);
      const trailArmBps = Math.max(rtEst * 1.6, 30.0);
      const trailPullBps = Math.max(14.0, snap.sigmaFastBps * 2.0);

      if (gainBps <= stopBps) {
        return buildDepthAwareExitOrder(state, this.symbol, snap.depthUsdc, URGENT_MAX_SLIPPAGE_BPS);
      }
      if (gainBps >= tpBps) {
        return buildDepthAwareExitOrder(state, this.symbol, snap.depthUsdc, URGENT_MAX_SLIPPAGE_BPS);
      }
      if (peakGainBps >= trailArmBps && peakGainBps - gainBps >= trailPullBps) {
        return buildDepthAwareExitOrder(state, this.symbol, snap.depthUsdc, URGENT_MAX_SLIPPAGE_BPS);
      }
      if (holdBars >= 14 && gainBps <= -rtEst * 0.95 && snap.kfVelTStat < -0.45) {
        return buildDepthAwareExitOrder(state, this.symbol, snap.depthUsdc, URGENT_MAX_SLIPPAGE_BPS);
      }
      if (holdBars >= 26 && gainBps >= rtEst * 1.05) {
        return buildDepthAwareExitOrder(state, this.symbol, snap.depthUsdc, URGENT_MAX_SLIPPAGE_BPS);
      }
      if (holdBars >= 40) {
        return buildDepthAwareExitOrder(state, this.symbol, snap.depthUsdc, URGENT_MAX_SLIPPAGE_BPS);
      }
      return null;
    }

    // 4. TREND position management (2-tranche scaling + adaptive Donchian floor + trim/reload)
    if (this.mode === 'TREND') {
      if (
        !this.scaleInDone &&
        holdBars >= 1 &&
        holdBars <= 14 &&
        gainBps >= this.cfg.trendTranche2GainBps &&
        snap.kfVelTStat > 0.3 &&
        snap.close > snap.emaFast * 0.9994 &&
        cashUsdc >= 220.0 &&
        drawdown < this.cfg.softDrawdownThrottle &&
        snap.depthUsdc >= 250_000.0
      ) {
        const availForAdd = Math.min(
          this.cfg.trendTranche2Usdc,
          cashUsdc - this.cfg.trendCashReserveUsdc,
          snap.depthUsdc * 0.00085,
        );
        const addRt = estimateRoundTripBps(availForAdd, snap.depthUsdc, this.feeBps, this.slippageBps);
        if (availForAdd >= this.minNotionalUsdc + 5.0 && addRt <= 26.0) {
          const buy = buildSafeBuyOrder(
            state,
            this.symbol,
            usdcToQuoteUnits(availForAdd, this.quoteScale),
            clampSlippageBps(addRt + 115),
          );
          if (buy !== null) {
            this.pendingMode = 'TREND';
            this.pendingScaleIn = true;
            return buy;
          }
        }
      }

      const lowExit = peakGainBps >= 45.0 ? snap.lowExitWide : snap.lowExitShort;
      let stopBps = -Math.min(62.0, Math.max(rtEst * 1.95, snap.sigmaSlowBps * 5.5, 40.0));
      if (peakGainBps >= 42.0) {
        stopBps = Math.max(stopBps, 8.0);
      }

      if (gainBps <= stopBps) {
        return buildDepthAwareExitOrder(state, this.symbol, snap.depthUsdc, URGENT_MAX_SLIPPAGE_BPS);
      }
      if (holdBars >= 3 && lowExit > 0 && snap.close <= lowExit) {
        return buildDepthAwareExitOrder(state, this.symbol, snap.depthUsdc, URGENT_MAX_SLIPPAGE_BPS);
      }
      if (peakGainBps >= 110.0 && peakGainBps - gainBps >= Math.max(42.0, peakGainBps * 0.3)) {
        return buildDepthAwareExitOrder(state, this.symbol, snap.depthUsdc, URGENT_MAX_SLIPPAGE_BPS);
      }
      if (holdBars >= 20 && peakGainBps < 20.0 && gainBps <= -10.0 && snap.kfVelTStat <= 0.0) {
        return buildDepthAwareExitOrder(state, this.symbol, snap.depthUsdc, URGENT_MAX_SLIPPAGE_BPS);
      }

      // Gentle compliance partial-trim & reload without breaking trend exposure
      if (
        gentlePace &&
        heldValUsdc >= 250.0 &&
        holdBars >= 4 &&
        gainBps >= 5.0 &&
        scoredSeq - this.lastConfirmedTrimSeq >= 4
      ) {
        const trimTarget = usdcToQuoteUnits(this.minNotionalUsdc + 4.0, this.quoteScale);
        const minRemain = usdcToQuoteUnits(this.minNotionalUsdc + 30.0, this.quoteScale);
        const partial = buildSafePartialSellOrder(
          state,
          this.symbol,
          trimTarget,
          minRemain,
          clampSlippageBps(Math.max(400, rtEst + 250)),
        );
        if (partial !== null) {
          this.pendingTrim = true;
          return partial;
        }
      }

      if (
        this.reloadEligibleSeq >= 0 &&
        scoredSeq >= this.reloadEligibleSeq &&
        scoredSeq - this.reloadEligibleSeq <= 3 &&
        !this.pendingReload &&
        drawdown < this.cfg.softDrawdownThrottle &&
        heldValUsdc < 860.0 &&
        snap.kfVelTStat > 0.25 &&
        gainBps > 3.0 &&
        snap.depthUsdc >= 200_000.0
      ) {
        const reloadUsdc = this.minNotionalUsdc + 4.0;
        const reloadRt = estimateRoundTripBps(reloadUsdc, snap.depthUsdc, this.feeBps, this.slippageBps);
        if (cashUsdc - reloadUsdc >= this.cfg.trendCashReserveUsdc && reloadRt <= 30.0) {
          const buy = buildSafeBuyOrder(
            state,
            this.symbol,
            usdcToQuoteUnits(reloadUsdc, this.quoteScale),
            clampSlippageBps(reloadRt + 125),
          );
          if (buy !== null) {
            this.pendingMode = 'TREND';
            this.pendingReload = true;
            return buy;
          }
        }
      }

      return null;
    }

    // Safety fallback if position exists with unrecognized mode
    return buildFullSellOrder(state, this.symbol, URGENT_MAX_SLIPPAGE_BPS);
  }

  private evaluateFlatEntry(
    state: BarsState,
    snap: SignalSnapshot,
    scoredSeq: number,
    cashUsdc: number,
    drawdown: number,
    hardPace: boolean,
    gentlePace: boolean,
    remNeeded: number,
    remBarsToDeadline: number,
    criticalDeadline: boolean,
  ): OrderInput | null {
    // Wait for initial indicator warmup or stand aside on discretionary entries under DD halt
    if (snap.barCount < 20 || drawdown >= this.cfg.hardDrawdownHalt) {
      if (hardPace && scoredSeq < this.cfg.complianceHardStopSeq) {
        const order = this.buildComplianceBuy(
          state,
          cashUsdc,
          snap.depthUsdc,
          true,
          criticalDeadline,
        );
        if (order !== null) {
          this.pendingMode = 'PACE';
          this.paceStyle = 'IMP';
          return order;
        }
      }
      return null;
    }

    const ddScale = drawdown >= this.cfg.softDrawdownThrottle ? 0.5 : 1.0;

    // Quadrant II: Bear Waterfall / Crash Detector
    const bearWaterfall =
      (snap.barCount >= 22 && snap.ser20 <= -0.45) ||
      (snap.barCount >= 40 &&
        snap.vr8 >= 1.22 &&
        snap.kfVelTStat <= -0.65 &&
        snap.emaFast < snap.emaMid) ||
      (snap.barCount >= 46 && snap.ser45 <= -0.34) ||
      (snap.barCount >= 61 && snap.ser60 <= -0.28) ||
      (snap.sigmaFastBps > 1.8 * snap.sigmaSlowBps &&
        snap.ret5Bps <= -38.0 &&
        snap.bodyBps <= -16.0 &&
        snap.clv < 0.28);

    // Pillar A (REVERT): Concentrated Elastic Liquidity-Flush Snapback (contiguous bars only)
    if (
      snap.gapBars === 1 &&
      scoredSeq >= this.revCooldownUntil &&
      !bearWaterfall &&
      snap.depthUsdc > 0
    ) {
      const rtRef = estimateRoundTripBps(460.0, snap.depthUsdc, this.feeBps, this.slippageBps);
      const z3 = snap.ret3Bps / (snap.sigmaSlowBps * Math.sqrt(3.0));
      const z5 = snap.ret5Bps / (snap.sigmaSlowBps * Math.sqrt(5.0));
      const zDrop10 = snap.drop10FromHighBps / (snap.sigmaSlowBps * Math.sqrt(10.0));

      const notBearGrind =
        snap.priorDrift25Bps >= -24.0 &&
        (snap.barCount < 26 || snap.ser25 > -0.32) &&
        (snap.barCount < 36 || snap.ser35 > -0.3);

      const concFlush =
        notBearGrind &&
        snap.vr8 <= 1.24 &&
        ((snap.ret3Bps <= -Math.max(34.0, rtRef * 1.8) && z3 <= -2.7) ||
          (snap.ret5Bps <= -Math.max(40.0, rtRef * 2.05) && z5 <= -2.6)) &&
        snap.posIn20Range <= 0.22 &&
        snap.range20Bps >= 48.0 &&
        (snap.clv >= 0.35 || snap.bodyBps >= -6.0);

      const ignFlush =
        notBearGrind &&
        snap.drop10FromHighBps <= -Math.max(40.0, rtRef * 2.05) &&
        zDrop10 <= -2.2 &&
        ((snap.bodyBps >= 3.0 && snap.clv >= 0.55) ||
          (snap.bodyBps >= 0.0 && snap.clv >= 0.72 && snap.barRangeBps >= 10.0));

      if ((concFlush || ignFlush) && snap.sigmaSlowBps <= 20.0 && rtRef <= this.cfg.maxRevertRtCostBps) {
        const lossDecay = 0.55 ** this.revConsecLosses;
        const baseSz = this.cfg.revertBaseUsdc * ddScale * lossDecay;
        const depthCapped = Math.min(baseSz, snap.depthUsdc * 0.00085);
        const szUsdc = Math.min(cashUsdc, Math.max(this.minNotionalUsdc + 2.0, depthCapped));
        if (szUsdc >= this.minNotionalUsdc + 2.0) {
          const orderRt = estimateRoundTripBps(szUsdc, snap.depthUsdc, this.feeBps, this.slippageBps);
          const buy = buildSafeBuyOrder(
            state,
            this.symbol,
            usdcToQuoteUnits(szUsdc, this.quoteScale),
            clampSlippageBps(Math.min(350, orderRt + 100)),
          );
          if (buy !== null) {
            this.pendingMode = 'REVERT';
            return buy;
          }
        }
      }
    }

    // Pillar B (TREND): Adaptive Donchian Breakout with Anti-Climax Cap (contiguous bars only)
    if (
      snap.gapBars === 1 &&
      snap.barCount >= 36 &&
      scoredSeq >= this.trendCooldownUntil &&
      !bearWaterfall &&
      snap.depthUsdc > 0
    ) {
      const rtRef = estimateRoundTripBps(440.0, snap.depthUsdc, this.feeBps, this.slippageBps);
      const breakout =
        snap.close > snap.donchianHighPrev &&
        snap.donchianRetBps >= this.cfg.trendMinRetBps &&
        snap.ret20Bps <= this.cfg.trendMaxRet20Bps &&
        snap.vr8 >= this.cfg.trendMinVr8 &&
        snap.ser35 >= this.cfg.trendMinSer35 &&
        snap.emaFast > snap.emaMid &&
        snap.bodyBps >= 0.0 &&
        rtRef <= this.cfg.maxTrendRtCostBps;

      if (breakout) {
        const lossDecay = 0.7 ** this.trendConsecLosses;
        const baseSz = this.cfg.trendTranche1Usdc * ddScale * lossDecay;
        const depthCapped = Math.min(baseSz, snap.depthUsdc * 0.00085);
        const szUsdc = Math.min(cashUsdc, Math.max(this.minNotionalUsdc + 2.0, depthCapped));
        if (szUsdc >= this.minNotionalUsdc + 2.0) {
          const orderRt = estimateRoundTripBps(szUsdc, snap.depthUsdc, this.feeBps, this.slippageBps);
          const buy = buildSafeBuyOrder(
            state,
            this.symbol,
            usdcToQuoteUnits(szUsdc, this.quoteScale),
            clampSlippageBps(Math.min(260, orderRt + 80)),
          );
          if (buy !== null) {
            this.pendingMode = 'TREND';
            return buy;
          }
        }
      }
    }

    // Compliance Pacing (hard deadline guarantee first, then microstructure-timed gentle pacing)
    if (hardPace && scoredSeq < this.cfg.complianceHardStopSeq) {
      const order = this.buildComplianceBuy(
        state,
        cashUsdc,
        snap.depthUsdc,
        true,
        criticalDeadline,
      );
      if (order !== null) {
        this.pendingMode = 'PACE';
        this.paceStyle = 'IMP';
        return order;
      }
    }

    const gentleBuyCutoff = this.cfg.complianceDeadlineSeq - 2;
    if (gentlePace && scoredSeq < gentleBuyCutoff) {
      if (snap.bodyBps >= 8.0) {
        const order = this.buildComplianceBuy(state, cashUsdc, snap.depthUsdc, false, false);
        if (order !== null) {
          this.pendingMode = 'PACE';
          this.paceStyle = 'IMP';
          return order;
        }
      } else if (!bearWaterfall && snap.ret5Bps <= -24.0 && snap.bodyBps >= 1.0) {
        const order = this.buildComplianceBuy(state, cashUsdc, snap.depthUsdc, false, false);
        if (order !== null) {
          this.pendingMode = 'PACE';
          this.paceStyle = 'DIP';
          return order;
        }
      } else if (
        (remBarsToDeadline <= remNeeded * 3 + 12 && snap.bodyBps >= 1.0) ||
        remBarsToDeadline <= remNeeded * 2 + 16
      ) {
        const order = this.buildComplianceBuy(state, cashUsdc, snap.depthUsdc, false, false);
        if (order !== null) {
          this.pendingMode = 'PACE';
          this.paceStyle = 'IMP';
          return order;
        }
      }
    }

    return null;
  }

  private buildComplianceBuy(
    state: BarsState,
    cashUsdc: number,
    depthUsdc: number,
    urgent: boolean,
    criticalDeadline: boolean,
  ): OrderInput | null {
    const targetUsdc = this.minNotionalUsdc + this.cfg.paceNotionalBufferUsdc;
    const minUnits = BigInt(state.hello.fees.min_notional_quote_units);
    let desiredUnits = usdcToQuoteUnits(targetUsdc, this.quoteScale);
    if (desiredUnits > state.cash && state.cash >= minUnits) {
      desiredUnits = state.cash;
    }
    if (desiredUnits < minUnits || cashUsdc < this.minNotionalUsdc) return null;

    // On thin/degenerate books or critical deadline bars, widen slippage so compliance cannot be rejected
    let maxSlip: number;
    if (depthUsdc <= 0) {
      if (!urgent) return null;
      maxSlip = URGENT_MAX_SLIPPAGE_BPS;
    } else if (urgent && criticalDeadline) {
      maxSlip = URGENT_MAX_SLIPPAGE_BPS;
    } else {
      const rtBps = estimateRoundTripBps(targetUsdc, depthUsdc, this.feeBps, this.slippageBps);
      maxSlip = urgent
        ? clampSlippageBps(Math.max(1200, rtBps + 600))
        : clampSlippageBps(Math.min(1200, Math.max(200, rtBps + 180)));
    }

    return buildSafeBuyOrder(state, this.symbol, desiredUnits, maxSlip);
  }
}
