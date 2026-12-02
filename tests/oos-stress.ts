// 326-Scenario Out-Of-Sample 4-Hour Stress Suite for StrataScalp (strictly single-worker sequential).
// Evaluates:
//   - 300 unseen randomized synthetic 4-hour (240-bar) scenarios across 10 regimes (30 seeds each):
//       bull, bear, v_reversal, inverted_v, choppy_range, flash_crash, dead_flat,
//       shallow_depth, double_fees_2x, missing_gaps
//   - 26 rolling real 4-hour (240-bar) slices shifted every 48 bars when --dev-bars <path.ndjson.gz> is passed.
//
// Usage:
//   node tests/oos-stress.ts [--dev-bars <path/to/CBBTC.ndjson.gz>]

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { StrataScalpStrategy } from '../src/strategy.ts';
import { runSim, type SimBarInput, type SimOptions } from './sim-engine.ts';

type RegimeKind =
  | 'bull'
  | 'bear'
  | 'v_reversal'
  | 'inverted_v'
  | 'choppy_range'
  | 'flash_crash'
  | 'dead_flat'
  | 'shallow_depth'
  | 'double_fees_2x'
  | 'missing_gaps';

const REGIMES: readonly RegimeKind[] = [
  'bull',
  'bear',
  'v_reversal',
  'inverted_v',
  'choppy_range',
  'flash_crash',
  'dead_flat',
  'shallow_depth',
  'double_fees_2x',
  'missing_gaps',
];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gauss(rng: () => number): number {
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
}

function generateScenario(
  kind: RegimeKind,
  seed: number,
): { slots: Array<SimBarInput | null>; opts: SimOptions; bhPnl: number } {
  const rng = mulberry32(seed);
  const n = 240;
  const subKinds: readonly RegimeKind[] = ['bull', 'bear', 'v_reversal', 'inverted_v', 'choppy_range'];
  const baseKind: RegimeKind =
    kind === 'double_fees_2x' || kind === 'missing_gaps'
      ? subKinds[seed % subKinds.length]!
      : kind;

  let p = 58_000 + rng() * 14_000;
  const startP = p;
  const anchor = p;
  const depthBase =
    baseKind === 'shallow_depth'
      ? 25_000 + rng() * 95_000
      : 700_000 + rng() * 700_000;

  let vol = 0.00055;
  let prevR = 0;
  const t0 = 1_796_400_000_000;
  const slots: Array<SimBarInput | null> = [];

  for (let i = 0; i < n; i++) {
    let drift = 0;
    let targetVol = 0.0006;
    let mr = 0;

    if (baseKind === 'bull') {
      drift = 0.00006 + rng() * 0.0001;
      targetVol = 0.0006;
    } else if (baseKind === 'bear') {
      drift = -(0.00006 + rng() * 0.0001);
      targetVol = 0.00065;
    } else if (baseKind === 'v_reversal') {
      drift = i < 100 ? -0.00022 : 0.00024;
      targetVol = 0.00085;
    } else if (baseKind === 'inverted_v') {
      drift = i < 110 ? 0.00022 : -0.00024;
      targetVol = 0.00085;
    } else if (baseKind === 'choppy_range') {
      drift = 0;
      targetVol = 0.00075;
      mr = 0.045;
    } else if (baseKind === 'flash_crash') {
      if (i >= 70 && i < 88) {
        drift = -0.0032;
        targetVol = 0.0022;
      } else if (i >= 88 && i < 105) {
        drift = 0.0006;
        targetVol = 0.0014;
      } else {
        drift = -0.00002;
        targetVol = 0.0006;
      }
    } else if (baseKind === 'dead_flat') {
      drift = 0;
      targetVol = 0.00012;
      mr = 0.08;
    } else if (baseKind === 'shallow_depth') {
      drift = -0.00008 + rng() * 0.0002;
      targetVol = 0.00065;
      mr = 0.015;
    }

    vol = Math.sqrt(0.88 * vol * vol + 0.08 * targetVol * targetVol + 0.04 * prevR * prevR);
    let shock = gauss(rng) * vol;
    if (
      (baseKind === 'choppy_range' ||
        baseKind === 'bull' ||
        baseKind === 'bear' ||
        baseKind === 'v_reversal' ||
        baseKind === 'shallow_depth') &&
      rng() < 0.025
    ) {
      shock += (rng() < 0.5 ? -1 : 1) * vol * (2.5 + rng() * 2.0);
    }

    const r = drift - mr * Math.log(p / anchor) + 0.1 * prevR + shock;
    const gap = i > 0 ? gauss(rng) * vol * 0.22 : 0;
    const o = p * Math.exp(gap);
    const c = o * Math.exp(r);
    const h = Math.max(o, c) * Math.exp(Math.abs(gauss(rng) * vol * 0.45));
    const l = Math.min(o, c) * Math.exp(-Math.abs(gauss(rng) * vol * 0.45));
    const od = Math.max(5_000, depthBase * (o / startP) * (0.92 + rng() * 0.16));
    const cd = Math.max(5_000, depthBase * (c / startP) * (0.92 + rng() * 0.16));

    slots.push({
      t: t0 + (i + 1) * 60_000,
      o: Math.max(1, Math.round(o * 1e5)).toString(),
      h: Math.max(1, Math.round(h * 1e5)).toString(),
      l: Math.max(1, Math.round(l * 1e5)).toString(),
      c: Math.max(1, Math.round(c * 1e5)).toString(),
      v: null,
      o_depth: [Math.max(1, Math.round(od * 1e6)).toString()],
      c_depth: [Math.max(1, Math.round(cd * 1e6)).toString()],
    });
    p = c;
    prevR = r;
  }

  // For missing_gaps regime: drop 2-4 legal missing bars including late-cliff gaps
  if (kind === 'missing_gaps') {
    const numDrops = 2 + (seed % 3); // 2, 3, or 4 missing bars (legal max <= 4 on 240-bar race)
    const dropMode = seed % 3;
    if (dropMode === 0) {
      // Late cliff cluster inside bars 233..239
      for (let k = 0; k < numDrops; k++) slots[239 - k] = null;
    } else if (dropMode === 1) {
      // Mid-window consecutive outage
      const start = 80 + (seed % 100);
      for (let k = 0; k < numDrops; k++) slots[start + k] = null;
    } else {
      // Scattered missing bars across the window
      for (let k = 0; k < numDrops; k++) {
        const idx = 20 + Math.floor(rng() * 218);
        slots[idx] = null;
      }
    }
  }

  const opts: SimOptions = {
    feeMultiplier: kind === 'double_fees_2x' ? 2 : 1,
    seed: String(1_000_000 + seed),
  };

  return { slots, opts, bhPnl: (p / startP - 1.0) * 1000.0 };
}

function mean(xs: readonly number[]): number {
  return xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
}

function median(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

function loadDevBars(filePath: string): SimBarInput[] {
  const buf = readFileSync(filePath);
  const raw = filePath.endsWith('.gz') ? gunzipSync(buf).toString('utf8') : buf.toString('utf8');
  return raw
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      const b = JSON.parse(line) as SimBarInput;
      return {
        t: b.t,
        o: b.o,
        h: b.h,
        l: b.l,
        c: b.c,
        v: b.v ?? null,
        o_depth: b.o_depth,
        c_depth: b.c_depth,
      };
    });
}

async function main(): Promise<void> {
  let devBarsPath: string | null = null;
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === '--dev-bars' && i + 1 < process.argv.length) {
      devBarsPath = process.argv[i + 1]!;
      i += 1;
    }
  }

  const seedsPerRegime = 30;
  let totalScenarios = 0;
  let totalCompliant = 0;
  let globalMaxDd = 0;
  let globalMinTrades = Infinity;
  let globalNonGapRejects = 0;
  const regimeMeans: number[] = [];
  const normalDepthMeans: number[] = [];

  console.log('=== 300-Scenario Synthetic Unseen 4-Hour (240-bar) OOS Stress Suite ===');
  console.log(
    'Regime          |   N | MeanPnL |  MedPnL |  B&HMean | MaxMDD | MinTr | PassRate | NonGapRej',
  );
  console.log(
    '----------------+-----+---------+---------+----------+--------+-------+----------+----------',
  );

  for (let ri = 0; ri < REGIMES.length; ri++) {
    const kind = REGIMES[ri]!;
    const pnls: number[] = [];
    const bhs: number[] = [];
    const dds: number[] = [];
    const trs: number[] = [];
    let passed = 0;
    let nonGapRej = 0;

    for (let s = 0; s < seedsPerRegime; s++) {
      const seed = 70_000 + ri * 1000 + s * 19;
      const { slots, opts, bhPnl } = generateScenario(kind, seed);
      const res = await runSim(slots, new StrataScalpStrategy(), opts);

      pnls.push(res.netPnlUsdc);
      bhs.push(bhPnl);
      dds.push(res.maxDrawdownPct);
      trs.push(res.trades);
      if (res.compliant) passed += 1;
      for (const [reason, count] of Object.entries(res.rejectReasons)) {
        if (reason !== 'no_bar' && reason !== 'after_end') nonGapRej += count;
      }

      totalScenarios += 1;
      if (res.compliant) totalCompliant += 1;
      if (res.maxDrawdownPct > globalMaxDd) globalMaxDd = res.maxDrawdownPct;
      if (res.trades < globalMinTrades) globalMinTrades = res.trades;
    }
    globalNonGapRejects += nonGapRej;

    const mPnl = mean(pnls);
    regimeMeans.push(mPnl);
    if (kind !== 'shallow_depth' && kind !== 'double_fees_2x') {
      normalDepthMeans.push(mPnl);
    }

    console.log(
      `${kind.padEnd(15)} | ${String(seedsPerRegime).padStart(3)} | ${mPnl >= 0 ? '+' : ''}${mPnl.toFixed(2).padStart(6)} | ${median(pnls) >= 0 ? '+' : ''}${median(pnls).toFixed(2).padStart(6)} | ${mean(bhs) >= 0 ? '+' : ''}${mean(bhs).toFixed(2).padStart(7)} | ${Math.max(...dds).toFixed(2).padStart(5)}% | ${String(Math.min(...trs)).padStart(5)} | ${String(passed).padStart(2)}/${seedsPerRegime}    | ${String(nonGapRej).padStart(9)}`,
    );
  }

  console.log(
    `\nSynthetic 300-Window Summary: pass=${totalCompliant}/${totalScenarios} (${((100 * totalCompliant) / totalScenarios).toFixed(1)}%), 10-Regime Mean=$${mean(regimeMeans).toFixed(2)}, 8-Normal-Depth Mean=$${mean(normalDepthMeans).toFixed(2)}, WorstMaxDD=${globalMaxDd.toFixed(2)}%, MinTrades=${globalMinTrades}, NonGapRejects=${globalNonGapRejects}`,
  );

  // Optional: 25 rolling real 4-hour slices across the 24-hour dev window (step 48 bars)
  if (devBarsPath !== null) {
    const devBars = loadDevBars(devBarsPath);
    const slicePnls: number[] = [];
    const sliceBhs: number[] = [];
    const sliceDds: number[] = [];
    const sliceTrs: number[] = [];
    let slicePassed = 0;
    let sliceRej = 0;
    let sliceCount = 0;

    for (let start = 0; start + 240 <= devBars.length; start += 48) {
      const slice = devBars.slice(start, start + 240);
      const res = await runSim(slice, new StrataScalpStrategy());
      const bh = (Number(BigInt(slice[239]!.c)) / Number(BigInt(slice[0]!.o)) - 1.0) * 1000.0;
      slicePnls.push(res.netPnlUsdc);
      sliceBhs.push(bh);
      sliceDds.push(res.maxDrawdownPct);
      sliceTrs.push(res.trades);
      if (res.compliant) slicePassed += 1;
      for (const [reason, count] of Object.entries(res.rejectReasons)) {
        if (reason !== 'after_end') sliceRej += count;
      }
      sliceCount += 1;
      totalScenarios += 1;
      if (res.compliant) totalCompliant += 1;
      if (res.maxDrawdownPct > globalMaxDd) globalMaxDd = res.maxDrawdownPct;
      if (res.trades < globalMinTrades) globalMinTrades = res.trades;
    }

    console.log(
      `\nRolling Real 4h Dev Slices (${sliceCount} slices, step=48m): pass=${slicePassed}/${sliceCount}, MeanPnL=$${mean(slicePnls).toFixed(2)} (vs B&H Mean=$${mean(sliceBhs).toFixed(2)}), MedPnL=$${median(slicePnls).toFixed(2)}, MaxMDD=${Math.max(...sliceDds).toFixed(2)}%, MinTrades=${Math.min(...sliceTrs)}, Rejects=${sliceRej}`,
    );
  }

  console.log(
    `\nGRAND TOTAL (${totalScenarios} 4h Scenarios): Guardrail Pass = ${totalCompliant}/${totalScenarios}, Worst MaxDD = ${globalMaxDd.toFixed(2)}%, Min Trades = ${globalMinTrades}`,
  );
  assert.equal(totalCompliant, totalScenarios, '100% of OOS 4h scenarios must meet guardrails');
  assert.ok(globalMaxDd <= 6.0, `Worst-case OOS MaxDD must stay <= 6.0%, got ${globalMaxDd.toFixed(2)}%`);
}

await main();
