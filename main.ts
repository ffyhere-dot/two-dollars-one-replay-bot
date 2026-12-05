// two-dollars-one-replay-bot: burst-flow runner bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2). The grader runs `node /bot/main.ts`; the strategy lives in
// strategy.ts and the SDK shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte
// under vendor/. stdout carries protocol replies only; diagnostics go to stderr.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const strategy = createStrategy(DEFAULT_PARAMS);
let batches = 0;
let ordersSent = 0;

await runBot({
  onHello: (state) => {
    const capital = Number(BigInt(state.hello.capital.lamports)) / 1e9;
    console.error(`hello: ${capital} SOL, caps ${JSON.stringify(state.hello.caps)}`);
  },
  onBatch: (state, batch) => {
    const orders = strategy.onBatch(state, batch) ?? [];
    batches++;
    ordersSent += orders.length;
    return orders;
  },
  onDone: (state, done) => {
    const cash = Number(state.cash) / 1e9;
    console.error(
      `done (${done.reason}): final cash ${cash.toFixed(6)} SOL, ${batches} batches, ${ordersSent} orders, last slot ${state.slot}`,
    );
  },
});
