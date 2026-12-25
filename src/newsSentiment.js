/**
 * API-Free Live Crypto News, Fear & Greed Index, Binance/Bybit Funding Rate,
 * and Critical News Shock Veto engine.
 * Zero API keys required — uses public RSS feeds (Cointelegraph + CoinDesk),
 * Alternative.me Fear & Greed API, and Binance/Bybit public futures funding endpoints.
 */

const NEWS_FEEDS = [
  { name: 'Cointelegraph', url: 'https://cointelegraph.com/rss' },
  { name: 'CoinDesk', url: 'https://www.coindesk.com/arc/outboundfeeds/rss/' },
];

const COIN_ALIASES = {
  BTC: ['bitcoin', 'btc', 'satoshi'],
  ETH: ['ethereum', 'eth', 'ether', 'vitalik'],
  SOL: ['solana', 'sol'],
  BNB: ['binance coin', 'bnb', 'bnb chain'],
  AVAX: ['avalanche', 'avax'],
  XRP: ['ripple', 'xrp'],
  LINK: ['chainlink', 'link'],
  ADA: ['cardano', 'ada'],
  DOGE: ['dogecoin', 'doge'],
  DOT: ['polkadot', 'dot'],
  SUI: ['sui'],
  TON: ['toncoin', 'ton'],
  ARB: ['arbitrum', 'arb'],
  OP: ['optimism'],
};

const MACRO_KEYWORDS = [
  'fed',
  'fomc',
  'cpi',
  'inflation',
  'interest rate',
  'rate cut',
  'rate hike',
  'sec',
  'etf',
  'stablecoin',
  'crypto market',
  'bitcoin etf',
  'liquidation',
  'tariff',
  'treasury',
  'regulation',
];

const BULLISH_TERMS = [
  'surge',
  'surges',
  'rally',
  'rallies',
  'breakout',
  'bullish',
  'approval',
  'approved',
  'approves',
  'inflow',
  'inflows',
  'adoption',
  'partnership',
  'partners',
  'upgrade',
  'mainnet',
  'institutional',
  'accumulate',
  'accumulation',
  'buyback',
  'record high',
  'all-time high',
  'rebound',
  'recovery',
  'rate cut',
  'dovish',
  'integration',
  'dismissed',
  'wins',
  'victory',
  'soars',
  'jumps',
  'gains',
];

const BEARISH_TERMS = [
  'crash',
  'crashes',
  'plunge',
  'plunges',
  'dump',
  'dumps',
  'bearish',
  'outflow',
  'outflows',
  'lawsuit',
  'sues',
  'sued',
  'hack',
  'hacked',
  'exploit',
  'exploited',
  'breach',
  'ban',
  'banned',
  'crackdown',
  'delist',
  'delisting',
  'bankrupt',
  'bankruptcy',
  'insolvent',
  'liquidation',
  'liquidations',
  'sell-off',
  'selloff',
  'warning',
  'probe',
  'investigation',
  'hawkish',
  'rate hike',
  'delay',
  'delayed',
  'rejected',
  'rejects',
  'outage',
  'network down',
  'fraud',
  'scam',
  'depeg',
  'tumbles',
  'drops',
  'falls',
  'slumps',
];

// Severe event triggers that hard-veto blind entries for 8 hours
const CRITICAL_NEGATIVE_SHOCKS = [
  'hack',
  'hacked',
  'exploit',
  'exploited',
  'drained',
  'breach',
  'rug pull',
  'delist',
  'delisting',
  'bankrupt',
  'bankruptcy',
  'insolvent',
  'sec sues',
  'indicted',
  'arrested',
  'halted',
  'network outage',
  'network down',
  'depeg',
  'fraud charges',
];

const CRITICAL_POSITIVE_CATALYSTS = [
  'etf approved',
  'spot etf approved',
  'sec approves',
  'lawsuit dismissed',
  'sec drops',
  'blackrock files',
];

const NEGATIONS = ['not ', 'no ', 'denies ', 'denied ', 'dismisses ', 'dismissed ', 'avoids ', 'without '];

const cache = new Map();

function getCached(key) {
  const hit = cache.get(key);
  if (!hit || Date.now() > hit.expiresAt) {
    cache.delete(key);
    return null;
  }
  return hit.value;
}

function setCached(key, value, ttlMs) {
  cache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function round(v, d = 2) {
  if (!Number.isFinite(v)) return 0;
  return Number(v.toFixed(d));
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function parseRssItems(xmlText, sourceName) {
  const items = [];
  const itemMatches = xmlText.match(/<item\b[\s\S]*?<\/item>/gi) || [];
  for (const block of itemMatches.slice(0, 35)) {
    const titleMatch = block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
    const linkMatch = block.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i);
    const dateMatch = block.match(/<pubDate\b[^>]*>([\s\S]*?)<\/pubDate>/i);
    const descMatch = block.match(/<description\b[^>]*>([\s\S]*?)<\/description>/i);

    const title = decodeHtmlEntities(titleMatch?.[1] || '');
    if (!title) continue;
    const link = decodeHtmlEntities(linkMatch?.[1] || '');
    const pubMs = dateMatch?.[1] ? Date.parse(dateMatch[1].trim()) : Date.now();
    const publishedAt = Number.isFinite(pubMs) ? pubMs : Date.now();
    const snippet = decodeHtmlEntities(descMatch?.[1] || '').slice(0, 220);

    items.push({
      title,
      snippet,
      link: link.startsWith('http') ? link : '',
      source: sourceName,
      publishedAt,
    });
  }
  return items;
}

export async function fetchFearAndGreed() {
  const hit = getCached('fng');
  if (hit) return hit;

  try {
    const res = await fetch('https://api.alternative.me/fng/?limit=2', {
      headers: { Accept: 'application/json', 'User-Agent': 'QuantPulseBot/3.0' },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    const latest = json?.data?.[0];
    const prev = json?.data?.[1];
    const value = Number(latest?.value ?? 50);
    const prevValue = Number(prev?.value ?? value);
    const out = {
      value: clamp(value, 0, 100),
      classification: String(latest?.value_classification || 'Neutral'),
      delta24h: round(value - prevValue, 0),
    };
    setCached('fng', out, 15 * 60_000);
    return out;
  } catch {
    return { value: 50, classification: 'Neutral', delta24h: 0 };
  }
}

export async function fetchFundingRate(symbol) {
  const sym = String(symbol || 'BTCUSDT').toUpperCase();
  const key = `funding:${sym}`;
  const hit = getCached(key);
  if (hit) return hit;

  // Primary: Binance Futures public premiumIndex
  try {
    const res = await fetch(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${encodeURIComponent(sym)}`, {
      headers: { Accept: 'application/json', 'User-Agent': 'QuantPulseBot/3.0' },
      signal: AbortSignal.timeout(4500),
    });
    if (res.ok) {
      const data = await res.json();
      if (data && data.lastFundingRate !== undefined) {
        const out = {
          fundingRatePct: round(Number(data.lastFundingRate) * 100, 4),
          source: 'binance-futures',
        };
        setCached(key, out, 2 * 60_000);
        return out;
      }
    }
  } catch {
    // Fallback below
  }

  // Secondary: Bybit public linear ticker
  try {
    const res = await fetch(
      `https://api.bybit.com/v5/market/tickers?category=linear&symbol=${encodeURIComponent(sym)}`,
      {
        headers: { Accept: 'application/json', 'User-Agent': 'QuantPulseBot/3.0' },
        signal: AbortSignal.timeout(4500),
      }
    );
    if (res.ok) {
      const json = await res.json();
      const item = json?.result?.list?.[0];
      if (item && item.fundingRate !== undefined) {
        const out = {
          fundingRatePct: round(Number(item.fundingRate) * 100, 4),
          source: 'bybit-linear',
        };
        setCached(key, out, 2 * 60_000);
        return out;
      }
    }
  } catch {
    // Neutral fallback
  }

  return { fundingRatePct: 0, source: 'unavailable' };
}

export async function fetchCryptoNews() {
  const hit = getCached('crypto_news');
  if (hit) return hit;

  const settled = await Promise.allSettled(
    NEWS_FEEDS.map(async (feed) => {
      const res = await fetch(feed.url, {
        headers: { Accept: 'application/rss+xml, application/xml, text/xml', 'User-Agent': 'QuantPulseBot/3.0' },
        signal: AbortSignal.timeout(6500),
      });
      if (!res.ok) throw new Error(`${feed.name} HTTP ${res.status}`);
      const xml = await res.text();
      return parseRssItems(xml, feed.name);
    })
  );

  const cutoffMs = Date.now() - 48 * 60 * 60_000;
  const seen = new Set();
  const merged = [];

  for (const r of settled) {
    if (r.status !== 'fulfilled') continue;
    for (const item of r.value) {
      if (item.publishedAt < cutoffMs) continue;
      const norm = item.title.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 60);
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      merged.push(item);
    }
  }

  merged.sort((a, b) => b.publishedAt - a.publishedAt);
  setCached('crypto_news', merged, 10 * 60_000);
  return merged;
}

/**
 * Fetch shared market-wide news + Fear & Greed once per scan cycle.
 */
export async function getSharedMarketSentiment() {
  const [fearGreed, news] = await Promise.all([fetchFearAndGreed(), fetchCryptoNews()]);
  return { fearGreed, news };
}

function scoreHeadlineText(textLower) {
  let score = 0;
  for (const term of BULLISH_TERMS) {
    const idx = textLower.indexOf(term);
    if (idx !== -1) {
      const prefix = textLower.slice(Math.max(0, idx - 14), idx);
      const negated = NEGATIONS.some((n) => prefix.includes(n));
      score += negated ? -18 : 22;
    }
  }
  for (const term of BEARISH_TERMS) {
    const idx = textLower.indexOf(term);
    if (idx !== -1) {
      const prefix = textLower.slice(Math.max(0, idx - 14), idx);
      const negated = NEGATIONS.some((n) => prefix.includes(n));
      score += negated ? 18 : -24;
    }
  }
  return clamp(score, -100, 100);
}

function matchesAnyKeyword(textLower, keywords) {
  for (const kw of keywords) {
    // Word-boundary check for short ticker aliases like "sol", "op", "ton", "ada"
    if (kw.length <= 4 && !kw.includes(' ')) {
      const re = new RegExp(`\\b${kw}\\b`, 'i');
      if (re.test(textLower)) return true;
    } else if (textLower.includes(kw)) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluate coin-specific + macro news sentiment, Fear & Greed, Funding Rate,
 * and Critical Event Shock Veto for a given symbol.
 */
export function buildSymbolNewsContext({ symbol, sharedSentiment, funding }) {
  const base = String(symbol || 'BTCUSDT').toUpperCase().replace(/USDT$/, '');
  const aliases = COIN_ALIASES[base] || [base.toLowerCase()];
  const news = sharedSentiment?.news || [];
  const fearGreed = sharedSentiment?.fearGreed || { value: 50, classification: 'Neutral', delta24h: 0 };
  const fundingRatePct = Number(funding?.fundingRatePct ?? 0);

  const nowMs = Date.now();
  let weightedNewsSum = 0;
  let weightedNewsDenom = 0;
  let shockVeto = 'NONE';
  let vetoHeadline = '';
  const matched = [];

  for (const item of news) {
    const textLower = `${item.title} ${item.snippet}`.toLowerCase();
    const isCoinMatch = matchesAnyKeyword(textLower, aliases);
    const isMacroMatch = !isCoinMatch && matchesAnyKeyword(textLower, MACRO_KEYWORDS);
    if (!isCoinMatch && !isMacroMatch) continue;

    const ageHours = Math.max(0, (nowMs - item.publishedAt) / 3_600_000);
    const recencyWeight = ageHours <= 6 ? 1.0 : ageHours <= 18 ? 0.65 : 0.35;
    const relevanceWeight = isCoinMatch ? 1.0 : 0.35;
    const rawScore = scoreHeadlineText(textLower);

    // Check critical event shock on coin-specific recent news
    if (isCoinMatch && ageHours <= 8) {
      const hasNegShock = CRITICAL_NEGATIVE_SHOCKS.some((kw) => {
        const idx = textLower.indexOf(kw);
        if (idx === -1) return false;
        const prefix = textLower.slice(Math.max(0, idx - 14), idx);
        return !NEGATIONS.some((n) => prefix.includes(n));
      });
      if (hasNegShock) {
        shockVeto = 'BLOCK_LONG';
        if (!vetoHeadline) vetoHeadline = item.title;
      } else if (
        ageHours <= 6 &&
        shockVeto === 'NONE' &&
        CRITICAL_POSITIVE_CATALYSTS.some((kw) => textLower.includes(kw))
      ) {
        shockVeto = 'BLOCK_SHORT';
        if (!vetoHeadline) vetoHeadline = item.title;
      }
    }

    const w = recencyWeight * relevanceWeight;
    weightedNewsSum += rawScore * w;
    weightedNewsDenom += w;

    matched.push({
      title: item.title,
      source: item.source,
      link: item.link,
      scope: isCoinMatch ? base : 'MAKRO',
      sentiment: rawScore >= 15 ? 'BULLISH' : rawScore <= -15 ? 'BEARISH' : 'NEUTRAL',
      score: rawScore,
      ageHours: round(ageHours, 1),
    });
  }

  const newsScore = weightedNewsDenom > 0 ? weightedNewsSum / weightedNewsDenom : 0;

  // Contrarian positioning score from Binance/Bybit Funding Rate
  let fundingScore = 0;
  if (fundingRatePct >= 0.05) fundingScore = -28; // Overcrowded longs -> squeeze danger
  else if (fundingRatePct >= 0.025) fundingScore = -12;
  else if (fundingRatePct <= -0.03) fundingScore = 24; // Overcrowded shorts -> squeeze potential
  else if (fundingRatePct <= -0.01) fundingScore = 10;

  // Macro Fear & Greed overlay
  let fngScore = 0;
  if (fearGreed.value >= 80) fngScore = -18; // Extreme Greed caution
  else if (fearGreed.value <= 20) fngScore = 10; // Extreme Fear contrarian floor
  else if (fearGreed.value >= 60) fngScore = 6;
  else if (fearGreed.value <= 35) fngScore = -6;

  // Combine news + funding + F&G cleanly into -100..+100
  let composite = newsScore * 0.6 + fundingScore * 0.9 + fngScore * 0.7;
  if (shockVeto === 'BLOCK_LONG') composite = Math.min(composite, -65);
  if (shockVeto === 'BLOCK_SHORT') composite = Math.max(composite, 65);
  composite = round(clamp(composite, -100, 100), 1);

  const reasons = [];
  if (shockVeto === 'BLOCK_LONG') {
    reasons.push(`KRİTİK HABER VETOSU: "${vetoHeadline.slice(0, 90)}" — LONG engellendi`);
  } else if (shockVeto === 'BLOCK_SHORT') {
    reasons.push(`POZİTİF HABER KATALİZÖRÜ: "${vetoHeadline.slice(0, 90)}" — SHORT engellendi`);
  }
  if (fundingRatePct >= 0.04) {
    reasons.push(`Vadeli fonlama oranı aşırı yüksek (%${fundingRatePct}) — Long sıkışma riski`);
  } else if (fundingRatePct <= -0.02) {
    reasons.push(`Vadeli fonlama oranı negatif (%${fundingRatePct}) — Short sıkışma potansiyeli`);
  }
  if (fearGreed.value <= 22) {
    reasons.push(`Korku/Açgözlülük Endeksi: ${fearGreed.value} (${fearGreed.classification}) — aşırı korku bölgesi`);
  } else if (fearGreed.value >= 78) {
    reasons.push(`Korku/Açgözlülük Endeksi: ${fearGreed.value} (${fearGreed.classification}) — aşırı ısınma uyarısı`);
  }
  if (matched.length > 0 && Math.abs(newsScore) >= 18) {
    reasons.push(
      `Son 48s haber akışı (${matched.length} haber) ${newsScore > 0 ? 'pozitif' : 'negatif'} (${round(newsScore, 0)})`
    );
  }

  // Prioritize coin-specific headlines first in UI output
  matched.sort((a, b) => {
    const aSpec = a.scope === base ? 1 : 0;
    const bSpec = b.scope === base ? 1 : 0;
    if (aSpec !== bSpec) return bSpec - aSpec;
    return a.ageHours - b.ageHours;
  });

  return {
    score: composite,
    newsScore: round(newsScore, 1),
    shockVeto,
    vetoHeadline,
    fearGreed,
    fundingRatePct,
    fundingSource: funding?.source || 'unavailable',
    headlineCount: matched.length,
    headlines: matched.slice(0, 4),
    reasons,
  };
}
