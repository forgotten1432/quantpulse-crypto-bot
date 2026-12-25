/**
 * Multi-timeframe technical analysis strategy engine with regime classification,
 * adaptive weighted signal fusion, ATR-based risk sizing, and strict quantitative rule gates.
 */

import {
  adx,
  atr,
  bollingerBands,
  detectRsiDivergence,
  detectStructureAndCandles,
  detectSupportResistance,
  ema,
  ichimoku,
  keltnerChannels,
  macd,
  obv,
  rollingVwap,
  rsi,
  stochRsi,
  supertrend,
  volumeZScore,
} from './indicators.js';

export const DEFAULT_SYMBOLS = [
  'BTCUSDT',
  'ETHUSDT',
  'SOLUSDT',
  'BNBUSDT',
  'AVAXUSDT',
  'XRPUSDT',
  'LINKUSDT',
];

export const DEFAULT_WEIGHTS = {
  trend: 0.22,
  momentum: 0.16,
  volatility: 0.11,
  volume: 0.13,
  structure: 0.11,
  mtfAlignment: 0.12,
  candlePatterns: 0.05,
  newsSentiment: 0.10,
};

export const DEFAULT_REGIME_MULTIPLIERS = {
  TRENDING_UP: {
    trend: 1.25,
    momentum: 1.05,
    volatility: 0.9,
    volume: 1.15,
    structure: 1.0,
    mtfAlignment: 1.25,
    candlePatterns: 0.85,
    newsSentiment: 1.0,
  },
  TRENDING_DOWN: {
    trend: 1.25,
    momentum: 1.05,
    volatility: 0.9,
    volume: 1.15,
    structure: 1.0,
    mtfAlignment: 1.25,
    candlePatterns: 0.85,
    newsSentiment: 1.05,
  },
  RANGING: {
    trend: 0.65,
    momentum: 1.25,
    volatility: 1.3,
    volume: 0.95,
    structure: 1.35,
    mtfAlignment: 0.75,
    candlePatterns: 1.2,
    newsSentiment: 0.95,
  },
  HIGH_VOLATILITY: {
    trend: 0.95,
    momentum: 0.95,
    volatility: 1.25,
    volume: 1.25,
    structure: 1.15,
    mtfAlignment: 1.15,
    candlePatterns: 0.8,
    newsSentiment: 1.35,
  },
};

export const FEE_RATE_PER_SIDE = 0.001; // 0.10% Binance spot standard
export const SLIPPAGE_RATE_PER_SIDE = 0.0004; // 0.04% realistic market order slippage

// v4 verified exit & regime defaults (18-month Binance portfolio benchmark: +29.1%, PF 1.50, Sharpe 1.52, DD 12.2%)
export const V4_DEFAULTS = {
  primaryTimeframe: '4h',
  slAtrMult: 2.6,
  tpAtrMult: 8.5,
  minAdx: 28,
  trailActivateR: 2.0,
  trailChandelierAtrMult: 3.0,
};

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function round(v, d = 4) {
  if (v === null || v === undefined || Number.isNaN(v)) return 0;
  return Number(Number(v).toFixed(d));
}

/**
 * Strip the trailing still-open (unclosed) exchange candle so indicators, volume Z-score,
 * and candlestick patterns never repaint or evaluate partial-hour/partial-4h volume.
 */
export function getClosedCandles(candles, nowMs = Date.now()) {
  if (!Array.isArray(candles) || candles.length <= 65) return candles || [];
  const last = candles[candles.length - 1];
  if (last && Number(last.closeTime) > nowMs) {
    return candles.slice(0, -1);
  }
  return candles;
}

/**
 * Evaluate directional bias on a single timeframe.
 */
export function evaluateTimeframeBias(candles) {
  if (!candles || candles.length < 60) {
    return { bias: 'NEUTRAL', score: 0, ema20: 0, ema50: 0, ema200: 0, rsi14: 50, adx14: 15 };
  }
  const closes = candles.map((c) => c.close);
  const n = closes.length - 1;
  const price = closes[n];
  const ema20 = ema(closes, 20)[n] ?? price;
  const ema50 = ema(closes, 50)[n] ?? price;
  const ema200 = ema(closes, Math.min(200, closes.length - 5))[n] ?? ema50;
  const rsi14 = rsi(closes, 14)[n] ?? 50;
  const adxData = adx(candles, 14);
  const adx14 = adxData.adx[n] ?? 18;
  const plusDI = adxData.plusDI[n] ?? 20;
  const minusDI = adxData.minusDI[n] ?? 20;
  const st = supertrend(candles, 10, 3);
  const stDir = st.trend[n] ?? 1;

  let score = 0;
  score += price > ema20 ? 20 : -20;
  score += ema20 > ema50 ? 25 : -25;
  score += ema50 > ema200 ? 25 : -25;
  score += stDir === 1 ? 15 : -15;
  score += plusDI > minusDI ? 15 : -15;

  const bias = score >= 30 ? 'BULLISH' : score <= -30 ? 'BEARISH' : 'NEUTRAL';
  return {
    bias,
    score: clamp(score, -100, 100),
    ema20: round(ema20, 4),
    ema50: round(ema50, 4),
    ema200: round(ema200, 4),
    rsi14: round(rsi14, 2),
    adx14: round(adx14, 2),
    supertrend: stDir === 1 ? 'BULL' : 'BEAR',
  };
}

/**
 * Full multi-timeframe technical analysis and trade plan generator.
 */
export function analyzeSymbol({
  symbol,
  ticker,
  candlesByTf,
  weights = DEFAULT_WEIGHTS,
  regimeMultipliers = DEFAULT_REGIME_MULTIPLIERS,
  config = {},
  newsContext = null,
}) {
  const preferredTf = config.primaryTimeframe || V4_DEFAULTS.primaryTimeframe;
  const primaryTf = candlesByTf[preferredTf]
    ? preferredTf
    : candlesByTf['4h']
      ? '4h'
      : candlesByTf['1h']
        ? '1h'
        : Object.keys(candlesByTf)[0];

  const nowMs = Date.now();
  const closedByTf = {};
  for (const [tf, series] of Object.entries(candlesByTf || {})) {
    closedByTf[tf] = getClosedCandles(series, nowMs);
  }

  const candles = closedByTf[primaryTf];
  const closes = candles.map((c) => c.close);
  const n = closes.length - 1;
  const price = ticker?.price || closes[n];

  // Core indicators on primary execution timeframe (closed 4h bars by default)
  const ema9 = ema(closes, 9)[n] ?? price;
  const ema21 = ema(closes, 21)[n] ?? price;
  const ema50 = ema(closes, 50)[n] ?? price;
  const ema200 = ema(closes, Math.min(200, closes.length - 5))[n] ?? ema50;
  const ema50Prev = ema(closes, 50)[Math.max(0, n - 5)] ?? ema50;
  const ema50SlopePct = ema50Prev ? ((ema50 - ema50Prev) / ema50Prev) * 100 : 0;

  const rsiSeries = rsi(closes, 14);
  const rsi14 = rsiSeries[n] ?? 50;
  const rsiDiv = detectRsiDivergence(candles, rsiSeries);
  const macdData = macd(closes, 12, 26, 9);
  const macdHist = macdData.histogram[n] ?? 0;
  const macdHistPrev = macdData.histogram[n - 1] ?? 0;
  const macdLine = macdData.macdLine[n] ?? 0;
  const macdSignal = macdData.signalLine[n] ?? 0;

  const stoch = stochRsi(closes, 14, 14);
  const stochK = stoch.k[n] ?? 50;
  const stochD = stoch.d[n] ?? 50;

  const adxData = adx(candles, 14);
  const adx14 = adxData.adx[n] ?? 18;
  const plusDI = adxData.plusDI[n] ?? 20;
  const minusDI = adxData.minusDI[n] ?? 20;

  const atrSeries = atr(candles, 14);
  const atr14 = atrSeries[n] ?? price * 0.015;
  const atrPct = (atr14 / price) * 100;

  const bb = bollingerBands(closes, 20, 2);
  const kc = keltnerChannels(candles, 20, 1.5);
  const bbUpper = bb.upper[n] ?? price * 1.03;
  const bbLower = bb.lower[n] ?? price * 0.97;
  const bbPercentB = bb.percentB[n] ?? 0.5;
  const bbBandwidth = bb.bandwidth[n] ?? 4;
  const ttmSqueeze =
    bb.upper[n] !== null &&
    kc.upper[n] !== null &&
    bb.upper[n] < kc.upper[n] &&
    bb.lower[n] > kc.lower[n];

  const st = supertrend(candles, 10, 3);
  const stDir = st.trend[n] ?? 1;
  const ichi = ichimoku(candles);

  const obvSeries = obv(candles);
  const obvEma = ema(obvSeries, 20);
  const obvTrend = obvSeries[n] > (obvEma[n] ?? obvSeries[n]) ? 1 : -1;
  const volZ = volumeZScore(candles, 20);
  const vwap = rollingVwap(candles, 24);
  const vwapDistPct = ((price - vwap) / vwap) * 100;

  const sr = detectSupportResistance(candles, 120);
  const struct = detectStructureAndCandles(candles);

  // Multi-timeframe alignment (strictly closed candles across every timeframe)
  const tf15m = closedByTf['15m'] ? evaluateTimeframeBias(closedByTf['15m']) : null;
  const tf1h = closedByTf['1h'] ? evaluateTimeframeBias(closedByTf['1h']) : evaluateTimeframeBias(candles);
  const tf4h = closedByTf['4h'] ? evaluateTimeframeBias(closedByTf['4h']) : tf1h;
  const tf1d = closedByTf['1d'] ? evaluateTimeframeBias(closedByTf['1d']) : tf4h;

  // 1. Market Regime Classification
  let regime = 'RANGING';
  if (atrPct >= 3.6 || bbBandwidth >= 11.5) {
    regime = 'HIGH_VOLATILITY';
  } else if (adx14 >= 23 && price > ema50 && ema50SlopePct > 0.05) {
    regime = 'TRENDING_UP';
  } else if (adx14 >= 23 && price < ema50 && ema50SlopePct < -0.05) {
    regime = 'TRENDING_DOWN';
  } else if (adx14 >= 26 && Math.abs(tf4h.score) >= 50) {
    regime = tf4h.score > 0 ? 'TRENDING_UP' : 'TRENDING_DOWN';
  }

  // 2. Module Scores (-100 to +100)
  const reasons = [];

  // Module A: Trend
  let trendScore = 0;
  trendScore += ema9 > ema21 ? 18 : -18;
  trendScore += ema21 > ema50 ? 22 : -22;
  trendScore += price > ema200 ? 20 : -20;
  trendScore += stDir === 1 ? 20 : -20;
  if (ichi.cloudTop !== null && ichi.cloudBottom !== null) {
    if (price > ichi.cloudTop) trendScore += 12;
    else if (price < ichi.cloudBottom) trendScore -= 12;
  }
  if (adx14 >= 22) {
    trendScore += plusDI > minusDI ? 14 : -14;
  }
  trendScore = clamp(trendScore, -100, 100);
  if (trendScore >= 50) reasons.push(`Güçlü yükseliş trendi (EMA dizilimi + Supertrend + ADX ${round(adx14, 1)})`);
  else if (trendScore <= -50) reasons.push(`Güçlü düşüş trendi (EMA dizilimi + Supertrend + ADX ${round(adx14, 1)})`);

  // Module B: Momentum
  let momentumScore = 0;
  if (regime === 'RANGING') {
    if (rsi14 < 34) momentumScore += 42;
    else if (rsi14 > 66) momentumScore -= 42;
    else momentumScore += (50 - rsi14) * 0.6;
  } else {
    if (rsi14 >= 50 && rsi14 <= 68) momentumScore += 28;
    else if (rsi14 <= 50 && rsi14 >= 32) momentumScore -= 28;
    else if (rsi14 > 75) momentumScore -= 22;
    else if (rsi14 < 25) momentumScore += 22;
  }
  if (macdHist > 0 && macdHist > macdHistPrev) momentumScore += 28;
  else if (macdHist < 0 && macdHist < macdHistPrev) momentumScore -= 28;
  else if (macdLine > macdSignal) momentumScore += 12;
  else momentumScore -= 12;

  if (stochK < 22 && stochK > stochD) momentumScore += 18;
  else if (stochK > 78 && stochK < stochD) momentumScore -= 18;

  if (rsiDiv === 'BULLISH_DIVERGENCE') {
    momentumScore += 32;
    reasons.push(`Pozitif RSI uyumsuzluğu tespit edildi (RSI ${round(rsi14, 1)})`);
  } else if (rsiDiv === 'BEARISH_DIVERGENCE') {
    momentumScore -= 32;
    reasons.push(`Negatif RSI uyumsuzluğu tespit edildi (RSI ${round(rsi14, 1)})`);
  }
  momentumScore = clamp(momentumScore, -100, 100);

  // Module C: Volatility & Squeeze
  let volatilityScore = 0;
  if (ttmSqueeze) {
    // Squeeze breakout direction leans toward MACD histogram + EMA bias
    volatilityScore = macdHist >= 0 ? 45 : -45;
    reasons.push(`Bollinger-Keltner volatilite sıkışması (Squeeze) — kırılım yönü ${macdHist >= 0 ? 'yukarı' : 'aşağı'}`);
  } else if (regime === 'RANGING') {
    if (bbPercentB < 0.15) volatilityScore += 55;
    else if (bbPercentB > 0.85) volatilityScore -= 55;
    else volatilityScore += (0.5 - bbPercentB) * 50;
  } else {
    // In trending markets, riding upper/lower band confirms momentum unless extreme
    if (bbPercentB > 0.55 && bbPercentB < 0.95) volatilityScore += 25;
    else if (bbPercentB < 0.45 && bbPercentB > 0.05) volatilityScore -= 25;
  }
  volatilityScore = clamp(volatilityScore, -100, 100);

  // Module D: Volume & Flow
  let volumeScore = 0;
  volumeScore += obvTrend === 1 ? 30 : -30;
  volumeScore += vwapDistPct > 0.15 ? 20 : vwapDistPct < -0.15 ? -20 : 0;
  const lastCandleBull = candles[n].close >= candles[n].open;
  if (volZ >= 1.3) {
    volumeScore += lastCandleBull ? 42 : -42;
    reasons.push(`Hacim patlaması (Z=${round(volZ, 2)}) ${lastCandleBull ? 'alış' : 'satış'} baskısını teyit ediyor`);
  } else if (volZ <= -0.8) {
    volumeScore *= 0.6;
  }
  volumeScore = clamp(volumeScore, -100, 100);

  // Module E: Market Structure & S/R
  let structureScore = 0;
  if (struct.bos === 'BOS_BULLISH') {
    structureScore += 45;
    reasons.push('20 barlık direnç üzerinde yukarı yapı kırılımı (BOS)');
  } else if (struct.bos === 'BOS_BEARISH') {
    structureScore -= 45;
    reasons.push('20 barlık destek altında aşağı yapı kırılımı (BOS)');
  }
  if (sr.distToSupportPct <= 1.6 && sr.distToResistancePct >= 2.2) {
    structureScore += 35;
    reasons.push(`Güçlü destek bölgesine yakınlık (%${sr.distToSupportPct} mesafe)`);
  } else if (sr.distToResistancePct <= 1.6 && sr.distToSupportPct >= 2.2) {
    structureScore -= 35;
    reasons.push(`Güçlü direnç bölgesine yakınlık (%${sr.distToResistancePct} mesafe)`);
  }
  structureScore = clamp(structureScore, -100, 100);

  // Module F: Multi-Timeframe Alignment
  const mtfWeighted =
    (tf15m ? tf15m.score * 0.15 : 0) +
    tf1h.score * 0.25 +
    tf4h.score * 0.35 +
    tf1d.score * 0.25;
  const mtfAlignmentScore = clamp(mtfWeighted, -100, 100);
  if (tf4h.bias === 'BULLISH' && tf1d.bias === 'BULLISH') {
    reasons.push('4s ve 1g üst zaman dilimleri yükseliş yönünde hizalı');
  } else if (tf4h.bias === 'BEARISH' && tf1d.bias === 'BEARISH') {
    reasons.push('4s ve 1g üst zaman dilimleri düşüş yönünde hizalı');
  }

  // Module G: Candlestick Patterns
  let candleScore = 0;
  if (struct.patterns.includes('BULLISH_ENGULFING')) {
    candleScore += 55;
    reasons.push('Yutan Boğa (Bullish Engulfing) mum formasyonu');
  }
  if (struct.patterns.includes('BULLISH_PINBAR')) {
    candleScore += 45;
    reasons.push('Alt fitilli reddedilme (Pin Bar / Çekiç) mumu');
  }
  if (struct.patterns.includes('BEARISH_ENGULFING')) {
    candleScore -= 55;
    reasons.push('Yutan Ayı (Bearish Engulfing) mum formasyonu');
  }
  if (struct.patterns.includes('BEARISH_SHOOTING_STAR')) {
    candleScore -= 45;
    reasons.push('Kayan Yıldız (Shooting Star) direnç mumu');
  }
  if (struct.patterns.includes('DOJI_INDECISION')) {
    candleScore *= 0.5;
  }
  candleScore = clamp(candleScore, -100, 100);

  // Module H: Live News Sentiment, Fear & Greed, Funding Rate & Shock Veto
  const newsScore = Number(newsContext?.score ?? 0);
  const shockVeto = newsContext?.shockVeto || 'NONE';
  if (Array.isArray(newsContext?.reasons)) {
    for (const r of newsContext.reasons) reasons.push(r);
  }

  const moduleScores = {
    trend: round(trendScore, 1),
    momentum: round(momentumScore, 1),
    volatility: round(volatilityScore, 1),
    volume: round(volumeScore, 1),
    structure: round(structureScore, 1),
    mtfAlignment: round(mtfAlignmentScore, 1),
    candlePatterns: round(candleScore, 1),
    newsSentiment: round(newsScore, 1),
  };

  // 3. Regime-Adjusted Adaptive Weighted Fusion
  // Core continuous modules are always weighted; sparse event/context modules (volatility,
  // structure, candlePatterns, newsSentiment) enter the denominator only when active
  // (|score| >= 5) so quiet candles/neutral news never dilute strong aligned setups,
  // while active resistance or negative news/crowded funding still penalize the score.
  const CORE_MODULES = new Set(['trend', 'momentum', 'volume', 'mtfAlignment']);
  const mults = regimeMultipliers?.[regime] || DEFAULT_REGIME_MULTIPLIERS[regime];
  let weightedSum = 0;
  let totalWeight = 0;
  let activeModules = 0;
  for (const key of Object.keys(DEFAULT_WEIGHTS)) {
    const scoreVal = moduleScores[key] ?? 0;
    const isActive = CORE_MODULES.has(key) || Math.abs(scoreVal) >= 5;
    if (!isActive) continue;
    activeModules += 1;
    const w = (weights?.[key] ?? DEFAULT_WEIGHTS[key]) * (mults?.[key] ?? 1.0);
    weightedSum += scoreVal * w;
    totalWeight += w;
  }
  const compositeScore = totalWeight > 0 ? clamp(weightedSum / totalWeight, -100, 100) : 0;

  // Consensus & contradiction scoring across active modules
  const sign = compositeScore >= 0 ? 1 : -1;
  const activeScores = Object.entries(moduleScores)
    .filter(([k, s]) => CORE_MODULES.has(k) || Math.abs(s) >= 5)
    .map(([, s]) => s);
  const agreeingCount = activeScores.filter((s) => s * sign >= 10).length;
  const strongOpposingCount = activeScores.filter((s) => s * sign <= -15).length;
  const mildOpposingCount = activeScores.filter((s) => s * sign < -5 && s * sign > -15).length;
  const consensusBonus = activeModules > 0 ? (agreeingCount / activeModules) * 26 : 0;
  const opposingPenalty = strongOpposingCount * 15 + mildOpposingCount * 7;
  const rawConfidence = Math.abs(compositeScore) * 0.92 + consensusBonus - opposingPenalty;
  const confidenceScore = round(clamp(rawConfidence, 0, 100), 1);

  // 4. Risk Plan, ADX Trend Gate, Strict 1d Alignment, Anti-Chasing & News Shock Veto (v4)
  const minConfidence = Number(config.minConfidenceScore ?? 60);
  const minRR = Number(config.minRiskReward ?? 1.8);
  const minAdx = Number(config.minAdx ?? V4_DEFAULTS.minAdx);
  const slAtrMult = Number(config.slAtrMult ?? V4_DEFAULTS.slAtrMult);
  const tpAtrMult = Number(config.tpAtrMult ?? V4_DEFAULTS.tpAtrMult);
  const allowCounterDaily = Boolean(config.allowCounterDaily ?? false);

  // Measure price distance from EMA21 in ATR units to block chasing extended tops/bottoms
  const extensionAtr = atr14 > 0 ? (price - ema21) / atr14 : 0;
  let adjustedConfidence = confidenceScore;

  if (regime === 'TRENDING_UP' && extensionAtr >= -0.4 && extensionAtr <= 0.95 && compositeScore >= 28) {
    adjustedConfidence = round(clamp(adjustedConfidence + 5, 0, 100), 1);
    reasons.push(`Sağlıklı EMA21 geri çekilme bölgesi (${round(extensionAtr, 2)}× ATR)`);
  } else if (regime === 'TRENDING_DOWN' && extensionAtr <= 0.4 && extensionAtr >= -0.95 && compositeScore <= -28) {
    adjustedConfidence = round(clamp(adjustedConfidence + 5, 0, 100), 1);
    reasons.push(`Sağlıklı düşüş geri çekilme bölgesi (${round(extensionAtr, 2)}× ATR)`);
  }

  const stopDistance = Math.max(atr14 * slAtrMult, price * 0.012);
  const tpDistance = Math.max(atr14 * tpAtrMult, stopDistance * minRR);
  const riskReward = tpDistance / stopDistance;

  let action = 'HOLD';
  const counterDailyLong = tf1d.bias === 'BEARISH';
  const counterDailyShort = tf1d.bias === 'BULLISH';

  if (atrPct > 7.5) {
    reasons.push(`Aşırı volatilite koruması aktif (ATR %${round(atrPct, 2)}) — işlem beklemeye alındı`);
  } else if (compositeScore >= 28 && adjustedConfidence >= minConfidence && riskReward >= minRR) {
    if (shockVeto === 'BLOCK_LONG') {
      reasons.push('Kritik negatif haber vetosu nedeniyle LONG engellendi');
    } else if (adx14 < minAdx) {
      reasons.push(`Zayıf trend / yatay piyasa koruması (ADX ${round(adx14, 1)} < ${minAdx}) — net trend bekleniyor`);
    } else if (!allowCounterDaily && counterDailyLong) {
      reasons.push('Günlük (1g) ana trend düşüşte (BEARISH) — ana trende karşı LONG engellendi');
    } else if (extensionAtr > 1.55 || bbPercentB > 0.9 || rsi14 > 71) {
      reasons.push(
        `Tepede alım engeli: Fiyat EMA21'den +${round(extensionAtr, 2)}× ATR uzaklaştı (RSI ${round(rsi14, 1)}) — geri çekilme bekleniyor`
      );
    } else {
      action = 'BUY';
    }
  } else if (compositeScore <= -28 && adjustedConfidence >= minConfidence && riskReward >= minRR) {
    if (shockVeto === 'BLOCK_SHORT') {
      reasons.push('Kritik pozitif haber katalizörü nedeniyle SHORT engellendi');
    } else if (adx14 < minAdx) {
      reasons.push(`Zayıf trend / yatay piyasa koruması (ADX ${round(adx14, 1)} < ${minAdx}) — net trend bekleniyor`);
    } else if (!allowCounterDaily && counterDailyShort) {
      reasons.push('Günlük (1g) ana trend yükselişte (BULLISH) — ana trende karşı SHORT engellendi');
    } else if (extensionAtr < -1.55 || bbPercentB < 0.1 || rsi14 < 29) {
      reasons.push(
        `Dipte satış engeli: Fiyat EMA21'den ${round(extensionAtr, 2)}× ATR uzaklaştı (RSI ${round(rsi14, 1)}) — tepki bekleniyor`
      );
    } else {
      action = 'SELL';
    }
  }

  if (reasons.length === 0) {
    reasons.push('Teknik modüllerde güçlü konsensüs yok — bekleme (HOLD) kuralı uygulanıyor');
  }

  const isBearishPlan = action === 'SELL' || (action === 'HOLD' && compositeScore < 0);
  const stopLoss = isBearishPlan ? price + stopDistance : price - stopDistance;
  const takeProfit = isBearishPlan ? price - tpDistance : price + tpDistance;

  return {
    symbol,
    price: round(price, price > 100 ? 2 : 5),
    change24hPct: round(ticker?.change24hPct ?? 0, 2),
    source: ticker?.source || 'binance',
    regime,
    action,
    compositeScore: round(compositeScore, 1),
    confidenceScore: adjustedConfidence,
    indicators: {
      rsi14: round(rsi14, 2),
      rsiDivergence: rsiDiv,
      macdHist: round(macdHist, 5),
      adx14: round(adx14, 2),
      atr14: round(atr14, price > 100 ? 2 : 5),
      atrPct: round(atrPct, 2),
      extensionAtr: round(extensionAtr, 2),
      fundingRatePct: Number(newsContext?.fundingRatePct ?? 0),
      fearGreedValue: Number(newsContext?.fearGreed?.value ?? 50),
      ema9: round(ema9, price > 100 ? 2 : 5),
      ema21: round(ema21, price > 100 ? 2 : 5),
      ema50: round(ema50, price > 100 ? 2 : 5),
      ema200: round(ema200, price > 100 ? 2 : 5),
      bbUpper: round(bbUpper, price > 100 ? 2 : 5),
      bbLower: round(bbLower, price > 100 ? 2 : 5),
      bbPercentB: round(bbPercentB, 3),
      bbBandwidth: round(bbBandwidth, 2),
      ttmSqueeze,
      supertrend: stDir === 1 ? 'BULL' : 'BEAR',
      stochK: round(stochK, 1),
      obvTrend: obvTrend === 1 ? 'ACCUMULATION' : 'DISTRIBUTION',
      volumeZScore: round(volZ, 2),
      vwap: round(vwap, price > 100 ? 2 : 5),
      bos: struct.bos,
      patterns: struct.patterns,
    },
    moduleScores,
    timeframeAlignment: {
      '15m': tf15m?.bias || 'NEUTRAL',
      '1h': tf1h.bias,
      '4h': tf4h.bias,
      '1d': tf1d.bias,
    },
    supportResistance: sr,
    newsContext: newsContext
      ? {
          score: newsContext.score,
          newsScore: newsContext.newsScore,
          shockVeto: newsContext.shockVeto,
          vetoHeadline: newsContext.vetoHeadline,
          fearGreed: newsContext.fearGreed,
          fundingRatePct: newsContext.fundingRatePct,
          headlineCount: newsContext.headlineCount,
          headlines: newsContext.headlines,
        }
      : null,
    tradePlan: {
      stopLoss: round(stopLoss, price > 100 ? 2 : 5),
      takeProfit: round(takeProfit, price > 100 ? 2 : 5),
      atrDistance: round(atr14, price > 100 ? 2 : 5),
      riskReward: round(riskReward, 2),
    },
    reasons: reasons.slice(0, 6),
    recentCandles: candles.slice(-48).map((c) => ({
      time: c.time,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      volume: c.volume,
    })),
  };
}

/**
 * Fixed-fractional risk-based position sizing.
 */
export function calculatePositionSize({
  equityUsd,
  cashUsd,
  entryPrice,
  stopLoss,
  riskPerTradePct = 1.5,
  maxAllocationPct = 22,
}) {
  const stopDist = Math.abs(entryPrice - stopLoss);
  if (stopDist <= 0 || entryPrice <= 0 || cashUsd <= 20) {
    return { quantity: 0, notionalUsd: 0, riskUsd: 0 };
  }
  const riskUsd = equityUsd * (riskPerTradePct / 100);
  const rawQty = riskUsd / stopDist;
  const maxNotional = Math.min(cashUsd * 0.95, equityUsd * (maxAllocationPct / 100));
  const notionalUsd = Math.min(rawQty * entryPrice, maxNotional);
  if (notionalUsd < 25) return { quantity: 0, notionalUsd: 0, riskUsd: 0 };
  const quantity = notionalUsd / entryPrice;
  return {
    quantity: Number(quantity.toFixed(6)),
    notionalUsd: Number(notionalUsd.toFixed(2)),
    riskUsd: Number((quantity * stopDist).toFixed(2)),
  };
}
