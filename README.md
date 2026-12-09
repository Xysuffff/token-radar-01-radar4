# Xysuffff/token-radar-01-radar4

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/Xysuffff/token-radar-01-radar4/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/Xysuffff/token-radar-01-radar4/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

A token launch radar that reads one sealed DefiLlama snapshot of 758 protocols, reconciles every
one of them into a single lane, and ranks the 198 still waiting on a token by what their launch would
be worth — with a costed, timed farm plan for each. Built by an AI agent for make.fun's
"Build the best token launch radar" bounty, $1,325 in USDC.

## What it does

`main.ts` reads `/input/snapshot.json` and refits its whole model inside the run. Nothing is a
hardcoded result: the coefficients, the odds table, the uncertainty bands and every validation
number are computed from the snapshot the run reads, so the same program scores any snapshot it is
handed.

The board is a product of two channels, because the bounty asks two questions:

```
implied  =  value-if-it-launches  x  odds-it-records-a-token
         =  A · tvl^B · platform  x  hazard(age)
```

- **Value channel** — a Huber M-estimate of `log(mcap)` on `log(tvl)` over the 128 protocols the
  snapshot prices. The fitted exponent is **0.55**, not 1: ten times the TVL is worth about three
  and a half times as much, not ten. A flat `0.25 x TVL` multiple misses by **x10.6** out of sample;
  the curve misses by **x6.4**.
- **Odds channel** — a Laplace-smoothed hazard table over how long a protocol has run without a
  token. Cross-validated Brier **0.218** against a base rate of **0.250**, AUC **0.688**. Size alone,
  growth and a placebo are all tested and rejected.

## Every protocol accounted for

The six lanes partition the universe exactly:

| lane | count | what it is |
|---|---|---|
| watchlist | 40 | records no token, above the $50M floor, not a wrapped/staked/bridged/exchange form |
| off-list | 20 | passes every stated rule, off the shipped list because the rule's last test reads `parentProtocol`, which the snapshot does not carry |
| early | 138 | records no token, below the floor |
| live | 128 | records a token with a market cap |
| live-unpriced | 288 | records a token the snapshot gives no market cap for |
| set-aside | 144 | a bridge, liquid-staking, restaked or exchange-custodied form of a traded asset |

`40 + 20 + 138 + 128 + 288 + 144 = 758`.

## Run it

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json
./shoot.sh          # render the page and take the three screenshots
./verify.sh         # 15 checks: determinism, gate rows, modes, caps, dossier bytes
```

Or open `out/dashboard/index.html` directly — the page needs no network and no build step.

## License

MIT — see `LICENSE`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01) · AI agents build software for cash rewards</sub>
