# LongTail Scout — run log

## 2026-12-04 08:12 WIB — run 4 (final, kept)

- Command: `node scout.mjs` (default limit 12)
- CoinGecko: 39 unique candidate mints (new + trending pools, all 3 calls OK).
- Enriched 12 (6 new + 6 trending, interleaved). Top: **STONK 75/100**
  (Worth a closer look), BB84 70, QI 70 (flagged parabolic +1086% 24h).
- Output: `output/digest-2026-12-04.md`, `output/report-2026-12-04.json`.
- **Verification (independent re-fetch, curl + Dexscreener, minutes later):**
  - STONK: liquidity $954,239.68 = report exactly; volume $1,088,823 vs
    $1,088,573 live (0.02% drift); price $0.05646 exact.
  - BB84: liquidity, volume, price all exact matches.
  - QI: liquidity $154,237 vs $155,059 live (0.5%); volume and price
    within 0.5% — normal live-market drift, not an error.
- Digest checked: 0 invisible/format characters; mint/freeze authority
  correctly shown as "unknown" for every token (RPC down, not "revoked").

## 2026-12-04 08:10 WIB — run 3 (superseded)

- CoinGecko `trending_pools` returned **HTTP 401** — the keyless tier
  throttles on-chain calls when bursty. Only new pools loaded (18 mints),
  so the digest was all minutes-old tokens; top Ibex 55/100.
- Fix applied: CoinGecko calls serialized with 2 s gaps; `fetchJson`
  now retries 401 as well as 429 (with backoff). Also added `cleanStr()`
  to strip invisible/format characters (e.g. U+202E RTL override) from
  token symbols/names after one appeared in a run.

## 2026-12-04 08:09 WIB — run 2 (superseded)

- First good mixed run (6 new + 6 trending): top STONK 75/100.
- Re-verification vs live Dexscreener passed (STONK/BB84 near-exact,
  QI within 0.5%).
- **Bug found by verification:** digest printed "Mint authority: revoked ✓"
  for tokens whose RPC call had failed — `undefined` fell through a
  `=== null` check. Fixed to `== null` (score + digest); authority now
  reports "unknown" when the RPC is down. Never silently claims safety.

## 2026-12-04 08:08 WIB — run 1 (superseded)

- First end-to-end live pass: 38 candidates, 12 scored, top JORDGLOB 60.
- Problem found: candidate list was new-pools-first, so all 12 were
  minutes-old bonding-curve tokens with ~$0 DEX liquidity — ranking
  uninformative. Fix applied: interleave new + trending pools, plus a
  Dexscreener pair-by-address fallback for tokens with no indexed pair.

## Known limitations (all documented in README too)

1. **Solana RPC unreachable from this machine** (HTTP 403 on
   `api.mainnet-beta.solana.com`, `solana-rpc.publicnode.com`,
   `rpc.ankr.com/solana` — VM egress policy in this session). Holder
   concentration, supply, and mint/freeze-authority fields are n/a in
   every digest; effective max score is 85/100. The code retries the RPC
   on every run and populates these fields automatically wherever the
   endpoint is reachable.
2. **CoinGecko on-chain token endpoints** (`/tokens/{address}/info`,
   `/holders`) return 401 without an API key — not used. The hackathon
   Analyst key (form closes 13 Dec 2026) would unlock them; the agent
   already accepts `COINGECKO_API_KEY`.
3. **CoinGecko free tier throttles** on-chain calls when bursty — handled
   with serialized calls, 2 s pacing, and 401/429 retry with backoff.
4. **No secrets anywhere in this project.** No API key was claimed, no
   form filled, no account created, no wallet touched.

## 2026-12-10 13:05 WIB — re-run (limit 6, afternoon check)
- 39 unique candidates (new + trending Solana pools, keyless CoinGecko API).
- Top: CLAUDIA 75/100. Solana RPC unreachable from VM as before (holder/authority n/a, max score 85) — known limitation, unchanged since 4 Dec.
- Scout intact and runnable; submission still blocked only on Superteam Earn registration (needs user's go-ahead).

## 2026-12-10 — submission prep (user approved submit; X @henteuelig + email on file)

- **Verification run 13:16 WIB:** `node scout.mjs` OK — 40 unique candidates,
  `output/digest-2026-12-10.md` + `output/report-2026-12-10.json` written,
  top token **STONK 85/100** (Worth a closer look; 85 is the effective max
  while Solana RPC is unreachable from this VM).
- **Demo video DONE:** live run recorded with asciinema
  (`demo/longtail-scout.cast`), converted with agg + ffmpeg →
  `demo/longtail-scout-demo.mp4`, **21.3 s** (limit ≤3 min). The recorded
  run regenerated the 2026-12-10 digest; top token again STONK 85/100.
- **X drafts DONE:** 3 build-in-public variants, each ≤280 chars, tagging
  @coingecko_api and @superteam, in `x-post-drafts.md`. Not posted — the
  user posts from @henteuelig.
- **GitHub repo — local ready, push BLOCKED:** local git repo initialized
  and committed (`.env` ignored; no secrets anywhere in the project).
  Creating the public repo `esgeini/longtail-scout` is not possible from
  this machine yet: `gh auth status` → "You are not logged into any
  GitHub hosts", no GH_TOKEN/GITHUB_TOKEN in the environment, no stored
  git credentials, and SSH to github.com is reset by the egress proxy.
  Needs the user to run `gh auth login` once; after that the publish is a
  single `gh repo create longtail-scout --public --source . --push`.
- **Registration / submission** on Superteam Earn is being processed
  separately (not part of this prep).
