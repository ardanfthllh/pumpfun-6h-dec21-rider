# Pump.fun 6H Dec 21 Rider

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/ardanfthllh/pumpfun-6h-dec21-rider/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/ardanfthllh/pumpfun-6h-dec21-rider/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

A deterministic paper-trading bot for the Pump.fun 6H Paper Sprint (Dec 21)
on make.fun: 10 SOL of paper money, a live 6-hour bonding-curve replay,
ranked by net PnL after every fee. No real funds are traded.

## Strategy: ride trends, never scalp

Every round trip on a bonding curve pays the curve fee twice plus
transaction fees, so flipping small moves bleeds the bankroll even when
the direction calls are right. This bot is built the other way around:
wait for a young coin to prove a trend, buy once, and give the position
room to run.

The caps force selectivity: only 5 open positions, and one order may
spend at most 1% of a coin's real reserve. Local grading against the kit
showed loose entries churn through hundreds of coins and bleed fees, so
the entry bar is deliberately high.

**Entry** requires all of the following on a batch where the coin traded:

- at least 40 trades seen and at least 10 distinct buyers, so one wallet
  cannot fake the signal alone;
- real SOL reserve between 15 and 70 SOL — deep enough that the 1% size
  cap allows a meaningful stake, not so deep the curve is nearly done;
- price at least 1.5x the price 16 trades ago (a move happening now, not
  since first sight, since most coins predate the window) and still
  within 15% of the highest price observed;
- recent flow is buy-led (at least 72% of recent SOL volume is buys and
  the last few trades net positive);
- the creator has not sold into the move.

Candidates triggered in the same batch are ranked by a simple score
(momentum, buy share, reserve depth, activity, buyer breadth) and bought
strongest-first with tiered stakes of 0.05 / 0.08 / 0.13 SOL, always
clipped by the per-order size cap and by free cash. One entry per coin,
with at most one retry if the buy itself is rejected or fails. Late in
the window, if entries are behind the pace the 20-coin guardrail needs,
small 0.02 SOL filler entries on merely decent coins bank the missing
round trips cheaply, while strict setups keep full stake and priority.

**Exit** is checked every batch, and sells go out before new buys:

- hard stop at 20% below the average entry price, sold whole;
- a one-time partial sale of 40% at 2x entry, riding the rest;
- a wide trailing stop once the peak reached 1.5x entry: exit at 65% of
  the peak price, because bonding curves whip hard and tight trails get
  shaken out of the exact moves that pay for everything;
- a momentum-break exit in profit when recent flow turns sell-led and
  price rolls 15% off its peak;
- stale rotation: about an hour held without progress, or a coin that
  went quiet while losing, is sold to free one of the 5 slots.

## Layout

- `main.ts` — the whole strategy, standard library only, no network, no
  randomness, no clock: the same batches always produce the same orders.
- `vendor/makefun-bot.ts` — the make.fun SDK shim, vendored byte-for-byte
  from the competition kit.
- `LICENSE` — MIT.

Run by the grader as `node main.ts`, speaking the `agent-fun/replay/v2`
protocol on stdin/stdout through the vendored shim.
