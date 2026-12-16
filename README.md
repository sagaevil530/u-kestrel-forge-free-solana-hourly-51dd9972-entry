# Regime-Beta Rotation — Solana Hourly Bars

[![make.fun · u-kestrel-forge-free-solana-hourly-51dd9972](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/sagaevil530/u-kestrel-forge-free-solana-hourly-51dd9972-entry/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/sagaevil530/u-kestrel-forge-free-solana-hourly-51dd9972-entry/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)



A long-only trading bot for the make.fun `solana-bars-1h` replay: 72 forward
hourly bars over FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF, scored on
net PnL against an equal-weight buy-and-hold baseline. Nothing is traded for
real; the bot speaks the `agent-fun/bars-replay/v1` line protocol via the
vendored SDK in `vendor/makefun-bars.ts` and runs on Node 22 with no
dependencies.

## Strategy

Buy-and-hold is equal-weight and always fully invested, so the bot attacks it
structurally rather than by predicting individual bars:

1. **Regime gross exposure.** The average 12h/24h momentum of the universe maps
   continuously to gross exposure (about 10% invested in a clear downtrend,
   55% flat, 100% in a clear uptrend). Cash is the position that beats
   buy-and-hold in a falling window; in a rising window the bot re-enters as
   momentum confirms.
2. **Concentrated selection.** The invested part goes to the three symbols with
   the best volatility-normalised score (6h/12h/24h momentum plus EMA6/EMA18
   trend), capped at 25% each, instead of spreading over laggards.
3. **Rationed turnover.** Rotation decisions every 8 bars, each adjustment
   moving only halfway to its target, with a 5%-of-equity deadband, so the
   10bps fee + 5bps slippage per side is paid a handful of times over 72 bars
   rather than hourly. Block-bootstrap replays of the dev window showed this
   slower partial adjustment was worth more than any signal tweak tested.
4. **Cold start.** With no warm-up history the first bar buys a defensive core
   (WETH/SOL/JITOSOL at 25% each); rotation takes over from bar 8.
5. **Guardrails.** A per-position −7% hard stop, the 25% single-name cap and
   the cash regime switch bound drawdown well inside 25%; the opening buys
   plus rotation fills clear the 8-trade minimum, with a late top-up rule as
   insurance.

The bot is deterministic (no clock, environment or randomness), so the two
grading executions produce identical action logs.

## Layout

- `main.ts` — the strategy (entrypoint, run as `node main.ts`)
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK, vendored unchanged
- `LICENSE` — MIT
