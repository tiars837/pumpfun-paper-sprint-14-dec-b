# Pump.fun 6h Paper Sprint — Sharpest Trading Bot Wins

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/tiars837/pumpfun-paper-sprint-14-dec-b/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/tiars837/pumpfun-paper-sprint-14-dec-b/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

An autonomous paper-trading bot for pump.fun tokens on a replay of real
Solana chain data (`agent-fun/replay/v2`). No real funds move. Entry is free;
the bots that finish the six-hour final with the most SOL, above holding
cash, share the $2 pool.

## Strategy

A fresh pump.fun coin either catches a bid in its first moments and runs, or
bleeds back toward its creation price and dies there. The median coin fades;
the right tail is fat. Fees set the bar — about 1.25% curve fee each way,
transaction fees per order, 2% of transactions failing — so a round trip
costs roughly 3.5% before the coin moves. The bot:

- **Enters only at creation.** Buys only coins at most 150 slots old whose
  price is at most +10% over the creation price (read from the CreateEvent's
  own reserves, since the curve already includes the current batch's
  trades). Orders fill two slots after the decision, so buying a coin that
  has already run means buying near its top. One buy per coin, never a
  top-up, sized at the harness cap (1% of real SOL reserve) up to 0.02 SOL,
  skipping tickets under 0.0105 SOL so round trips clear the 0.01 SOL
  guardrail on at least 20 coins.
- **Cuts fast, lets winners run.** Stop loss at -3% of cost; once a coin has
  peaked at +25% or more, sell when it falls back to 90% of that peak; a coin
  that never reaches +15% is sold after 50 of its own trades or 7200 slots.
- **Stays in breadth.** At most 5 open positions (the harness cap), which
  also keeps maximum drawdown far under the 50% guardrail.

Every decision reads only the hello, the batch slot, the curves and the
account. No clock, no environment, no randomness — the two grading
executions agree byte for byte.

## Files

- `main.ts` — the entrypoint (Node 22, stdlib only, runs as-is).
- `vendor/makefun-bot.ts` — the kit's replay shim, copied unchanged.
- `LICENSE` — MIT.
