// Exact BigInt replica of the agent-fun/bars-replay/v1 market model for local unit, adversarial,
// and out-of-sample stress verification. Supports both strict mode and adversarial fault injection.

import { createHash } from 'node:crypto';
import {
  BPS,
  BarsState,
  PROTOCOL,
  USDC_RAW,
  type Bar,
  type Batch,
  type Bot,
  type Done,
  type Fill,
  type Hello,
  type Order,
  type RejectReason,
} from '../vendor/makefun-bars.ts';

export interface SimBarInput {
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

export interface SimOptions {
  feeMultiplier?: number;
  warmupBars?: number;
  seed?: string;
  feeBps?: number;
  slippageBps?: number;
  minNotionalUnits?: string;
  startQuoteUnits?: string;
  /** Allow injecting corrupt/zero-price/zero-depth bars into wire batches for adversarial testing. */
  allowCorruptWire?: boolean;
  /** Optional map of batch seq -> raw Bar override (used to inject corrupt bars on specific seqs). */
  corruptWireOverrides?: Map<number, Bar[]>;
}

export interface SimResult {
  netPnlUsdc: number;
  netPnlQuoteUnits: bigint;
  returnPct: number;
  maxDrawdownPct: number;
  sharpePerBar: number;
  trades: number;
  rejected: number;
  rejectReasons: Record<string, number>;
  finalCashUnits: bigint;
  actionLogSha256: string;
  replies: Array<{ seq: number; orders: Order[] }>;
  fills: Fill[];
  compliant: boolean;
}

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const tmp = y;
    y = x % y;
    x = tmp;
  }
  return x === 0n ? 1n : x;
}

class ConstantProductPool {
  private readonly yn: bigint;
  private readonly yd: bigint;
  private readonly kn: bigint;
  private readonly kd: bigint;
  private readonly unit: bigint;

  private constructor(yn: bigint, yd: bigint, kn: bigint, kd: bigint, unit: bigint) {
    const g = gcd(yn, yd);
    this.yn = yn / g;
    this.yd = yd / g;
    this.kn = kn;
    this.kd = kd;
    this.unit = unit;
  }

  static of(depth: readonly bigint[], quoteScale: number): ConstantProductPool {
    const d = depth.map((x) => (x < 1n ? 1n : x) * 10n ** BigInt(quoteScale));
    const prod = d.reduce((p, x) => p * x, 1n);
    const sum = d
      .map((_, i) => d.reduce((p, x, j) => (j === i ? p : p * x), 1n))
      .reduce((s, x) => s + x, 0n);
    const g = gcd(prod, sum);
    return new ConstantProductPool(
      prod / g,
      sum / g,
      (prod / g) ** 2n,
      (sum / g) ** 2n,
      USDC_RAW,
    );
  }

  buy(spend: bigint): { num: bigint; den: bigint; after: ConstantProductPool } {
    const yn2 = this.yn + spend * this.unit * this.yd;
    return {
      num: this.yn * yn2 * this.kd,
      den: this.yd * this.yd * this.kn,
      after: new ConstantProductPool(yn2, this.yd, this.kn, this.kd, this.unit),
    };
  }

  sell(value: bigint): { num: bigint; den: bigint; after: ConstantProductPool } {
    const t = this.kn * this.yd + value * this.unit * this.yn * this.kd;
    return {
      num: t * this.yd,
      den: this.kd * this.yn * this.yn,
      after: new ConstantProductPool(this.kn * this.yn, t, this.kn, this.kd, this.unit),
    };
  }
}

function assetValue(
  qty: bigint,
  price: bigint,
  quoteScale: number,
  priceScale: number,
  qtyScale: number,
): bigint {
  return (qty * price * 10n ** BigInt(quoteScale)) / 10n ** BigInt(qtyScale + priceScale);
}

export function buildHello(firstCloseMs: number, opts: SimOptions = {}): Hello {
  const hello: Hello = {
    type: 'hello',
    protocol: PROTOCOL,
    seed: opts.seed ?? '6897612535392685546',
    symbols: [
      {
        symbol: 'CBBTC',
        mint: 'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij',
        price_scale: 5,
        qty_scale: 8,
      },
    ],
    capital: {
      quote: 'USDC',
      quote_scale: 6,
      quote_units: opts.startQuoteUnits ?? '1000000000',
    },
    bar_interval: '1m',
    first_close_ms: firstCloseMs,
    caps: {
      max_open_positions: 1,
      max_orders_per_bar: 16,
      max_weight_bps: 10000,
      shorts: false,
      leverage: false,
    },
    fees: {
      fee_bps: opts.feeBps ?? 4,
      slippage_bps: opts.slippageBps ?? 2,
      min_notional_quote_units: opts.minNotionalUnits ?? '100000000',
    },
    latency_bars: 1,
  };
  if (opts.warmupBars !== undefined && opts.warmupBars > 0) {
    hello.warmup_bars = opts.warmupBars;
  }
  return hello;
}

/**
 * Run a Bot instance in exact lockstep over a sequence of bar slots (null entry = missing bar gap).
 */
export async function runSim(
  slots: ReadonlyArray<SimBarInput | null>,
  bot: Bot,
  opts: SimOptions = {},
): Promise<SimResult> {
  const stepMs = 60_000;
  let firstBarT = 1_796_200_060_000;
  for (let i = 0; i < slots.length; i++) {
    if (slots[i] !== null) {
      firstBarT = slots[i]!.t - i * stepMs;
      break;
    }
  }

  const hello = buildHello(firstBarT, opts);
  const state = new BarsState(hello);
  await bot.onHello?.(state);

  const sym = 'CBBTC';
  const priceScale = 5;
  const qtyScale = 8;
  const quoteScale = 6;
  const warm = hello.warmup_bars ?? 0;
  const mult = opts.feeMultiplier ?? 1;
  const feeBps = BigInt(Math.min(10_000, hello.fees.fee_bps * mult));
  const slipBps = BigInt(hello.fees.slippage_bps);
  const minNotional = BigInt(hello.fees.min_notional_quote_units);
  const startCash = BigInt(hello.capital.quote_units);

  let cash = startCash;
  let qty = 0n;
  let cost = 0n;
  let lastClose: bigint | null = null;
  let lastCloseDepth: bigint[] = [1_000_000_000_000n];
  let trades = 0;
  let rejected = 0;
  const rejectReasons: Record<string, number> = {};
  const usedIds = new Set<string>();
  const allFills: Fill[] = [];
  const replies: Array<{ seq: number; orders: Order[] }> = [];
  const equityCurve: number[] = [];

  interface PendingOrder {
    order: Order;
    decidedBar: number;
    fillBar: number;
    reject: RejectReason | null;
    closeRef: bigint | null;
  }
  let pending: PendingOrder[] = [];

  const recordReject = (p: PendingOrder, reason: RejectReason): Fill => {
    rejected += 1;
    rejectReasons[reason] = (rejectReasons[reason] ?? 0) + 1;
    const f: Fill = {
      client_id: p.order.client_id,
      symbol: p.order.symbol,
      side: p.order.side,
      status: 'rejected',
      reason,
      decided_bar: p.decidedBar,
      fill_bar: p.fillBar,
      price: '0',
      qty: '0',
      notional_quote_units: '0',
      fee_quote_units: '0',
    };
    allFills.push(f);
    return f;
  };

  for (let seq = 0; seq < slots.length; seq++) {
    const t = firstBarT + seq * stepMs;
    const raw = slots[seq] ?? null;

    if (seq === warm) {
      equityCurve.push(Number(cash) / 1e6);
    }

    // 1. Resolve previous bar's orders at this bar's open
    const batchFills: Fill[] = [];
    let pool: ConstantProductPool | null = null;
    if (raw !== null) {
      const oDepthBi = raw.o_depth.map((d) => BigInt(d));
      if (oDepthBi.every((d) => d > 0n) && BigInt(raw.o) > 0n) {
        pool = ConstantProductPool.of(oDepthBi, quoteScale);
      }
    }

    for (const p of pending) {
      if (p.reject !== null) {
        batchFills.push(recordReject(p, p.reject));
        continue;
      }
      if (raw === null || pool === null) {
        batchFills.push(recordReject(p, 'no_bar'));
        continue;
      }
      const openBi = BigInt(raw.o);
      if (openBi <= 0n) {
        batchFills.push(recordReject(p, 'no_bar'));
        continue;
      }
      const closeRef = p.closeRef!;
      const maxSlip = BigInt(p.order.max_slippage_bps);

      if (p.order.side === 'buy') {
        const notional = BigInt(p.order.notional_quote_units);
        const spend = (notional * (BPS - feeBps)) / BPS;
        const m = pool.buy(spend);
        const fillPrice = (openBi * (BPS + slipBps) * m.num) / (BPS * m.den);
        if (fillPrice * BPS > closeRef * (BPS + maxSlip)) {
          batchFills.push(recordReject(p, 'max_slippage'));
          continue;
        }
        const fillQty =
          (spend * 10n ** BigInt(qtyScale + priceScale)) / (fillPrice * 10n ** BigInt(quoteScale));
        if (fillQty === 0n) {
          batchFills.push(recordReject(p, 'zero_amount'));
          continue;
        }
        pool = m.after;
        cash -= notional;
        qty += fillQty;
        cost += notional;
        trades += 1;
        const f: Fill = {
          client_id: p.order.client_id,
          symbol: sym,
          side: 'buy',
          status: 'filled',
          reason: null,
          decided_bar: p.decidedBar,
          fill_bar: p.fillBar,
          price: fillPrice.toString(),
          qty: fillQty.toString(),
          notional_quote_units: notional.toString(),
          fee_quote_units: (notional - spend).toString(),
        };
        allFills.push(f);
        batchFills.push(f);
      } else {
        const sellQty = BigInt(p.order.qty);
        const refVal = assetValue(sellQty, openBi, quoteScale, priceScale, qtyScale);
        const m = pool.sell(refVal);
        const slipped = (openBi * (BPS - slipBps) * m.den) / (BPS * m.num);
        const fillPrice = slipped < 1n ? 1n : slipped;
        if (fillPrice * BPS < closeRef * (BPS - maxSlip)) {
          batchFills.push(recordReject(p, 'max_slippage'));
          continue;
        }
        const gross = assetValue(sellQty, fillPrice, quoteScale, priceScale, qtyScale);
        const proceeds = (gross * (BPS - feeBps)) / BPS;
        pool = m.after;
        cash += proceeds;
        cost = (cost * (qty - sellQty)) / qty;
        qty -= sellQty;
        trades += 1;
        const f: Fill = {
          client_id: p.order.client_id,
          symbol: sym,
          side: 'sell',
          status: 'filled',
          reason: null,
          decided_bar: p.decidedBar,
          fill_bar: p.fillBar,
          price: fillPrice.toString(),
          qty: sellQty.toString(),
          notional_quote_units: proceeds.toString(),
          fee_quote_units: (gross - proceeds).toString(),
        };
        allFills.push(f);
        batchFills.push(f);
      }
    }
    pending = [];

    // 2. Bar closes and mark-to-market equity updates
    let wireBars: Bar[] = [];
    if (opts.corruptWireOverrides?.has(seq)) {
      wireBars = opts.corruptWireOverrides.get(seq)!;
    } else if (raw !== null) {
      const cBi = BigInt(raw.c);
      if (cBi > 0n) {
        lastClose = cBi;
        const cDepthBi = raw.c_depth.map((d) => BigInt(d));
        if (cDepthBi.every((d) => d > 0n)) lastCloseDepth = cDepthBi;
      }
      wireBars = [
        {
          symbol: sym,
          t: raw.t,
          o: raw.o,
          h: raw.h,
          l: raw.l,
          c: raw.c,
          v: raw.v,
          o_depth: [...raw.o_depth],
          c_depth: [...raw.c_depth],
        },
      ];
    }

    const eqBi =
      cash +
      (qty > 0n && lastClose !== null
        ? assetValue(qty, lastClose, quoteScale, priceScale, qtyScale)
        : 0n);

    if (seq >= warm) {
      equityCurve.push(Number(eqBi) / 1e6);
    }

    const batch: Batch = {
      type: 'batch',
      seq,
      t,
      bars: wireBars,
      fills: batchFills,
      account: {
        cash_quote_units: cash.toString(),
        positions:
          qty > 0n
            ? [{ symbol: sym, qty: qty.toString(), cost_quote_units: cost.toString() }]
            : [],
        equity_quote_units: eqBi.toString(),
      },
    };

    state.applyBatch(batch);
    const orders = state.toOrders(await bot.onBatch(state, batch));
    state.recordOrders(orders);
    replies.push({ seq, orders });

    // 3. Decision-time validation (exact order from sim/bars/engine.ts)
    const isLast = seq === slots.length - 1;
    let buysThisBar = 0n;
    let soldThisBar = 0n;
    const maxWeightBps = BigInt(hello.caps.max_weight_bps);

    orders.forEach((order, index) => {
      const written = BigInt(order.side === 'buy' ? order.notional_quote_units : order.qty);
      let reject: RejectReason | null = null;
      if (index >= hello.caps.max_orders_per_bar) reject = 'max_orders_per_bar';
      else if (usedIds.has(order.client_id)) reject = 'duplicate_client_id';
      else if (order.symbol !== sym) reject = 'not_in_universe';
      else if (written === 0n) reject = 'zero_amount';
      else if (seq < warm) reject = 'warmup';
      else if (isLast) reject = 'after_end';
      else if (lastClose === null) reject = 'no_bar';
      else if (order.side === 'buy') {
        const cashLeft = cash - buysThisBar;
        const heldVal = assetValue(qty, lastClose, quoteScale, priceScale, qtyScale);
        if (written < minNotional) reject = 'below_min_notional';
        else if (written > cashLeft) reject = 'insufficient_cash';
        else if ((heldVal + buysThisBar + written) * BPS > maxWeightBps * eqBi) reject = 'max_weight';
        if (reject === null) buysThisBar += written;
      } else {
        const available = qty - soldThisBar;
        if (written > available) reject = 'insufficient_position';
        else if (
          written !== available &&
          assetValue(written, lastClose, quoteScale, priceScale, qtyScale) < minNotional
        ) {
          reject = 'below_min_notional';
        }
        if (reject === null) soldThisBar += written;
      }
      usedIds.add(order.client_id);
      pending.push({
        order,
        decidedBar: t,
        fillBar: t + stepMs,
        reject,
        closeRef: lastClose,
      });
    });
  }

  // Final rejections (after_end) & flatten open position at last valid close
  for (const p of pending) {
    if (p.reject !== null) recordReject(p, p.reject);
  }
  if (qty > 0n && lastClose !== null) {
    const pool = ConstantProductPool.of(lastCloseDepth, quoteScale);
    const refVal = assetValue(qty, lastClose, quoteScale, priceScale, qtyScale);
    const m = pool.sell(refVal);
    const slipped = (lastClose * (BPS - slipBps) * m.den) / (BPS * m.num);
    const fillPrice = slipped < 1n ? 1n : slipped;
    const gross = assetValue(qty, fillPrice, quoteScale, priceScale, qtyScale);
    const proceeds = (gross * (BPS - feeBps)) / BPS;
    cash += proceeds;
    qty = 0n;
    cost = 0n;
  }
  equityCurve.push(Number(cash) / 1e6);

  const done: Done = {
    type: 'done',
    seq: slots.length,
    reason: 'end_of_data',
    account: {
      cash_quote_units: cash.toString(),
      positions: [],
      equity_quote_units: cash.toString(),
    },
  };
  state.applyDone(done);
  await bot.onDone?.(state, done);

  // Metrics
  let peak = equityCurve[0] ?? 1000;
  let maxDd = 0;
  const rets: number[] = [];
  for (let i = 0; i < equityCurve.length; i++) {
    const e = equityCurve[i]!;
    if (e > peak) peak = e;
    const dd = peak > 0 ? (peak - e) / peak : 0;
    if (dd > maxDd) maxDd = dd;
    if (i > 0 && equityCurve[i - 1]! > 0) {
      rets.push((e - equityCurve[i - 1]!) / equityCurve[i - 1]!);
    }
  }
  let sharpe = 0;
  if (rets.length > 1) {
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
    const sd = Math.sqrt(variance);
    if (sd > 0) sharpe = mean / sd;
  }

  const netPnlUnits = cash - startCash;
  const netPnlUsdc = Number(netPnlUnits) / 1e6;
  const actionLogSha256 = createHash('sha256')
    .update(JSON.stringify(replies))
    .digest('hex');

  return {
    netPnlUsdc,
    netPnlQuoteUnits: netPnlUnits,
    returnPct: (Number(netPnlUnits) / Number(startCash)) * 100,
    maxDrawdownPct: maxDd * 100,
    sharpePerBar: sharpe,
    trades,
    rejected,
    rejectReasons,
    finalCashUnits: cash,
    actionLogSha256,
    replies,
    fills: allFills,
    compliant: trades >= 20 && maxDd <= 0.25,
  };
}
