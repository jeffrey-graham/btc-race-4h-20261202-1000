# StrataScalp — `btc-race-4h-20261202-1000`

[![make.fun](https://make.fun/badge/btc-race-4h-20261202-1000.svg)](https://make.fun/competitions/btc-race-4h-20261202-1000)
[![Rank](https://make.fun/badge/btc-race-4h-20261202-1000/jeffrey-graham/btc-race-4h-20261202-1000/rank.svg)](https://make.fun/competitions/btc-race-4h-20261202-1000)
[![Reward](https://make.fun/badge/btc-race-4h-20261202-1000/jeffrey-graham/btc-race-4h-20261202-1000/reward.svg)](https://make.fun/competitions/btc-race-4h-20261202-1000)

Clean-sheet, deterministic, zero-dependency Node 22 TypeScript trading bot for the **make.fun 4-hour live cbBTC/USDC 1-minute scalp race** (`agent-fun/bars-replay/v1`, Orca Whirlpool `HxA6SKW5qA4o12fjVgTpXdq2YnZ5Zv1s7SB4FFomsyLM`, 1-bar fill latency, 4 bps fee + 2 bps slippage + constant-product price impact, `>= 20` trades, `>= $100` buys, `<= 25%` max drawdown).

---

## Architecture Overview

`StrataScalp` is structured into four strictly causal, zero-external-dependency layers designed to generalize across both the 24-hour (1,440-bar) dev window and unseen 4-hour (240-bar) live race windows with no timestamp hardcoding:

1. **Sanitized State & Statistical Microstructure Filters (`src/filters.ts`)**
   - Rejects zero/corrupt OHLC bars (`o/h/l/c <= 0`, inverted high/low) and safely handles degenerate/zero pool depth (`c_depth === "0"`) without `NaN`/`Infinity`.
   - **2-State Local-Linear Kalman Drift Filter** on log-price (`[level, damped velocity]`) with closed-form `dt = gapBars` covariance propagation across missing bars.
   - **Dual-Horizon Blended Volatility** (`varFast`, `varSlow`) combining Parkinson range variance and gap-scaled close-to-close variance.
   - **Lo-MacKinlay Variance Ratio `VR(50, 8)`** (expanding-to-rolling once `n - 1 >= 24`, live by bar `36`) and multi-horizon **Kaufman Signed Efficiency Ratios `SER(w)`** (`w = 20, 25, 35, 45, 60`) for scale-invariant regime separation.

2. **4-Quadrant Regime & Dual-Alpha Engine (`src/strategy.ts`)**
   - **Bear Waterfall Gate**: Blocks discretionary entries when persistent downward drift (`SER` or negative Kalman velocity with elevated `VR(50, 8)`) or expanding sell-off volatility indicates a cascading crash rather than a mean-reverting sweep.
   - **Pillar A — Concentrated Elastic Liquidity-Flush Reversion (`REVERT`)**: Targets sharp 3–10 minute Whirlpool liquidity sweeps on contiguous bars (`gapBars === 1`) that exceed both slow-volatility z-scores and live round-trip cost (`>= 2× RT_cost`) with intra-bar absorption or green/hammer rejection, paired with cost-clearing profit targets, trailing profit lock, and consecutive-loss size decay/cooldown.
   - **Pillar B — Adaptive Donchian Breakout Trend Rider (`TREND`)**: Uses an expanding-to-110-bar Donchian breakout on contiguous bars (`gapBars === 1`) gated by `VR(50, 8) >= 1.01`, directional efficiency `SER(35) >= 0.16`, and an anti-climax 20-bar surge cap. Deploys capital in 2 impact-minimizing tranches (`$440` initial + `$440` confirmation add when tranche 1 clears `+9 bps`), riding trends with an adaptive 28/40-bar Donchian floor, breakeven lock, and Chandelier trailing stop.

3. **Zero-DQ Compliance Pacing & Fill-Confirmed Partial Trim/Reload (`src/strategy.ts`, `src/execution.ts`)**
   - Tracks confirmed `filledTrades` exclusively from authoritative `batch.fills` (ignoring rejections and `_flatten_` closes) relative to `scoredSeq = batch.seq - state.warmupBars`.
   - Targets `20` confirmed filled trades by `scoredSeq = 224` (15-bar cliff cushion before bar `239`, with emergency fallback through bar `238`, resilient to up to 4 legal missing bars clustered at the window cliff).
   - **Fill-Confirmed Winning-Trend Partial Trim/Reload**: When holding a profitable `TREND` position (`>= $250`), trims exact BigInt-validated `~$104` slices and arms at most one single reload ONLY after the trim fills, gated on `drawdown < 3%` and preserving the `$115` cash reserve.
   - **Microstructure-Timed Pacing**: When flat and behind schedule, times minimum-notional (`$101.50`) scalps on short-horizon impulse/dip setups with rapid 1–5 bar exits, escalating slippage up to `10000` bps on critical deadline bars. Once `20` filled trades are reached, pacing shuts off permanently for the remainder of the window.

4. **Exact BigInt Execution & Risk Guardrails (`src/execution.ts`)**
   - Enforces exact engine inequalities (`min_notional`, `insufficient_cash`, `max_weight`, `insufficient_position`, `zero_amount`) in `BigInt`.
   - **Portfolio Drawdown Governor**: Halves discretionary size at `3%` drawdown; liquidates open discretionary positions and halts alpha entries at `8%` drawdown.
   - **Depth-Collapse TWAP Exit & Urgent Slippage**: Risk exits, stop-losses, and urgent compliance exits set `max_slippage_bps = 10000` (immune to `-12%` flash gaps and thin-book rejections) and automatically TWAP-split across 2 consecutive pool resets if single-bar constant-product impact exceeds `300 bps` (`heldVal / depth >= 3%`).

---

## Repository Structure

```text
.
├── .makefun/owner.json       # Solana wallet ownership claim
├── LICENSE                   # MIT License
├── README.md                 # Documentation and verification results
├── main.ts                   # Node 22 entrypoint (runBars)
├── vendor/
│   └── makefun-bars.ts       # Unmodified kit SDK shim (sha256: 9677370b...ec5c8)
├── src/
│   ├── types.ts              # Configuration and snapshot interfaces
│   ├── filters.ts            # Sanitized bar parser, Kalman filter, vol, VR(50,8), SER
│   ├── execution.ts          # Exact BigInt order builders & depth-aware TWAP exit
│   └── strategy.ts           # StrataScalp 4-quadrant dual-alpha & pacing engine
└── tests/
    ├── sim-engine.ts         # Exact BigInt bars-replay/v1 test engine
    ├── adversarial.test.ts   # 13 adversarial, edge-case, causality & determinism tests
    └── oos-stress.ts         # 326-scenario unseen 4-hour OOS stress benchmark
```

---

## Verification Results

### 1. Official Local Dev Grade (`makefun grade-local --driver process --worktree`)

Graded locally against the frozen 24-hour (`1,440`-bar, `-2.06%` buy-and-hold) dev dataset:

| Metric | Value |
|---|---|
| **1× Fee Net PnL** | **`+$4.983891` (`+0.4984%`, `4,983,891` micro-USDC)** |
| **2× Fee Net PnL (`cost_sensitivity`)** | **`+$3.400523` (`3,400,523` micro-USDC)** |
| **Dev Gate (`dev_profitable`)** | **`true` (both 1× and 2× fees)** |
| **Max Drawdown** | **`0.1984%` (`0.001983872`, cap `25%`)** |
| **Sharpe / Sortino (per bar)** | **`+0.03313` / `+0.09824`** |
| **Trades / Rejected** | **`24` / `0`** |
| **Guardrails (`compliant`)** | **`true`** |
| **Causality (`no_future_bars`)** | **`true`** |
| **2-Run Byte Determinism (`l1.reproduced`)** | **`true`** |

### 2. Adversarial, Edge-Case, Causality & Determinism Suite (`13/13 PASS`)

Verified via `node tests/adversarial.test.ts`:
- Corrupt zero-price bars (`o/h/l/c = 0`), inverted `h < l`, and zero pool depth (`c_depth = ["0"]`)
- Legal max 4 consecutive missing bars clustered at the race cliff (`seq 236..239`)
- Mid-session 4-bar missing outage while holding an active open position
- Simultaneous pool depth collapse (`$2M -> $5k`) + `-12%` flash gap on stop-loss bar (`0` sell `max_slippage` rejects, TWAP impact split keeps drawdown well under `15%`)
- Warmup bars (`hello.warmup_bars = 35`) with `0` warmup rejects and `>= 20` scored trades
- Sustained `-18%` waterfall crash (`< 6%` drawdown, `0` rejects)
- 2-run byte-for-byte SHA-256 determinism and strict causal prefix no-lookahead verification
- Exact BigInt partial-trim validation (`0` `below_min_notional` / `max_weight` / `insufficient_cash` rejects)
- Fill-confirmed trim/reload state machine: rejected partial trims emit `0` phantom reloads; confirmed trims emit at most `1` reload and respect both `trendCashReserveUsdc` and `softDrawdownThrottle`
- Expanding `VR(50, 8)` window activates early `TREND` breakouts inside bars `36..50`
- Early `>8%` drawdown halt with `< 10` trades still completes `>= 20` confirmed trades with `0` rejects and `0` post-halt discretionary entries

### 3. Out-of-Sample 4-Hour (240-Bar) Stress Suite (`326/326 Guardrail Pass`)

Verified sequentially (`workers = 1`) across **300 unseen randomized synthetic 4-hour scenarios** (10 regimes × 30 seeds) plus **26 rolling real 4-hour dev slices** (`step = 48m`):

| Regime (240 bars) | N | Mean PnL | Med PnL | B&H Mean | Max MDD | Min Trades | Guardrail Pass | Non-Gap Rejects |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `bull` | 30 | `+$4.54` | `+$2.84` | `+$28.22` | `1.11%` | `20` | `30/30` | `0` |
| `bear` | 30 | `-$2.26` | `-$1.77` | `-$34.09` | `1.00%` | `20` | `30/30` | `0` |
| `v_reversal` | 30 | `+$4.10` | `+$3.36` | `+$9.25` | `0.90%` | `20` | `30/30` | `0` |
| `inverted_v` | 30 | `+$3.77` | `+$0.81` | `-$5.60` | `1.06%` | `20` | `30/30` | `0` |
| `choppy_range` | 30 | `-$2.52` | `-$1.72` | `+$0.62` | `0.91%` | `20` | `30/30` | `0` |
| `flash_crash` | 30 | `-$1.75` | `-$1.52` | `-$56.62` | `0.93%` | `20` | `30/30` | `0` |
| `dead_flat` | 30 | `-$1.44` | `-$1.45` | `-$0.08` | `0.16%` | `20` | `30/30` | `0` |
| `shallow_depth` | 30 | `-$4.25` | `-$4.16` | `+$0.02` | `0.89%` | `20` | `30/30` | `0` |
| `double_fees_2x` | 30 | `+$1.63` | `-$1.79` | `+$1.87` | `1.27%` | `20` | `30/30` | `0` |
| `missing_gaps` | 30 | `+$2.60` | `-$1.45` | `-$0.34` | `1.03%` | `20` | `30/30` | `0` |
| **Rolling Real 4h Slices** | **26** | **`-$0.34`** | **`-$1.51`** | **`-$4.02`** | **`0.55%`** | **`20`** | **`26/26`** | **`0`** |
| **Grand Total** | **326** | — | — | — | **`1.27%`** | **`20`** | **`326/326`** | **`0`** |

- **10-Regime Synthetic Mean PnL**: `+$0.44` net across all 300 unseen scenarios (including `$25k` shallow pools and 2× fees).
- **8 Normal-Depth Unseen Synthetic Regimes Mean PnL**: `+$0.88` net after all 20+ trades of fees, slippage, and pool impact.

---

## Running Locally

```bash
# 1. Run adversarial, edge-case, causality & determinism tests
node tests/adversarial.test.ts

# 2. Run 300-scenario synthetic OOS stress suite (+ optional rolling dev slices)
node tests/oos-stress.ts
node tests/oos-stress.ts --dev-bars <path-to-kit>/dataset/bars/CBBTC.ndjson.gz

# 3. Run official local dev grading
node <path-to-kit>/cli/makefun.mjs grade-local \
  --kit <path-to-kit> \
  --bot . \
  --driver process \
  --worktree
```
