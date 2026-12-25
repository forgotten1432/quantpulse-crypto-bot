/**
 * Exchange-agnostic market data adapter (Binance primary with automatic fallback).
 * Uses Binance public market data endpoints (no API keys required for paper trading)
 * and normalizes candles to a CCXT-compatible OHLCV structure so switching exchanges
 * or plugging in CCXT for future live execution is a drop-in change.
 */

const BINANCE_ENDPOINTS = [
  'https://data-api.binance.vision/api/v3',
  'https://api.binance.com/api/v3',
  'https://api1.binance.com/api/v3',
];

const BYBIT_INTERVAL_MAP = {
  '15m': '15',
  '1h': '60',
  '4h': '240',
  '1d': 'D',
};

const CACHE_TTL_MS = {
  ticker: 20_000,
  '15m': 25_000,
  '1h': 60_000,
  '4h': 180_000,
  '1d': 300_000,
};

const cache = new Map();

function getCached(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    cache.delete(key);
    return null;
  }
  return hit.value;
}

function setCached(key, value, ttlMs) {
  cache.set(key, { value, expiresAt: Date.now() + ttlMs });
  if (cache.size > 400) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey) cache.delete(oldestKey);
  }
}

async function fetchJsonWithTimeout(url, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json', 'User-Agent': 'QuantPulseBot/1.0' },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${url}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export function normalizeSymbol(symbol) {
  const clean = String(symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!clean.endsWith('USDT')) return `${clean}USDT`;
  return clean;
}

export async function fetchCandles(symbol, interval = '1h', limit = 250) {
  const sym = normalizeSymbol(symbol);
  const safeLimit = Math.min(Math.max(Number(limit) || 250, 50), 1000);
  const cacheKey = `klines:${sym}:${interval}:${safeLimit}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  let lastError = null;

  for (const base of BINANCE_ENDPOINTS) {
    try {
      const url = `${base}/klines?symbol=${encodeURIComponent(sym)}&interval=${encodeURIComponent(interval)}&limit=${safeLimit}`;
      const rows = await fetchJsonWithTimeout(url);
      if (!Array.isArray(rows) || rows.length < 30) {
        throw new Error(`Insufficient candles (${rows?.length || 0}) for ${sym} ${interval}`);
      }
      const candles = rows.map((r) => ({
        time: Number(r[0]),
        open: Number(r[1]),
        high: Number(r[2]),
        low: Number(r[3]),
        close: Number(r[4]),
        volume: Number(r[5]),
        closeTime: Number(r[6]),
        quoteVolume: Number(r[7]),
      }));
      setCached(cacheKey, candles, CACHE_TTL_MS[interval] || 60_000);
      return candles;
    } catch (err) {
      lastError = err;
    }
  }

  // Automatic Bybit public spot fallback if all Binance hosts fail
  try {
    const bybitInterval = BYBIT_INTERVAL_MAP[interval] || '60';
    const url = `https://api.bybit.com/v5/market/kline?category=spot&symbol=${encodeURIComponent(sym)}&interval=${bybitInterval}&limit=${Math.min(safeLimit, 1000)}`;
    const json = await fetchJsonWithTimeout(url);
    const list = json?.result?.list;
    if (!Array.isArray(list) || list.length < 30) {
      throw new Error(`Bybit returned insufficient candles for ${sym}`);
    }
    // Bybit returns newest first, reverse to chronological order
    const candles = list
      .slice()
      .reverse()
      .map((r) => ({
        time: Number(r[0]),
        open: Number(r[1]),
        high: Number(r[2]),
        low: Number(r[3]),
        close: Number(r[4]),
        volume: Number(r[5]),
        quoteVolume: Number(r[6]),
      }));
    setCached(cacheKey, candles, CACHE_TTL_MS[interval] || 60_000);
    return candles;
  } catch (bybitErr) {
    throw new Error(
      `Market data unavailable for ${sym} (${interval}): ${lastError?.message || ''} | Fallback: ${bybitErr.message}`
    );
  }
}

export async function fetchTicker24h(symbol) {
  const sym = normalizeSymbol(symbol);
  const cacheKey = `ticker:${sym}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  let lastError = null;
  for (const base of BINANCE_ENDPOINTS) {
    try {
      const url = `${base}/ticker/24hr?symbol=${encodeURIComponent(sym)}`;
      const data = await fetchJsonWithTimeout(url);
      const ticker = {
        symbol: sym,
        price: Number(data.lastPrice),
        change24hPct: Number(data.priceChangePercent),
        high24h: Number(data.highPrice),
        low24h: Number(data.lowPrice),
        volume24h: Number(data.volume),
        quoteVolume24h: Number(data.quoteVolume),
        source: base.includes('vision') ? 'binance-vision' : 'binance',
      };
      setCached(cacheKey, ticker, CACHE_TTL_MS.ticker);
      return ticker;
    } catch (err) {
      lastError = err;
    }
  }

  try {
    const url = `https://api.bybit.com/v5/market/tickers?category=spot&symbol=${encodeURIComponent(sym)}`;
    const json = await fetchJsonWithTimeout(url);
    const item = json?.result?.list?.[0];
    if (!item) throw new Error(`Missing Bybit ticker for ${sym}`);
    const ticker = {
      symbol: sym,
      price: Number(item.lastPrice),
      change24hPct: Number(item.price24hPcnt) * 100,
      high24h: Number(item.highPrice24h),
      low24h: Number(item.lowPrice24h),
      volume24h: Number(item.volume24h),
      quoteVolume24h: Number(item.turnover24h),
      source: 'bybit-fallback',
    };
    setCached(cacheKey, ticker, CACHE_TTL_MS.ticker);
    return ticker;
  } catch (err) {
    throw new Error(`Ticker unavailable for ${sym}: ${lastError?.message || err.message}`);
  }
}

export async function fetchPaginatedCandles(symbol, interval = '4h', totalBars = 1000) {
  const sym = normalizeSymbol(symbol);
  const target = Math.min(Math.max(Number(totalBars) || 1000, 100), 2500);
  if (target <= 1000) {
    return fetchCandles(sym, interval, target);
  }
  const cacheKey = `klines_pag:${sym}:${interval}:${target}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const out = [];
  let endTime = undefined;
  let lastError = null;

  while (out.length < target) {
    const limit = Math.min(1000, target - out.length);
    let rows = null;
    for (const base of BINANCE_ENDPOINTS) {
      try {
        const qs = `symbol=${encodeURIComponent(sym)}&interval=${encodeURIComponent(interval)}&limit=${limit}${endTime ? `&endTime=${endTime}` : ''}`;
        const data = await fetchJsonWithTimeout(`${base}/klines?${qs}`);
        if (Array.isArray(data)) {
          rows = data;
          break;
        }
      } catch (err) {
        lastError = err;
      }
    }
    if (!rows || rows.length === 0) break;
    const parsed = rows.map((r) => ({
      time: Number(r[0]),
      open: Number(r[1]),
      high: Number(r[2]),
      low: Number(r[3]),
      close: Number(r[4]),
      volume: Number(r[5]),
      closeTime: Number(r[6]),
      quoteVolume: Number(r[7]),
    }));
    out.unshift(...parsed);
    endTime = parsed[0].time - 1;
    if (rows.length < limit) break;
  }

  if (out.length < 100) {
    // Fallback to single fetchCandles call (which also handles Bybit fallback)
    try {
      return await fetchCandles(sym, interval, 1000);
    } catch (err) {
      throw new Error(`Paginated candles unavailable for ${sym}: ${lastError?.message || err.message}`);
    }
  }
  setCached(cacheKey, out, CACHE_TTL_MS[interval] || 180_000);
  return out;
}

export async function fetchMultiTimeframe(symbol, timeframes = ['15m', '1h', '4h', '1d']) {
  const sym = normalizeSymbol(symbol);
  const limits = { '15m': 220, '1h': 250, '4h': 260, '1d': 260 };
  const [ticker, ...series] = await Promise.all([
    fetchTicker24h(sym),
    ...timeframes.map((tf) => fetchCandles(sym, tf, limits[tf] || 220)),
  ]);
  const candlesByTf = {};
  timeframes.forEach((tf, idx) => {
    candlesByTf[tf] = series[idx];
  });
  return { symbol: sym, ticker, candlesByTf };
}
