// Causal online signal filters: sanitized bar parsing, 2-state local-linear Kalman filter,
// blended Parkinson/close volatility, Lo-MacKinlay Variance Ratio, and Kaufman Signed Efficiency.

import type { Bar } from '../vendor/makefun-bars.ts';
import type { BarSample, SignalSnapshot } from './types.ts';

const FOUR_LN_2 = 4.0 * Math.LN2;
const MIN_INST_VAR = 0.00012 * 0.00012;
const MIN_SIGMA_BPS = 1.8;
const HISTORY_CAP = 140;

/** Combine multi-hop pool depths (USDC raw units, 1e6 per USDC) into effective harmonic USDC depth. */
export function effectiveDepthUsdc(hops: readonly string[] | undefined): number {
  if (!Array.isArray(hops) || hops.length === 0) return 0;
  let invSum = 0;
  for (let i = 0; i < hops.length; i++) {
    const raw = hops[i];
    if (typeof raw !== 'string') return 0;
    let bi: bigint;
    try {
      bi = BigInt(raw);
    } catch {
      return 0;
    }
    if (bi <= 0n) return 0;
    const usdc = Number(bi) / 1e6;
    if (!Number.isFinite(usdc) || usdc <= 0) return 0;
    invSum += 1.0 / usdc;
  }
  if (!Number.isFinite(invSum) || invSum <= 0) return 0;
  return 1.0 / invSum;
}

/** Parse and strictly validate an incoming wire bar; returns null on corrupt or zero prices. */
export function parseBarSample(bar: Bar, priceScale: number): BarSample | null {
  const denom = 10 ** priceScale;
  if (!Number.isFinite(denom) || denom <= 0) return null;

  let oBi: bigint;
  let hBi: bigint;
  let lBi: bigint;
  let cBi: bigint;
  try {
    oBi = BigInt(bar.o);
    hBi = BigInt(bar.h);
    lBi = BigInt(bar.l);
    cBi = BigInt(bar.c);
  } catch {
    return null;
  }

  if (oBi <= 0n || hBi <= 0n || lBi <= 0n || cBi <= 0n) return null;
  if (hBi < lBi || hBi < oBi || hBi < cBi || lBi > oBi || lBi > cBi) return null;

  const open = Number(oBi) / denom;
  const high = Number(hBi) / denom;
  const low = Number(lBi) / denom;
  const close = Number(cBi) / denom;
  if (
    !Number.isFinite(open) ||
    !Number.isFinite(high) ||
    !Number.isFinite(low) ||
    !Number.isFinite(close) ||
    open <= 0 ||
    high <= 0 ||
    low <= 0 ||
    close <= 0
  ) {
    return null;
  }

  const closeDepthUsdc = effectiveDepthUsdc(bar.c_depth);
  const openDepthUsdc = effectiveDepthUsdc(bar.o_depth);

  return {
    t: bar.t,
    open,
    high,
    low,
    close,
    closeDepthUsdc,
    openDepthUsdc,
  };
}

/** 2-state local-linear Kalman filter on log-price [level, damped velocity] with gap-aware prediction. */
export class KalmanDriftFilter {
  private x: number | null = null;
  private v = 0;
  private p00 = 1e-5;
  private p01 = 0;
  private p11 = 1e-7;

  update(logPrice: number, obsVar: number, gapBars: number): { innovZ: number; velTStat: number } {
    if (!Number.isFinite(logPrice) || !Number.isFinite(obsVar) || obsVar <= 0) {
      return { innovZ: 0, velTStat: 0 };
    }
    if (this.x === null) {
      this.x = logPrice;
      this.v = 0;
      return { innovZ: 0, velTStat: 0 };
    }

    const dt = Math.max(1, Math.min(10, Math.floor(gapBars)));
    const phi = 0.92;
    const phiPow = phi ** dt;
    // Closed-form integrated velocity displacement over dt steps: sum_{k=0}^{dt-1} phi^k
    const dispMult = dt === 1 ? 1.0 : (1.0 - phiPow) / (1.0 - phi);

    const xPred = this.x + dispMult * this.v;
    const vPred = phiPow * this.v;

    const qPos = obsVar * 0.2 * dt;
    const qVel = obsVar * 0.012 * dt;

    const p00 = this.p00 + 2 * dispMult * this.p01 + dispMult * dispMult * this.p11 + qPos;
    const p01 = phiPow * (this.p01 + dispMult * this.p11);
    const p11 = phiPow * phiPow * this.p11 + qVel;

    const rObs = obsVar * 1.15;
    const s = Math.max(p00 + rObs, 1e-12);
    const k0 = p00 / s;
    const k1 = p01 / s;
    const innov = logPrice - xPred;

    this.x = xPred + k0 * innov;
    this.v = vPred + k1 * innov;
    this.p00 = Math.max(1e-12, (1 - k0) * p00);
    this.p01 = (1 - k0) * p01;
    this.p11 = Math.max(1e-12, p11 - k1 * p01);

    const innovZ = innov / Math.sqrt(s);
    const velTStat = this.v / Math.sqrt(this.p11);
    return {
      innovZ: Number.isFinite(innovZ) ? innovZ : 0,
      velTStat: Number.isFinite(velTStat) ? velTStat : 0,
    };
  }
}

/** Bounded causal indicator engine maintaining OHLC history, volatility, Kalman, VR, and SER. */
export class SignalEngine {
  private readonly opens: number[] = [];
  private readonly highs: number[] = [];
  private readonly lows: number[] = [];
  private readonly closes: number[] = [];
  private readonly kalman = new KalmanDriftFilter();
  private varFast = 0.0005 * 0.0005;
  private varSlow = 0.0005 * 0.0005;
  private emaFast: number | null = null;
  private emaMid: number | null = null;
  private lastValidSeq = -1;
  private totalValidBars = 0;

  push(seq: number, sample: BarSample, donchianMaxWin: number): SignalSnapshot {
    const gapBars = this.lastValidSeq >= 0 ? Math.max(1, seq - this.lastValidSeq) : 1;
    this.lastValidSeq = seq;
    this.totalValidBars += 1;

    const { open, high, low, close, closeDepthUsdc } = sample;
    const prevClose = this.closes.length > 0 ? this.closes[this.closes.length - 1]! : close;

    if (this.closes.length > 0) {
      // Scale squared close-to-close return by 1/gapBars so multi-bar gaps do not distort 1m variance
      const r1 = Math.log(close / prevClose);
      const hl = Math.log(high / low);
      const instVar = 0.65 * ((r1 * r1) / gapBars) + 0.35 * ((hl * hl) / FOUR_LN_2);
      const clampedVar = Math.max(Number.isFinite(instVar) ? instVar : MIN_INST_VAR, MIN_INST_VAR);
      this.varFast = 0.88 * this.varFast + 0.12 * clampedVar;
      this.varSlow = 0.97 * this.varSlow + 0.03 * clampedVar;
    }

    const sigmaFastBps = Math.max(Math.sqrt(this.varFast) * 10_000, MIN_SIGMA_BPS);
    const sigmaSlowBps = Math.max(Math.sqrt(this.varSlow) * 10_000, MIN_SIGMA_BPS);

    const { innovZ: kfInnovZ, velTStat: kfVelTStat } = this.kalman.update(
      Math.log(close),
      this.varFast,
      gapBars,
    );

    if (this.emaFast === null || this.emaMid === null) {
      this.emaFast = close;
      this.emaMid = close;
    } else {
      this.emaFast = 0.8 * this.emaFast + 0.2 * close;
      this.emaMid = 0.92 * this.emaMid + 0.08 * close;
    }

    this.opens.push(open);
    this.highs.push(high);
    this.lows.push(low);
    this.closes.push(close);
    if (this.closes.length > HISTORY_CAP) {
      this.opens.shift();
      this.highs.shift();
      this.lows.shift();
      this.closes.shift();
    }

    const n = this.closes.length;
    const bodyBps = ((close / open) - 1.0) * 10_000;
    const barRangeBps = ((high - low) / open) * 10_000;
    const clv = high > low ? (close - low) / (high - low) : 0.5;

    const ret3Bps = this.retBps(3);
    const ret5Bps = this.retBps(5);
    const ret20Bps = n >= 21 ? this.retBps(20) : ret5Bps;
    const priorDrift25Bps =
      n >= 31 ? ((this.closes[n - 6]! / this.closes[n - 31]!) - 1.0) * 10_000 : 0.0;

    // Drop from prior 10-bar high (excluding current bar)
    let drop10FromHighBps = 0;
    if (n >= 11) {
      let hi10 = 0;
      for (let i = n - 11; i < n - 1; i++) {
        if (this.highs[i]! > hi10) hi10 = this.highs[i]!;
      }
      if (hi10 > 0) drop10FromHighBps = ((close / hi10) - 1.0) * 10_000;
    }

    // 20-bar range & position
    const w20 = Math.min(n, 20);
    let hi20 = 0;
    let lo20 = Infinity;
    for (let i = n - w20; i < n; i++) {
      if (this.highs[i]! > hi20) hi20 = this.highs[i]!;
      if (this.lows[i]! < lo20) lo20 = this.lows[i]!;
    }
    const range20Bps = lo20 > 0 && Number.isFinite(lo20) ? ((hi20 / lo20) - 1.0) * 10_000 : 0;
    const posIn20Range = hi20 > lo20 ? (close - lo20) / (hi20 - lo20) : 0.5;

    // Expanding-to-rolling Donchian channel (previous w bars, excluding current bar)
    const donchianWin = Math.max(0, Math.min(n - 1, donchianMaxWin));
    let donchianHighPrev = Infinity;
    let donchianRetBps = 0;
    if (donchianWin >= 1) {
      let hi = 0;
      for (let i = n - donchianWin - 1; i < n - 1; i++) {
        if (this.highs[i]! > hi) hi = this.highs[i]!;
      }
      donchianHighPrev = hi;
      const baseClose = this.closes[n - donchianWin - 1]!;
      if (baseClose > 0) donchianRetBps = ((close / baseClose) - 1.0) * 10_000;
    }

    const lowExitShort = this.minLow(28);
    const lowExitWide = this.minLow(40);

    return {
      barCount: this.totalValidBars,
      close,
      open,
      high,
      low,
      depthUsdc: closeDepthUsdc,
      bodyBps,
      barRangeBps,
      clv,
      sigmaFastBps,
      sigmaSlowBps,
      kfInnovZ,
      kfVelTStat,
      emaFast: this.emaFast,
      emaMid: this.emaMid,
      vr8: this.varianceRatio(50, 8),
      ser20: this.signedEfficiency(20),
      ser25: this.signedEfficiency(25),
      ser35: this.signedEfficiency(35),
      ser45: this.signedEfficiency(45),
      ser60: this.signedEfficiency(60),
      ret3Bps,
      ret5Bps,
      ret20Bps,
      priorDrift25Bps,
      drop10FromHighBps,
      range20Bps,
      posIn20Range,
      donchianWin,
      donchianHighPrev,
      donchianRetBps,
      lowExitShort,
      lowExitWide,
      gapBars,
    };
  }

  private retBps(lookback: number): number {
    const n = this.closes.length;
    if (n <= lookback) return 0;
    const prev = this.closes[n - 1 - lookback]!;
    return prev > 0 ? ((this.closes[n - 1]! / prev) - 1.0) * 10_000 : 0;
  }

  private minLow(window: number): number {
    const n = this.lows.length;
    const w = Math.min(n, window);
    let lo = Infinity;
    for (let i = n - w; i < n; i++) {
      if (this.lows[i]! < lo) lo = this.lows[i]!;
    }
    return Number.isFinite(lo) ? lo : 0;
  }

  private signedEfficiency(window: number): number {
    const n = this.closes.length;
    if (n <= window) return 0;
    const net = this.closes[n - 1]! - this.closes[n - 1 - window]!;
    let path = 0;
    for (let i = n - window; i < n; i++) {
      path += Math.abs(this.closes[i]! - this.closes[i - 1]!);
    }
    return path > 1e-12 ? net / path : 0;
  }

  private varianceRatio(window: number, q: number): number {
    const n = this.closes.length;
    const minEffWin = Math.max(24, q * 3);
    if (n - 1 < minEffWin) return 1.0;
    const effWin = Math.min(window, n - 1);
    const start = n - effWin - 1;
    let sum1 = 0;
    const count1 = effWin;
    for (let i = start + 1; i < n; i++) {
      const r = Math.log(this.closes[i]! / this.closes[i - 1]!);
      sum1 += r * r;
    }
    const v1 = sum1 / count1;
    if (v1 < 1e-12) return 1.0;

    let sumQ = 0;
    const countQ = effWin + 1 - q;
    for (let i = start + q; i < n; i++) {
      const rq = Math.log(this.closes[i]! / this.closes[i - q]!);
      sumQ += rq * rq;
    }
    const vq = sumQ / countQ;
    return vq / (q * v1);
  }
}
