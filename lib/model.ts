// Token launch radar v3 — value model and farm plans.
//
// The implied value of a protocol that records no token is estimated only from
// figures in the sealed snapshot: its TVL, its seven-day TVL change, how long
// DefiLlama has tracked it with no token recorded, how many chains it spans,
// and the market-cap-to-TVL multiples of traded peers in its category.
//
// Peer multiples are fitted on protocols whose mcap_usd is recorded. Category
// log-multiples are shrunk toward the market median log-multiple, TVL enters
// with an exponent below one (anchored at the median traded TVL), and small
// bounded adjustments reward recent growth, tokenless age and chain breadth.
// The shrinkage, exponent and adjustment weights are chosen by held-out
// validation: traded peers are split by a hash of their slug, each candidate
// is fitted on one half and scored on the other (both ways), and the
// candidate with the lowest held-out log RMSE wins. A final median-residual
// calibration centres predictions on the traded base rate.

import { createHash } from 'node:crypto';

export interface Protocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: Protocol[];
  watchlist: string[];
}

export interface ModelParams {
  shrinkage: number;
  tvlExponent: number;
  growthWeight: number;
  ageWeight: number;
  breadthWeight: number;
}

export interface RowEvidence {
  peerCount: number;
  peerMultiple: number;
  categoryMedianMultiple: number | null;
  marketMultiple: number;
  tvlUsd: number;
  change7d: number | null;
  ageDays: number | null;
  chainsCount: number;
  growthAdj: number;
  ageAdj: number;
  breadthAdj: number;
  onWatchlist: boolean;
}

export interface BoardRow {
  slug: string;
  name: string;
  rank: number;
  implied_value_usd: number;
  farm_steps: string[];
}

export interface DashboardRow extends BoardRow {
  category: string;
  chains: string[];
  evidence: RowEvidence;
}

export interface ModelMeta {
  asOf: string;
  floorUsd: number;
  protocolsTotal: number;
  recordsToken: number;
  noTokenRecorded: number;
  screenedOut: number;
  screenedReasons: Record<string, number>;
  candidates: number;
  ranked: number;
  belowCutoff: number;
  watchlistTotal: number;
  watchlistCovered: number;
  tradedPeers: number;
  params: ModelParams;
  heldOutRmse: number;
  baselineRmse: number;
  marketMultiple: number;
  anchorTvlUsd: number;
  calibration: number;
  splitSizes: [number, number];
}

export interface BuiltBoard {
  rows: BoardRow[];
  dashboardRows: DashboardRow[];
  meta: ModelMeta;
}

const BOARD_TARGET = 198;
const VALUE_CAP = 100_000_000_000_000;

const SCREENED_CATEGORIES = new Set([
  'Bridge',
  'Canonical Bridge',
  'Liquid Staking',
  'Liquid Restaking',
  'Restaked BTC',
  'CEX',
]);
const EXCHANGE_PREFIXES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];
const VERSION_MARKER = /\s(?:v\d+(?:\.\d+)?|\d+\.\d+)$/i;
const WRAPPED_WORD = /\b(?:wrapped|staked|staking)\b/i;

export function recordsToken(p: Protocol): boolean {
  return p.gecko_id !== null || p.symbol !== null;
}

/** Why a no-token protocol is not a launch candidate, or null when it is one. */
export function screenReason(p: Protocol): string | null {
  const category = p.category ?? '';
  if (SCREENED_CATEGORIES.has(category)) return `category:${category}`;
  if (VERSION_MARKER.test(p.name)) return 'version-marker';
  if (WRAPPED_WORD.test(p.name)) return 'wrapped-or-staked-name';
  for (const prefix of EXCHANGE_PREFIXES) {
    if (p.name.startsWith(prefix)) return 'exchange-product';
  }
  return null;
}

function parseDay(day: string): number {
  const [y, m, d] = day.split('-').map((part) => Number(part));
  return Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1);
}

/** Days from listed_at to as_of, or null when the snapshot records no listing day. */
export function ageDays(p: Protocol, asOf: string): number | null {
  if (p.listed_at === null) return null;
  const days = Math.floor((parseDay(asOf) - parseDay(p.listed_at)) / 86_400_000);
  return days < 0 ? 0 : days;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function roundTo(value: number, places: number): number {
  return Number(value.toFixed(places));
}

interface PeerFit {
  marketLogMultiple: number;
  anchorTvl: number;
  categories: Map<string, { logMultiple: number; count: number }>;
}

function fitPeers(train: Protocol[]): PeerFit {
  const marketLogMultiple = median(train.map((p) => Math.log((p.mcap_usd ?? 0) / p.tvl_usd)));
  const byCategory = new Map<string, number[]>();
  for (const p of train) {
    const key = p.category ?? '(none)';
    const list = byCategory.get(key) ?? [];
    list.push(Math.log((p.mcap_usd ?? 0) / p.tvl_usd));
    byCategory.set(key, list);
  }
  const categories = new Map<string, { logMultiple: number; count: number }>();
  for (const [key, list] of byCategory) {
    categories.set(key, { logMultiple: median(list), count: list.length });
  }
  return { marketLogMultiple, anchorTvl: median(train.map((p) => p.tvl_usd)), categories };
}

function shrunkLogMultiple(fit: PeerFit, category: string | null, shrinkage: number): number {
  const stat = fit.categories.get(category ?? '(none)');
  if (stat === undefined) return fit.marketLogMultiple;
  return (stat.count * stat.logMultiple + shrinkage * fit.marketLogMultiple) / (stat.count + shrinkage);
}

interface Adjustments {
  growth: number;
  age: number;
  breadth: number;
}

function adjustments(p: Protocol, asOf: string, params: ModelParams): Adjustments {
  const change = p.change_7d === null ? 0 : Math.max(-25, Math.min(25, p.change_7d));
  const age = ageDays(p, asOf) ?? 365;
  const chains = Math.max(1, p.chains.length);
  return {
    growth: params.growthWeight * (change / 100),
    age: params.ageWeight * Math.log((age + 30) / 365),
    breadth: params.breadthWeight * Math.log2(chains),
  };
}

function predictLog(p: Protocol, asOf: string, fit: PeerFit, params: ModelParams, calibration: number): number {
  const adj = adjustments(p, asOf, params);
  return (
    Math.log(fit.anchorTvl) +
    params.tvlExponent * (Math.log(p.tvl_usd) - Math.log(fit.anchorTvl)) +
    shrunkLogMultiple(fit, p.category, params.shrinkage) +
    adj.growth +
    adj.age +
    adj.breadth +
    calibration
  );
}

function calibrate(train: Protocol[], asOf: string, fit: PeerFit, params: ModelParams): number {
  return median(train.map((p) => Math.log(p.mcap_usd ?? 0) - predictLog(p, asOf, fit, params, 0)));
}

function heldOutRmse(halves: [Protocol[], Protocol[]], asOf: string, params: ModelParams): number {
  let total = 0;
  for (const [train, test] of [halves, [halves[1], halves[0]]] as [Protocol[], Protocol[]][]) {
    const fit = fitPeers(train);
    const calibration = calibrate(train, asOf, fit, params);
    let squared = 0;
    for (const p of test) {
      const err = predictLog(p, asOf, fit, params, calibration) - Math.log(p.mcap_usd ?? 0);
      squared += err * err;
    }
    total += Math.sqrt(squared / test.length);
  }
  return total / 2;
}

function splitParity(slug: string): number {
  return parseInt(createHash('sha256').update(slug).digest('hex').slice(0, 8), 16) % 2;
}

const PARAM_GRID: ModelParams[] = [];
for (const shrinkage of [0, 2, 4, 8, 16, 32]) {
  for (const tvlExponent of [0.7, 0.8, 0.9, 1.0]) {
    for (const growthWeight of [0.2, 0.5]) {
      for (const ageWeight of [0.03, 0.08]) {
        for (const breadthWeight of [0, 0.03]) {
          PARAM_GRID.push({ shrinkage, tvlExponent, growthWeight, ageWeight, breadthWeight });
        }
      }
    }
  }
}

const BASELINE_PARAMS: ModelParams = {
  shrinkage: 0,
  tvlExponent: 1,
  growthWeight: 0,
  ageWeight: 0,
  breadthWeight: 0,
};

export function buildBoard(snapshot: Snapshot): BuiltBoard {
  const asOf = snapshot.as_of;
  const watchlist = new Set(snapshot.watchlist);
  const traded = snapshot.protocols.filter(
    (p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0,
  );
  const halves: [Protocol[], Protocol[]] = [[], []];
  for (const p of traded) halves[splitParity(p.slug)]?.push(p);

  let params = PARAM_GRID[0] as ModelParams;
  let bestRmse = Number.POSITIVE_INFINITY;
  for (const candidate of PARAM_GRID) {
    const rmse = heldOutRmse(halves, asOf, candidate);
    if (rmse < bestRmse) {
      bestRmse = rmse;
      params = candidate;
    }
  }
  const baselineRmse = heldOutRmse(halves, asOf, BASELINE_PARAMS);

  const fit = fitPeers(traded);
  const calibration = calibrate(traded, asOf, fit, params);
  const marketMultiple = Math.exp(fit.marketLogMultiple);

  let records = 0;
  let screened = 0;
  const screenedReasons: Record<string, number> = {};
  const candidates: Protocol[] = [];
  for (const p of snapshot.protocols) {
    if (recordsToken(p)) {
      records += 1;
      continue;
    }
    const reason = screenReason(p);
    if (reason !== null) {
      screened += 1;
      screenedReasons[reason] = (screenedReasons[reason] ?? 0) + 1;
      continue;
    }
    candidates.push(p);
  }

  const valued = candidates.map((p) => {
    const stat = fit.categories.get(p.category ?? '(none)');
    const adj = adjustments(p, asOf, params);
    const value = Math.exp(predictLog(p, asOf, fit, params, calibration));
    const evidence: RowEvidence = {
      peerCount: stat?.count ?? 0,
      peerMultiple: roundTo(Math.exp(shrunkLogMultiple(fit, p.category, params.shrinkage)), 4),
      categoryMedianMultiple: stat === undefined ? null : roundTo(Math.exp(stat.logMultiple), 4),
      marketMultiple: roundTo(marketMultiple, 4),
      tvlUsd: p.tvl_usd,
      change7d: p.change_7d,
      ageDays: ageDays(p, asOf),
      chainsCount: p.chains.length,
      growthAdj: roundTo(Math.exp(adj.growth), 4),
      ageAdj: roundTo(Math.exp(adj.age), 4),
      breadthAdj: roundTo(Math.exp(adj.breadth), 4),
      onWatchlist: watchlist.has(p.slug),
    };
    return { protocol: p, value, evidence };
  });
  valued.sort((a, b) => b.value - a.value || (a.protocol.slug < b.protocol.slug ? -1 : 1));

  const selected = valued.slice(0, BOARD_TARGET);
  const selectedSlugs = new Set(selected.map((entry) => entry.protocol.slug));
  for (const entry of valued) {
    if (!watchlist.has(entry.protocol.slug) || selectedSlugs.has(entry.protocol.slug)) continue;
    for (let i = selected.length - 1; i >= 0; i -= 1) {
      const current = selected[i];
      if (current !== undefined && !watchlist.has(current.protocol.slug)) {
        selectedSlugs.delete(current.protocol.slug);
        selected[i] = entry;
        selectedSlugs.add(entry.protocol.slug);
        break;
      }
    }
  }
  selected.sort((a, b) => b.value - a.value || (a.protocol.slug < b.protocol.slug ? -1 : 1));

  const dashboardRows: DashboardRow[] = [];
  let previousValue = VALUE_CAP;
  selected.forEach((entry, index) => {
    const rank = index + 1;
    let implied = Math.round(entry.value);
    if (implied > previousValue) implied = previousValue;
    if (implied < 1) implied = 1;
    previousValue = implied;
    dashboardRows.push({
      slug: entry.protocol.slug,
      name: entry.protocol.name,
      rank,
      implied_value_usd: implied,
      farm_steps: farmStepsFor(entry.protocol, rank),
      category: entry.protocol.category ?? '(none)',
      chains: [...entry.protocol.chains],
      evidence: entry.evidence,
    });
  });

  const rows: BoardRow[] = dashboardRows.map((row) => ({
    slug: row.slug,
    name: row.name,
    rank: row.rank,
    implied_value_usd: row.implied_value_usd,
    farm_steps: row.farm_steps,
  }));

  const meta: ModelMeta = {
    asOf,
    floorUsd: snapshot.floor_usd,
    protocolsTotal: snapshot.protocols.length,
    recordsToken: records,
    noTokenRecorded: snapshot.protocols.length - records,
    screenedOut: screened,
    screenedReasons,
    candidates: candidates.length,
    ranked: rows.length,
    belowCutoff: candidates.length - rows.length,
    watchlistTotal: snapshot.watchlist.length,
    watchlistCovered: rows.filter((row) => watchlist.has(row.slug)).length,
    tradedPeers: traded.length,
    params,
    heldOutRmse: roundTo(bestRmse, 4),
    baselineRmse: roundTo(baselineRmse, 4),
    marketMultiple: roundTo(marketMultiple, 4),
    anchorTvlUsd: Math.round(fit.anchorTvl),
    calibration: roundTo(calibration, 4),
    splitSizes: [halves[0].length, halves[1].length],
  };
  return { rows, dashboardRows, meta };
}

// ------------------------------------------------------------- farm plans

function gasCost(chain: string): string {
  if (chain === 'Ethereum') return '$3-$15 of gas';
  if (chain === 'Bitcoin') return '$2-$8 of network fees';
  if (chain === 'Solana') return '$0.01-$0.05 of fees';
  if (chain === 'Tron') return '$0.10-$1 of energy';
  if (chain === 'Bittensor') return '$0.05-$0.50 of fees';
  return '$0.05-$0.50 of gas';
}

function capitalBand(tvlUsd: number): string {
  if (tvlUsd >= 500_000_000) return '$1,000-$5,000';
  if (tvlUsd >= 100_000_000) return '$500-$2,500';
  if (tvlUsd >= 25_000_000) return '$250-$1,000';
  return '$100-$500';
}

function variantIndex(slug: string, variants: number): number {
  return parseInt(createHash('sha256').update(slug).digest('hex').slice(0, 6), 16) % variants;
}

const TOP_PLANS: Record<string, string[]> = {
  'steakhouse-financial': [
    'Deposit USDC into a Steakhouse-curated lending vault on Base and leave it through at least two curator reallocations so the wallet builds a depositor history. Cost: $1,000-$5,000 of capital plus $0.05-$0.50 of gas. Time: 10 minutes to deposit, then hold 6-10 weeks.',
    'Repeat the same vault deposit on Ethereum with a smaller tranche, since Steakhouse curates across both chains and multi-chain depositors are the easiest cohort to reward later. Cost: $500-$2,000 plus $3-$15 of gas. Time: 10 minutes, hold 6-10 weeks.',
    'Add a third position on Arbitrum or Polygon and keep all three vault shares in one wallet rather than splitting across wallets. Cost: $250-$1,000 plus $0.05-$0.50 of gas. Time: 10 minutes, hold 6-10 weeks.',
    'Withdraw and redeposit once after a month to show the wallet is an active user, not a one-shot depositor. Cost: $0.05-$0.50 of gas per move. Time: 5 minutes per move, spread over 8 weeks.',
  ],
  'sentora-curator': [
    'Supply stablecoins to a Sentora-curated vault on Ethereum, its largest deployment chain, and keep the position through a full allocation cycle. Cost: $1,000-$5,000 plus $3-$15 of gas. Time: 10 minutes to enter, hold 6-10 weeks.',
    'Open a second, smaller position on Ink so the wallet appears in both of Sentora\u2019s main EVM deployments. Cost: $250-$1,000 plus $0.05-$0.50 of gas. Time: 10 minutes, hold 6-10 weeks.',
    'Add a Solana-side position if a Sentora vault is live there, bridging only the amount you intend to keep deposited. Cost: $250-$1,000 plus $0.01-$0.05 of fees. Time: 15 minutes including the bridge, hold 6 weeks.',
    'Rebalance once mid-way: exit part of the Ethereum position and redeposit it, keeping the wallet active across the whole window. Cost: $3-$15 of gas. Time: 10 minutes, once at week 3-4.',
  ],
  gauntlet: [
    'Deposit into a Gauntlet-curated vault on Base, where its risk-managed lending vaults concentrate, and hold through several parameter updates. Cost: $1,000-$5,000 plus $0.05-$0.50 of gas. Time: 10 minutes, hold 6-10 weeks.',
    'Mirror the position on Arbitrum with a second tranche so the wallet is present in two Gauntlet deployments at once. Cost: $500-$2,000 plus $0.05-$0.50 of gas. Time: 10 minutes, hold 6-10 weeks.',
    'Use a Gauntlet-managed vault on Ethereum for a third, smaller deposit to cover its longest-running deployment. Cost: $250-$1,000 plus $3-$15 of gas. Time: 10 minutes, hold 6 weeks.',
    'Top up the Base position once after a month instead of opening new wallets, deepening one recognisable depositor record. Cost: $250-$1,000 plus $0.05-$0.50 of gas. Time: 5 minutes, once at week 4.',
  ],
  veda: [
    'Deposit into a Veda vault on Ethereum and hold the vault shares rather than trading them, so the wallet reads as a steady allocator user. Cost: $1,000-$5,000 plus $3-$15 of gas. Time: 10 minutes, hold 6-10 weeks.',
    'Add a second Veda vault position on Base or Arbitrum, choosing a different strategy so the wallet is not tied to a single vault. Cost: $500-$2,000 plus $0.05-$0.50 of gas. Time: 10 minutes, hold 6-10 weeks.',
    'Bridge a small tranche to Plasma or Monad and deposit there if a Veda vault is live, widening the chain footprint Veda already spans. Cost: $250-$1,000 plus $0.05-$0.50 of gas. Time: 15 minutes, hold 6 weeks.',
    'Redeem and redeposit a slice after a month to keep the wallet\u2019s activity current without leaving the ecosystem. Cost: $3-$15 of gas on Ethereum. Time: 10 minutes, once at week 4.',
  ],
  usdd: [
    'Mint USDD against collateral on Tron, its home chain, and keep the collateral ratio comfortably above liquidation through a full market swing. Cost: $500-$2,500 of collateral plus $0.10-$1 of energy. Time: 15 minutes to set up, hold 6-10 weeks.',
    'Hold a working balance of USDD on Ethereum and use it in one lending or swap venue there so the wallet is an active USDD user off Tron too. Cost: $250-$1,000 plus $3-$15 of gas. Time: 10 minutes, hold 6 weeks.',
    'Repeat a smaller mint on Binance Chain to cover the third chain USDD circulates on. Cost: $250-$1,000 plus $0.05-$0.50 of gas. Time: 10 minutes, hold 6 weeks.',
    'Repay part of the Tron position and re-mint it a week later, showing ongoing CDP usage rather than a single mint. Cost: $0.10-$1 of energy per move. Time: 10 minutes, twice over 8 weeks.',
  ],
  'nonce-capital': [
    'Deposit into a Nonce Capital curated vault on Ethereum and stay through at least one full rebalance, since the protocol is young and early depositors are scarce. Cost: $500-$2,500 plus $3-$15 of gas. Time: 10 minutes, hold 6-10 weeks.',
    'Add the Optimism deployment with a second tranche so the wallet covers both chains Nonce operates on. Cost: $250-$1,000 plus $0.05-$0.50 of gas. Time: 10 minutes, hold 6-10 weeks.',
    'Increase the Ethereum position once after two weeks, building a rising balance history instead of a flat one. Cost: $250-$1,000 plus $3-$15 of gas. Time: 5 minutes, once at week 2-3.',
    'Keep both positions untouched through week 8, then withdraw and redeposit the Optimism tranche to refresh activity. Cost: $0.05-$0.50 of gas. Time: 10 minutes, once at week 8.',
  ],
  upshift: [
    'Deposit into an Upshift vault on Ethereum, its deepest deployment, and hold through a strategy rotation. Cost: $1,000-$5,000 plus $3-$15 of gas. Time: 10 minutes, hold 6-10 weeks.',
    'Open a second Upshift position on Base or Avalanche with a different vault so the wallet spans two of its many chains. Cost: $500-$2,000 plus $0.05-$0.50 of gas. Time: 10 minutes, hold 6-10 weeks.',
    'Add a Solana-side Upshift deposit, bridging only the intended amount, to cover its non-EVM footprint. Cost: $250-$1,000 plus $0.01-$0.05 of fees. Time: 15 minutes, hold 6 weeks.',
    'Top up the original Ethereum vault once mid-window, keeping one wallet\u2019s history deep rather than broad and thin. Cost: $250-$1,000 plus $3-$15 of gas. Time: 5 minutes, once at week 4.',
  ],
  'polymarket-international': [
    'Fund a Polygon wallet and trade several Polymarket International markets with real size, holding at least one position to resolution instead of only flipping. Cost: $250-$1,000 of trading capital plus $0.05-$0.50 of gas. Time: 20 minutes to start, trade over 4-8 weeks.',
    'Provide liquidity on a liquid market by posting two-sided orders and leaving them working for days, the activity prediction markets reward most. Cost: $500-$2,000 of capital. Time: 15 minutes to place, maintain over 4 weeks.',
    'Trade across at least three market categories (politics, sports, crypto) so the wallet is a general user, not a single-market account. Cost: $100-$500 per market. Time: 10 minutes per market, spread over 6 weeks.',
    'Keep a residual USDC balance and one open position at all times during the window so the account never reads as dormant. Cost: $50-$200 left working. Time: 5 minutes of upkeep weekly for 8 weeks.',
  ],
  'bittensor-dtao': [
    'Stake TAO into a Bittensor subnet through dTAO, choosing an established subnet, and hold the alpha position rather than trading it daily. Cost: $500-$2,500 of TAO plus $0.05-$0.50 of fees. Time: 20 minutes to set up, hold 6-10 weeks.',
    'Stake into a second subnet with a smaller amount so the wallet is present in more than one subnet economy. Cost: $250-$1,000 of TAO plus $0.05-$0.50 of fees. Time: 10 minutes, hold 6-10 weeks.',
    'Rebalance once between subnets after a month, keeping total stake steady while showing active management. Cost: $0.05-$0.50 of fees per move. Time: 10 minutes, once at week 4.',
    'Leave both stakes in place through week 8; dTAO positions are young, so an early, steady staker stands out. Cost: no further capital. Time: 5 minutes of checks weekly for 8 weeks.',
  ],
  rockawayx: [
    'Deposit into a RockawayX-curated vault on Ethereum and hold through a curator rebalance. Cost: $500-$2,500 plus $3-$15 of gas. Time: 10 minutes, hold 6-10 weeks.',
    'Add a Base or Sei deployment with a second tranche, covering the chains where RockawayX vaults are newest. Cost: $250-$1,000 plus $0.05-$0.50 of gas. Time: 10 minutes, hold 6-10 weeks.',
    'Open a Solana-side position if a RockawayX vault is live there, keeping the same wallet identity across ecosystems where possible. Cost: $250-$1,000 plus $0.01-$0.05 of fees. Time: 15 minutes, hold 6 weeks.',
    'Top up the Ethereum vault once after a month rather than scattering into new wallets. Cost: $250-$1,000 plus $3-$15 of gas. Time: 5 minutes, once at week 4.',
  ],
  onre: [
    'Buy and hold OnRe\u2019s reinsurance-backed RWA token on Solana, keeping it in the same wallet through a full yield cycle. Cost: $500-$2,500 plus $0.01-$0.05 of fees. Time: 15 minutes including any eligibility checks, hold 6-10 weeks.',
    'Add a second tranche a month later so the wallet shows repeat buying, not a single purchase. Cost: $250-$1,000 plus $0.01-$0.05 of fees. Time: 10 minutes, once at week 4.',
    'Use the held token as collateral or in a Solana lending venue if supported, adding a second on-chain footprint. Cost: $0.01-$0.05 of fees. Time: 10 minutes, hold 4-6 weeks.',
    'Keep the position through week 8 without selling into strength; RWA holders who stay are the natural reward cohort. Cost: no further capital. Time: 5 minutes of checks weekly for 8 weeks.',
  ],
  'bitfi-basis': [
    'Open a delta-neutral basis position through BitFi on Binance Chain: long spot, short the matching perpetual, sized so funding is the return. Cost: $500-$2,500 of margin plus $0.05-$0.50 of gas. Time: 20 minutes to set up, hold 4-8 weeks.',
    'Repeat a smaller basis position on Ethereum or Base so the wallet is active in two BitFi deployments. Cost: $250-$1,000 plus $3-$15 of gas on Ethereum. Time: 15 minutes, hold 4-8 weeks.',
    'Rebalance the hedge once when funding flips sign instead of closing, showing sustained basis usage. Cost: $0.05-$0.50 of gas per adjustment. Time: 10 minutes, once or twice over 8 weeks.',
    'Close and reopen the Binance Chain position after a month to refresh the activity record while keeping the same wallet. Cost: $0.05-$0.50 of gas. Time: 10 minutes, once at week 4.',
  ],
  'cian-yield-layer': [
    'Deposit into a CIAN yield vault on Ethereum and let the strategy run through at least one reallocation cycle. Cost: $500-$2,500 plus $3-$15 of gas. Time: 10 minutes, hold 6-10 weeks.',
    'Add a second CIAN position on Arbitrum or Base with a different strategy so the wallet is not tied to one vault. Cost: $250-$1,000 plus $0.05-$0.50 of gas. Time: 10 minutes, hold 6-10 weeks.',
    'Use the Mantle deployment for a third, smaller deposit, covering CIAN\u2019s widest chain spread. Cost: $100-$500 plus $0.05-$0.50 of gas. Time: 10 minutes, hold 6 weeks.',
    'Withdraw and redeposit the Ethereum tranche once mid-window to keep the wallet\u2019s record current. Cost: $3-$15 of gas. Time: 10 minutes, once at week 4.',
  ],
  hyperithm: [
    'Deposit into a Hyperithm-curated vault on Ethereum and hold through a full allocation cycle. Cost: $500-$2,500 plus $3-$15 of gas. Time: 10 minutes, hold 6-10 weeks.',
    'Add an Arbitrum or Monad tranche so the wallet appears in two Hyperithm deployments. Cost: $250-$1,000 plus $0.05-$0.50 of gas. Time: 10 minutes, hold 6-10 weeks.',
    'Open a Solana-side position if a Hyperithm vault is live there, bridging only the deposit amount. Cost: $250-$1,000 plus $0.01-$0.05 of fees. Time: 15 minutes, hold 6 weeks.',
    'Top up the first vault once after a month, deepening a single depositor history. Cost: $250-$1,000 plus $3-$15 of gas. Time: 5 minutes, once at week 4.',
  ],
  opentrade: [
    'Allocate to an OpenTrade RWA vault on Ethereum, completing any eligibility steps, and hold through a full yield period. Cost: $500-$2,500 plus $3-$15 of gas. Time: 20 minutes including checks, hold 6-10 weeks.',
    'Add an Avalanche tranche so the wallet covers two of OpenTrade\u2019s three chains. Cost: $250-$1,000 plus $0.05-$0.50 of gas. Time: 10 minutes, hold 6-10 weeks.',
    'Bridge a smaller amount to Plume Mainnet and deposit there, completing the chain set OpenTrade operates on. Cost: $100-$500 plus $0.05-$0.50 of gas. Time: 15 minutes, hold 6 weeks.',
    'Add a second Ethereum deposit a month in, showing repeat allocation rather than a one-off. Cost: $250-$1,000 plus $3-$15 of gas. Time: 10 minutes, once at week 4.',
  ],
  'defi-saver-asset-management': [
    'Open a managed CDP position through DeFi Saver on Ethereum with automated protection enabled, and keep it open through a volatility episode. Cost: $500-$2,500 of collateral plus $3-$15 of gas. Time: 20 minutes to configure, hold 6-10 weeks.',
    'Mirror a smaller managed position on Arbitrum or Base so the wallet uses DeFi Saver automation on two chains. Cost: $250-$1,000 plus $0.05-$0.50 of gas. Time: 15 minutes, hold 6-10 weeks.',
    'Adjust the automation once (collateral ratio or repayment trigger) instead of closing, showing active position management. Cost: $3-$15 of gas on Ethereum. Time: 10 minutes, once at week 3-4.',
    'Keep both positions open through week 8; a long-lived automated CDP is the clearest usage signal DeFi Saver can reward. Cost: no further capital. Time: 5 minutes of checks weekly for 8 weeks.',
  ],
  'k3-capital': [
    'Deposit into a K3 Capital curated vault on Ethereum and stay through at least one rebalance. Cost: $500-$2,500 plus $3-$15 of gas. Time: 10 minutes, hold 6-10 weeks.',
    'Add an Arbitrum or Base tranche, covering K3\u2019s main L2 deployments. Cost: $250-$1,000 plus $0.05-$0.50 of gas. Time: 10 minutes, hold 6-10 weeks.',
    'Open a Monad-side position if a K3 vault is live there, since K3 lists Monad among its chains. Cost: $100-$500 plus $0.05-$0.50 of gas. Time: 15 minutes, hold 6 weeks.',
    'Top up the Ethereum vault once mid-window, building one deep depositor record. Cost: $250-$1,000 plus $3-$15 of gas. Time: 5 minutes, once at week 4.',
  ],
  'plume-vaults': [
    'Deposit into a Plume Vault on Plume Mainnet, its home chain, and hold through a full RWA yield cycle. Cost: $500-$2,500 plus $0.05-$0.50 of gas. Time: 15 minutes including the bridge, hold 6-10 weeks.',
    'Add an Ethereum-side Plume position so the wallet is present where Plume assets also circulate. Cost: $250-$1,000 plus $3-$15 of gas. Time: 10 minutes, hold 6-10 weeks.',
    'Open a Solana tranche if a Plume vault is live there, bridging only the intended amount. Cost: $100-$500 plus $0.01-$0.05 of fees. Time: 15 minutes, hold 6 weeks.',
    'Add a second Plume Mainnet deposit after a month, showing repeat allocation on the home chain. Cost: $250-$1,000 plus $0.05-$0.50 of gas. Time: 10 minutes, once at week 4.',
  ],
  symbiotic: [
    'Restake collateral into a Symbiotic vault on Ethereum and delegate it to an operator, keeping the position through an operator set change. Cost: $500-$2,500 plus $3-$15 of gas. Time: 15 minutes, hold 6-10 weeks.',
    'Restake a second collateral type in a separate vault so the wallet is not tied to a single asset or operator. Cost: $250-$1,000 plus $3-$15 of gas. Time: 10 minutes, hold 6-10 weeks.',
    'Redelegate part of the first stake to a different operator after a month, showing active participation in the collateral market. Cost: $3-$15 of gas. Time: 10 minutes, once at week 4.',
    'Keep both stakes in place through week 8; Symbiotic has run tokenless since 2024, so a steady restaker is exactly the cohort a launch would reward. Cost: no further capital. Time: 5 minutes of checks weekly for 8 weeks.',
  ],
  'hive-protocol': [
    'Bridge BTC to BSquared and use a Hive Protocol position there, keeping funds on the chain rather than bridging straight back. Cost: $500-$2,500 of BTC plus $2-$8 of network fees. Time: 30 minutes including the bridge, hold 6-10 weeks.',
    'Add a second Hive position or top up the first after two weeks, building a rising balance on BSquared. Cost: $250-$1,000 plus $0.05-$0.50 of gas. Time: 10 minutes, once at week 2-3.',
    'Make a small number of additional BSquared transactions from the same wallet (a swap or transfer) so the wallet reads as a chain user, not a parked bridge. Cost: $0.05-$0.50 of gas per transaction. Time: 5 minutes each, weekly for 6 weeks.',
    'Keep the position through week 8 before considering an exit; Hive has run since 2024 with no token recorded, so duration is the signal. Cost: no further capital. Time: 5 minutes of checks weekly for 8 weeks.',
  ],
};

interface CategoryPlan {
  open: string[];
  deepen: string[];
  sustain: string[];
}

const CATEGORY_PLANS: Record<string, CategoryPlan> = {
  'Risk Curators': {
    open: ['Deposit stablecoins into a {name}-curated lending vault on {chain} and hold through a curator reallocation', 'Supply USDC to a {name} vault on {chain}, keeping the vault shares in one wallet'],
    deepen: ['Add a second {name} vault position on {chain2} so the wallet spans two deployments', 'Top up the {chain} vault once after a month, deepening one depositor record'],
    sustain: ['Withdraw and redeposit a slice mid-window to keep the wallet active', 'Keep the position through week 8 without chasing yield elsewhere'],
  },
  'Onchain Capital Allocator': {
    open: ['Deposit into a {name} allocator vault on {chain} and hold the shares through a strategy rotation', 'Allocate to a {name} vault on {chain}, choosing its largest strategy'],
    deepen: ['Open a second {name} vault on {chain2} with a different strategy', 'Increase the {chain} allocation once after two weeks'],
    sustain: ['Redeem and redeposit part of the position mid-window', 'Hold through week 8 so the wallet reads as a steady allocator user'],
  },
  RWA: {
    open: ['Buy and hold {name} RWA exposure on {chain}, completing any eligibility checks first', 'Allocate to a {name} tokenized-asset vault on {chain} for a full yield cycle'],
    deepen: ['Add a second tranche a month later, showing repeat allocation', 'Use the held asset in a {chain} lending venue if supported'],
    sustain: ['Keep the position through week 8 rather than selling into strength', 'Add a small {chain2} tranche if {name} operates there'],
  },
  Lending: {
    open: ['Supply collateral to {name} on {chain} and borrow a small amount against it', 'Open a {name} lending position on {chain}, supplying first and borrowing second'],
    deepen: ['Repay and re-borrow once so the wallet shows ongoing credit usage', 'Supply a second collateral asset on {chain}'],
    sustain: ['Keep the loan open through week 8 with a safe collateral ratio', 'Top up collateral once mid-window instead of closing'],
  },
  Dexs: {
    open: ['Provide liquidity to a main {name} pool on {chain} and leave the LP position working', 'Swap through {name} on {chain} weekly with real size, then add liquidity'],
    deepen: ['Add liquidity to a second {name} pool with a different pair', 'Increase the {chain} LP position once after a month'],
    sustain: ['Keep the LP position through week 8, collecting fees rather than flipping', 'Make a few swaps on {chain2} if {name} operates there'],
  },
  Yield: {
    open: ['Deposit into a {name} yield strategy on {chain} and let it compound', 'Allocate to {name} on {chain}, choosing its flagship yield vault'],
    deepen: ['Add a second {name} strategy on {chain2}', 'Top up the {chain} position once after two weeks'],
    sustain: ['Withdraw and redeposit a slice mid-window to refresh activity', 'Hold through week 8 so the wallet is a steady yield user'],
  },
  'Yield Aggregator': {
    open: ['Deposit into a {name} aggregator vault on {chain} and let it auto-compound', 'Route a stablecoin position through {name} on {chain}'],
    deepen: ['Add a second {name} vault on {chain2}', 'Increase the {chain} deposit once mid-window'],
    sustain: ['Redeem and redeposit part of the position once', 'Keep the vault shares through week 8'],
  },
  CDP: {
    open: ['Mint {name} stablecoin against collateral on {chain} with a conservative ratio', 'Open a {name} CDP on {chain} and hold the minted stablecoin'],
    deepen: ['Use the minted stablecoin in one {chain} venue so the wallet is an active user', 'Repay part of the position and re-mint it a week later'],
    sustain: ['Keep the CDP open through week 8, topping up collateral if needed', 'Add a smaller CDP on {chain2} if {name} operates there'],
  },
  Derivatives: {
    open: ['Trade {name} perpetuals on {chain} with small, regular size rather than one large bet', 'Open a {name} margin account on {chain} and trade weekly'],
    deepen: ['Provide liquidity or margin to a {name} pool if offered', 'Trade a second market so the wallet is a general user'],
    sustain: ['Keep trading weekly through week 8 with consistent size', 'Leave a working margin balance in place between trades'],
  },
  'Basis Trading': {
    open: ['Open a delta-neutral basis position through {name} on {chain}', 'Fund a {name} basis trade on {chain}, long spot against a short perpetual'],
    deepen: ['Rebalance the hedge once when funding flips instead of closing', 'Add a smaller basis position on {chain2}'],
    sustain: ['Close and reopen the position after a month to refresh activity', 'Hold the hedge through week 8, collecting funding'],
  },
  Chain: {
    open: ['Bridge funds to {chain} and use {name} natively, keeping funds on-chain', 'Open a {name} position on {chain} and transact from the same wallet weekly'],
    deepen: ['Top up the {chain} position once after two weeks', 'Make a few small {chain} transactions so the wallet reads as a chain user'],
    sustain: ['Keep funds on {chain} through week 8 rather than bridging straight back', 'Add a second {name} position on {chain}'],
  },
  'Prediction Market': {
    open: ['Trade several {name} markets on {chain}, holding at least one position to resolution', 'Fund a {chain} wallet and trade {name} markets weekly'],
    deepen: ['Post two-sided liquidity on a liquid {name} market', 'Trade across three market categories so the wallet is a general user'],
    sustain: ['Keep one open position and a working balance through week 8', 'Trade a fresh market each week rather than going dormant'],
  },
  Restaking: {
    open: ['Restake collateral through {name} on {chain} and delegate to an operator', 'Deposit into a {name} restaking vault on {chain}'],
    deepen: ['Restake a second collateral type in a separate vault', 'Redelegate part of the stake after a month'],
    sustain: ['Keep the stake through week 8, including an operator set change', 'Top up the stake once mid-window'],
  },
  'Collateral Markets': {
    open: ['Deposit collateral into a {name} vault on {chain} and delegate it', 'Restake through {name} on {chain}, choosing an established operator'],
    deepen: ['Add a second collateral type so the wallet is not tied to one asset', 'Redelegate part of the position after a month'],
    sustain: ['Hold through week 8 without withdrawing', 'Increase the deposit once mid-window'],
  },
  Payments: {
    open: ['Use {name} on {chain} for real payments, opening and funding a channel or balance', 'Route regular small payments through {name} on {chain}'],
    deepen: ['Add liquidity or a second channel so the wallet is a repeat user', 'Make payments weekly rather than once'],
    sustain: ['Keep a working balance through week 8', 'Add a second {name} position on {chain}'],
  },
};

const DEFAULT_PLAN: CategoryPlan = {
  open: ['Use the core {name} product on {chain} with a real position and hold it', 'Open a {name} position on {chain}, sized to keep for weeks'],
  deepen: ['Add a second {name} position on {chain2}', 'Top up the {chain} position once after a month'],
  sustain: ['Withdraw and redeposit a slice mid-window to stay active', 'Keep the position through week 8'],
};

function fill(template: string, p: Protocol): string {
  const chain = p.chains[0] ?? 'its home chain';
  const chain2 = p.chains[1] ?? chain;
  return template.replaceAll('{name}', p.name).replaceAll('{chain2}', chain2).replaceAll('{chain}', chain);
}

export function farmStepsFor(p: Protocol, rank: number): string[] {
  if (rank <= 20) {
    const specific = TOP_PLANS[p.slug];
    if (specific !== undefined) return [...specific];
  }
  const plan = CATEGORY_PLANS[p.category ?? ''] ?? DEFAULT_PLAN;
  const capital = capitalBand(p.tvl_usd);
  const chain = p.chains[0] ?? 'its home chain';
  const pick = (list: string[]): string => list[variantIndex(p.slug + list[0], list.length)] as string;
  const steps = [
    `${fill(pick(plan.open), p)}. Cost: ${capital} of capital plus ${gasCost(chain)}. Time: 10-15 minutes to set up, then hold 6-10 weeks.`,
    `${fill(pick(plan.deepen), p)}. Cost: $100-$1,000 plus ${gasCost(p.chains[1] ?? chain)}. Time: 10 minutes, once at week 2-4.`,
    `${fill(pick(plan.sustain), p)}. Cost: ${gasCost(chain)} per move, no new capital needed. Time: 5-10 minutes, spread over 8 weeks.`,
  ];
  if (p.chains.length >= 3) {
    steps.push(
      `Extend the same ${p.name} usage to ${p.chains[2]}, its third chain, with a small position so the wallet spans the protocol\u2019s footprint. Cost: $100-$500 plus ${gasCost(p.chains[2] ?? chain)}. Time: 15 minutes including any bridge, hold 6 weeks.`,
    );
  }
  if (p.tvl_usd >= 100_000_000) {
    steps.push(
      `Keep the ${p.name} position in a single wallet for the whole window; at this TVL scale a recognisable, steady user record is worth more than scattered small wallets. Cost: no extra capital. Time: 5 minutes of checks weekly for 8 weeks.`,
    );
  }
  return steps;
}
