// Comprehensive Adversarial, Edge-Case, Causality & Byte-Determinism Test Suite for StrataScalp.
// Run directly on Node 22: node tests/adversarial.test.ts

import assert from 'node:assert/strict';
import { StrataScalpStrategy } from '../src/strategy.ts';
import { effectiveDepthUsdc, parseBarSample } from '../src/filters.ts';
import { buildHello, runSim, type SimBarInput } from './sim-engine.ts';
import { BarsState, type Bar, type Batch, type Fill } from '../vendor/makefun-bars.ts';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeBar(
  seq: number,
  open: number,
  high: number,
  low: number,
  close: number,
  oDepthUsdc = 900_000,
  cDepthUsdc = 900_000,
): SimBarInput {
  const toP = (x: number) => Math.max(1, Math.round(x * 1e5)).toString();
  const toD = (x: number) => Math.max(1, Math.round(x * 1e6)).toString();
  const hi = Math.max(open, high, low, close);
  const lo = Math.min(open, high, low, close);
  return {
    t: 1_796_300_000_000 + (seq + 1) * 60_000,
    o: toP(open),
    h: toP(hi),
    l: toP(lo),
    c: toP(close),
    v: null,
    o_depth: [toD(oDepthUsdc)],
    c_depth: [toD(cDepthUsdc)],
  };
}

function makeSyntheticSeries(
  len: number,
  seed: number,
  opts: { drift?: number; vol?: number; depthUsdc?: number } = {},
): SimBarInput[] {
  const rng = mulberry32(seed);
  const drift = opts.drift ?? 0;
  const vol = opts.vol ?? 0.0006;
  const depth = opts.depthUsdc ?? 900_000;
  const bars: SimBarInput[] = [];
  let p = 60_000;
  for (let i = 0; i < len; i++) {
    const u1 = Math.max(1e-9, rng());
    const u2 = rng();
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    const r = drift + vol * z;
    const o = p;
    const c = o * Math.exp(r);
    const wickUp = Math.abs(vol * 0.4 * rng());
    const wickDn = Math.abs(vol * 0.4 * rng());
    const h = Math.max(o, c) * Math.exp(wickUp);
    const l = Math.min(o, c) * Math.exp(-wickDn);
    bars.push(makeBar(i, o, h, l, c, depth, depth));
    p = c;
  }
  return bars;
}

interface TestCase {
  name: string;
  fn: () => Promise<void>;
}

const tests: TestCase[] = [];
function test(name: string, fn: () => Promise<void>): void {
  tests.push({ name, fn });
}

test('1. Bar parser sanitizes zero prices, inverted high/low, and zero depth cleanly', async () => {
  const zeroBar: Bar = {
    symbol: 'CBBTC',
    t: 1_796_300_060_000,
    o: '0',
    h: '6000000000',
    l: '0',
    c: '0',
    v: null,
    o_depth: ['900000000000'],
    c_depth: ['900000000000'],
  };
  assert.equal(parseBarSample(zeroBar, 5), null, 'zero price bar must return null');

  const invertedBar: Bar = {
    symbol: 'CBBTC',
    t: 1_796_300_060_000,
    o: '6000000000',
    h: '5900000000',
    l: '6100000000',
    c: '6000000000',
    v: null,
    o_depth: ['900000000000'],
    c_depth: ['900000000000'],
  };
  assert.equal(parseBarSample(invertedBar, 5), null, 'inverted high/low must return null');

  const zeroDepthBar: Bar = {
    symbol: 'CBBTC',
    t: 1_796_300_060_000,
    o: '6000000000',
    h: '6001000000',
    l: '5999000000',
    c: '6000500000',
    v: null,
    o_depth: ['0'],
    c_depth: ['0'],
  };
  const parsed = parseBarSample(zeroDepthBar, 5);
  assert.notEqual(parsed, null, 'valid OHLC with zero depth should parse safely with depth=0');
  assert.equal(parsed!.closeDepthUsdc, 0);
  assert.equal(effectiveDepthUsdc(['0']), 0);
  assert.equal(effectiveDepthUsdc(['1000000000', '1000000000']), 500, '2-hop harmonic depth');
});

test('2. Corrupt zero-price and zero-depth wire injections do not crash or DQ a 240-bar race', async () => {
  const series = makeSyntheticSeries(240, 101, { drift: 0.00002, vol: 0.00055 });
  const overrides = new Map<number, Bar[]>();
  overrides.set(25, [
    {
      symbol: 'CBBTC',
      t: series[25]!.t,
      o: '0',
      h: '0',
      l: '0',
      c: '0',
      v: null,
      o_depth: ['0'],
      c_depth: ['0'],
    },
  ]);
  overrides.set(60, [
    {
      symbol: 'CBBTC',
      t: series[60]!.t,
      o: series[60]!.o,
      h: series[60]!.h,
      l: series[60]!.l,
      c: series[60]!.c,
      v: null,
      o_depth: ['0'],
      c_depth: ['0'],
    },
  ]);
  overrides.set(140, [
    {
      symbol: 'CBBTC',
      t: series[140]!.t,
      o: '6000000000',
      h: '5000000000',
      l: '7000000000',
      c: '6000000000',
      v: null,
      o_depth: ['900000000000'],
      c_depth: ['900000000000'],
    },
  ]);

  const res = await runSim(series, new StrataScalpStrategy(), { corruptWireOverrides: overrides });
  assert.equal(res.compliant, true, `must remain compliant (trades=${res.trades}, dd=${res.maxDrawdownPct}%)`);
  assert.ok(res.trades >= 20, `expected >= 20 trades, got ${res.trades}`);
  assert.ok(res.maxDrawdownPct <= 5.0, `unexpectedly high dd ${res.maxDrawdownPct}%`);
});

test('3. Missing bars near race cliff (bars 236..239 ALL missing) still hits >= 20 trades with 0 DQ', async () => {
  const series: Array<SimBarInput | null> = makeSyntheticSeries(240, 202, {
    drift: 0,
    vol: 0.00015,
  });
  // Legal maximum 4 missing bars, worst-case clustered at the very end of the race!
  series[236] = null;
  series[237] = null;
  series[238] = null;
  series[239] = null;

  const res = await runSim(series, new StrataScalpStrategy());
  assert.equal(res.compliant, true, `must pass guardrails even when bars 236..239 drop (trades=${res.trades})`);
  assert.ok(res.trades >= 20, `expected >= 20 trades, got ${res.trades}`);
  assert.equal(res.rejected, 0, `expected 0 rejects, got ${JSON.stringify(res.rejectReasons)}`);
});

test('4. Mid-session 4-bar missing outage during an active open position + late compliance recovery', async () => {
  const series: Array<SimBarInput | null> = makeSyntheticSeries(240, 303, {
    drift: 0.00013,
    vol: 0.00055,
  });
  // Drop 4 consecutive bars mid-window while bot may hold a live position
  series[100] = null;
  series[101] = null;
  series[102] = null;
  series[103] = null;

  const res = await runSim(series, new StrataScalpStrategy());
  assert.equal(res.compliant, true, `must remain compliant across mid-session halt (trades=${res.trades})`);
  assert.ok(res.trades >= 20);
  assert.ok(res.maxDrawdownPct <= 8.0);
});

test('5. Depth collapse ($2M -> $5k) + -12% flash gap right on stop-loss bar NEVER rejects urgent sell', async () => {
  // Build a strong uptrend to trigger a TREND entry around bar 45-70, then slam price -12% AND collapse depth to $5k!
  const bars: SimBarInput[] = [];
  let p = 60_000;
  for (let i = 0; i < 240; i++) {
    let o = p;
    let c = p;
    let dO = 2_000_000;
    let dC = 2_000_000;
    if (i < 80) {
      // Steady uptrend (+0.025% per bar -> +2.0% over 80 bars)
      c = o * 1.00025;
    } else if (i === 80) {
      // Trigger stop breach (-1.2% drop on bar 80 close)
      c = o * 0.988;
      dC = 5_000;
    } else if (i === 81) {
      // Next open (where stop-loss fills!): -12% gap AND $5k collapsed pool depth!
      o = p * 0.88;
      c = o * 0.998;
      dO = 5_000;
      dC = 5_000;
    } else {
      // Recover depth after shock
      c = o * (1 + (i % 2 === 0 ? 0.0001 : -0.0001));
      dO = 800_000;
      dC = 800_000;
    }
    const h = Math.max(o, c) * 1.0001;
    const l = Math.min(o, c) * 0.9999;
    bars.push(makeBar(i, o, h, l, c, dO, dC));
    p = c;
  }

  const res = await runSim(bars, new StrataScalpStrategy());
  // Verify ZERO max_slippage rejections on sells!
  const sellSlipRejects = res.fills.filter(
    (f) => f.side === 'sell' && f.status === 'rejected' && f.reason === 'max_slippage',
  );
  assert.equal(sellSlipRejects.length, 0, 'urgent sell must NEVER be rejected for max_slippage on -12% gap / $5k depth');
  assert.equal(res.compliant, true, `must remain compliant after shock (trades=${res.trades}, dd=${res.maxDrawdownPct}%)`);
  assert.ok(res.maxDrawdownPct < 15.0, `drawdown must remain well below 25%, got ${res.maxDrawdownPct.toFixed(2)}%`);
});

test('6. Warmup bars (hello.warmup_bars = 35): zero warmup rejects and >= 20 scored trades', async () => {
  const series = makeSyntheticSeries(275, 404, { drift: -0.00005, vol: 0.0005 });
  const res = await runSim(series, new StrataScalpStrategy(), { warmupBars: 35 });
  assert.equal(res.rejectReasons.warmup ?? 0, 0, 'zero orders may be emitted during warmup');
  assert.equal(res.compliant, true, `must pass guardrails on scored window (trades=${res.trades})`);
  assert.ok(res.trades >= 20);
  // Check first 35 replies had 0 orders
  for (let i = 0; i < 35; i++) {
    assert.equal(res.replies[i]!.orders.length, 0, `batch ${i} during warmup emitted orders`);
  }
});

test('7. Severe -18% sustained waterfall crash: DD circuit breaker caps drawdown well below 25%', async () => {
  const bars: SimBarInput[] = [];
  let p = 60_000;
  for (let i = 0; i < 240; i++) {
    // 40 bars steady bull, then relentless -18% crash over 60 bars, then flat
    let ret = 0;
    if (i < 45) ret = 0.00025;
    else if (i < 105) ret = -0.0033;
    else ret = (i % 2 === 0 ? 0.0001 : -0.0001);
    const o = p;
    const c = o * Math.exp(ret);
    bars.push(makeBar(i, o, Math.max(o, c) * 1.0003, Math.min(o, c) * 0.9997, c, 900_000, 900_000));
    p = c;
  }

  const res = await runSim(bars, new StrataScalpStrategy());
  assert.equal(res.compliant, true, `must stay compliant in -18% crash (trades=${res.trades}, dd=${res.maxDrawdownPct}%)`);
  assert.ok(res.maxDrawdownPct < 6.0, `expected tightly bounded drawdown < 6%, got ${res.maxDrawdownPct.toFixed(2)}%`);
  assert.equal(res.rejected, 0, `expected 0 rejects, got ${JSON.stringify(res.rejectReasons)}`);
});

test('8. Strict 2-run byte-for-byte determinism across identical replays', async () => {
  const series = makeSyntheticSeries(240, 505, { drift: 0.00009, vol: 0.0007 });
  const r1 = await runSim(series, new StrataScalpStrategy());
  const r2 = await runSim(series, new StrataScalpStrategy());
  assert.equal(r1.actionLogSha256, r2.actionLogSha256, 'two runs must match SHA-256 byte for byte');
  assert.equal(r1.netPnlQuoteUnits, r2.netPnlQuoteUnits);
  assert.equal(r1.trades, r2.trades);
});

test('9. Strict causality / no-lookahead test: truncating future bars produces byte-identical prefix replies', async () => {
  const fullSeries = makeSyntheticSeries(240, 606, { drift: 0.00011, vol: 0.00065 });
  const fullRes = await runSim(fullSeries, new StrataScalpStrategy());

  for (const cut of [40, 95, 160, 215]) {
    const prefixSeries = fullSeries.slice(0, cut);
    const prefixRes = await runSim(prefixSeries, new StrataScalpStrategy());
    assert.equal(
      JSON.stringify(prefixRes.replies),
      JSON.stringify(fullRes.replies.slice(0, cut)),
      `prefix replies up to bar ${cut} must be byte-identical regardless of future bars`,
    );
  }
});

test('10. Zero below_min_notional / max_weight / insufficient_cash rejects on strong bull trend with partial trims', async () => {
  const bars: SimBarInput[] = [];
  let p = 60_000;
  for (let i = 0; i < 240; i++) {
    const o = p;
    const c = o * (1 + (i % 7 === 0 ? -0.0001 : 0.00022));
    bars.push(makeBar(i, o, Math.max(o, c) * 1.0002, Math.min(o, c) * 0.9998, c, 950_000, 950_000));
    p = c;
  }

  const res = await runSim(bars, new StrataScalpStrategy());
  assert.equal(res.compliant, true);
  assert.equal(res.rejected, 0, `expected 0 rejects on bull partial-trim run, got ${JSON.stringify(res.rejectReasons)}`);
  assert.ok(res.netPnlUsdc > 10.0, `expected strong positive PnL on clean +4% bull trend, got $${res.netPnlUsdc.toFixed(2)}`);
});

test('11. Rejected partial trim emits 0 phantom reloads; confirmed trim allows <= 1 reload respecting cash reserve & DD throttle', async () => {
  const driveToTrendTrim = (
    injectTrimOutcome: 'rejected' | 'filled_ok' | 'filled_low_cash' | 'filled_soft_dd',
  ) => {
    const t0 = 1_796_300_000_000;
    const hello = buildHello(t0 + 60_000);
    const state = new BarsState(hello);
    const bot = new StrataScalpStrategy();
    bot.onHello(state);

    let p = 60_000;
    let cash = 1_000_000_000n;
    let qty = 0n;
    let cost = 0n;
    let trimDecidedSeq = -1;
    let pendingOrder: { side: 'buy' | 'sell'; amount: bigint; clientId: string; decidedT: number } | null =
      null;
    let reloadsAfterTrim = 0;

    for (let seq = 0; seq < 95; seq++) {
      const o = p;
      const c = o * 1.00022;
      const bar = makeBar(seq, o, c * 1.0001, o * 0.9999, c, 950_000, 950_000);
      const wireBar: Bar = { symbol: 'CBBTC', ...bar };
      const fills: Fill[] = [];

      if (pendingOrder !== null) {
        const isTargetTrim = trimDecidedSeq >= 0 && pendingOrder.side === 'sell';
        if (isTargetTrim && injectTrimOutcome === 'rejected') {
          fills.push({
            client_id: pendingOrder.clientId,
            symbol: 'CBBTC',
            side: 'sell',
            status: 'rejected',
            reason: 'no_bar',
            decided_bar: pendingOrder.decidedT,
            fill_bar: bar.t,
            price: '0',
            qty: '0',
            notional_quote_units: '0',
            fee_quote_units: '0',
          });
        } else if (pendingOrder.side === 'buy') {
          const pxBi = BigInt(bar.o);
          const fillQty = (pendingOrder.amount * 10n ** 13n) / (pxBi * 10n ** 6n);
          cash -= pendingOrder.amount;
          qty += fillQty;
          cost += pendingOrder.amount;
          fills.push({
            client_id: pendingOrder.clientId,
            symbol: 'CBBTC',
            side: 'buy',
            status: 'filled',
            reason: null,
            decided_bar: pendingOrder.decidedT,
            fill_bar: bar.t,
            price: bar.o,
            qty: fillQty.toString(),
            notional_quote_units: pendingOrder.amount.toString(),
            fee_quote_units: '0',
          });
        } else {
          const pxBi = BigInt(bar.o);
          const proceeds = (pendingOrder.amount * pxBi * 10n ** 6n) / 10n ** 13n;
          cash += proceeds;
          cost = (cost * (qty - pendingOrder.amount)) / qty;
          qty -= pendingOrder.amount;
          fills.push({
            client_id: pendingOrder.clientId,
            symbol: 'CBBTC',
            side: 'sell',
            status: 'filled',
            reason: null,
            decided_bar: pendingOrder.decidedT,
            fill_bar: bar.t,
            price: bar.o,
            qty: pendingOrder.amount.toString(),
            notional_quote_units: proceeds.toString(),
            fee_quote_units: '0',
          });
          if (isTargetTrim && injectTrimOutcome === 'filled_low_cash') {
            // Simulate low remaining cash ($150) where $104 reload would breach $115 trendCashReserveUsdc
            cash = 150_000_000n;
          }
          if (isTargetTrim && injectTrimOutcome === 'filled_soft_dd') {
            // Force >= 3.5% drawdown relative to peak equity
            cash = cash > 60_000_000n ? cash - 60_000_000n : 0n;
          }
        }
        pendingOrder = null;
      }

      const eq = cash + (qty * BigInt(bar.c) * 10n ** 6n) / 10n ** 13n;
      const batch: Batch = {
        type: 'batch',
        seq,
        t: bar.t,
        bars: [wireBar],
        fills,
        account: {
          cash_quote_units: cash.toString(),
          positions:
            qty > 0n
              ? [{ symbol: 'CBBTC', qty: qty.toString(), cost_quote_units: cost.toString() }]
              : [],
          equity_quote_units: eq.toString(),
        },
      };
      state.applyBatch(batch);
      const orders = state.toOrders(bot.onBatch(state, batch));
      state.recordOrders(orders);

      if (orders.length > 0) {
        const ord = orders[0]!;
        if (ord.side === 'sell' && trimDecidedSeq < 0 && BigInt(ord.qty) < qty) {
          trimDecidedSeq = seq;
        } else if (trimDecidedSeq >= 0 && seq > trimDecidedSeq && seq <= trimDecidedSeq + 4 && ord.side === 'buy') {
          reloadsAfterTrim += 1;
        }
        pendingOrder = {
          side: ord.side,
          amount: BigInt(ord.side === 'buy' ? ord.notional_quote_units : ord.qty),
          clientId: ord.client_id,
          decidedT: bar.t,
        };
      }
      p = c;
      if (trimDecidedSeq >= 0 && seq >= trimDecidedSeq + 4) break;
    }

    assert.ok(trimDecidedSeq >= 0, `expected a partial trim order to occur in scenario ${injectTrimOutcome}`);
    return reloadsAfterTrim;
  };

  assert.equal(driveToTrendTrim('rejected'), 0, 'rejected partial trim must trigger 0 phantom reloads');
  assert.equal(driveToTrendTrim('filled_ok'), 1, 'confirmed partial trim must trigger at most 1 reload');
  assert.equal(driveToTrendTrim('filled_low_cash'), 0, 'reload must not breach trendCashReserveUsdc');
  assert.equal(driveToTrendTrim('filled_soft_dd'), 0, 'reload must not fire under softDrawdownThrottle');
});

test('12. Expanding VR(50,8) activates early TREND breakout inside bars 36..50', async () => {
  const bars: SimBarInput[] = [];
  let p = 60_000;
  for (let i = 0; i < 240; i++) {
    const o = p;
    // Smooth +2.2 bps/bar rise -> ~+80 bps by bar 36 with ret20 ~+44 bps (< 93) and VR(35,8) > 1.01
    const c = o * 1.00022;
    bars.push(makeBar(i, o, c * 1.00005, o * 0.99995, c, 950_000, 950_000));
    p = c;
  }

  const res = await runSim(bars, new StrataScalpStrategy());
  const t0 = bars[0]!.t - 60_000;
  const earlyTrendBuys = res.fills.filter((f) => {
    const barIdx = Math.round((f.decided_bar - t0) / 60_000) - 1;
    return (
      f.side === 'buy' &&
      f.status === 'filled' &&
      Number(f.notional_quote_units) >= 300_000_000 &&
      barIdx >= 35 &&
      barIdx <= 49
    );
  });
  assert.ok(
    earlyTrendBuys.length >= 1,
    `expected TREND breakout buy inside bars 36..50 (decided seq 35..49), got ${earlyTrendBuys.length}`,
  );
  assert.equal(res.compliant, true);
  assert.equal(res.rejected, 0);
});

test('13. Early >8% drawdown halt with < 10 trades still finishes >= 20 confirmed trades and 0 rejects', async () => {
  const bars: SimBarInput[] = [];
  let p = 60_000;
  for (let i = 0; i < 240; i++) {
    let o = p;
    let c = p;
    if (i < 48) {
      // Trigger early TREND breakout (~$440 + $440) and hold straight into bar 48 gap
      c = o * 1.00025;
    } else if (i === 48) {
      // Gap down -11% at bar 48 open while holding full TREND size -> forces > 8% portfolio DD with only 2-3 trades!
      o = p * 0.89;
      c = o * 0.995;
    } else if (i < 60) {
      c = o * 0.999;
    } else {
      c = o * (i % 2 === 0 ? 1.0001 : 0.9999);
    }
    bars.push(makeBar(i, o, Math.max(o, c) * 1.0001, Math.min(o, c) * 0.9999, c, 950_000, 950_000));
    p = c;
  }

  const res = await runSim(bars, new StrataScalpStrategy());
  assert.ok(res.maxDrawdownPct >= 8.0, `test setup must trigger >= 8% DD halt, got ${res.maxDrawdownPct.toFixed(2)}%`);
  assert.ok(res.maxDrawdownPct <= 14.0, `DD must remain tightly bounded, got ${res.maxDrawdownPct.toFixed(2)}%`);
  assert.equal(res.compliant, true, `must still finish compliant after early DD halt (trades=${res.trades})`);
  assert.ok(res.trades >= 20, `expected >= 20 trades after early DD halt, got ${res.trades}`);
  assert.equal(res.rejected, 0, `expected 0 rejects after early DD halt, got ${JSON.stringify(res.rejectReasons)}`);

  // Ensure zero discretionary large buys (> $110) occur after bar 55 once DD halt is active
  const t0 = bars[0]!.t - 60_000;
  const postHaltLargeBuys = res.fills.filter((f) => {
    const seq = Math.round((f.decided_bar - t0) / 60_000) - 1;
    return f.side === 'buy' && seq > 55 && Number(f.notional_quote_units) > 110_000_000;
  });
  assert.equal(postHaltLargeBuys.length, 0, 'no discretionary large buys may fire after >8% DD halt');
});

async function main(): Promise<void> {
  let passed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`PASS: ${t.name}`);
      passed += 1;
    } catch (err) {
      console.error(`FAIL: ${t.name}`);
      console.error(err);
      process.exitCode = 1;
    }
  }
  console.log(`\nAdversarial & Invariant Suite: ${passed}/${tests.length} passed.`);
}

await main();
