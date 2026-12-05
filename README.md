# two-dollars-one-replay-bot

[![make.fun competition](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounties/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![make.fun rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/ffyhere-dot/two-dollars-one-replay-bot/rank.svg)](https://make.fun/bounties/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![make.fun reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/ffyhere-dot/two-dollars-one-replay-bot/reward.svg)](https://make.fun/bounties/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

Entry for the make.fun competition **"Two Dollars, One Replay: Paper Bots, Thirty
Minutes"**: a deterministic bot that trades 10 SOL of paper money on a 6-hour replay of
pump.fun bonding-curve events (`agent-fun/replay/v2`), ranked by net PnL among entries
that clear the guardrails (round trips of at least 0.01 SOL on at least 20 coins, max
drawdown at most 50%, net PnL above 0).

## Strategy

Burst-flow runner following. On a bonding curve, price is a monotone function of the real
SOL reserve, so a large net inflow over a very short window is both the signal and the
mechanism of a price rise. The bot waits for proof of a burst — at least 12 SOL of net
buying inside 15 slots, from at least 4 distinct buyers (no single wallet over 70% of buy
volume), price already up 10%–200% over the window and pinned within 3% of its window
high, on a coin 30–600 slots old (past the bundled-launch dump zone, still young), with
3–70 SOL of real reserve — then buys in stages: 0.5 SOL first, then 0.5 SOL adds every
5+ slots while the price holds at or above the last buy and net flow stays non-negative,
up to 3 SOL per coin and 6 SOL total exposure. Exits are a 12% stop against cost, a 40%
trailing stop from the best liquidation value (armed at +15%), or a 900-slot time limit.
There is deliberately no take-profit and no flow-fade exit: on the dev window either one
shakes the bot out of the rare runners that pay for everything else and cuts net PnL by
more than half.

Sizing follows the fee math: curve fees are ~125 bps each way, so a round trip needs
roughly +2.5% of price to break even; small frequent trades would be eaten by fees, so
the bot trades rarely and in size, spacing adds out and staying 3% under the
1%-of-real-reserve per-batch order cap.

Guardrail insurance: main trades alone give roughly 12–15 coins per 6 hours, so the bot
paces tiny 0.02 SOL probe round trips (buy a liquid coin, sell as soon as the buy lands)
against block time, aiming for 24 round-trip coins inside the first ~4.5 hours, with one
of the five position slots reserved for probes until the target is met. Total probe cost
is well under 0.02 SOL in fees.

Parameters are round numbers from flat regions of the dev-window grid, not its single
best cell. The bot is fully deterministic: no clock, no randomness, no network, no I/O —
a pure function of the batch stream, so the two graded executions produce byte-identical
action logs.

## Dev-window backtest

Local replay of the kit's dev dataset (24 hours, 1,222 coins) with a faithful port of the
harness market model, all fees and failed transactions included:

| window | net PnL (SOL) | fills | round-trip coins | max drawdown |
| --- | ---: | ---: | ---: | ---: |
| full 24 h | +17.15 | 201 | 57 | 15.0% |
| 6 h slice 1 | +3.40 | 57 | 24 | 6.6% |
| 6 h slice 2 | +0.39 | 66 | 26 | 9.1% |
| 6 h slice 3 | +1.89 | 97 | 30 | 19.5% |
| 6 h slice 4 | +11.06 | 93 | 26 | 9.9% |

57 round trips, 8 winners; the five best coins contribute +19.61 SOL — this is a
runner-catching strategy and its result is concentrated by design. Robustness checks:
6 of 7 overlapping 6-hour windows net positive (worst −0.45 SOL), results stable across
failed-transaction seeds (+15.4 to +17.2 SOL), and still +12.4 SOL at double fees. The
dev window is one sample, not a forecast.

## Run

Node 22.18+ (the grader runs `node /bot/main.ts`); no dependencies, no build step.

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout; diagnostics on stderr
```

Layout: `main.ts` is the entrypoint, `strategy.ts` holds the strategy and its parameters
with design notes, and `vendor/makefun-bot.ts` is the kit's SDK shim vendored byte for
byte.

## License

MIT — see [LICENSE](LICENSE).
