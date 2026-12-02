# Stocks Race 24h Bot

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/AhmadTurki182/stocks-race-24h-20261202/rank.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/AhmadTurki182/stocks-race-24h-20261202/reward.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)

A dip-buy swing bot that trades four tokenized US stocks and ETFs on
Solana (NVDAx, QQQx, SPYx and TSLAx) on 1-minute bars with $1,000 of
paper money, built for make.fun's "Race a tokenized stock trading bot
live for 24 hours" bounty (stocks-race-24h-20261202-0400). Simulation
only — no real money is traded.

## Strategy

- Buys in up to 3 legs (16.66% of equity each, 50% weight cap) when the
  close sits 40 / 70 / 100 bps below the trailing 60-bar mean.
- Sells all legs when the close reverts to the mean, or +120 bps from
  the average entry, or -80 bps. Exits checked every bar.
- Trades only 09:00–21:00 UTC (US pre-market + regular session); flat
  overnight. Session stop -200 bps.
- Slippage cap 100 bps. No randomness, no wall clock, no environment
  reads; the hour comes from the bar's own timestamp, so two executions
  produce byte-identical orders.

## Local dev result

Official grade-local (worktree, process driver) on the frozen 24-hour
dev window: **net PnL +$3.59** (return 0.36%), **25 trades, win rate
70%, max drawdown 0.22%, 0 rejected**, fees $5.01. The dev gate (net
PnL above $0) passes. All 25 dev trades were NVDAX — the only symbol
whose dips reached 40+ bps below its 60-bar mean on this quiet day.

Honest limit: the edge is thin — at 2x fees the net PnL turns to
-$1.42. The race window (3 Dec) is a different day; a volatile day
gives more dip events, a quiet day fewer. This is a lottery ticket,
not a contender for first place.

## Files

- `main.ts` — the whole bot. Node 22, standard library only; it reads,
  imports or execs no other file.
- `LICENSE` — MIT.
