// Core types and immutable configuration for the StrataScalp 1-minute cbBTC scalp engine.

export type PositionMode = 'REVERT' | 'TREND' | 'PACE';
export type PaceStyle = 'IMP' | 'DIP';

export interface BarSample {
  readonly t: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  /** Effective quote-side depth in USDC (harmonic combination across hops if multi-hop). */
  readonly closeDepthUsdc: number;
  readonly openDepthUsdc: number;
}

export interface SignalSnapshot {
  readonly barCount: number;
  readonly close: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly depthUsdc: number;
  readonly bodyBps: number;
  readonly barRangeBps: number;
  /** Close Location Value in [0, 1]; 0.5 on flat bars. */
  readonly clv: number;
  /** Fast and slow blended Parkinson + close-to-close volatility (bps per minute). */
  readonly sigmaFastBps: number;
  readonly sigmaSlowBps: number;
  /** Adaptive local-linear Kalman innovation z-score and velocity t-statistic. */
  readonly kfInnovZ: number;
  readonly kfVelTStat: number;
  readonly emaFast: number;
  readonly emaMid: number;
  /** Lo-MacKinlay Variance Ratio VR(50, 8). */
  readonly vr8: number;
  /** Kaufman Signed Efficiency Ratios over multiple horizons in [-1, 1]. */
  readonly ser20: number;
  readonly ser25: number;
  readonly ser35: number;
  readonly ser45: number;
  readonly ser60: number;
  readonly ret3Bps: number;
  readonly ret5Bps: number;
  readonly ret20Bps: number;
  readonly priorDrift25Bps: number;
  readonly drop10FromHighBps: number;
  readonly range20Bps: number;
  readonly posIn20Range: number;
  /** Expanding-to-rolling Donchian breakout window and statistics. */
  readonly donchianWin: number;
  readonly donchianHighPrev: number;
  readonly donchianRetBps: number;
  readonly lowExitShort: number;
  readonly lowExitWide: number;
  /** Gap in bars since the previous valid bar (1 under normal contiguous bars). */
  readonly gapBars: number;
}

export interface StrataConfig {
  /** Target realized filled trades inside a 240-bar race window (authoritative fills only). */
  readonly targetTrades: number;
  /** Scored bar sequence by which compliance pacing aims to have completed all targetTrades. */
  readonly complianceDeadlineSeq: number;
  /** Latest scored bar on which hard compliance pacing may still submit an order. */
  readonly complianceHardStopSeq: number;
  /** Drawdown threshold to halve discretionary alpha position sizes. */
  readonly softDrawdownThrottle: number;
  /** Drawdown threshold to liquidate discretionary positions and pause alpha entries. */
  readonly hardDrawdownHalt: number;
  /** Donchian expanding-to-rolling entry lookback cap. */
  readonly donchianEntryMaxWin: number;
  /** Minimum Donchian lookback return (bps) required for TREND entry. */
  readonly trendMinRetBps: number;
  /** Maximum 20-bar surge (bps) to avoid chasing parabolic blowoff tops. */
  readonly trendMaxRet20Bps: number;
  /** Minimum Lo-MacKinlay VR(50, 8) required for TREND entry. */
  readonly trendMinVr8: number;
  /** Minimum 35-bar Kaufman Signed Efficiency Ratio required for TREND entry. */
  readonly trendMinSer35: number;
  /** Minimum unrealized gain (bps) on tranche 1 before adding tranche 2. */
  readonly trendTranche2GainBps: number;
  /** Maximum estimated round-trip friction (bps) permitted for discretionary TREND entries. */
  readonly maxTrendRtCostBps: number;
  /** Maximum estimated round-trip friction (bps) permitted for discretionary REVERT entries. */
  readonly maxRevertRtCostBps: number;
  /** Base notional size (USDC) for REVERT entries before risk/depth/loss-streak scaling. */
  readonly revertBaseUsdc: number;
  /** Base notional size (USDC) for TREND tranche 1 before risk/depth/loss-streak scaling. */
  readonly trendTranche1Usdc: number;
  /** Base notional size (USDC) for TREND tranche 2 (subject to keeping cash reserve). */
  readonly trendTranche2Usdc: number;
  /** Cash reserve (USDC) retained on tranche-2 scale-in so reload/compliance never starves. */
  readonly trendCashReserveUsdc: number;
  /** Minimum notional safety cushion (USDC) above hello.fees.min_notional_quote_units. */
  readonly paceNotionalBufferUsdc: number;
}

export const DEFAULT_CONFIG: StrataConfig = Object.freeze({
  targetTrades: 20,
  complianceDeadlineSeq: 224,
  complianceHardStopSeq: 239,
  softDrawdownThrottle: 0.03,
  hardDrawdownHalt: 0.08,
  donchianEntryMaxWin: 110,
  trendMinRetBps: 51.0,
  trendMaxRet20Bps: 93.0,
  trendMinVr8: 1.01,
  trendMinSer35: 0.16,
  trendTranche2GainBps: 9.0,
  maxTrendRtCostBps: 32.0,
  maxRevertRtCostBps: 36.0,
  revertBaseUsdc: 520.0,
  trendTranche1Usdc: 440.0,
  trendTranche2Usdc: 440.0,
  trendCashReserveUsdc: 115.0,
  paceNotionalBufferUsdc: 1.5,
});
