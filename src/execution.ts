// Exact BigInt order-sizing, friction estimation, and guardrail-safe wire builders for bars-replay/v1.

import { BPS, type BarsState, type BuyInput, type SellInput } from '../vendor/makefun-bars.ts';

export const URGENT_MAX_SLIPPAGE_BPS = 10_000;

/** Clamp an integer slippage limit to the protocol's [0, 10000] range. */
export function clampSlippageBps(bps: number): number {
  if (!Number.isFinite(bps)) return URGENT_MAX_SLIPPAGE_BPS;
  const rounded = Math.ceil(bps);
  if (rounded < 0) return 0;
  if (rounded > URGENT_MAX_SLIPPAGE_BPS) return URGENT_MAX_SLIPPAGE_BPS;
  return rounded;
}

/** Convert USDC floating amount to integer quote units at hello.capital.quote_scale. */
export function usdcToQuoteUnits(usdc: number, quoteScale: number): bigint {
  if (!Number.isFinite(usdc) || usdc <= 0) return 0n;
  const factor = 10 ** quoteScale;
  return BigInt(Math.floor(usdc * factor));
}

/** Convert integer quote units to USDC floating amount for signal/sizing math. */
export function quoteUnitsToUsdc(units: bigint, quoteScale: number): number {
  return Number(units) / 10 ** quoteScale;
}

/**
 * Estimate total round-trip execution friction in bps for a trade of `notionalUsdc` against
 * effective close depth `depthUsdc`, using the live hello fee & slippage parameters.
 * Returns 10,000 bps on degenerate/zero depth so discretionary entries automatically stand aside.
 */
export function estimateRoundTripBps(
  notionalUsdc: number,
  depthUsdc: number,
  feeBps: number,
  slippageBps: number,
): number {
  if (!Number.isFinite(notionalUsdc) || notionalUsdc <= 0) return 10_000;
  if (!Number.isFinite(depthUsdc) || depthUsdc <= 0) return 10_000;
  const impactOneSideBps = (notionalUsdc / depthUsdc) * 10_000;
  return 2.0 * (feeBps + slippageBps + impactOneSideBps);
}

/**
 * Build a validated buy order guaranteed to pass decision-time checks (min_notional,
 * insufficient_cash, max_weight, zero_amount, valid slippage). Returns null if no safe buy exists.
 */
export function buildSafeBuyOrder(
  state: BarsState,
  symbol: string,
  desiredQuoteUnits: bigint,
  maxSlippageBps: number,
): BuyInput | null {
  const close = state.close(symbol);
  const symSpec = state.symbols.get(symbol);
  if (close === null || close <= 0n || symSpec === undefined) return null;

  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const maxWeightBps = BigInt(state.hello.caps.max_weight_bps);
  const heldQty = state.positions.get(symbol)?.qty ?? 0n;
  const heldValue = state.value(symbol, heldQty, close);

  // Enforce exact engine weight-cap inequality: (heldValue + notional) * 10000 <= maxWeightBps * equity
  const maxTotalVal = (maxWeightBps * state.equity) / BPS;
  const weightRoom = maxTotalVal > heldValue ? maxTotalVal - heldValue : 0n;

  let notional = desiredQuoteUnits;
  if (notional > state.cash) notional = state.cash;
  if (notional > weightRoom) notional = weightRoom;

  // Step down if integer boundary somehow exceeds exact product check
  while (notional > 0n && (heldValue + notional) * BPS > maxWeightBps * state.equity) {
    notional -= 1n;
  }

  if (notional <= 0n || notional < minNotional) return null;

  // Confirm buy will not truncate to 0 asset qty even under max slippage
  const feeBps = BigInt(state.hello.fees.fee_bps);
  const spend = (notional * (BPS - feeBps)) / BPS;
  if (spend <= 0n) return null;
  const maxFillPrice = (close * (BPS + BigInt(clampSlippageBps(maxSlippageBps)))) / BPS + 1n;
  const estQty =
    (spend * 10n ** BigInt(symSpec.qty_scale + symSpec.price_scale)) /
    (maxFillPrice * 10n ** BigInt(state.hello.capital.quote_scale));
  if (estQty <= 0n) return null;

  return {
    side: 'buy',
    symbol,
    notional_quote_units: notional,
    max_slippage_bps: clampSlippageBps(maxSlippageBps),
  };
}

/**
 * Build an exact full-liquidation sell order for the entire held position (always legal even if
 * value < min_notional, because amount === available).
 */
export function buildFullSellOrder(
  state: BarsState,
  symbol: string,
  maxSlippageBps: number,
): SellInput | null {
  const heldQty = state.positions.get(symbol)?.qty ?? 0n;
  if (heldQty <= 0n) return null;
  if (state.close(symbol) === null) return null;
  return {
    side: 'sell',
    symbol,
    qty: heldQty,
    max_slippage_bps: clampSlippageBps(maxSlippageBps),
  };
}

/**
 * Depth-aware liquidation exit: on normal pools executes a 1-bar full sell; if pool depth has
 * collapsed such that a single-bar dump incurs >= 300 bps constant-product impact (heldVal / depth >= 3%),
 * TWAP-splits ~50% across 2 consecutive fresh pool bars to cut price impact roughly in half.
 */
export function buildDepthAwareExitOrder(
  state: BarsState,
  symbol: string,
  depthUsdc: number,
  maxSlippageBps: number,
): SellInput | null {
  const heldQty = state.positions.get(symbol)?.qty ?? 0n;
  const close = state.close(symbol);
  if (heldQty <= 0n || close === null) return null;

  if (close > 0n && Number.isFinite(depthUsdc) && depthUsdc > 0) {
    const quoteScale = state.hello.capital.quote_scale;
    const heldValUnits = state.value(symbol, heldQty, close);
    const heldValUsdc = quoteUnitsToUsdc(heldValUnits, quoteScale);
    const minNotionalUnits = BigInt(state.hello.fees.min_notional_quote_units);
    const splitBufferUnits = usdcToQuoteUnits(10, quoteScale);
    const remainBufferUnits = usdcToQuoteUnits(2, quoteScale);
    const impactRatio = heldValUsdc / depthUsdc;
    if (impactRatio >= 0.03 && heldValUnits >= minNotionalUnits * 2n + splitBufferUnits) {
      const halfUnits = heldValUnits / 2n;
      const partial = buildSafePartialSellOrder(
        state,
        symbol,
        halfUnits,
        minNotionalUnits + remainBufferUnits,
        maxSlippageBps,
      );
      if (partial !== null) return partial;
    }
  }

  return buildFullSellOrder(state, symbol, maxSlippageBps);
}

/**
 * Build a validated partial-trim sell order using exact BigInt valuation so that:
 *   1. state.value(symbol, sellQty) >= max(minNotional, targetQuoteUnits)
 *   2. sellQty < heldQty
 *   3. state.value(symbol, heldQty - sellQty) >= minRemainingQuoteUnits
 * Returns null if the position cannot be cleanly partial-trimmed.
 */
export function buildSafePartialSellOrder(
  state: BarsState,
  symbol: string,
  targetQuoteUnits: bigint,
  minRemainingQuoteUnits: bigint,
  maxSlippageBps: number,
): SellInput | null {
  const heldQty = state.positions.get(symbol)?.qty ?? 0n;
  const close = state.close(symbol);
  const symSpec = state.symbols.get(symbol);
  if (heldQty <= 0n || close === null || close <= 0n || symSpec === undefined) return null;

  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const floorQuote = targetQuoteUnits > minNotional ? targetQuoteUnits : minNotional;

  const scaleNum = 10n ** BigInt(symSpec.qty_scale + symSpec.price_scale);
  const scaleDen = close * 10n ** BigInt(state.hello.capital.quote_scale);
  if (scaleDen <= 0n) return null;

  // Ceil division so state.value(symbol, sellQty) >= floorQuote
  let sellQty = (floorQuote * scaleNum + scaleDen - 1n) / scaleDen;
  while (sellQty < heldQty && state.value(symbol, sellQty, close) < floorQuote) {
    sellQty += 1n;
  }

  if (sellQty <= 0n || sellQty >= heldQty) return null;
  if (state.value(symbol, sellQty, close) < minNotional) return null;
  if (state.value(symbol, heldQty - sellQty, close) < minRemainingQuoteUnits) return null;

  return {
    side: 'sell',
    symbol,
    qty: sellQty,
    max_slippage_bps: clampSlippageBps(maxSlippageBps),
  };
}
