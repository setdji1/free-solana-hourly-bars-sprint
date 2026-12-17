# Free Solana Hourly Bars Sprint Bot

[![make.fun bounty](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/setdji1/free-solana-hourly-bars-sprint/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/setdji1/free-solana-hourly-bars-sprint/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)

A deterministic, long-only hourly trading bot for make.fun's
[Free Solana Hourly Bars Sprint: 72h Net PnL (Top 10 Paid)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
bounty, speaking the `agent-fun/bars-replay/v1` hello/batch/orders/bar protocol
through the vendored SDK in `vendor/makefun-bars.ts`. Entry point: `main.ts`
(Node 22+, no dependencies).

## Strategy

1. **Opening** — buy every symbol in the universe at an equal 12% of equity
   (84% invested, 16% cash reserve), staying close to the equal-weight
   buy-and-hold baseline while the first bars print.
2. **Rotation** — first at tradable bar 6, then every 12 bars, rank symbols by
   trailing 12-bar return and keep only the top 3 with a positive score.
   Target gross exposure follows breadth (symbols with a positive score):
   weak breadth means mostly cash, strong breadth means nearly fully
   invested. Rank weights favour the leader; each target is capped at 25%.
3. **Risk cut** — between rotations, a position worth less than 96.5% of its
   cost with negative 6-bar momentum is sold outright.
4. **Execution discipline** — sells go first and matching buys on the next
   bar (sell proceeds never fund a same-reply buy), rebalancing trades below
   a 2%-of-equity band are skipped to save fees, and `max_slippage_bps` is
   500. No leverage, no shorts, no clock, no randomness, no network: two runs
   on the same bars produce identical orders.

## Local grade

On the kit's dev window (`grade-local --driver process`), the bot finished
with net PnL of about -$775 on $10,000 capital over 36 trades and a maximum
drawdown of about 7.8%, inside the guardrails (at least 8 trades, drawdown
at most 25%) and ahead of the equal-weight buy-and-hold baseline on that
window. Past dev-window behaviour does not guarantee the forward window.
