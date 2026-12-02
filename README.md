# cbBTC Causal Volatility-Targeted 24h Race Bot

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/NaufalDzz/makefun-btc-race-24h-20261201/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/NaufalDzz/makefun-btc-race-24h-20261201/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

Strictly causal, volatility-targeted, depth-aware trading bot for `CBBTC/USDC` (Orca Whirlpool) on the [make.fun 24h BTC Live Race](https://make.fun/bounty/btc-race-24h-20261201-1800).

## Strategy Overview
- **Strictly Causal Online Signals:** 20/60/180/360m EMAs, volatility-normalized macro spread, conjunctive 30/90/180m Kaufman Efficiency Ratio (`ER`) with volatility-escalated hurdles, unbiased early-variance warm-up + EWMA volatility, and zero dev-timestamp hardcoding or lookahead.
- **Superlinear Inverse-Volatility & Depth-Aware Execution:** Scales risk down superlinearly into high-volatility chop (`(volRef / sigma1m)^1.65 <= 1.0`) and slices entries over 2–3 bars against pool depth (`c_depth`) to minimize Orca Whirlpool constant-product price impact.
- **Patient Runner & Crash/Chop Shields:** Tight volatility-scaled initial stop, Chandelier profit-lock ratchet, bear V-reclaim filter, consecutive-loss & drawdown circuit breaker, and a low-cost (`$1.50`) late-window guardrail ensuring `>= 1` filled trade on flat/bear windows.

## Run
```bash
node main.ts
```
