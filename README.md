# Token Launch Radar v3

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/0xvand/token-radar/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/0xvand/token-radar/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

A make.fun token-radar-01 entry. The program reads the sealed DefiLlama
snapshot, separates protocols that record a token from those that record
none, screens out wrapped, staked, bridged and exchange products of tokens
that already trade, and ranks the remaining launch candidates by an implied
token value estimated from the snapshot's own figures.

## Run

```
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input /path/to/snapshot.json
```

Node 22 standard library only; no network. Two runs write identical bytes.

## Model

Implied value = anchored TVL exponent × shrunk peer multiple × growth, age
and breadth adjustments. Peer multiples are market-cap-to-TVL ratios of
protocols whose token trades, taken per category and shrunk toward the
market median. Shrinkage, the TVL exponent and the adjustment weights are
chosen by held-out validation (traded peers split by slug hash, scored both
ways on log RMSE), then calibrated to the traded base rate. The dashboard
reports the held-out RMSE against a plain category-median baseline and shows
each row's peer count, peer multiple, TVL, seven-day change and tokenless
age.

## Layout

- `main.ts` — entrypoint: snapshot in, `board.json`, `data.js`, dashboard,
  screenshots and `dossier.json` out, with an internal contract gate.
- `lib/model.ts` — screening, value model, held-out selection, farm plans.
- `dashboard/` — the page the judge reads (board, filters, detail views).
- `screenshots/` — board, detail and filtered captures of the dashboard.
- `vendor/makefun-board.ts` — the house dossier library, unmodified.
