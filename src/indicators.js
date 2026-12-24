/**
 * Pure quantitative technical analysis indicators.
 * Computes exact Wilder-smoothed RSI, ADX, ATR, EMA ribbon, MACD, Bollinger Bands,
 * Keltner Channels (TTM Squeeze), Supertrend, Ichimoku Cloud, StochRSI, OBV, VWAP,
 * Swing Support/Resistance zones, RSI Divergence, Break of Structure, and Candle Patterns.
 */

export function sma(values, period) {
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

export function ema(values, period) {
  const out = new Array(values.length).fill(null);
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let sum = 0;
  for (let i = 0; i < period; i++) sum += values[i];
  let prev = sum / period;
  out[period - 1] = prev;
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

export function rma(values, period) {
  const out = new Array(values.length).fill(null);
  if (values.length < period) return out;
  let sum = 0;
  for (let i = 0; i < period; i++) sum += values[i];
  let prev = sum / period;
  out[period - 1] = prev;
  for (let i = period; i < values.length; i++) {
    prev = (prev * (period - 1) + values[i]) / period;
    out[i] = prev;
  }
  return out;
}

export function rsi(closes, period = 14) {
  const out = new Array(closes.length).fill(null);
  if (closes.length <= period) return out;
  const gains = new Array(closes.length).fill(0);
  const losses = new Array(closes.length).fill(0);
  for (let i = 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    gains[i] = diff > 0 ? diff : 0;
    losses[i] = diff < 0 ? -diff : 0;
  }
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    avgGain += gains[i];
    avgLoss += losses[i];
  }
  avgGain /= period;
  avgLoss /= period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < closes.length; i++) {
    avgGain = (avgGain * (period - 1) + gains[i]) / period;
    avgLoss = (avgLoss * (period - 1) + losses[i]) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

export function macd(closes, fast = 12, slow = 26, signalPeriod = 9) {
  const emaFast = ema(closes, fast);
  const emaSlow = ema(closes, slow);
  const macdLine = closes.map((_, i) =>
    emaFast[i] !== null && emaSlow[i] !== null ? emaFast[i] - emaSlow[i] : null
  );
  const validStart = macdLine.findIndex((v) => v !== null);
  const signalLine = new Array(closes.length).fill(null);
  const histogram = new Array(closes.length).fill(null);
  if (validStart === -1) return { macdLine, signalLine, histogram };
  const compact = macdLine.slice(validStart);
  const sigCompact = ema(compact, signalPeriod);
  for (let i = 0; i < sigCompact.length; i++) {
    const idx = validStart + i;
    signalLine[idx] = sigCompact[i];
    if (sigCompact[i] !== null && macdLine[idx] !== null) {
      histogram[idx] = macdLine[idx] - sigCompact[i];
    }
  }
  return { macdLine, signalLine, histogram };
}

export function atr(candles, period = 14) {
  const tr = candles.map((c, i) => {
    if (i === 0) return c.high - c.low;
    const prevClose = candles[i - 1].close;
    return Math.max(c.high - c.low, Math.abs(c.high - prevClose), Math.abs(c.low - prevClose));
  });
  return rma(tr, period);
}

export function adx(candles, period = 14) {
  const len = candles.length;
  const plusDM = new Array(len).fill(0);
  const minusDM = new Array(len).fill(0);
  const tr = new Array(len).fill(0);
  for (let i = 1; i < len; i++) {
    const upMove = candles[i].high - candles[i - 1].high;
    const downMove = candles[i - 1].low - candles[i].low;
    plusDM[i] = upMove > downMove && upMove > 0 ? upMove : 0;
    minusDM[i] = downMove > upMove && downMove > 0 ? downMove : 0;
    const prevClose = candles[i - 1].close;
    tr[i] = Math.max(
      candles[i].high - candles[i].low,
      Math.abs(candles[i].high - prevClose),
      Math.abs(candles[i].low - prevClose)
    );
  }
  const smoothTR = rma(tr, period);
  const smoothPlus = rma(plusDM, period);
  const smoothMinus = rma(minusDM, period);
  const plusDI = new Array(len).fill(null);
  const minusDI = new Array(len).fill(null);
  const dx = new Array(len).fill(0);
  for (let i = period; i < len; i++) {
    if (!smoothTR[i]) continue;
    plusDI[i] = (100 * smoothPlus[i]) / smoothTR[i];
    minusDI[i] = (100 * smoothMinus[i]) / smoothTR[i];
    const sum = plusDI[i] + minusDI[i];
    dx[i] = sum === 0 ? 0 : (100 * Math.abs(plusDI[i] - minusDI[i])) / sum;
  }
  const adxSeries = rma(dx, period);
  return { adx: adxSeries, plusDI, minusDI };
}

export function bollingerBands(closes, period = 20, mult = 2) {
  const middle = sma(closes, period);
  const upper = new Array(closes.length).fill(null);
  const lower = new Array(closes.length).fill(null);
  const bandwidth = new Array(closes.length).fill(null);
  const percentB = new Array(closes.length).fill(null);
  for (let i = period - 1; i < closes.length; i++) {
    let variance = 0;
    for (let j = i - period + 1; j <= i; j++) {
      const diff = closes[j] - middle[i];
      variance += diff * diff;
    }
    const std = Math.sqrt(variance / period);
    upper[i] = middle[i] + mult * std;
    lower[i] = middle[i] - mult * std;
    bandwidth[i] = middle[i] ? ((upper[i] - lower[i]) / middle[i]) * 100 : 0;
    const range = upper[i] - lower[i];
    percentB[i] = range > 0 ? (closes[i] - lower[i]) / range : 0.5;
  }
  return { upper, middle, lower, bandwidth, percentB };
}

export function keltnerChannels(candles, period = 20, atrMult = 1.5) {
  const closes = candles.map((c) => c.close);
  const mid = ema(closes, period);
  const atrSeries = atr(candles, period);
  const upper = closes.map((_, i) =>
    mid[i] !== null && atrSeries[i] !== null ? mid[i] + atrMult * atrSeries[i] : null
  );
  const lower = closes.map((_, i) =>
    mid[i] !== null && atrSeries[i] !== null ? mid[i] - atrMult * atrSeries[i] : null
  );
  return { upper, middle: mid, lower };
}

export function supertrend(candles, period = 10, multiplier = 3) {
  const atrSeries = atr(candles, period);
  const len = candles.length;
  const upperBand = new Array(len).fill(null);
  const lowerBand = new Array(len).fill(null);
  const trend = new Array(len).fill(1); // 1 = bullish, -1 = bearish
  const line = new Array(len).fill(null);

  for (let i = 0; i < len; i++) {
    if (atrSeries[i] === null) continue;
    const hl2 = (candles[i].high + candles[i].low) / 2;
    const basicUpper = hl2 + multiplier * atrSeries[i];
    const basicLower = hl2 - multiplier * atrSeries[i];

    if (i === 0 || upperBand[i - 1] === null) {
      upperBand[i] = basicUpper;
      lowerBand[i] = basicLower;
      trend[i] = 1;
      line[i] = lowerBand[i];
      continue;
    }

    upperBand[i] =
      basicUpper < upperBand[i - 1] || candles[i - 1].close > upperBand[i - 1]
        ? basicUpper
        : upperBand[i - 1];
    lowerBand[i] =
      basicLower > lowerBand[i - 1] || candles[i - 1].close < lowerBand[i - 1]
        ? basicLower
        : lowerBand[i - 1];

    if (trend[i - 1] === -1 && candles[i].close > upperBand[i - 1]) {
      trend[i] = 1;
    } else if (trend[i - 1] === 1 && candles[i].close < lowerBand[i - 1]) {
      trend[i] = -1;
    } else {
      trend[i] = trend[i - 1];
    }
    line[i] = trend[i] === 1 ? lowerBand[i] : upperBand[i];
  }
  return { trend, line };
}

export function ichimoku(candles) {
  const len = candles.length;
  const highLowMid = (endIdx, period) => {
    if (endIdx < period - 1) return null;
    let hi = -Infinity;
    let lo = Infinity;
    for (let i = endIdx - period + 1; i <= endIdx; i++) {
      if (candles[i].high > hi) hi = candles[i].high;
      if (candles[i].low < lo) lo = candles[i].low;
    }
    return (hi + lo) / 2;
  };
  const i = len - 1;
  const tenkan = highLowMid(i, 9);
  const kijun = highLowMid(i, 26);
  const spanA = tenkan !== null && kijun !== null ? (tenkan + kijun) / 2 : null;
  const spanB = highLowMid(i, 52);
  const cloudTop = spanA !== null && spanB !== null ? Math.max(spanA, spanB) : null;
  const cloudBottom = spanA !== null && spanB !== null ? Math.min(spanA, spanB) : null;
  return { tenkan, kijun, spanA, spanB, cloudTop, cloudBottom };
}

export function stochRsi(closes, rsiPeriod = 14, stochPeriod = 14) {
  const rsiSeries = rsi(closes, rsiPeriod);
  const k = new Array(closes.length).fill(null);
  for (let i = rsiPeriod + stochPeriod; i < closes.length; i++) {
    let minR = Infinity;
    let maxR = -Infinity;
    for (let j = i - stochPeriod + 1; j <= i; j++) {
      if (rsiSeries[j] === null) continue;
      if (rsiSeries[j] < minR) minR = rsiSeries[j];
      if (rsiSeries[j] > maxR) maxR = rsiSeries[j];
    }
    k[i] = maxR > minR ? ((rsiSeries[i] - minR) / (maxR - minR)) * 100 : 50;
  }
  const d = sma(
    k.map((v) => (v === null ? 50 : v)),
    3
  );
  return { k, d };
}

export function obv(candles) {
  const out = new Array(candles.length).fill(0);
  for (let i = 1; i < candles.length; i++) {
    if (candles[i].close > candles[i - 1].close) {
      out[i] = out[i - 1] + candles[i].volume;
    } else if (candles[i].close < candles[i - 1].close) {
      out[i] = out[i - 1] - candles[i].volume;
    } else {
      out[i] = out[i - 1];
    }
  }
  return out;
}

export function rollingVwap(candles, lookback = 24) {
  const slice = candles.slice(-lookback);
  let pv = 0;
  let vol = 0;
  for (const c of slice) {
    const typical = (c.high + c.low + c.close) / 3;
    pv += typical * c.volume;
    vol += c.volume;
  }
  return vol > 0 ? pv / vol : candles[candles.length - 1].close;
}

export function volumeZScore(candles, period = 20) {
  if (candles.length < period + 1) return 0;
  const recent = candles.slice(-period - 1, -1).map((c) => c.volume);
  const mean = recent.reduce((a, b) => a + b, 0) / recent.length;
  const variance = recent.reduce((a, b) => a + (b - mean) ** 2, 0) / recent.length;
  const std = Math.sqrt(variance);
  const curr = candles[candles.length - 1].volume;
  return std > 0 ? (curr - mean) / std : 0;
}

export function detectRsiDivergence(candles, rsiSeries, lookback = 35) {
  const n = candles.length;
  if (n < lookback + 5) return 'NONE';
  const start = n - lookback;
  const swingLows = [];
  const swingHighs = [];
  for (let i = start + 2; i < n - 2; i++) {
    if (rsiSeries[i] === null) continue;
    const isLow =
      candles[i].low <= candles[i - 1].low &&
      candles[i].low <= candles[i - 2].low &&
      candles[i].low <= candles[i + 1].low &&
      candles[i].low <= candles[i + 2].low;
    const isHigh =
      candles[i].high >= candles[i - 1].high &&
      candles[i].high >= candles[i - 2].high &&
      candles[i].high >= candles[i + 1].high &&
      candles[i].high >= candles[i + 2].high;
    if (isLow) swingLows.push({ i, price: candles[i].low, rsi: rsiSeries[i] });
    if (isHigh) swingHighs.push({ i, price: candles[i].high, rsi: rsiSeries[i] });
  }
  if (swingLows.length >= 2) {
    const prev = swingLows[swingLows.length - 2];
    const curr = swingLows[swingLows.length - 1];
    if (curr.price < prev.price * 0.998 && curr.rsi > prev.rsi + 2.5) {
      return 'BULLISH_DIVERGENCE';
    }
  }
  if (swingHighs.length >= 2) {
    const prev = swingHighs[swingHighs.length - 2];
    const curr = swingHighs[swingHighs.length - 1];
    if (curr.price > prev.price * 1.002 && curr.rsi < prev.rsi - 2.5) {
      return 'BEARISH_DIVERGENCE';
    }
  }
  return 'NONE';
}

export function detectSupportResistance(candles, lookback = 120) {
  const slice = candles.slice(-lookback);
  const price = slice[slice.length - 1].close;
  const pivotsHigh = [];
  const pivotsLow = [];
  for (let i = 3; i < slice.length - 3; i++) {
    const h = slice[i].high;
    const l = slice[i].low;
    if (
      h >= slice[i - 1].high &&
      h >= slice[i - 2].high &&
      h >= slice[i + 1].high &&
      h >= slice[i + 2].high
    ) {
      pivotsHigh.push(h);
    }
    if (
      l <= slice[i - 1].low &&
      l <= slice[i - 2].low &&
      l <= slice[i + 1].low &&
      l <= slice[i + 2].low
    ) {
      pivotsLow.push(l);
    }
  }
  const resistances = pivotsHigh.filter((lvl) => lvl > price * 1.001).sort((a, b) => a - b);
  const supports = pivotsLow.filter((lvl) => lvl < price * 0.999).sort((a, b) => b - a);
  const nearestResistance = resistances[0] || price * 1.04;
  const nearestSupport = supports[0] || price * 0.96;
  const distToResistancePct = ((nearestResistance - price) / price) * 100;
  const distToSupportPct = ((price - nearestSupport) / price) * 100;
  return {
    nearestSupport: Number(nearestSupport.toFixed(6)),
    nearestResistance: Number(nearestResistance.toFixed(6)),
    distToSupportPct: Number(distToSupportPct.toFixed(2)),
    distToResistancePct: Number(distToResistancePct.toFixed(2)),
  };
}

export function detectStructureAndCandles(candles) {
  const n = candles.length;
  const curr = candles[n - 1];
  const prev = candles[n - 2];
  const range = Math.max(curr.high - curr.low, 1e-9);
  const body = Math.abs(curr.close - curr.open);
  const upperWick = curr.high - Math.max(curr.open, curr.close);
  const lowerWick = Math.min(curr.open, curr.close) - curr.low;

  const patterns = [];
  if (
    prev.close < prev.open &&
    curr.close > curr.open &&
    curr.open <= prev.close &&
    curr.close >= prev.open
  ) {
    patterns.push('BULLISH_ENGULFING');
  }
  if (
    prev.close > prev.open &&
    curr.close < curr.open &&
    curr.open >= prev.close &&
    curr.close <= prev.open
  ) {
    patterns.push('BEARISH_ENGULFING');
  }
  if (lowerWick > body * 2.1 && upperWick < body * 0.6 && body / range > 0.1) {
    patterns.push('BULLISH_PINBAR');
  }
  if (upperWick > body * 2.1 && lowerWick < body * 0.6 && body / range > 0.1) {
    patterns.push('BEARISH_SHOOTING_STAR');
  }
  if (body / range < 0.12) {
    patterns.push('DOJI_INDECISION');
  }

  // Break of Structure over previous 20 candles
  const window20 = candles.slice(-21, -1);
  const high20 = Math.max(...window20.map((c) => c.high));
  const low20 = Math.min(...window20.map((c) => c.low));
  let bos = 'NONE';
  if (curr.close > high20) bos = 'BOS_BULLISH';
  else if (curr.close < low20) bos = 'BOS_BEARISH';

  return { patterns, bos, high20, low20 };
}
