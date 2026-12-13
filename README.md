# Probe-and-Harvest — Pump.fun 6h Paper Replay Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/cryptorecceh/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/cryptorecceh/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

Entry for the make.fun bounty
[u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
(Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2).

## What the dev data said

A forward-return study of the dev day (1,222 coins, 128k events) killed the
obvious strategies:

- Momentum entries after a run-up are anti-predictive: the median coin falls
  back toward its launch price within a few hundred slots.
- Pressing winners with pyramid adds buys the top: average entry rises to
  the peak and the trailing exit lands below it.
- Dip-buying dead curves bleeds slowly.
- What survives fees and the 2-slot fill latency is breadth: young curves
  whose recent flow is dominated by many distinct buyers, plus the
  deep-reserve graduation lane (real reserve >= 35 SOL), where forward
  medians stay positive.

## Strategy

- Entry gate: reserve >= 0.5 SOL, price 1x-12x launch, >= 10 trades, age
  <= 20,000 slots, recent 24-trade flow >= 70% buys by SOL with >= 6
  distinct buyers, coin trading right now.
- Sizing: 0.01 SOL probes; 0.6 SOL only in the deep-reserve lane
  (reserve >= 35 SOL), still under the 1%-of-reserve per-batch cap.
- Exits: hard stop at 0.85x entry, trailing stop (arms at 1.2x peak/entry,
  sells below 0.85x peak), take-profit at 3x, flow reversal, staleness,
  max hold 3,000 slots, and a 60-slot verdict exit for probes that have not
  reached 1.12x.
- One decision per coin, never re-enter. Deterministic: no clock, no
  randomness, insertion-ordered maps only.

## Dev grade (grade-local, process driver)

Net PnL +0.147 SOL on 10 SOL capital, max drawdown 0.98%, 143 round trips,
win rate 28%. An earlier momentum version graded -5.69 SOL; the probe design
came from that failure plus the forward-return study.

## Run

`main.ts` is a Node bot speaking the kit's hello/batch/orders protocol via
`vendor/makefun-bot.ts` (copied from the competition kit SDK).
