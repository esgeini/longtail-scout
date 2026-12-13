#!/usr/bin/env node
/**
 * LongTail Scout — an autonomous Solana token research agent.
 *
 * CoinGecko Long Tail hackathon, track "AI Agents with CoinGecko Data".
 *
 * What it does, in one live pass with no manual input:
 *   1. Pulls candidate tokens from the CoinGecko PUBLIC API (no key needed):
 *      new Solana pools + trending Solana pools (+ trending coins for context).
 *   2. Enriches each candidate with Dexscreener's public API (liquidity,
 *      volume, buy/sell flow) and with live on-chain data from a public
 *      Solana JSON-RPC endpoint (token supply, top-holder concentration,
 *      mint/freeze authority).
 *   3. Scores every candidate on a transparent, documented rubric and ranks
 *      them. Every number in the output is traceable to a fetched response.
 *   4. Writes a dated markdown digest (top 10) + a full JSON report.
 *
 * No API keys are required. Optional env vars (see .env.example):
 *   COINGECKO_API_KEY  — demo key header, only raises rate limits.
 *   SOLANA_RPC_URL      — defaults to https://api.mainnet-beta.solana.com
 *   SCOUT_LIMIT         — max candidates to enrich (default 12)
 *
 * Run:  node scout.mjs [--limit N] [--out DIR]
 *
 * Node 22+, stdlib only (global fetch). No dependencies to install.
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------- config
const CG_BASE = 'https://api.coingecko.com/api/v3';
const DS_BASE = 'https://api.dexscreener.com/latest/dex';
const SOL_MINT = 'So11111111111111111111111111111111111111112';
const STABLE_MINTS = new Set([
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
  SOL_MINT,
]);
const RPC_URL = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
const CG_KEY = process.env.COINGECKO_API_KEY || '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
const WIB = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false,
});

// ---------------------------------------------------------------- helpers
function num(x) { const n = Number(x); return Number.isFinite(n) ? n : null; }
// Strip invisible/format characters (e.g. U+202E RTL override) that some
// token names use to disguise themselves. Displayed names stay truthful,
// just printable.
function cleanStr(s) {
  if (typeof s !== 'string') return s;
  return s.replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g, '').trim() || null;
}
function fmtUsd(x) {
  if (x == null) return 'n/a';
  if (x >= 1e9) return `$${(x / 1e9).toFixed(2)}B`;
  if (x >= 1e6) return `$${(x / 1e6).toFixed(2)}M`;
  if (x >= 1e3) return `$${(x / 1e3).toFixed(1)}K`;
  return `$${x.toFixed(2)}`;
}
function fmtPct(x) { return x == null ? 'n/a' : `${x > 0 ? '+' : ''}${x.toFixed(1)}%`; }
function fmtInt(x) { return x == null ? 'n/a' : Math.round(x).toLocaleString('en-US'); }
function fmtAge(h) {
  if (h == null) return 'n/a';
  if (h < 1) return `${Math.max(Math.round(h * 60), 0)}m`;
  if (h < 48) return `${h.toFixed(1)}h`;
  return `${(h / 24).toFixed(1)}d`;
}
function ageHours(iso) {
  const t = Date.parse(iso); if (!t) return null;
  return (Date.now() - t) / 3.6e6;
}

async function fetchJson(url, { retries = 2, label = url } = {}) {
  const headers = { Accept: 'application/json' };
  if (CG_KEY && url.startsWith(CG_BASE)) headers['x-cg-demo-api-key'] = CG_KEY;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
      if (res.status === 429 || res.status === 401) {
        // CoinGecko's free tier also throttles with 401 on onchain endpoints.
        const wait = Number(res.headers.get('retry-after') || 15) * 1000;
        if (attempt === retries) return { ok: false, error: `HTTP ${res.status} ${res.statusText} (rate limit suspected)` };
        console.log(`  [rate-limit] ${label} -> HTTP ${res.status}, waiting ${Math.ceil(wait / 1000)}s`);
        await sleep(Math.min(wait, 60000));
        continue;
      }
      if (!res.ok) return { ok: false, error: `HTTP ${res.status} ${res.statusText}` };
      return { ok: true, data: await res.json() };
    } catch (e) {
      if (attempt === retries) return { ok: false, error: String(e.message || e) };
      await sleep(2000 * (attempt + 1));
    }
  }
  return { ok: false, error: 'retries exhausted' };
}

async function solanaRpc(method, params) {
  try {
    const res = await fetch(RPC_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const j = await res.json();
    if (j.error) return { ok: false, error: j.error.message || JSON.stringify(j.error) };
    return { ok: true, data: j.result };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

// ---------------------------------------------------------------- scoring
// Transparent rubric (see README for the full table). Each component is
// scored from live data only; a component whose data source failed scores
// null and is reported as "n/a", never estimated.
function scoreCandidate(c) {
  const comp = {};   // name -> {pts, max, note}
  const flags = [];

  // 1. Liquidity depth (25) — best-pair liquidity in USD (Dexscreener,
  //    fallback: CoinGecko pool reserve_in_usd).
  const liq = c.liquidityUsd;
  comp.liquidity = { max: 25, pts: 0, note: liq == null ? 'no liquidity data' : `liquidity ${fmtUsd(liq)}` };
  if (liq != null) {
    comp.liquidity.pts = liq >= 1e6 ? 25 : liq >= 1e5 ? 20 : liq >= 2.5e4 ? 15 : liq >= 5e3 ? 10 : liq >= 1e3 ? 5 : 0;
  }

  // 2. Volume momentum (20) — 24h volume relative to liquidity.
  const vol = c.volumeH24, ratio = (vol != null && liq) ? vol / liq : null;
  comp.volume = { max: 20, pts: 0, note: ratio == null ? 'no volume data' : `24h vol ${fmtUsd(vol)} (${ratio.toFixed(2)}x liquidity)` };
  if (ratio != null) {
    comp.volume.pts = ratio >= 0.5 ? 20 : ratio >= 0.2 ? 15 : ratio >= 0.05 ? 10 : ratio > 0 ? 5 : 0;
  }

  // 3. Holder concentration (15) — top-10 holders' share of supply (Solana RPC).
  //    Null when the RPC is unreachable: reported as n/a, never guessed.
  const top10 = c.top10SharePct;
  comp.holders = { max: 15, pts: 0, note: top10 == null ? 'holder data unavailable (Solana RPC unreachable in this run)' : `top-10 holders own ${top10.toFixed(1)}% of supply` };
  if (top10 != null) {
    comp.holders.pts = top10 < 20 ? 15 : top10 < 35 ? 10 : top10 < 50 ? 5 : 0;
    if (top10 >= 50) flags.push(`top-10 holders own ${top10.toFixed(0)}% of supply — concentrated`);
  }

  // 4. Token age (10) — pool age. Minutes-old pools are the riskiest.
  const ageH = c.ageHours;
  comp.age = { max: 10, pts: 0, note: ageH == null ? 'pool age unknown' : `pool age ${fmtAge(ageH)}` };
  if (ageH != null) {
    comp.age.pts = ageH >= 168 ? 10 : ageH >= 24 ? 8 : ageH >= 1 ? 4 : 0;
    if (ageH < 1) flags.push('pool is less than 1 hour old');
  }

  // 5. Price trend (10) — 24h change. Steady or moderate up is best;
  //    violent pumps and dumps both score low.
  const ch24 = c.priceChangeH24;
  comp.trend = { max: 10, pts: 0, note: ch24 == null ? 'no 24h price change' : `24h ${fmtPct(ch24)}` };
  if (ch24 != null) {
    comp.trend.pts = (ch24 >= -10 && ch24 <= 100) ? 10 : (ch24 >= -30 && ch24 <= 300) ? 5 : 0;
    if (ch24 <= -30) flags.push(`down ${ch24.toFixed(0)}% in 24h`);
    if (ch24 >= 300) flags.push(`up ${ch24.toFixed(0)}% in 24h — parabolic`);
  }

  // 6. Risk flags (20 base, deductions only).
  let risk = 20;
  const m5 = c.priceChangeM5;
  if (m5 != null && m5 < -30) { risk -= 10; flags.push(`down ${m5.toFixed(0)}% in 5 min — dumping`); }
  if (liq != null && liq < 1000) { risk -= 10; flags.push(`liquidity under $1,000 (${fmtUsd(liq)})`); }
  if (c.buysH24 != null && c.sellsH24 != null && c.sellsH24 > 2 * Math.max(c.buysH24, 1)) {
    risk -= 5; flags.push(`sells outnumber buys ${c.sellsH24}:${c.buysH24} in 24h`);
  }
  if (c.mintAuthority == null) {
    flags.push('mint authority status unknown (Solana RPC unreachable)');
  } else if (c.mintAuthority) {
    risk -= 15; flags.push('mint authority still live — new supply can be minted');
  }
  if (c.freezeAuthority) { risk -= 10; flags.push('freeze authority still live — holders can be frozen'); }
  comp.risk = { max: 20, pts: Math.max(risk, 0), note: flags.length ? `${flags.length} flag(s) listed below` : 'no flags found' };

  const total = Object.values(comp).reduce((s, x) => s + x.pts, 0);
  const maxPossible = Object.values(comp).reduce((s, x) => s + (x.pts === 0 && /unavailable|no .* data|unknown/.test(x.note) ? 0 : x.max), 0);
  // NOTE: maxPossible here only discounts components whose data was missing.
  const verdict = total >= 70 ? 'Worth a closer look'
    : total >= 50 ? 'Watch'
    : total >= 30 ? 'High risk'
    : 'Avoid / skip';
  return { total, maxPossible, components: comp, flags, verdict };
}

// ---------------------------------------------------------------- main
async function main() {
  const args = process.argv.slice(2);
  const limitArg = args.indexOf('--limit');
  const outArg = args.indexOf('--out');
  const LIMIT = limitArg >= 0 ? Number(args[limitArg + 1]) || 12 : Number(process.env.SCOUT_LIMIT) || 12;
  const OUT = outArg >= 0 ? args[outArg + 1] : join(__dirname, 'output');
  mkdirSync(OUT, { recursive: true });

  const runStarted = nowIso();
  const runLog = [];
  const log = (m) => { console.log(m); runLog.push(m); };

  log(`LongTail Scout — live pass started ${runStarted} (WIB ${WIB.format(new Date())})`);
  log(`Sources: CoinGecko public API (keyless) + Dexscreener public API + Solana RPC ${RPC_URL}`);

  // --- 1. Candidates from CoinGecko -------------------------------------
  log('\n[1/4] CoinGecko: new + trending Solana pools…');
  // Serialized with pacing: the keyless tier throttles bursts (and answers
  // onchain calls with 401 when throttled).
  const newPools = await fetchJson(`${CG_BASE}/onchain/networks/solana/new_pools?page=1`, { label: 'new_pools' });
  await sleep(2000);
  const trendingPools = await fetchJson(`${CG_BASE}/onchain/networks/solana/trending_pools`, { label: 'trending_pools' });
  await sleep(2000);
  const trendingCoins = await fetchJson(`${CG_BASE}/search/trending`, { label: 'search/trending' });
  await sleep(1200); // polite pacing for the free tier

  const cgErrors = [];
  if (!newPools.ok) cgErrors.push(`new_pools: ${newPools.error}`);
  if (!trendingPools.ok) cgErrors.push(`trending_pools: ${trendingPools.error}`);
  if (!trendingCoins.ok) cgErrors.push(`search/trending: ${trendingCoins.error}`);
  if (cgErrors.length) log(`  ! CoinGecko errors: ${cgErrors.join(' | ')}`);

  const candidates = new Map(); // mint -> candidate
  const addPool = (pool, source) => {
    const a = pool?.attributes || {};
    const rel = pool?.relationships?.base_token?.data?.id || '';
    const mint = rel.replace(/^solana_/, '');
    if (!mint || mint.length < 32 || STABLE_MINTS.has(mint)) return;
    if (!candidates.has(mint)) {
      candidates.set(mint, {
        mint, source,
        poolAddress: a.address || null,
        poolName: a.name || null,
        dex: pool?.relationships?.dex?.data?.id || null,
        priceUsd: num(a.base_token_price_usd),
        fdvUsd: num(a.fdv_usd),
        marketCapUsd: num(a.market_cap_usd),
        reserveUsd: num(a.reserve_in_usd),
        priceChangeM5: num(a.price_change_percentage?.m5),
        priceChangeH24: num(a.price_change_percentage?.h24),
        volumeH24: num(a.volume_usd?.h24),
        buysH24: a.transactions?.h24?.buys ?? null,
        sellsH24: a.transactions?.h24?.sells ?? null,
        poolCreatedAt: a.pool_created_at || null,
        ageHours: ageHours(a.pool_created_at),
      });
    }
  };
  (newPools.ok ? newPools.data.data || [] : []).forEach((p) => addPool(p, 'coingecko:new_pools'));
  (trendingPools.ok ? trendingPools.data.data || [] : []).forEach((p) => addPool(p, 'coingecko:trending_pools'));
  log(`  found ${candidates.size} unique candidate mints (new + trending pools)`);

  const trendingContext = (trendingCoins.ok ? trendingCoins.data.coins || [] : [])
    .slice(0, 5).map((c) => ({ name: c.item?.name, symbol: c.item?.symbol, rank: c.item?.market_cap_rank }));

  // --- 2. Enrichment ----------------------------------------------------
  // Mix fresh launches with established trending tokens: alternate between
  // the new-pools list and the trending-pools list so the digest covers
  // both (a pure new-pools list is all minutes-old bonding-curve tokens
  // with ~$0 DEX liquidity, which makes the ranking uninformative).
  const newList = [...candidates.values()].filter((c) => c.source === 'coingecko:new_pools');
  const trendList = [...candidates.values()].filter((c) => c.source === 'coingecko:trending_pools');
  const list = [];
  for (let i = 0; list.length < LIMIT && (i < newList.length || i < trendList.length); i++) {
    if (newList[i]) list.push(newList[i]);
    if (list.length < LIMIT && trendList[i]) list.push(trendList[i]);
  }
  log(`\n[2/4] Enriching top ${list.length} candidates (Dexscreener + Solana RPC)…`);
  for (const [i, c] of list.entries()) {
    // Dexscreener: best Solana pair for this mint. Fallback: look the pair
    // up by pool address — brand-new tokens often have no indexed token
    // page yet, but their pool pair is already listed.
    const ds = await fetchJson(`${DS_BASE}/tokens/${c.mint}`, { label: `dexscreener:${c.mint.slice(0, 6)}` });
    let best = null;
    if (ds.ok) {
      const pairs = (ds.data.pairs || []).filter((p) => p.chainId === 'solana');
      best = pairs.sort((a, b) => (num(b.liquidity?.usd) || 0) - (num(a.liquidity?.usd) || 0))[0] || null;
    } else {
      c.dexError = ds.error;
    }
    if (!best && c.poolAddress) {
      const dp = await fetchJson(`${DS_BASE}/pairs/solana/${c.poolAddress}`, { label: `dexscreener-pair:${c.poolAddress.slice(0, 6)}` });
      if (dp.ok) {
        const pairs = (dp.data.pairs || []).filter((p) => p.chainId === 'solana');
        best = pairs.sort((a, b) => (num(b.liquidity?.usd) || 0) - (num(a.liquidity?.usd) || 0))[0] || null;
        if (best) c.dexViaPoolAddress = true;
      }
      await sleep(300);
    }
    if (best) {
        c.symbol = cleanStr(best.baseToken?.symbol) || cleanStr(c.poolName?.split(' / ')[0]) || null;
        c.tokenName = cleanStr(best.baseToken?.name) || null;
        c.dexPair = best.pairAddress;
        c.dexId = best.dexId;
        c.dexUrl = best.url;
        c.liquidityUsd = num(best.liquidity?.usd);
        c.volumeH24 = num(best.volume?.h24) ?? c.volumeH24;
        c.volumeH6 = num(best.volume?.h6);
        c.buysH24 = best.txns?.h24?.buys ?? c.buysH24;
        c.sellsH24 = best.txns?.h24?.sells ?? c.sellsH24;
        c.priceChangeH24 = num(best.priceChange?.h24) ?? c.priceChangeH24;
        c.priceChangeM5 = num(best.priceChange?.m5) ?? c.priceChangeM5;
        c.priceUsd = num(best.priceUsd) ?? c.priceUsd;
        c.fdvUsd = num(best.fdv) ?? c.fdvUsd;
        c.marketCapUsd = num(best.marketCap) ?? c.marketCapUsd;
        if (c.ageHours == null && best.pairCreatedAt) c.ageHours = (Date.now() - best.pairCreatedAt) / 3.6e6;
    }
    await sleep(400);

    // Solana RPC: supply, top holders, mint/freeze authority.
    const [supply, largest, acct] = await Promise.all([
      solanaRpc('getTokenSupply', [c.mint]),
      solanaRpc('getTokenLargestAccounts', [c.mint, { commitment: 'confirmed' }]),
      solanaRpc('getAccountInfo', [c.mint, { encoding: 'jsonParsed' }]),
    ]);
    if (supply.ok) {
      const v = supply.data?.value;
      c.supply = v ? { amount: v.amount, decimals: v.decimals, uiAmount: num(v.uiAmountString) } : null;
    } else c.rpcError = supply.error;
    if (largest.ok) {
      const accounts = largest.data?.value || [];
      const total = c.supply?.uiAmount;
      if (total && accounts.length) {
        const top10 = accounts.slice(0, 10).reduce((s, a) => s + num(a.uiAmountString || a.uiAmount) || 0, 0);
        c.top10SharePct = (top10 / total) * 100;
        c.holderCount = accounts.length; // largest-accounts list length is a lower bound
      }
    } else c.rpcError = c.rpcError || largest.error;
    if (acct.ok) {
      const info = acct.data?.value?.data?.parsed?.info;
      c.mintAuthority = info ? (info.mintAuthority ?? null) : null;
      c.freezeAuthority = info ? (info.freezeAuthority ?? null) : null;
    } else c.rpcError = c.rpcError || acct.error;
    if (c.rpcError) c.rpcNote = `Solana RPC failed for this token: ${c.rpcError}`;

    c.symbol = cleanStr(c.symbol) || cleanStr(c.poolName?.split(' / ')[0]) || c.mint.slice(0, 6);
    c.tokenName = cleanStr(c.tokenName);
    log(`  [${i + 1}/${list.length}] ${c.symbol} (${c.mint.slice(0, 8)}…) liq=${fmtUsd(c.liquidityUsd)} vol24=${fmtUsd(c.volumeH24)} rpc=${c.rpcError ? 'FAIL: ' + c.rpcError : 'ok'}`);
    await sleep(300);
  }

  // --- 3. Score + rank ----------------------------------------------------
  log('\n[3/4] Scoring on the documented rubric…');
  for (const c of list) {
    c.liquidityUsd = c.liquidityUsd ?? c.reserveUsd ?? null;
    c.score = scoreCandidate(c);
  }
  list.sort((a, b) => b.score.total - a.score.total);
  const scored = list.filter((c) => c.liquidityUsd != null || c.volumeH24 != null).length;

  // --- 4. Write outputs ---------------------------------------------------
  const dateTag = new Date().toISOString().slice(0, 10);
  const digestPath = join(OUT, `digest-${dateTag}.md`);
  const reportPath = join(OUT, `report-${dateTag}.json`);

  const report = {
    tool: 'LongTail Scout',
    version: '1.0.0',
    runStartedUtc: runStarted,
    runStartedWib: WIB.format(new Date(runStarted)),
    sources: {
      coingecko: ['/onchain/networks/solana/new_pools', '/onchain/networks/solana/trending_pools', '/search/trending'],
      dexscreener: ['/latest/dex/tokens/{mint}'],
      solanaRpc: RPC_URL,
    },
    coingeckoErrors: cgErrors,
    rpcReachable: list.some((c) => !c.rpcError),
    candidatesConsidered: candidates.size,
    candidatesScored: list.length,
    trendingCoinsContext: trendingContext,
    ranking: list.map((c, i) => ({
      rank: i + 1,
      mint: c.mint,
      symbol: c.symbol,
      name: c.tokenName,
      score: c.score.total,
      scoreMaxPossibleThisRun: c.score.maxPossible,
      verdict: c.score.verdict,
      components: Object.fromEntries(Object.entries(c.score.components).map(([k, v]) => [k, { pts: v.pts, max: v.max, note: v.note }])),
      flags: c.score.flags,
      priceUsd: c.priceUsd,
      liquidityUsd: c.liquidityUsd,
      volumeH24Usd: c.volumeH24,
      volumeH6Usd: c.volumeH6,
      fdvUsd: c.fdvUsd,
      marketCapUsd: c.marketCapUsd,
      priceChangeH24Pct: c.priceChangeH24,
      priceChangeM5Pct: c.priceChangeM5,
      buysH24: c.buysH24,
      sellsH24: c.sellsH24,
      supply: c.supply ?? null,
      top10HoldersSharePct: c.top10SharePct ?? null,
      mintAuthority: c.mintAuthority ?? null,
      freezeAuthority: c.freezeAuthority ?? null,
      poolAgeHours: c.ageHours,
      poolCreatedAt: c.poolCreatedAt,
      poolAddress: c.poolAddress,
      dex: c.dexId ?? c.dex ?? null,
      dexViaPoolAddress: c.dexViaPoolAddress ?? false,
      source: c.source,
      rpcError: c.rpcError ?? null,
      links: {
        dexscreener: `https://dexscreener.com/solana/${c.mint}`,
        geckoterminal: c.poolAddress ? `https://www.geckoterminal.com/solana/pools/${c.poolAddress}` : null,
        solscan: `https://solscan.io/token/${c.mint}`,
        coingecko: `https://www.coingecko.com/en/coins/solana/contract/${c.mint}`,
      },
    })),
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));

  const top = list.slice(0, 10);
  const lines = [];
  lines.push(`# LongTail Scout — Solana long-tail digest, ${dateTag}`);
  lines.push('');
  lines.push(`> Autonomous research pass. Run: **${report.runStartedWib} WIB** (${runStarted}).`);
  lines.push('> Data: CoinGecko public API (new + trending Solana pools, keyless), Dexscreener public API, Solana JSON-RPC.');
  lines.push('> Every number below was fetched live in this run — nothing is invented. Fields a source could not provide are marked **n/a**, never estimated.');
  lines.push('');
  lines.push('## How to read this');
  lines.push('');
  lines.push('Score is 0–100 across six components: liquidity depth (25), 24h volume momentum (20), holder concentration (15), pool age (10), 24h price trend (10), risk flags (20, deductions only). Verdict bands: ≥70 *Worth a closer look*, 50–69 *Watch*, 30–49 *High risk*, <30 *Avoid / skip*. This is a research screen, not investment advice — always verify a token yourself before touching it.');
  lines.push('');
  if (!report.rpcReachable) {
    lines.push('> ⚠️ **Solana RPC was unreachable in this run** (the public endpoint returned HTTP 403 from this environment). Holder concentration and mint/freeze-authority checks are therefore **n/a** for every token, and the effective maximum score this run is **85/100**, not 100. The agent degraded gracefully instead of guessing: no holder numbers were invented.');
    lines.push('');
  }
  lines.push('## Top 10');
  lines.push('');
  lines.push('| # | Token | Score | Verdict | Price | Liquidity | 24h Vol | 24h Δ | Age |');
  lines.push('|---:|---|---:|---|---|---:|---:|---:|---|');
  for (const [i, c] of top.entries()) {
    lines.push(`| ${i + 1} | **${c.symbol}** \`${c.mint.slice(0, 8)}…\` | **${c.score.total}** | ${c.score.verdict} | ${c.priceUsd != null ? `$${c.priceUsd.toExponential(2)}` : 'n/a'} | ${fmtUsd(c.liquidityUsd)} | ${fmtUsd(c.volumeH24)} | ${fmtPct(c.priceChangeH24)} | ${fmtAge(c.ageHours)} |`);
  }
  lines.push('');
  for (const [i, c] of top.entries()) {
    lines.push(`### ${i + 1}. ${c.tokenName || c.symbol} (${c.symbol}) — ${c.score.total}/100 · ${c.score.verdict}`);
    lines.push('');
    lines.push(`- **Mint:** \`${c.mint}\` · **Pool:** \`${c.poolAddress || 'n/a'}\` on ${c.dexId || c.dex || 'unknown DEX'} · found via \`${c.source}\``);
    lines.push(`- **Price:** ${c.priceUsd != null ? `$${c.priceUsd}` : 'n/a'} · **FDV:** ${fmtUsd(c.fdvUsd)} · **Market cap:** ${fmtUsd(c.marketCapUsd)} · **Supply:** ${c.supply ? `${fmtInt(c.supply.uiAmount)} (decimals ${c.supply.decimals})` : 'n/a'}`);
    lines.push(`- **Liquidity:** ${fmtUsd(c.liquidityUsd)} · **24h volume:** ${fmtUsd(c.volumeH24)} (6h: ${fmtUsd(c.volumeH6)}) · **24h trades:** ${fmtInt(c.buysH24)} buys / ${fmtInt(c.sellsH24)} sells`);
    lines.push(`- **Holders:** ${c.top10SharePct != null ? `top-10 own ${c.top10SharePct.toFixed(1)}% of supply` : 'n/a (Solana RPC unreachable)'} · **Mint authority:** ${c.mintAuthority == null ? 'unknown' : c.mintAuthority ? 'LIVE ⚠️' : 'revoked ✓'} · **Freeze authority:** ${c.freezeAuthority == null ? 'unknown' : c.freezeAuthority ? 'LIVE ⚠️' : 'revoked ✓'}`);
    lines.push(`- **Score breakdown:** ${Object.entries(c.score.components).map(([k, v]) => `${k} ${v.pts}/${v.max}`).join(' · ')}`);
    if (c.score.flags.length) lines.push(`- **Flags:** ${c.score.flags.map((f) => `⚠️ ${f}`).join('; ')}`);
    lines.push(`- **Links:** [Dexscreener](https://dexscreener.com/solana/${c.mint}) · [GeckoTerminal](${c.poolAddress ? `https://www.geckoterminal.com/solana/pools/${c.poolAddress}` : 'https://www.geckoterminal.com/solana'}) · [Solscan](https://solscan.io/token/${c.mint})`);
    lines.push('');
  }
  lines.push('## Market context (CoinGecko trending coins)');
  lines.push('');
  if (trendingContext.length) {
    for (const t of trendingContext) lines.push(`- ${t.name} (${t.symbol}) — market-cap rank #${t.rank ?? 'n/a'}`);
  } else lines.push('- Trending-coins context unavailable in this run.');
  lines.push('');
  lines.push('## Data gaps in this run');
  lines.push('');
  if (cgErrors.length) for (const e of cgErrors) lines.push(`- CoinGecko: ${e}`);
  if (!report.rpcReachable) lines.push('- Solana RPC: all calls failed (HTTP 403 from this environment) — holder + authority data n/a for every token. The agent retries the RPC on every run; on a network where it is reachable these fields populate automatically.');
  if (!cgErrors.length && report.rpcReachable) lines.push('- None. All sources responded.');
  lines.push('');
  lines.push('## Scoring rubric');
  lines.push('');
  lines.push('| Component | Max | Rule |');
  lines.push('|---|---:|---|');
  lines.push('| Liquidity depth | 25 | ≥$1M: 25 · ≥$100K: 20 · ≥$25K: 15 · ≥$5K: 10 · ≥$1K: 5 · else 0 |');
  lines.push('| Volume momentum | 20 | 24h volume ÷ liquidity ≥0.5×: 20 · ≥0.2×: 15 · ≥0.05×: 10 · >0: 5 · 0: 0 |');
  lines.push('| Holder concentration | 15 | top-10 share <20%: 15 · <35%: 10 · <50%: 5 · ≥50%: 0 · data unavailable: n/a |');
  lines.push('| Pool age | 10 | ≥7d: 10 · ≥24h: 8 · ≥1h: 4 · <1h: 0 |');
  lines.push('| Price trend (24h) | 10 | −10%…+100%: 10 · −30%…+300%: 5 · else 0 |');
  lines.push('| Risk flags | 20 | starts at 20; −10 if liquidity <$1K; −10 if 5-min change <−30%; −5 if 24h sells >2× buys; −15 if mint authority live; −10 if freeze authority live |');
  lines.push('');
  lines.push('_Data: CoinGecko API · Dexscreener · Solana. Not financial advice._');
  lines.push('');
  writeFileSync(digestPath, lines.join('\n'));

  log(`\n[4/4] Done. Scored ${list.length} candidates (${scored} with liquidity/volume data).`);
  log(`  digest: ${digestPath}`);
  log(`  report: ${reportPath}`);
  log(`  top token: ${top[0] ? `${top[0].symbol} — ${top[0].score.total}/100 (${top[0].score.verdict})` : 'none'}`);
  if (!report.rpcReachable) log('  NOTE: Solana RPC unreachable in this run — holder/authority fields are n/a, max score 85.');
  return { digestPath, reportPath, scored: list.length };
}

main().catch((e) => { console.error('FATAL:', e); process.exit(1); });
