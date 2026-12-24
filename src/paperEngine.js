/**
 * Paper Trading Portfolio Execution Engine.
 * Executes realistic simulated spot/swing paper positions with fees, slippage,
 * ATR stop-loss/take-profit, trailing stops, drawdown circuit breaker,
 * and automatic persistence into Firestore via Firebase Admin SDK.
 */

import { fetchMultiTimeframe, normalizeSymbol } from './exchange.js';
import {
  DEFAULT_REGIME_MULTIPLIERS,
  DEFAULT_SYMBOLS,
  DEFAULT_WEIGHTS,
  FEE_RATE_PER_SIDE,
  SLIPPAGE_RATE_PER_SIDE,
  analyzeSymbol,
  calculatePositionSize,
} from './strategy.js';
import { computeTradeStats, runExperienceLearning } from './learning.js';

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
    exchange: 'binance',
    symbols: [...DEFAULT_SYMBOLS],
    timeframes: ['15m', '1h', '4h', '1d'],
    initialCapitalUsd: 10000,
    cashUsd: 10000,
    riskPerTradePct: 1.5,
    maxOpenPositions: 4,
    maxDrawdownLimitPct: 15,
    minRiskReward: 1.8,
    minConfidenceScore: 60,
    targetEvaluationDays: 365,
    autoLearnEnabled: true,
    strategyVersion: 1,
    weights: { ...DEFAULT_WEIGHTS },
    regimeMultipliers: JSON.parse(JSON.stringify(DEFAULT_REGIME_MULTIPLIERS)),
    startedAt: now,
    lastScanAt: now,
    updatedAt: now,
  };
}

/**
 * Run a complete live multi-timeframe technical scan and paper-trading cycle for one user.
 */
export async function executePaperScanCycle(db, ownerId) {
  const configRef = db.collection('botConfigs').doc(ownerId);
  const configSnap = await configRef.get();
  let config = configSnap.exists ? configSnap.data() : createDefaultBotConfig(ownerId);
  if (!configSnap.exists) {
    await configRef.set(config);
  }

  const symbols = Array.isArray(config.symbols) && config.symbols.length > 0
    ? config.symbols.map(normalizeSymbol).slice(0, 12)
    : DEFAULT_SYMBOLS;
  const timeframes = ['15m', '1h', '4h', '1d'];

  // Fetch existing open and closed positions for this owner
  const posSnap = await db.collection('paperPositions').where('ownerId', '==', ownerId).get();
  const allPositions = posSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const openPositions = allPositions.filter((p) => p.status === 'OPEN');
  const closedPositions = allPositions.filter((p) => p.status === 'CLOSED');

  // Scan all symbols concurrently
  const marketResults = await Promise.allSettled(
    symbols.map(async (sym) => {
      const mtf = await fetchMultiTimeframe(sym, timeframes);
      return analyzeSymbol({
        symbol: sym,
        ticker: mtf.ticker,
        candlesByTf: mtf.candlesByTf,
        weights: config.weights || DEFAULT_WEIGHTS,
        regimeMultipliers: config.regimeMultipliers || DEFAULT_REGIME_MULTIPLIERS,
        config,
      });
    })
  );

  const analyses = [];
  const scanErrors = [];
  for (let i = 0; i < marketResults.length; i++) {
    if (marketResults[i].status === 'fulfilled') {
      analyses.push(marketResults[i].value);
    } else {
      scanErrors.push({ symbol: symbols[i], error: marketResults[i].reason?.message || 'Fetch error' });
    }
  }

  const analysisBySymbol = new Map(analyses.map((a) => [a.symbol, a]));
  const nowIso = new Date().toISOString();
  let cashUsd = Number(config.cashUsd ?? config.initialCapitalUsd ?? 10000);
  const closedThisCycle = [];
  const openedThisCycle = [];
  const updatedOpenPositions = [];

  // 1. Update open positions (mark-to-market, trailing stop, SL/TP/Reversal exits)
  for (const pos of openPositions) {
    const analysis = analysisBySymbol.get(pos.symbol);
    const livePrice = analysis?.price || pos.currentPrice || pos.entryPrice;
    const isLong = pos.side === 'LONG';
    const initialRisk = Math.abs(pos.entryPrice - pos.stopLoss);

    let trailingStop = Number(pos.trailingStop || pos.stopLoss);
    if (isLong && initialRisk > 0) {
      const gain = livePrice - pos.entryPrice;
      if (gain >= initialRisk) {
        const lockStop = Math.max(pos.entryPrice + initialRisk * 0.2, livePrice - (pos.atrAtEntry || initialRisk) * 1.4);
        trailingStop = Math.max(trailingStop, lockStop);
      }
    } else if (!isLong && initialRisk > 0) {
      const gain = pos.entryPrice - livePrice;
      if (gain >= initialRisk) {
        const lockStop = Math.min(pos.entryPrice - initialRisk * 0.2, livePrice + (pos.atrAtEntry || initialRisk) * 1.4);
        trailingStop = Math.min(trailingStop, lockStop);
      }
    }

    let exitReason = null;
    if (isLong) {
      if (livePrice <= trailingStop) exitReason = trailingStop > pos.stopLoss ? 'TRAILING_STOP' : 'STOP_LOSS';
      else if (livePrice >= pos.takeProfit) exitReason = 'TAKE_PROFIT';
      else if (analysis && analysis.action === 'SELL' && analysis.confidenceScore >= 72) {
        exitReason = 'TECHNICAL_REVERSAL';
      }
    } else {
      if (livePrice >= trailingStop) exitReason = trailingStop < pos.stopLoss ? 'TRAILING_STOP' : 'STOP_LOSS';
      else if (livePrice <= pos.takeProfit) exitReason = 'TAKE_PROFIT';
      else if (analysis && analysis.action === 'BUY' && analysis.confidenceScore >= 72) {
        exitReason = 'TECHNICAL_REVERSAL';
      }
    }

    if (exitReason) {
      const fillPrice = isLong
        ? livePrice * (1 - SLIPPAGE_RATE_PER_SIDE)
        : livePrice * (1 + SLIPPAGE_RATE_PER_SIDE);
      const grossPnl = isLong
        ? (fillPrice - pos.entryPrice) * pos.quantity
        : (pos.entryPrice - fillPrice) * pos.quantity;
      const exitFee = Math.abs(fillPrice * pos.quantity) * FEE_RATE_PER_SIDE;
      const exitSlip = Math.abs(livePrice - fillPrice) * pos.quantity;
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
        feeUsd: totalFee,
        slippageUsd: totalSlip,
        pnlUsd: netPnl,
        pnlPct,
        rMultiple,
        exitReason,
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
        pnlUsd: unrealizedNet,
        pnlPct,
        rMultiple,
      };
      await db.collection('paperPositions').doc(pos.id).update(openPatch);
      updatedOpenPositions.push({ ...pos, ...openPatch });
    }
  }

  // Compute live equity and check Drawdown Circuit Breaker
  const unrealizedTotal = updatedOpenPositions.reduce((s, p) => s + Number(p.pnlUsd || 0), 0);
  const openNotional = updatedOpenPositions.reduce((s, p) => s + Number(p.notionalUsd || 0), 0);
  const realizedTotal = closedPositions.reduce((s, p) => s + Number(p.pnlUsd || 0), 0);
  let equityUsd = round(cashUsd + openNotional + unrealizedTotal, 2);

  const stats = computeTradeStats(closedPositions, config.initialCapitalUsd || 10000);
  const peakEquity = Math.max(config.initialCapitalUsd || 10000, equityUsd);
  const currentDrawdownPct = peakEquity > 0 ? round(((peakEquity - equityUsd) / peakEquity) * 100, 2) : 0;
  const maxDd = Math.max(currentDrawdownPct, stats.maxDrawdownPct);
  const circuitBreakerActive = maxDd >= Number(config.maxDrawdownLimitPct || 15);

  // 2. Open new paper positions if bot is ACTIVE, slots available, and circuit breaker not tripped
  const activeSymbolsSet = new Set(updatedOpenPositions.map((p) => p.symbol));
  if (config.status === 'ACTIVE' && !circuitBreakerActive) {
    const actionable = analyses
      .filter((a) => (a.action === 'BUY' || a.action === 'SELL') && !activeSymbolsSet.has(a.symbol))
      .sort((a, b) => b.confidenceScore - a.confidenceScore);

    for (const sig of actionable) {
      if (updatedOpenPositions.length >= Number(config.maxOpenPositions || 4)) break;
      const side = sig.action === 'BUY' ? 'LONG' : 'SHORT';
      const entryPrice =
        side === 'LONG'
          ? sig.price * (1 + SLIPPAGE_RATE_PER_SIDE)
          : sig.price * (1 - SLIPPAGE_RATE_PER_SIDE);

      const sizing = calculatePositionSize({
        equityUsd,
        cashUsd,
        entryPrice,
        stopLoss: sig.tradePlan.stopLoss,
        riskPerTradePct: Number(config.riskPerTradePct || 1.5),
      });

      if (sizing.quantity <= 0 || sizing.notionalUsd <= 0) continue;

      const entryFee = round(sizing.notionalUsd * FEE_RATE_PER_SIDE, 4);
      const entrySlip = round(Math.abs(entryPrice - sig.price) * sizing.quantity, 4);
      cashUsd = round(cashUsd - sizing.notionalUsd, 2);

      const posDoc = {
        ownerId,
        symbol: sig.symbol,
        side,
        status: 'OPEN',
        entryPrice: round(entryPrice, entryPrice > 100 ? 2 : 5),
        currentPrice: sig.price,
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
        strategyVersion: Number(config.strategyVersion || 1),
        openedAt: nowIso,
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
      tradePlan: sig.tradePlan,
      reasons: sig.reasons,
      strategyVersion: Number(config.strategyVersion || 1),
      createdAt: nowIso,
    });
  }
  await batch.commit();

  // 4. Auto-trigger Bayesian experience learning if closed positions crossed a new milestone
  let learningTriggered = null;
  if (
    config.autoLearnEnabled &&
    closedThisCycle.length > 0 &&
    closedPositions.length >= 4 &&
    closedPositions.length % 4 === 0
  ) {
    const learnRes = runExperienceLearning({
      closedTrades: closedPositions,
      currentWeights: config.weights || DEFAULT_WEIGHTS,
      currentRegimeMultipliers: config.regimeMultipliers || DEFAULT_REGIME_MULTIPLIERS,
    });
    if (learnRes.updated) {
      const prevVersion = Number(config.strategyVersion || 1);
      const nextVersion = prevVersion + 1;
      config.weights = learnRes.newWeights;
      config.regimeMultipliers = learnRes.newRegimeMultipliers;
      config.strategyVersion = nextVersion;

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

  const finalStats = computeTradeStats(closedPositions, config.initialCapitalUsd || 10000);
  const snapshotDoc = {
    ownerId,
    equityUsd,
    cashUsd: round(cashUsd, 2),
    unrealizedPnlUsd: round(finalUnrealized, 2),
    realizedPnlUsd: round(realizedTotal, 2),
    drawdownPct: round(Math.max(0, currentDrawdownPct), 2),
    openPositionsCount: updatedOpenPositions.length,
    totalClosedTrades: closedPositions.length,
    winRatePct: finalStats.winRatePct,
    recordedAt: nowIso,
  };
  await db.collection('equitySnapshots').add(snapshotDoc);

  await configRef.update({
    cashUsd: round(cashUsd, 2),
    weights: config.weights || DEFAULT_WEIGHTS,
    regimeMultipliers: config.regimeMultipliers || DEFAULT_REGIME_MULTIPLIERS,
    strategyVersion: Number(config.strategyVersion || 1),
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
