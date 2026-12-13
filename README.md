# LongTail Scout

An autonomous Solana token research agent for the **CoinGecko Long Tail
hackathon — track "AI Agents with CoinGecko Data"**
([listing](https://superteam.fun/earn/listing/long-tail-ai-agents-with-coingecko-data/)).

Every morning (or on demand) it does one full live pass with no manual
input: it pulls the newest and trending Solana pools from CoinGecko,
enriches each candidate with Dexscreener market data and live Solana
on-chain data, scores every token on a transparent rubric, and writes a
dated digest (top 10) plus a machine-readable JSON report. Every number
is fetched live in the run — nothing is invented; a field a source could
not provide is marked **n/a**, never estimated.

Built from scratch on 4 Dec 2026 for this hackathon (no pre-existing code).

## Quick start

```bash
# Node 22+, no dependencies to install (stdlib fetch only)
node scout.mjs

# Options
node scout.mjs --limit 12            # candidates to enrich (default 12)
node scout.mjs --out ./output        # output directory (default ./output)
```

Optional configuration (nothing required — it runs fully keyless):

```bash
cp .env.example .env   # then edit; see .env.example for details
# COINGECKO_API_KEY=   # demo key, only raises rate limits
# SOLANA_RPC_URL=      # default https://api.mainnet-beta.solana.com
# SCOUT_LIMIT=12
```

Output:

- `output/digest-YYYY-MM-DD.md` — ranked top 10 with scores, reasons, flags and links
- `output/report-YYYY-MM-DD.json` — full machine-readable results + run metadata

## How CoinGecko API is used

CoinGecko is the core data source — the candidate universe comes from it,
and the agent cannot run without it. All calls use the **public API with no
API key** (keyless), with serialized calls and backoff for the free tier:

| Endpoint | Used for |
|---|---|
| `GET /onchain/networks/solana/new_pools` | Candidate discovery — newest Solana pools |
| `GET /onchain/networks/solana/trending_pools` | Candidate discovery — trending Solana pools |
| `GET /search/trending` | Market context — top trending coins in the digest |
| (with a key, optional) `x-cg-demo-api-key` header | Higher rate limits only; the agent works without it |

CoinGecko on-chain token endpoints (`/onchain/.../tokens/{address}/info`,
`/holders`) are **not** used: they return 401 without an API key. The
complimentary hackathon Analyst key (form closes 13 Dec 2026) would unlock
them; see "What is still missing" below. Data is attributed wherever shown,
per the CoinGecko attribution guide.

## How Solana is used

Solana is not a label on this project — the enrichment and the risk model
depend on it:

- **Live on-chain enrichment** via public Solana JSON-RPC
  (`getTokenSupply`, `getTokenLargestAccounts`, `getAccountInfo` with
  `jsonParsed`): token supply, top-10 holder concentration, and
  mint/freeze-authority status feed the scoring rubric directly.
- **Solana-native candidates only**: every candidate is a Solana mint
  (`solana_<mint>` from CoinGecko pool relationships), stablecoins and
  wrapped SOL are filtered out, and every token links to Solscan.
- No wallet, no signing, no transactions — the agent is read-only research.

> **Known environment limitation (4 Dec 2026):** from this machine the
> public Solana RPC endpoints return HTTP 403, so holder-concentration and
> authority checks are **n/a** in the current digests and the effective
> maximum score is 85/100 instead of 100. The agent detects this, says so
> plainly in the digest, and degrades gracefully instead of guessing. On a
> network where the RPC is reachable these fields populate automatically —
> no code change needed.

## Scoring rubric

| Component | Max | Rule |
|---|---:|---|
| Liquidity depth | 25 | ≥$1M: 25 · ≥$100K: 20 · ≥$25K: 15 · ≥$5K: 10 · ≥$1K: 5 · else 0 |
| Volume momentum | 20 | 24h volume ÷ liquidity ≥0.5×: 20 · ≥0.2×: 15 · ≥0.05×: 10 · >0: 5 · 0: 0 |
| Holder concentration | 15 | top-10 share <20%: 15 · <35%: 10 · <50%: 5 · ≥50%: 0 · data unavailable: n/a |
| Pool age | 10 | ≥7d: 10 · ≥24h: 8 · ≥1h: 4 · <1h: 0 |
| Price trend (24h) | 10 | −10%…+100%: 10 · −30%…+300%: 5 · else 0 |
| Risk flags | 20 | starts at 20; −10 if liquidity <$1K; −10 if 5-min change <−30%; −5 if 24h sells >2× buys; −15 if mint authority live; −10 if freeze authority live |

Verdict bands: ≥70 *Worth a closer look* · 50–69 *Watch* · 30–49 *High risk* · <30 *Avoid / skip*.
This is a research screen, not investment advice.

## Sample output (live run, 4 Dec 2026 08:12 WIB)

```
LongTail Scout — live pass started 2026-12-04T01:12:07Z
[1/4] CoinGecko: new + trending Solana pools…
  found 39 unique candidate mints (new + trending pools)
[2/4] Enriching top 12 candidates (Dexscreener + Solana RPC)…
  [8/12] STONK (6GmAFSYs…) liq=$954.2K vol24=$1.09M rpc=FAIL
[3/4] Scoring on the documented rubric…
[4/4] Done. Scored 12 candidates.
  top token: STONK — 75/100 (Worth a closer look)
```

Top of the digest that run: **STONK 75/100** ($954K liquidity, $1.09M 24h
volume), **BB84 70/100**, **QI 70/100** (flagged parabolic, +1086% in 24h).
All figures were re-verified against a fresh Dexscreener fetch after the
run — STONK and BB84 matched exactly; QI matched within 0.5% (live market
drift). See `RUN-LOG.md` for the full verification record.

## Project structure

```
scout.mjs        # the whole agent: fetch, enrich, score, report (Node 22 stdlib only)
.env.example     # optional config, no real keys
.gitignore       # ignores .env
output/          # dated digests + JSON reports from live runs
RUN-LOG.md       # run history, verification notes, known limitations
```

## What is still missing for submission

This session built and verified the code locally only. Submission prep
ran on 10 Dec 2026 (deadline **16 Dec 2026 06:59 WIB**); status:

1. **Public GitHub repo** — local git repo initialized and committed
   (no secrets; there are none — no keys exist anywhere in the project).
   Push is pending GitHub authentication on the build machine (`gh` is
   not logged in there); see RUN-LOG.md 2026-12-10 entry.
2. **Demo video (≤3 min)** — DONE: `demo/longtail-scout-demo.mp4`
   (21 s; asciinema recording of a live run + digest walkthrough,
   source cast in `demo/longtail-scout.cast`).
3. **README screenshots (2–4)** — terminal run + digest excerpts.
4. **Build in public on X** — drafts ready in `x-post-drafts.md`
   (3 variants tagging @coingecko_api and @superteam); posting is done
   by the user from their own account.
5. **Registration / submission** — submit the repo + video link on the
   Superteam Earn listing before the deadline (in process separately).
6. **Optional, before 13 Dec 06:59 WIB:** claim the complimentary
   CoinGecko Analyst API key via the hackathon form — it would unlock the
   key-gated on-chain token/holder endpoints and raise rate limits. The
   agent already accepts it via `COINGECKO_API_KEY`; no code change needed.

## Attribution

Market and on-chain pool data: [CoinGecko API](https://www.coingecko.com/en/api).
Pair market data: [Dexscreener](https://dexscreener.com). On-chain data: Solana.
