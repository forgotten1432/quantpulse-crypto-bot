/**
 * Overfitting-guarded self-improvement engine:
 * 1) Experience-based Bayesian weight refinement from closed paper trades
 * 2) Historical Walk-Forward Optimization (70% In-Sample -> 30% Out-of-Sample)
 * 3) 1-Year Live-Trade Readiness Gate (6 quantitative criteria)
 */

import {
  DEFAULT_REGIME_MULTIPLIERS,
  DEFAULT_WEIGHTS,
  FEE_RATE_PER_SIDE,
  SLIPPAGE_RATE_PER_SIDE,
  V4_DEFAULTS,
  analyzeSymbol,
} from './strategy.js';

function round(v, d = 3) {
  if (v === null || v === undefined || Number.isNaN(v)) return 0;
  return Number(Number(v).toFixed(d));
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

export function normalizeWeights(weights) {
  const keys = Object.keys(DEFAULT_WEIGHTS);
  const clamped = {};
  let sum = 0;
  for (const k of keys) {
    const val = clamp(Number(weights?.[k] ?? DEFAULT_WEIGHTS[k]), 0.05, 0.36);
    clamped[k] = val;
    sum += val;
  }
  const out = {};
  for (const k of keys) {
    out[k] = round(clamped[k] / sum, 4);
  }
  return out;
}

/**
 * Compute portfolio performance statistics from closed trades.
 */
export function computeTradeStats(closedTrades, initialCapitalUsd = 10000) {
  if (!closedTrades || closedTrades.length === 0) {
    return {
      totalTrades: 0,
      wins: 0,
      losses: 0,
      winRatePct: 0,
      profitFactor: 0,
      sharpeRatio: 0,
      expectancyUsd: 0,
      avgRMultiple: 0,
      totalPnlUsd: 0,
      totalReturnPct: 0,
      maxDrawdownPct: 0,
    };
  }

  let grossProfit = 0;
  let grossLoss = 0;
  let wins = 0;
  let totalR = 0;
  let equity = initialCapitalUsd;
  let peak = initialCapitalUsd;
  let maxDd = 0;
  const returns = [];

  const sorted = closedTrades
    .slice()
    .sort((a, b) => new Date(a.closedAt || a.openedAt).getTime() - new Date(b.closedAt || b.openedAt).getTime());

  for (const t of sorted) {
    const pnl = Number(t.pnlUsd || 0);
    const prevEq = equity;
    equity += pnl;
    if (equity > peak) peak = equity;
    const dd = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
    if (dd > maxDd) maxDd = dd;

    if (pnl > 0) {
      wins++;
      grossProfit += pnl;
    } else {
      grossLoss += Math.abs(pnl);
    }
    totalR += Number(t.rMultiple || 0);
    if (prevEq > 0) returns.push(pnl / prevEq);
  }

  const meanRet = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((a, b) => a + (b - meanRet) ** 2, 0) / Math.max(returns.length, 1);
  const stdRet = Math.sqrt(variance);
  // Annualized proxy assuming ~120 swing trades/year
  const sharpeRatio = stdRet > 1e-6 ? (meanRet / stdRet) * Math.sqrt(Math.min(returns.length, 120)) : 0;
  const totalPnlUsd = grossProfit - grossLoss;

  return {
    totalTrades: sorted.length,
    wins,
    losses: sorted.length - wins,
    winRatePct: round((wins / sorted.length) * 100, 1),
    profitFactor: grossLoss > 0 ? round(grossProfit / grossLoss, 2) : grossProfit > 0 ? 3.5 : 0,
    sharpeRatio: round(sharpeRatio, 2),
    expectancyUsd: round(totalPnlUsd / sorted.length, 2),
    avgRMultiple: round(totalR / sorted.length, 2),
    totalPnlUsd: round(totalPnlUsd, 2),
    totalReturnPct: round((totalPnlUsd / initialCapitalUsd) * 100, 2),
    maxDrawdownPct: round(maxDd, 2),
  };
}

/**
 * Bayesian-regularized weight update from real closed paper-trading experience.
 * Prevents overfitting by requiring >= 8 trades and shrinking updates toward prior weights.
 */
export function runExperienceLearning({
  closedTrades,
  currentWeights = DEFAULT_WEIGHTS,
  currentRegimeMultipliers = DEFAULT_REGIME_MULTIPLIERS,
}) {
  const usable = (closedTrades || []).filter((t) => t.signalBreakdown && typeof t.rMultiple === 'number');
  if (usable.length < 8) {
    return {
      updated: false,
      overfitPassed: false,
      sampleSize: usable.length,
      previousWeights: currentWeights,
      newWeights: currentWeights,
      newRegimeMultipliers: currentRegimeMultipliers,
      summary: `İstatistiksel güvenlik için en az 8 kapanmış paper işlem gerekli (mevcut: ${usable.length}). Overfitting koruması nedeniyle ağırlıklar değiştirilmedi.`,
    };
  }

  const keys = Object.keys(DEFAULT_WEIGHTS);
  const moduleEdge = Object.fromEntries(keys.map((k) => [k, { sum: 0, count: 0 }]));
  const regimeEdge = {};

  for (let idx = 0; idx < usable.length; idx++) {
    const trade = usable[idx];
    const dir = trade.side === 'SHORT' ? -1 : 1;
    const recencyWeight = 0.6 + (0.4 * (idx + 1)) / usable.length;
    const reward = clamp(trade.rMultiple, -2.5, 4.0) * recencyWeight;
    const reg = trade.regime || 'RANGING';
    if (!regimeEdge[reg]) {
      regimeEdge[reg] = Object.fromEntries(keys.map((k) => [k, { sum: 0, count: 0 }]));
    }
    for (const k of keys) {
      const score = Number(trade.signalBreakdown?.[k] ?? 0);
      if (Math.abs(score) < 10) continue;
      const aligned = score * dir > 0 ? 1 : -1;
      const contrib = aligned * reward;
      moduleEdge[k].sum += contrib;
      moduleEdge[k].count += 1;
      regimeEdge[reg][k].sum += contrib;
      regimeEdge[reg][k].count += 1;
    }
  }

  // Shrinkage factor: small sample sizes make only tiny adjustments
  const learningRate = 0.14 * (usable.length / (usable.length + 18));
  const candidateWeights = { ...DEFAULT_WEIGHTS, ...currentWeights };
  const changes = [];

  for (const k of keys) {
    const { sum, count } = moduleEdge[k];
    if (count < 3) continue;
    const avgEdge = sum / count;
    const delta = clamp(avgEdge * learningRate, -0.025, 0.025);
    candidateWeights[k] = (candidateWeights[k] ?? DEFAULT_WEIGHTS[k]) + delta;
    if (Math.abs(delta) >= 0.004) {
      changes.push(`${k}: ${delta > 0 ? '+' : ''}${(delta * 100).toFixed(1)}%`);
    }
  }

  const normalizedNewWeights = normalizeWeights(candidateWeights);
  const newRegimeMultipliers = JSON.parse(JSON.stringify(currentRegimeMultipliers || DEFAULT_REGIME_MULTIPLIERS));

  for (const [reg, mods] of Object.entries(regimeEdge)) {
    if (!newRegimeMultipliers[reg]) continue;
    for (const k of keys) {
      if (mods[k].count < 4) continue;
      const avg = mods[k].sum / mods[k].count;
      const prev = newRegimeMultipliers[reg][k] ?? 1.0;
      newRegimeMultipliers[reg][k] = round(clamp(prev + avg * 0.04, 0.65, 1.45), 3);
    }
  }

  return {
    updated: true,
    overfitPassed: true,
    sampleSize: usable.length,
    previousWeights: currentWeights,
    newWeights: normalizedNewWeights,
    newRegimeMultipliers,
    summary:
      changes.length > 0
        ? `${usable.length} kapanan işlemden rejim bazlı Bayesian öğrenme tamamlandı (${changes.join(', ')}). Aşırı öğrenmeye karşı shrinkage uygulandı.`
        : `${usable.length} işlem analiz edildi; mevcut ağırlıklar dengeli olduğu için küçük ince ayar uygulandı.`,
  };
}

/**
 * Binary-search strictly closed higher-timeframe candles up to timestamp `ts` (zero look-ahead).
 */
function sliceCandlesUpTo(candles, ts, maxLen = 210) {
  if (!Array.isArray(candles) || candles.length === 0) return [];
  let lo = 0;
  let hi = candles.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const closeT = Number(candles[mid].closeTime || candles[mid].time);
    if (closeT <= ts) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (idx < 0) return [];
  return candles.slice(Math.max(0, idx - maxLen + 1), idx + 1);
}

/**
 * Deterministic historical bar-by-bar simulator for walk-forward testing (v4 parity).
 * Strictly zero look-ahead: step=1, aligned closed daily candles, fixed SL -> TP -> Chandelier bar ordering.
 */
function simulateOnWindow({
  candles,
  dailyCandles = null,
  weights,
  minConfidenceScore,
  minAdx = V4_DEFAULTS.minAdx,
  slAtrMult = V4_DEFAULTS.slAtrMult,
  tpAtrMult = V4_DEFAULTS.tpAtrMult,
  initialCapital = 10000,
}) {
  const trades = [];
  let cash = initialCapital;
  let position = null;
  let cooldownUntil = -1;
  const warmup = 140;
  const trailActivateR = V4_DEFAULTS.trailActivateR;
  const trailChandelierMult = V4_DEFAULTS.trailChandelierAtrMult;

  for (let i = warmup; i < candles.length; i += 1) {
    const bar = candles[i];

    // 1. Check open position exit using strictly ordered SL -> TP -> next-bar Chandelier trailing
    if (position) {
      let exitPrice = null;
      let exitReason = null;
      const isLong = position.side === 'LONG';
      const initialRisk = Math.abs(position.entryPrice - position.initialStop);

      if (isLong) {
        if (bar.low <= position.stopLoss) {
          const trig = Math.min(bar.open, position.stopLoss);
          exitPrice = trig * (1 - SLIPPAGE_RATE_PER_SIDE);
          exitReason = position.stopLoss > position.initialStop ? 'TRAILING_STOP' : 'STOP_LOSS';
        } else if (bar.high >= position.takeProfit) {
          exitPrice = position.takeProfit;
          exitReason = 'TAKE_PROFIT';
        } else {
          position.peakPrice = Math.max(position.peakPrice, bar.high);
          if (initialRisk > 0 && position.peakPrice - position.entryPrice >= initialRisk * trailActivateR) {
            const chand = Math.max(
              position.entryPrice * 1.003,
              position.peakPrice - position.atr * trailChandelierMult
            );
            position.stopLoss = Math.max(position.stopLoss, chand);
          }
        }
      } else {
        if (bar.high >= position.stopLoss) {
          const trig = Math.max(bar.open, position.stopLoss);
          exitPrice = trig * (1 + SLIPPAGE_RATE_PER_SIDE);
          exitReason = position.stopLoss < position.initialStop ? 'TRAILING_STOP' : 'STOP_LOSS';
        } else if (bar.low <= position.takeProfit) {
          exitPrice = position.takeProfit;
          exitReason = 'TAKE_PROFIT';
        } else {
          position.peakPrice = Math.min(position.peakPrice, bar.low);
          if (initialRisk > 0 && position.entryPrice - position.peakPrice >= initialRisk * trailActivateR) {
            const chand = Math.min(
              position.entryPrice * 0.997,
              position.peakPrice + position.atr * trailChandelierMult
            );
            position.stopLoss = Math.min(position.stopLoss, chand);
          }
        }
      }

      if (exitPrice !== null) {
        const grossPnl = isLong
          ? (exitPrice - position.entryPrice) * position.qty
          : (position.entryPrice - exitPrice) * position.qty;
        const exitFee = Math.abs(exitPrice * position.qty) * FEE_RATE_PER_SIDE;
        const netPnl = grossPnl - position.entryFee - exitFee;
        const riskUsd = Math.abs(position.entryPrice - position.initialStop) * position.qty;
        const rMultiple = riskUsd > 0 ? netPnl / riskUsd : 0;
        cash += position.notional + netPnl;
        trades.push({
          side: position.side,
          pnlUsd: round(netPnl, 2),
          rMultiple: round(rMultiple, 2),
          exitReason,
          openedAt: new Date(position.openedTime).toISOString(),
          closedAt: new Date(bar.time).toISOString(),
        });
        if (exitReason === 'STOP_LOSS') cooldownUntil = i + 2;
        position = null;
        continue;
      }
    }

    if (!position && i >= cooldownUntil && i < candles.length - 3) {
      const historySlice = candles.slice(Math.max(0, i - 180), i + 1);
      const barCloseTs = Number(bar.closeTime || bar.time);
      const dailySlice = dailyCandles ? sliceCandlesUpTo(dailyCandles, barCloseTs, 210) : historySlice;
      if (dailyCandles && dailySlice.length < 60) continue;

      const analysis = analyzeSymbol({
        symbol: 'SIM',
        ticker: { price: bar.close, change24hPct: 0 },
        candlesByTf: { '1h': historySlice, '4h': historySlice, '1d': dailySlice },
        weights,
        config: {
          primaryTimeframe: '4h',
          minConfidenceScore,
          minAdx,
          minRiskReward: 1.8,
          slAtrMult,
          tpAtrMult,
        },
      });

      if (analysis.action === 'BUY' || analysis.action === 'SELL') {
        const side = analysis.action === 'BUY' ? 'LONG' : 'SHORT';
        const entryPrice =
          side === 'LONG'
            ? bar.close * (1 + SLIPPAGE_RATE_PER_SIDE)
            : bar.close * (1 - SLIPPAGE_RATE_PER_SIDE);
        const stopLoss = analysis.tradePlan.stopLoss;
        const takeProfit = analysis.tradePlan.takeProfit;
        const stopDist = Math.abs(entryPrice - stopLoss);
        if (stopDist > 0) {
          const riskUsd = cash * 0.015;
          const notional = Math.min((riskUsd / stopDist) * entryPrice, cash * 0.25);
          if (notional >= 50) {
            const qty = notional / entryPrice;
            const entryFee = notional * FEE_RATE_PER_SIDE;
            cash -= notional;
            position = {
              side,
              entryPrice,
              stopLoss,
              initialStop: stopLoss,
              takeProfit,
              atr: analysis.tradePlan.atrDistance || stopDist / slAtrMult,
              peakPrice: entryPrice,
              qty,
              notional,
              entryFee,
              openedTime: bar.time,
            };
          }
        }
      }
    }
  }

  return computeTradeStats(trades, initialCapital);
}

/**
 * Walk-Forward Optimization (v4):
 * Splits historical candles into chronological 70% In-Sample / 30% Out-of-Sample,
 * uses genuine aligned daily (1d) candles + step=1 bar-by-bar Chandelier simulation,
 * and applies strict overfitting rejection gates.
 */
export function runWalkForwardOptimization({
  symbol,
  candles,
  dailyCandles = null,
  currentWeights = DEFAULT_WEIGHTS,
  currentConfidence = 60,
}) {
  if (!candles || candles.length < 280) {
    throw new Error('Walk-forward optimizasyon için en az 280 mum verisi gereklidir.');
  }

  const closedPrimary = candles.slice(0, -1);
  const closedDaily = Array.isArray(dailyCandles) && dailyCandles.length > 65 ? dailyCandles.slice(0, -1) : null;

  const splitIdx = Math.floor(closedPrimary.length * 0.7);
  const inSampleCandles = closedPrimary.slice(0, splitIdx);
  // Give OOS 140 bars of lookback warmup so OOS trades start strictly after splitIdx
  const outOfSampleCandles = closedPrimary.slice(Math.max(0, splitIdx - 140));

  const candidates = [
    {
      name: 'v4 Baz Trend + Chandelier',
      weights: normalizeWeights({ ...DEFAULT_WEIGHTS, ...currentWeights }),
      minConfidenceScore: currentConfidence,
      minAdx: V4_DEFAULTS.minAdx,
      slAtrMult: V4_DEFAULTS.slAtrMult,
      tpAtrMult: V4_DEFAULTS.tpAtrMult,
    },
    {
      name: 'Güçlü Trend & Üst Zaman Dilimi Odaklı',
      weights: normalizeWeights({
        trend: 0.28,
        momentum: 0.14,
        volatility: 0.10,
        volume: 0.14,
        structure: 0.09,
        mtfAlignment: 0.13,
        candlePatterns: 0.04,
        newsSentiment: 0.08,
      }),
      minConfidenceScore: 58,
      minAdx: 28,
      slAtrMult: 2.6,
      tpAtrMult: 8.5,
    },
    {
      name: 'Seçici Yüksek-ADX Trend Takipçisi',
      weights: normalizeWeights({
        trend: 0.24,
        momentum: 0.18,
        volatility: 0.12,
        volume: 0.14,
        structure: 0.10,
        mtfAlignment: 0.10,
        candlePatterns: 0.04,
        newsSentiment: 0.08,
      }),
      minConfidenceScore: 60,
      minAdx: 30,
      slAtrMult: 2.8,
      tpAtrMult: 9.0,
    },
    {
      name: 'Hacim & Volatilite Kırılım Dengeli',
      weights: normalizeWeights({
        trend: 0.21,
        momentum: 0.15,
        volatility: 0.16,
        volume: 0.18,
        structure: 0.10,
        mtfAlignment: 0.09,
        candlePatterns: 0.04,
        newsSentiment: 0.07,
      }),
      minConfidenceScore: 58,
      minAdx: 26,
      slAtrMult: 2.4,
      tpAtrMult: 7.5,
    },
  ];

  // Score each candidate strictly on In-Sample first
  const evaluated = candidates.map((cand) => {
    const isStats = simulateOnWindow({ candles: inSampleCandles, dailyCandles: closedDaily, ...cand });
    const isFitness =
      isStats.totalTrades >= 3
        ? isStats.profitFactor * 30 + isStats.sharpeRatio * 18 - isStats.maxDrawdownPct * 1.5
        : -100;
    return { ...cand, isStats, isFitness };
  });

  const baseline = evaluated[0];
  const baselineOos = simulateOnWindow({ candles: outOfSampleCandles, dailyCandles: closedDaily, ...baseline });
  const bestInSample = evaluated.slice().sort((a, b) => b.isFitness - a.isFitness)[0];
  const bestOos = simulateOnWindow({ candles: outOfSampleCandles, dailyCandles: closedDaily, ...bestInSample });

  // Strict Overfitting Guard:
  // Candidate must generalize out-of-sample with positive expectancy, controlled drawdown,
  // and equal-or-better OOS performance than baseline.
  const oosProfitable = bestOos.totalTrades >= 2 && bestOos.profitFactor >= 1.1 && bestOos.expectancyUsd > 0;
  const drawdownSafe = bestOos.maxDrawdownPct <= 20;
  const beatsOrMatchesBaseline =
    bestOos.profitFactor >= baselineOos.profitFactor && bestOos.totalReturnPct >= baselineOos.totalReturnPct;
  const notSevereDegradation =
    bestInSample.isStats.profitFactor <= 0 ||
    bestOos.profitFactor >= bestInSample.isStats.profitFactor * 0.55;

  const overfitPassed = oosProfitable && drawdownSafe && beatsOrMatchesBaseline && notSevereDegradation;

  const summary = overfitPassed
    ? `${symbol} üzerinde ${closedPrimary.length} mumla v4 Walk-Forward testi geçti (${bestInSample.name}): Out-of-Sample PF ${bestOos.profitFactor}, Sharpe ${bestOos.sharpeRatio}, MaxDD %${bestOos.maxDrawdownPct}.`
    : `${symbol} üzerinde ${closedPrimary.length} mumla v4 Walk-Forward testi tamamlandı; Out-of-Sample güvenlik eşiğini geçemediği için (OOS PF ${bestOos.profitFactor}, ${bestOos.totalTrades} işlem) mevcut ağırlıklar korundu (Overfitting Koruması).`;

  return {
    symbol,
    sampleSize: closedPrimary.length,
    selectedProfile: bestInSample.name,
    inSampleMetrics: bestInSample.isStats,
    outOfSampleMetrics: bestOos,
    baselineOutOfSample: baselineOos,
    overfitPassed,
    previousWeights: currentWeights,
    newWeights: overfitPassed ? bestInSample.weights : currentWeights,
    recommendedConfidence: overfitPassed ? bestInSample.minConfidenceScore : currentConfidence,
    summary,
  };
}

/**
 * 6-Pillar Live-Trade Readiness Gate for the 1-year paper-trading test plan.
 */
export function evaluateLiveReadiness({ config, closedTrades, learningCycles }) {
  const stats = computeTradeStats(closedTrades, config?.initialCapitalUsd || 10000);
  const startedAtMs = config?.startedAt ? new Date(config.startedAt).getTime() : Date.now();
  const elapsedDays = Math.max(0, Math.floor((Date.now() - startedAtMs) / 86_400_000));
  const targetDays = Number(config?.targetEvaluationDays || 365);

  const wfCycles = (learningCycles || []).filter((c) => c.type === 'WALK_FORWARD_OPTIMIZATION');
  const wfPassedCount = wfCycles.filter((c) => c.overfitPassed).length;
  const wfPassRatePct = wfCycles.length > 0 ? round((wfPassedCount / wfCycles.length) * 100, 1) : 0;

  const pillars = [
    {
      id: 'maturity',
      label: 'Veri & Süre Olgunluğu',
      current: `${elapsedDays}/${targetDays} gün • ${stats.totalTrades}/100 işlem`,
      target: `>= ${Math.min(targetDays, 180)} gün ve >= 100 işlem`,
      passed: elapsedDays >= Math.min(targetDays, 180) && stats.totalTrades >= 100,
      score: round(
        Math.min(100, (elapsedDays / Math.max(targetDays, 1)) * 50 + (stats.totalTrades / 100) * 50),
        1
      ),
    },
    {
      id: 'profitFactor',
      label: 'Profit Factor (Kâr/Zarar Katsayısı)',
      current: `${stats.profitFactor}`,
      target: '>= 1.40',
      passed: stats.totalTrades >= 20 && stats.profitFactor >= 1.4,
      score: round(clamp((stats.profitFactor / 1.6) * 100, 0, 100), 1),
    },
    {
      id: 'sharpe',
      label: 'Ris-Ayarlı Getiri (Sharpe)',
      current: `${stats.sharpeRatio}`,
      target: '>= 1.20',
      passed: stats.totalTrades >= 20 && stats.sharpeRatio >= 1.2,
      score: round(clamp((stats.sharpeRatio / 1.5) * 100, 0, 100), 1),
    },
    {
      id: 'drawdown',
      label: 'Maksimum Çekilme (Max Drawdown)',
      current: `%${stats.maxDrawdownPct}`,
      target: '<= %15.0',
      passed: stats.totalTrades >= 10 && stats.maxDrawdownPct <= 15,
      score: round(clamp(100 - (stats.maxDrawdownPct / 25) * 100, 0, 100), 1),
    },
    {
      id: 'walkForward',
      label: 'Walk-Forward OOS Tutarlılığı',
      current: `${wfPassedCount}/${wfCycles.length} (%${wfPassRatePct})`,
      target: '>= 3 test ve >= %60 başarı',
      passed: wfCycles.length >= 3 && wfPassRatePct >= 60,
      score: round(wfCycles.length === 0 ? 0 : Math.min(100, wfPassRatePct * 0.8 + Math.min(wfCycles.length, 4) * 5), 1),
    },
    {
      id: 'expectancy',
      label: 'Net Beklenti (Komisyon + Kayma Sonrası)',
      current: `$${stats.expectancyUsd} (${stats.avgRMultiple}R)`,
      target: '> $0 ve > 0.15R',
      passed: stats.totalTrades >= 20 && stats.expectancyUsd > 0 && stats.avgRMultiple >= 0.15,
      score: round(stats.expectancyUsd > 0 ? clamp((stats.avgRMultiple / 0.35) * 100, 10, 100) : 0, 1),
    },
  ];

  const overallScore = round(pillars.reduce((acc, p) => acc + p.score, 0) / pillars.length, 1);
  const passedCount = pillars.filter((p) => p.passed).length;

  let verdict = 'VERİ TOPLANIYOR';
  let recommendation =
    'Bot uzun dönem paper trading ve teknik veri toplama aşamasında. Gerçek sermayeye geçmek için henüz erken.';
  if (passedCount === 6 && overallScore >= 82) {
    verdict = 'GERÇEK TRADE İÇİN ADAY';
    recommendation =
      'Tüm 6 nicel kriter sağlandı! Küçük sermaye limiti ile kademeli gerçek trade geçişi değerlendirilebilir.';
  } else if (passedCount >= 4 && overallScore >= 65) {
    verdict = 'GELİŞİM OLUMLU (TEST DEVAM)';
    recommendation =
      'Teknik kurallar pozitif performans veriyor ancak 1 yıllık tam piyasa döngüsü doğrulaması tamamlanmadı.';
  }

  return {
    overallScore,
    passedCount,
    totalPillars: pillars.length,
    elapsedDays,
    targetDays,
    progressPct: round(Math.min(100, (elapsedDays / Math.max(targetDays, 1)) * 100), 1),
    verdict,
    recommendation,
    stats,
    pillars,
  };
}
