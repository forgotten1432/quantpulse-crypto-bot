/**
 * Paper Trading Portfolio Execution Engine.
 * Executes realistic simulated spot/swing paper positions with fees, slippage,
 * ATR stop-loss/take-profit, trailing stops, drawdown circuit breaker,
 * and automatic persistence into Firestore via Firebase Admin SDK.
 */

import { fetchMultiTimeframe, normalizeSymbol } from './exchange.js';
import {
  buildSymbolNewsContext,
  fetchFundingRate,
  getSharedMarketSentiment,
} from './newsSentiment.js';
import {
  DEFAULT_REGIME_MULTIPLIERS,
  DEFAULT_SYMBOLS,
  DEFAULT_WEIGHTS,
  FEE_RATE_PER_SIDE,
  SLIPPAGE_RATE_PER_SIDE,
  V4_DEFAULTS,
  analyzeSymbol,
  calculatePositionSize,
} from './strategy.js';
import { computeTradeStats, normalizeWeights, runExperienceLearning } from './learning.js';

function round(v, d = 2) {
  if (v === null || v === undefined || Number.isNaN(v)) return 0;
  return Number(Number(v).toFixed(d));
}

export function createDefaultBotConfig(ownerId) {
  const now = new Date().toISOString();
  return {
    ownerId,
    botName: 'QuantPulse 365G Paper Bot',
    status: 'ACTIVE',
    tradingMode: 'PAPER',
    engineVersion: 'v4',
    primaryTimeframe: V4_DEFAULTS.primaryTimeframe,
    exchange: 'binance',
    symbols: [...DEFAULT_SYMBOLS],
    timeframes: ['15m', '1h', '4h', '1d'],
    initialCapitalUsd: 10000,
    cashUsd: 10000,
    highWaterMarkUsd: 10000,
    riskPerTradePct: 1.5,
    maxOpenPositions: 4,
    maxDrawdownLimitPct: 15,
    minRiskReward: 1.8,
    minConfidenceScore: 60,
    minAdx: V4_DEFAULTS.minAdx,
    slAtrMult: V4_DEFAULTS.slAtrMult,
    tpAtrMult: V4_DEFAULTS.tpAtrMult,
    targetEvaluationDays: 365,
    autoLearnEnabled: true,
    lastLearnedTradeCount: 0,
    strategyVersion: 4,
    weights: { ...DEFAULT_WEIGHTS },
    regimeMultipliers: JSON.parse(JSON.stringify(DEFAULT_REGIME_MULTIPLIERS)),
    startedAt: now,
    lastScanAt: now,
    updatedAt: now,
  };
}

/**
 * Run a complete live multi-timeframe technical + news/sentiment scan and paper-trading cycle for one user.
 */
export async function executePaperScanCycle(db, ownerId) {
  const configRef = db.collection('botConfigs').doc(ownerId);
  const configSnap = await configRef.get();
  let config = configSnap.exists ? configSnap.data() : createDefaultBotConfig(ownerId);
  if (!configSnap.exists) {
    await configRef.set(config);
  }

  // Ensure legacy configs seamlessly inherit any new module weights (e.g. newsSentiment)
  const effectiveWeights = normalizeWeights({ ...DEFAULT_WEIGHTS, ...(config.weights || {}) });
  const effectiveConfig = {
    ...config,
    primaryTimeframe: config.primaryTimeframe || V4_DEFAULTS.primaryTimeframe,
    minAdx: Number(config.minAdx ?? V4_DEFAULTS.minAdx),
    slAtrMult: Number(config.slAtrMult ?? V4_DEFAULTS.slAtrMult),
    tpAtrMult: Number(config.tpAtrMult ?? V4_DEFAULTS.tpAtrMult),
  };

  const symbols = Array.isArray(config.symbols) && config.symbols.length > 0
    ? config.symbols.map(normalizeSymbol).slice(0, 12)
    : DEFAULT_SYMBOLS;
  const timeframes = ['15m', '1h', '4h', '1d'];

  // Fetch existing positions & shared macro news/Fear&Greed concurrently
  const [posSnap, sharedSentiment] = await Promise.all([
    db.collection('paperPositions').where('ownerId', '==', ownerId).get(),
    getSharedMarketSentiment(),
  ]);
  const allPositions = posSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const openPositions = allPositions.filter((p) => p.status === 'OPEN');
  const closedPositions = allPositions.filter((p) => p.status === 'CLOSED');

  // Scan all symbols concurrently with multi-timeframe candles + live funding rate + news sentiment
  const marketResults = await Promise.allSettled(
    symbols.map(async (sym) => {
      const [mtf, funding] = await Promise.all([
        fetchMultiTimeframe(sym, timeframes),
        fetchFundingRate(sym),
      ]);
      const newsContext = buildSymbolNewsContext({
        symbol: sym,
        sharedSentiment,
        funding,
      });
      const analysis = analyzeSymbol({
        symbol: sym,
        ticker: mtf.ticker,
        candlesByTf: mtf.candlesByTf,
        weights: effectiveWeights,
        regimeMultipliers: config.regimeMultipliers || DEFAULT_REGIME_MULTIPLIERS,
        config: effectiveConfig,
        newsContext,
      });
      return { analysis, candles15m: mtf.candlesByTf['15m'] || [] };
    })
  );

  const analyses = [];
  const candles15mBySymbol = new Map();
  const scanErrors = [];
  for (let i = 0; i < marketResults.length; i++) {
    if (marketResults[i].status === 'fulfilled') {
      const { analysis, candles15m } = marketResults[i].value;
      analyses.push(analysis);
      candles15mBySymbol.set(analysis.symbol, candles15m);
    } else {
      scanErrors.push({ symbol: symbols[i], error: marketResults[i].reason?.message || 'Fetch error' });
    }
  }

  const analysisBySymbol = new Map(analyses.map((a) => [a.symbol, a]));
  const nowIso = new Date().toISOString();
  const nowMs = Date.now();
  let cashUsd = Number(config.cashUsd ?? config.initialCapitalUsd ?? 10000);
  const closedThisCycle = [];
  const openedThisCycle = [];
  const updatedOpenPositions = [];

  const trailActivateR = V4_DEFAULTS.trailActivateR;
  const trailChandelierMult = V4_DEFAULTS.trailChandelierAtrMult;

  // 1. Update open positions with strictly ordered intrabar SL -> TP -> next-bar Wide Chandelier trail
  for (const pos of openPositions) {
    const analysis = analysisBySymbol.get(pos.symbol);
    const livePrice = analysis?.price || pos.currentPrice || pos.entryPrice;
    const isLong = pos.side === 'LONG';
    const initialRisk = Math.abs(pos.entryPrice - pos.stopLoss);
    const atrRef = Number(pos.atrAtEntry || initialRisk / V4_DEFAULTS.slAtrMult || initialRisk);

    let trailingStop = Number(pos.trailingStop || pos.stopLoss);
    let peakPrice = Number(pos.peakPrice || pos.entryPrice);
    let exitReason = null;
    let triggerPrice = null;

    // Replay closed 15m candles since last check so resting SL/TP orders fill realistically
    // CRITICAL ORDERING: Check resting stop against PREVIOUS bar's trailingStop FIRST,
    // then check TP, and ONLY AFTER update peakPrice & Chandelier trailingStop for NEXT bar.
    const sinceMs = new Date(pos.lastCheckedAt || pos.openedAt).getTime();
    const barsSince = (candles15mBySymbol.get(pos.symbol) || []).filter(
      (c) => Number(c.closeTime || c.time) > sinceMs && Number(c.closeTime || 0) <= nowMs
    );

    for (const bar of barsSince) {
      if (isLong) {
        if (bar.low <= trailingStop) {
          exitReason = trailingStop > pos.stopLoss ? 'TRAILING_STOP' : 'STOP_LOSS';
          triggerPrice = Math.min(bar.open, trailingStop);
          break;
        }
        if (bar.high >= pos.takeProfit) {
          exitReason = 'TAKE_PROFIT';
          triggerPrice = pos.takeProfit;
          break;
        }
        peakPrice = Math.max(peakPrice, bar.high);
        if (initialRisk > 0 && peakPrice - pos.entryPrice >= initialRisk * trailActivateR) {
          const chandelierStop = Math.max(
            pos.entryPrice * 1.003,
            peakPrice - atrRef * trailChandelierMult
          );
          trailingStop = Math.max(trailingStop, chandelierStop);
        }
      } else {
        if (bar.high >= trailingStop) {
          exitReason = trailingStop < pos.stopLoss ? 'TRAILING_STOP' : 'STOP_LOSS';
          triggerPrice = Math.max(bar.open, trailingStop);
          break;
        }
        if (bar.low <= pos.takeProfit) {
          exitReason = 'TAKE_PROFIT';
          triggerPrice = pos.takeProfit;
          break;
        }
        peakPrice = Math.min(peakPrice, bar.low);
        if (initialRisk > 0 && pos.entryPrice - peakPrice >= initialRisk * trailActivateR) {
          const chandelierStop = Math.min(
            pos.entryPrice * 0.997,
            peakPrice + atrRef * trailChandelierMult
          );
          trailingStop = Math.min(trailingStop, chandelierStop);
        }
      }
    }

    // Check current live spot price against resting stop/TP, then update Chandelier for next cycle
    if (!exitReason) {
      if (isLong) {
        if (livePrice <= trailingStop) {
          exitReason = trailingStop > pos.stopLoss ? 'TRAILING_STOP' : 'STOP_LOSS';
          triggerPrice = Math.min(livePrice, trailingStop);
        } else if (livePrice >= pos.takeProfit) {
          exitReason = 'TAKE_PROFIT';
          triggerPrice = pos.takeProfit;
        } else if (analysis && analysis.action === 'SELL' && analysis.confidenceScore >= 78) {
          exitReason = 'TECHNICAL_REVERSAL';
          triggerPrice = livePrice;
        } else {
          peakPrice = Math.max(peakPrice, livePrice);
          if (initialRisk > 0 && peakPrice - pos.entryPrice >= initialRisk * trailActivateR) {
            const chandelierStop = Math.max(
              pos.entryPrice * 1.003,
              peakPrice - atrRef * trailChandelierMult
            );
            trailingStop = Math.max(trailingStop, chandelierStop);
          }
        }
      } else {
        if (livePrice >= trailingStop) {
          exitReason = trailingStop < pos.stopLoss ? 'TRAILING_STOP' : 'STOP_LOSS';
          triggerPrice = Math.max(livePrice, trailingStop);
        } else if (livePrice <= pos.takeProfit) {
          exitReason = 'TAKE_PROFIT';
          triggerPrice = pos.takeProfit;
        } else if (analysis && analysis.action === 'BUY' && analysis.confidenceScore >= 78) {
          exitReason = 'TECHNICAL_REVERSAL';
          triggerPrice = livePrice;
        } else {
          peakPrice = Math.min(peakPrice, livePrice);
          if (initialRisk > 0 && pos.entryPrice - peakPrice >= initialRisk * trailActivateR) {
            const chandelierStop = Math.min(
              pos.entryPrice * 0.997,
              peakPrice + atrRef * trailChandelierMult
            );
            trailingStop = Math.min(trailingStop, chandelierStop);
          }
        }
      }
    }

    if (exitReason) {
      const refPrice = triggerPrice ?? livePrice;
      const fillPrice =
        exitReason === 'TAKE_PROFIT'
          ? refPrice
          : isLong
            ? refPrice * (1 - SLIPPAGE_RATE_PER_SIDE)
            : refPrice * (1 + SLIPPAGE_RATE_PER_SIDE);
      const grossPnl = isLong
        ? (fillPrice - pos.entryPrice) * pos.quantity
        : (pos.entryPrice - fillPrice) * pos.quantity;
      const exitFee = Math.abs(fillPrice * pos.quantity) * FEE_RATE_PER_SIDE;
      const exitSlip = Math.abs(refPrice - fillPrice) * pos.quantity;
      const totalFee = round(Number(pos.feeUsd || 0) + exitFee, 4);
      const totalSlip = round(Number(pos.slippageUsd || 0) + exitSlip, 4);
      const netPnl = round(grossPnl - totalFee, 2);
      const pnlPct = pos.notionalUsd > 0 ? round((netPnl / pos.notionalUsd) * 100, 2) : 0;
      const riskUsd = Math.max(initialRisk * pos.quantity, 1);
      const rMultiple = round(netPnl / riskUsd, 2);

      cashUsd = round(cashUsd + pos.notionalUsd + netPnl, 2);

      const closedPatch = {
        status: 'CLOSED',
        currentPrice: livePrice,
        exitPrice: round(fillPrice, fillPrice > 100 ? 2 : 5),
        trailingStop: round(trailingStop, trailingStop > 100 ? 2 : 5),
        peakPrice: round(peakPrice, peakPrice > 100 ? 2 : 5),
        feeUsd: totalFee,
        slippageUsd: totalSlip,
        pnlUsd: netPnl,
        pnlPct,
        rMultiple,
        exitReason,
        lastCheckedAt: nowIso,
        closedAt: nowIso,
      };
      await db.collection('paperPositions').doc(pos.id).update(closedPatch);
      const fullClosed = { ...pos, ...closedPatch };
      closedThisCycle.push(fullClosed);
      closedPositions.push(fullClosed);
    } else {
      const unrealizedGross = isLong
        ? (livePrice - pos.entryPrice) * pos.quantity
        : (pos.entryPrice - livePrice) * pos.quantity;
      const unrealizedNet = round(unrealizedGross - Number(pos.feeUsd || 0), 2);
      const pnlPct = pos.notionalUsd > 0 ? round((unrealizedNet / pos.notionalUsd) * 100, 2) : 0;
      const riskUsd = Math.max(initialRisk * pos.quantity, 1);
      const rMultiple = round(unrealizedNet / riskUsd, 2);

      const openPatch = {
        currentPrice: livePrice,
        trailingStop: round(trailingStop, trailingStop > 100 ? 2 : 5),
        peakPrice: round(peakPrice, peakPrice > 100 ? 2 : 5),
        pnlUsd: unrealizedNet,
        pnlPct,
        rMultiple,
        lastCheckedAt: nowIso,
      };
      await db.collection('paperPositions').doc(pos.id).update(openPatch);
      updatedOpenPositions.push({ ...pos, ...openPatch });
    }
  }

  // Compute live equity and check true High-Water-Mark Drawdown Circuit Breaker
  const unrealizedTotal = updatedOpenPositions.reduce((s, p) => s + Number(p.pnlUsd || 0), 0);
  let openNotional = updatedOpenPositions.reduce((s, p) => s + Number(p.notionalUsd || 0), 0);
  const realizedTotal = closedPositions.reduce((s, p) => s + Number(p.pnlUsd || 0), 0);
  let equityUsd = round(cashUsd + openNotional + unrealizedTotal, 2);

  const stats = computeTradeStats(closedPositions, config.initialCapitalUsd || 10000);
  const highWaterMarkUsd = round(
    Math.max(Number(config.highWaterMarkUsd || config.initialCapitalUsd || 10000), equityUsd),
    2
  );
  const currentDrawdownPct =
    highWaterMarkUsd > 0 ? round(((highWaterMarkUsd - equityUsd) / highWaterMarkUsd) * 100, 2) : 0;
  const maxDd = Math.max(currentDrawdownPct, stats.maxDrawdownPct);
  const circuitBreakerActive = maxDd >= Number(config.maxDrawdownLimitPct || 15);

  // 2. Open new paper positions with correlation, capital deployment, staggered entry & 8h post-SL cooldown
  const COOLDOWN_MS = 8 * 60 * 60_000; // 8-hour (2 x 4h bars) cooldown after a stop-loss on the same coin
  const MAX_SAME_DIRECTION = 2; // Cap correlated crypto bets in one direction
  const MAX_DEPLOYED_PCT = 60; // Keep at least 40% virtual cash reserve
  const MAX_NEW_PER_CYCLE = 2; // Stagger entries across scans

  const activeSymbolsSet = new Set(updatedOpenPositions.map((p) => p.symbol));
  const recentStopSymbols = new Set(
    closedPositions
      .filter((p) => {
        if (p.exitReason !== 'STOP_LOSS') return false;
        const closedMs = new Date(p.closedAt || 0).getTime();
        return nowMs - closedMs < COOLDOWN_MS;
      })
      .map((p) => p.symbol)
  );

  if (config.status === 'ACTIVE' && !circuitBreakerActive) {
    const actionable = analyses
      .filter(
        (a) =>
          (a.action === 'BUY' || a.action === 'SELL') &&
          !activeSymbolsSet.has(a.symbol) &&
          !recentStopSymbols.has(a.symbol)
      )
      .sort((a, b) => b.confidenceScore - a.confidenceScore);

    for (const sig of actionable) {
      if (openedThisCycle.length >= MAX_NEW_PER_CYCLE) break;
      if (updatedOpenPositions.length >= Number(config.maxOpenPositions || 4)) break;

      const side = sig.action === 'BUY' ? 'LONG' : 'SHORT';
      const sameSideCount = updatedOpenPositions.filter((p) => p.side === side).length;
      if (sameSideCount >= MAX_SAME_DIRECTION) continue;

      const deployedBudgetRemaining = Math.max(0, equityUsd * (MAX_DEPLOYED_PCT / 100) - openNotional);
      if (deployedBudgetRemaining < 50) break;

      const entryPrice =
        side === 'LONG'
          ? sig.price * (1 + SLIPPAGE_RATE_PER_SIDE)
          : sig.price * (1 - SLIPPAGE_RATE_PER_SIDE);

      const sizing = calculatePositionSize({
        equityUsd,
        cashUsd: Math.min(cashUsd, deployedBudgetRemaining),
        entryPrice,
        stopLoss: sig.tradePlan.stopLoss,
        riskPerTradePct: Number(config.riskPerTradePct || 1.5),
      });

      if (sizing.quantity <= 0 || sizing.notionalUsd <= 0) continue;

      const entryFee = round(sizing.notionalUsd * FEE_RATE_PER_SIDE, 4);
      const entrySlip = round(Math.abs(entryPrice - sig.price) * sizing.quantity, 4);
      cashUsd = round(cashUsd - sizing.notionalUsd, 2);
      openNotional = round(openNotional + sizing.notionalUsd, 2);

      const roundedEntry = round(entryPrice, entryPrice > 100 ? 2 : 5);
      const posDoc = {
        ownerId,
        symbol: sig.symbol,
        side,
        status: 'OPEN',
        entryPrice: roundedEntry,
        currentPrice: sig.price,
        peakPrice: roundedEntry,
        quantity: sizing.quantity,
        notionalUsd: sizing.notionalUsd,
        stopLoss: sig.tradePlan.stopLoss,
        takeProfit: sig.tradePlan.takeProfit,
        trailingStop: sig.tradePlan.stopLoss,
        atrAtEntry: sig.tradePlan.atrDistance,
        feeUsd: entryFee,
        slippageUsd: entrySlip,
        pnlUsd: round(-entryFee, 2),
        pnlPct: round((-entryFee / sizing.notionalUsd) * 100, 2),
        rMultiple: 0,
        regime: sig.regime,
        confidenceScore: sig.confidenceScore,
        signalBreakdown: sig.moduleScores,
        entryReasons: sig.reasons,
        exitReason: '',
        strategyVersion: Number(config.strategyVersion || 4),
        openedAt: nowIso,
        lastCheckedAt: nowIso,
      };

      const addedRef = await db.collection('paperPositions').add(posDoc);
      const created = { id: addedRef.id, ...posDoc };
      openedThisCycle.push(created);
      updatedOpenPositions.push(created);
      activeSymbolsSet.add(sig.symbol);
    }
  }

  // 3. Persist latest technical signals (one deterministic doc per owner+symbol so collection stays clean)
  const batch = db.batch();
  for (const sig of analyses) {
    const docId = `${ownerId}_${sig.symbol}`;
    const ref = db.collection('marketSignals').doc(docId);
    batch.set(ref, {
      ownerId,
      symbol: sig.symbol,
      price: sig.price,
      change24hPct: sig.change24hPct,
      regime: sig.regime,
      action: sig.action,
      compositeScore: sig.compositeScore,
      confidenceScore: sig.confidenceScore,
      indicators: sig.indicators,
      moduleScores: sig.moduleScores,
      timeframeAlignment: sig.timeframeAlignment,
      supportResistance: sig.supportResistance,
      newsContext: sig.newsContext || null,
      tradePlan: sig.tradePlan,
      reasons: sig.reasons,
      strategyVersion: Number(config.strategyVersion || 4),
      createdAt: nowIso,
    });
  }
  await batch.commit();

  // 4. Auto-trigger Bayesian experience learning every 8 newly closed trades (never skips when 2 close together)
  const LEARN_STEP = 8;
  let lastLearnedTradeCount = Number(config.lastLearnedTradeCount ?? 0);
  let learningTriggered = null;
  if (
    config.autoLearnEnabled &&
    closedThisCycle.length > 0 &&
    closedPositions.length >= LEARN_STEP &&
    closedPositions.length - lastLearnedTradeCount >= LEARN_STEP
  ) {
    const learnRes = runExperienceLearning({
      closedTrades: closedPositions,
      currentWeights: effectiveWeights,
      currentRegimeMultipliers: config.regimeMultipliers || DEFAULT_REGIME_MULTIPLIERS,
    });
    if (learnRes.updated) {
      const prevVersion = Number(config.strategyVersion || 4);
      const nextVersion = prevVersion + 1;
      config.weights = learnRes.newWeights;
      config.regimeMultipliers = learnRes.newRegimeMultipliers;
      config.strategyVersion = nextVersion;
      lastLearnedTradeCount = closedPositions.length;

      const cyclesSnap = await db.collection('learningCycles').where('ownerId', '==', ownerId).get();
      await db.collection('learningCycles').add({
        ownerId,
        cycleNumber: cyclesSnap.size + 1,
        type: 'EXPERIENCE_UPDATE',
        symbol: 'PORTFOLIO',
        sampleSize: learnRes.sampleSize,
        inSampleMetrics: computeTradeStats(closedPositions, config.initialCapitalUsd || 10000),
        outOfSampleMetrics: {},
        overfitPassed: learnRes.overfitPassed,
        applied: true,
        previousVersion: prevVersion,
        newVersion: nextVersion,
        previousWeights: learnRes.previousWeights,
        newWeights: learnRes.newWeights,
        summary: learnRes.summary,
        createdAt: nowIso,
      });
      learningTriggered = learnRes.summary;
    }
  }

  // 5. Persist equity snapshot & updated botConfig
  const finalOpenNotional = updatedOpenPositions.reduce((s, p) => s + Number(p.notionalUsd || 0), 0);
  const finalUnrealized = updatedOpenPositions.reduce((s, p) => s + Number(p.pnlUsd || 0), 0);
  equityUsd = round(cashUsd + finalOpenNotional + finalUnrealized, 2);
  const updatedHwm = round(Math.max(highWaterMarkUsd, equityUsd), 2);
  const finalDrawdownPct = updatedHwm > 0 ? round(((updatedHwm - equityUsd) / updatedHwm) * 100, 2) : 0;

  const finalStats = computeTradeStats(closedPositions, config.initialCapitalUsd || 10000);
  const snapshotDoc = {
    ownerId,
    equityUsd,
    cashUsd: round(cashUsd, 2),
    unrealizedPnlUsd: round(finalUnrealized, 2),
    realizedPnlUsd: round(realizedTotal, 2),
    drawdownPct: round(Math.max(0, finalDrawdownPct), 2),
    openPositionsCount: updatedOpenPositions.length,
    totalClosedTrades: closedPositions.length,
    winRatePct: finalStats.winRatePct,
    recordedAt: nowIso,
  };
  await db.collection('equitySnapshots').add(snapshotDoc);

  await configRef.update({
    cashUsd: round(cashUsd, 2),
    highWaterMarkUsd: updatedHwm,
    lastLearnedTradeCount,
    engineVersion: 'v4',
    primaryTimeframe: effectiveConfig.primaryTimeframe,
    minAdx: effectiveConfig.minAdx,
    slAtrMult: effectiveConfig.slAtrMult,
    tpAtrMult: effectiveConfig.tpAtrMult,
    weights: config.weights ? normalizeWeights({ ...DEFAULT_WEIGHTS, ...config.weights }) : effectiveWeights,
    regimeMultipliers: config.regimeMultipliers || DEFAULT_REGIME_MULTIPLIERS,
    strategyVersion: Number(config.strategyVersion || 4),
    lastScanAt: nowIso,
    updatedAt: nowIso,
  });

  return {
    scannedCount: analyses.length,
    openedCount: openedThisCycle.length,
    closedCount: closedThisCycle.length,
    circuitBreakerActive,
    learningTriggered,
    equityUsd,
    cashUsd,
    scanErrors,
    timestamp: nowIso,
  };
}
