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
 * Run a complete live multi-timeframe technical + news/sentiment scan and paper-trading cycle for one user.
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
        weights: config.weights || DEFAULT_WEIGHTS,
        regimeMultipliers: config.regimeMultipliers || DEFAULT_REGIME_MULTIPLIERS,
        config,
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

  // 1. Update open positions with realistic intrabar resting-order SL/TP/Trailing fill simulation
  for (const pos of openPositions) {
    const analysis = analysisBySymbol.get(pos.symbol);
    const livePrice = analysis?.price || pos.currentPrice || pos.entryPrice;
    const isLong = pos.side === 'LONG';
    const initialRisk = Math.abs(pos.entryPrice - pos.stopLoss);

    let trailingStop = Number(pos.trailingStop || pos.stopLoss);
    let exitReason = null;
    let triggerPrice = null;

    // Replay 15m candles since last check (or open) so resting SL/TP orders fill at their real trigger price
    const sinceMs = new Date(pos.lastCheckedAt || pos.openedAt).getTime();
    const barsSince = (candles15mBySymbol.get(pos.symbol) || []).filter(
      (c) => Number(c.closeTime || c.time) > sinceMs
    );

    for (const bar of barsSince) {
      if (isLong) {
        if (initialRisk > 0 && bar.high - pos.entryPrice >= initialRisk * 1.2) {
          const lockStop = Math.max(
            pos.entryPrice + initialRisk * 0.25,
            bar.high - (pos.atrAtEntry || initialRisk) * 1.6
          );
          trailingStop = Math.max(trailingStop, lockStop);
        }
        if (bar.low <= trailingStop) {
          exitReason = trailingStop > pos.stopLoss ? 'TRAILING_STOP' : 'STOP_LOSS';
          // Realistic resting stop fill (never worse than intrabar low, never delayed 4h below stop)
          triggerPrice = Math.min(bar.open, trailingStop);
          break;
        }
        if (bar.high >= pos.takeProfit) {
          exitReason = 'TAKE_PROFIT';
          triggerPrice = pos.takeProfit;
          break;
        }
      } else {
        if (initialRisk > 0 && pos.entryPrice - bar.low >= initialRisk * 1.2) {
          const lockStop = Math.min(
            pos.entryPrice - initialRisk * 0.25,
            bar.low + (pos.atrAtEntry || initialRisk) * 1.6
          );
          trailingStop = Math.min(trailingStop, lockStop);
        }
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
      }
    }

    // Fallback check against current spot price & strong technical reversal
    if (!exitReason) {
      if (isLong) {
        if (initialRisk > 0 && livePrice - pos.entryPrice >= initialRisk * 1.2) {
          const lockStop = Math.max(
            pos.entryPrice + initialRisk * 0.25,
            livePrice - (pos.atrAtEntry || initialRisk) * 1.6
          );
          trailingStop = Math.max(trailingStop, lockStop);
        }
        if (livePrice <= trailingStop) {
          exitReason = trailingStop > pos.stopLoss ? 'TRAILING_STOP' : 'STOP_LOSS';
          triggerPrice = trailingStop;
        } else if (livePrice >= pos.takeProfit) {
          exitReason = 'TAKE_PROFIT';
          triggerPrice = pos.takeProfit;
        } else if (analysis && analysis.action === 'SELL' && analysis.confidenceScore >= 75) {
          exitReason = 'TECHNICAL_REVERSAL';
          triggerPrice = livePrice;
        }
      } else {
        if (initialRisk > 0 && pos.entryPrice - livePrice >= initialRisk * 1.2) {
          const lockStop = Math.min(
            pos.entryPrice - initialRisk * 0.25,
            livePrice + (pos.atrAtEntry || initialRisk) * 1.6
          );
          trailingStop = Math.min(trailingStop, lockStop);
        }
        if (livePrice >= trailingStop) {
          exitReason = trailingStop < pos.stopLoss ? 'TRAILING_STOP' : 'STOP_LOSS';
          triggerPrice = trailingStop;
        } else if (livePrice <= pos.takeProfit) {
          exitReason = 'TAKE_PROFIT';
          triggerPrice = pos.takeProfit;
        } else if (analysis && analysis.action === 'BUY' && analysis.confidenceScore >= 75) {
          exitReason = 'TECHNICAL_REVERSAL';
          triggerPrice = livePrice;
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
        pnlUsd: unrealizedNet,
        pnlPct,
        rMultiple,
        lastCheckedAt: nowIso,
      };
      await db.collection('paperPositions').doc(pos.id).update(openPatch);
      updatedOpenPositions.push({ ...pos, ...openPatch });
    }
  }

  // Compute live equity and check Drawdown Circuit Breaker
  const unrealizedTotal = updatedOpenPositions.reduce((s, p) => s + Number(p.pnlUsd || 0), 0);
  let openNotional = updatedOpenPositions.reduce((s, p) => s + Number(p.notionalUsd || 0), 0);
  const realizedTotal = closedPositions.reduce((s, p) => s + Number(p.pnlUsd || 0), 0);
  let equityUsd = round(cashUsd + openNotional + unrealizedTotal, 2);

  const stats = computeTradeStats(closedPositions, config.initialCapitalUsd || 10000);
  const peakEquity = Math.max(config.initialCapitalUsd || 10000, equityUsd);
  const currentDrawdownPct = peakEquity > 0 ? round(((peakEquity - equityUsd) / peakEquity) * 100, 2) : 0;
  const maxDd = Math.max(currentDrawdownPct, stats.maxDrawdownPct);
  const circuitBreakerActive = maxDd >= Number(config.maxDrawdownLimitPct || 15);

  // 2. Open new paper positions with correlation, capital deployment, staggered entry & cooldown guards
  const COOLDOWN_MS = 2 * 60 * 60_000; // 2-hour cooldown after a stop-loss on the same coin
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
