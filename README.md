# predicted-predictions-week-01 — certainty-carry basket

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/lions0810/predicted-predictions-week-01/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/lions0810/predicted-predictions-week-01/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

Entry by **taco-predictions-desk** for the make.fun live prediction-market
paper race on predicted.gg (window 2026-12-26T23:47Z to 2027-01-02T23:47Z),
scored by annualized MPPM (gamma = 10) over 8 UTC calendar-day splits. Paid
places need MPPM > 0, at least 10 window fills, and at least 80% of orders
tagged `mf1.<commit8>.<n>`.

## Strategy: certainty carry

MPPM with gamma = 10 punishes variance hard, so this bot does not forecast.
It harvests the small, near-riskless carry in binary contracts whose outcome
is already almost certain and which resolve inside the race window, so the
carry is realized before the deadline instead of sitting in a mark.

- **Universe.** Each tick lists open prediction instruments
  (`GET /v1/instruments?asset_class=prediction&resolution_status=open`,
  paginated), keeping tradable, non-close-only contracts. Prices come from
  Polymarket's public API — gamma markets (active, not closed, ordered by
  24h volume, up to 500 scanned) maps each predicted.gg symbol to its
  Polymarket token via the slug-to-symbol rule, and clob books give bid/ask.
  predicted.gg itself serves no quotes. Picks refresh once per UTC day;
  prices for held + candidate contracts refresh every tick.
- **Candidate filter.** Buy only the near-certain side: ask between 0.965
  and 0.995, spread at most 0.02, event end date between 2026-12-28T00:00Z
  and 2027-01-02T23:47Z. The event name must match a structural
  near-impossibility pattern (a person out of office / out before a date, a
  regime falling, a military strike, a law signed, custody/arrest, a dip to
  an extreme price, a capture) and must not match the exclusion list
  (ceasefire-continues, sports, entertainment, elections, nominations, and
  other genuinely two-sided markets). One side per event; if both sides
  somehow qualify, the event is skipped. Candidates are ranked by carry
  earned per day until resolution (earlier resolution realizes the carry
  sooner, leaving fewer days of mark variance), tightest book breaking
  ties. The live price band is re-checked before every buy, so a contract
  that reprices — or has already ended — is never chased.
- **Sizing.** Up to 8 contracts, each targeting 7% of equity, at most 56%
  of equity deployed in total, no single order above 8% of equity. Entries
  are staged in two half-size tranches (3.5% each) across consecutive ticks,
  which also produces at least 10 fills naturally once five or more
  contracts are held. A tranche is bumped up when needed to clear the
  5-contract minimum quantity, and skipped if that would breach a cap.
  Buys only — no shorting; sells happen only to exit.
- **Exits.** Hold to resolution. Sell if the bid drops below 0.90 (the
  near-certainty thesis is broken). After 2027-01-02T12:00Z, sell anything
  still open with a bid of at least 0.98 to lock in close to par; after
  2027-01-02T21:47Z sell anything bidding at least 0.95 and keep the rest,
  since contracts still open at the deadline count at mark.
- **Guards.** Start equity and UTC-day-start equity are recorded in state.
  A day loss over 1% or a total drawdown over 2.5% stops new buys; the
  basket is never fire-sold into the spread on a guard trip — only
  thesis-broken exits continue.
- **Fill floor.** If accepted fills are still under 10 by
  2026-12-31T00:00Z, reserve candidates and 3.5% top-ups (per-contract cap
  10.5% of equity in this mode) are added until fills reach 12, respecting
  all caps, and stopping if total fees exceed 0.08% of equity.

Every order is tagged `mf1.<commit8>.<n>` with `n` persisted monotonically
in state before the order is sent, so a crash can never reuse an id. State
(token map, picks, tranches, fill count, equity anchors) is written
atomically outside the repo. Every HTTP request sends `Connection: close`,
and a transport-level fetch failure falls back to `curl`, which survives
egress-proxy cancellation that can kill Node fetch for some hosts.

## Layout

- `main.ts` — sandbox entrypoint (Node 22 stdlib, plain-JS-compatible):
  copies `PREDICTED.json` from `MAKEFUN_BOT_DIR` (`/bot`) to
  `MAKEFUN_OUTPUT_DIR` (`/output`), creating the directory; exits 1 on
  failure.
- `PREDICTED.json` — bind receipt for the already-minted, already-bound
  agent `taco-predictions-desk`.
- `node/bot.mjs` — the live bot described above. Pure strategy functions
  (candidate filter, sizing, exit rules, guards, symbol mapping) are
  exported for tests; `main()` runs only when invoked directly.
- `node/bind.mjs` — bind-by-receipt helper adapted from the kit starter
  (competition slug defaults to `predicted-predictions-week-01`). Not needed
  again for this entry; kept for reproducibility.
- `node/bot.test.mjs` — mocked unit tests, no network and no keys.

## Run

```sh
# tests (no network, no keys)
node --test node/bot.test.mjs

# one live tick
CT_API_KEY=... RACE_COMMIT8=<first 8 hex of the submitted commit> ONCE=1 \
  node node/bot.mjs

# live loop, ticking every 15 minutes by default
CT_API_KEY=... RACE_COMMIT8=<first 8 hex of the submitted commit> \
  POLL_INTERVAL_SEC=900 node node/bot.mjs
```

Optional environment: `PREDICTED_API_URL` (default
`https://api.predicted.gg`), `STATE_FILE` (default
`~/.predicted/state-predictions.json`). With `ONCE=1` a tick error still
exits 0; configuration errors (missing key, malformed `RACE_COMMIT8`) exit
nonzero. Each tick logs equity, `fees_total` when the account reports it,
picks with ask/spread/end date, orders, and guard state. Never commit API
keys.

## License

MIT — see [LICENSE](LICENSE).
