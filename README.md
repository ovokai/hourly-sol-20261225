# Hourly SOL/USDC Paper Trading — Oversold Snap-Back

[![make.fun competition](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/ovokai/hourly-sol-20261225/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/ovokai/hourly-sol-20261225/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)

Entry for the [Hourly SOL/USDC Paper Trading Challenge (Dec 25)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc) on make.fun: a deterministic, zero-dependency Node bot speaking the `agent-fun/bars-replay/v1` NDJSON protocol on stdin/stdout.

## Strategy

Mean reversion on hourly bars across the seven-symbol universe:

1. Track every symbol's close history and the harness account snapshot.
2. Compute a 14-bar RSI and trailing-24h return per symbol.
3. Buy deeply oversold symbols (RSI < 28 after a > 3% daily drop), 22% of equity each, at most four positions, weakest RSI first.
4. Exit when RSI recovers past 55, price bounces 4% off its trailing low, or a position is down 6% from cost.
5. Guardrails: targets stay under the 25% max weight, buys are sized only from cash on hand, and entry rules loosen late in the window if fills are scarce so the 8-trade minimum is still met.

No clock, no randomness, no network, no environment reads — two executions produce byte-identical replies.

## Local backtest (dev window, not a live expectation)

On the kit's 136-bar dev window with 10 bps fees, 5 bps slippage and pool-depth impact: **+$269.27 net PnL, 2.35% max drawdown, 26 trades**, versus about -$864 for equal-weight buy-and-hold over the same window. A momentum-rotation variant tested the same way lost about $357, so the mean-reversion variant ships.

## Run

```sh
node main.ts   # reads hello/batch/done NDJSON on stdin, writes replies on stdout
```

MIT licensed.
