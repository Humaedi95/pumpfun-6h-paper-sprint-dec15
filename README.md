# Young Curve Sniper — Pump.fun 6H Paper Sprint

![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)
![make.fun entry](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)
![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)

A deterministic paper-trading bot for the [make.fun](https://make.fun)
Pump.fun 6H Paper Sprint, speaking the `agent-fun/replay/v2` protocol
through the vendored SDK shim in `vendor/makefun-bot.ts`. Entry point:
`main.ts`, run with `node main.ts`. Paper money only; no real funds.

## Strategy

Most bonding curves go nowhere, signals are everywhere, and round-trip
costs are steep (about 125 bps of curve fees per side plus a fixed
priority fee), so trading often bleeds fees in any direction. The bot is
therefore picky and early:

- **Entries** only on brand-new curves (minutes old, small real SOL
  reserve) where broad buy flow — many distinct buyers, real SOL volume,
  buys taking at least three quarters of it, no single whale dominating —
  has already lifted the price and is still lifting it in the last
  half-minute.
- **Sizing** is trimmed by the harness cap (100 bps of real reserve), so
  clips stay small relative to the curve; a global entry budget and gap
  pace trades across the window.
- **Exits** bank a +50% runner, stop out at -15%, trail gains once up
  20%, and rotate out of stale positions within minutes.
- **Guardrail pacing:** if completed round trips fall behind the pace
  needed for 20 coins in a 6-hour window, the entry bar (age, reserve,
  flow thresholds, budget) relaxes gradually so qualifying never depends
  on twenty perfect setups.

Everything is a function of the hello / batch / orders stream: the only
clock is the slot number in each batch, and there is no randomness, so
two executions produce identical action logs.

## License

MIT — see `LICENSE`.
