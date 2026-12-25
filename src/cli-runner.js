/**
 * Standalone local/VPS 24/7 runner for QuantPulse Crypto Paper Trading Bot.
 * Runs the exact same multi-timeframe technical analysis + overfitting-guarded
 * learning engine with local JSON storage so you can also run it independently
 * on a VPS, Raspberry Pi, or local machine.
 *
 * Usage: node src/cli-runner.js [--once] [--interval-min=15]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fetchMultiTimeframe } from './exchange.js';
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
import { computeTradeStats, runExperienceLearning } from './learning.js';

const STATE_FILE = path.resolve(process.cwd(), 'quantpulse-local-state.json');
const runOnce = process.argv.includes('--once');
const intervalArg = process.argv.find((a) => a.startsWith('--interval-min='));
const intervalMin = Math.max(1, Number(intervalArg?.split('=')[1] || 15));

async function loadState() {
  try {
    const raw = await fs.readFile(STATE_FILE, 'utf8');
    return JSON.parse(raw);
  } catch {
    return {
      startedAt: new Date().toISOString(),
      initialCapitalUsd: 10000,
      cashUsd: 10000,
      strategyVersion: 4,
      lastLearnedTradeCount: 0,
      weights: { ...DEFAULT_WEIGHTS },
      regimeMultipliers: JSON.parse(JSON.stringify(DEFAULT_REGIME_MULTIPLIERS)),
      openPositions: [],
      closedPositions: [],
      learningLog: [],
    };
  }
}

async function runTick() {
  const state = await loadState();
  const sharedSentiment = await getSharedMarketSentiment();
  console.log(`\n[QuantPulse CLI v4] Scanning ${DEFAULT_SYMBOLS.length} pairs at ${new Date().toISOString()}...`);

  for (const symbol of DEFAULT_SYMBOLS) {
    try {
      const [mtf, funding] = await Promise.all([
        fetchMultiTimeframe(symbol, ['15m', '1h', '4h', '1d']),
        fetchFundingRate(symbol),
      ]);
      const newsContext = buildSymbolNewsContext({ symbol, sharedSentiment, funding });
      const sig = analyzeSymbol({
        symbol,
        ticker: mtf.ticker,
        candlesByTf: mtf.candlesByTf,
        weights: state.weights,
        regimeMultipliers: state.regimeMultipliers,
        newsContext,
      });
      console.log(
        `  ${symbol.padEnd(9)} $${String(sig.price).padEnd(10)} | ${sig.regime.padEnd(15)} | ADX ${String(sig.indicators.adx14).padStart(4)} | ${sig.action.padEnd(4)} | Score ${sig.compositeScore} | Conf ${sig.confidenceScore}%`
      );

      // Manage existing position (check stop/TP FIRST, then update Chandelier for next tick)
      const idx = state.openPositions.findIndex((p) => p.symbol === symbol);
      if (idx >= 0) {
        const pos = state.openPositions[idx];
        const isLong = pos.side === 'LONG';
        const activeStop = Number(pos.trailingStop || pos.stopLoss);
        const initRisk = Math.abs(pos.entryPrice - pos.stopLoss);
        const atrRef = Number(pos.atrAtEntry || initRisk / V4_DEFAULTS.slAtrMult || initRisk);

        const hitSl = isLong ? sig.price <= activeStop : sig.price >= activeStop;
        const hitTp = isLong ? sig.price >= pos.takeProfit : sig.price <= pos.takeProfit;
        if (hitSl || hitTp) {
          const ref = hitTp ? pos.takeProfit : activeStop;
          const fill = hitTp
            ? ref
            : isLong
              ? ref * (1 - SLIPPAGE_RATE_PER_SIDE)
              : ref * (1 + SLIPPAGE_RATE_PER_SIDE);
          const gross = isLong ? (fill - pos.entryPrice) * pos.quantity : (pos.entryPrice - fill) * pos.quantity;
          const fees = pos.feeUsd + Math.abs(fill * pos.quantity) * FEE_RATE_PER_SIDE;
          const netPnl = Number((gross - fees).toFixed(2));
          const risk = Math.max(initRisk * pos.quantity, 1);
          const reason = hitTp
            ? 'TAKE_PROFIT'
            : (isLong ? activeStop > pos.stopLoss : activeStop < pos.stopLoss)
              ? 'TRAILING_STOP'
              : 'STOP_LOSS';
          state.cashUsd = Number((state.cashUsd + pos.notionalUsd + netPnl).toFixed(2));
          state.closedPositions.push({
            ...pos,
            exitPrice: fill,
            pnlUsd: netPnl,
            rMultiple: Number((netPnl / risk).toFixed(2)),
            exitReason: reason,
            closedAt: new Date().toISOString(),
          });
          state.openPositions.splice(idx, 1);
          console.log(`    -> CLOSED ${pos.side} ${symbol} (${reason}) PnL: $${netPnl}`);
        } else {
          pos.peakPrice = isLong
            ? Math.max(Number(pos.peakPrice || pos.entryPrice), sig.price)
            : Math.min(Number(pos.peakPrice || pos.entryPrice), sig.price);
          const profitDist = isLong ? pos.peakPrice - pos.entryPrice : pos.entryPrice - pos.peakPrice;
          if (initRisk > 0 && profitDist >= initRisk * V4_DEFAULTS.trailActivateR) {
            const chand = isLong
              ? Math.max(pos.entryPrice * 1.003, pos.peakPrice - atrRef * V4_DEFAULTS.trailChandelierAtrMult)
              : Math.min(pos.entryPrice * 0.997, pos.peakPrice + atrRef * V4_DEFAULTS.trailChandelierAtrMult);
            pos.trailingStop = isLong ? Math.max(activeStop, chand) : Math.min(activeStop, chand);
          }
        }
      } else if ((sig.action === 'BUY' || sig.action === 'SELL') && state.openPositions.length < 4) {
        const side = sig.action === 'BUY' ? 'LONG' : 'SHORT';
        const sameDir = state.openPositions.filter((p) => p.side === side).length;
        if (sameDir >= 2) continue;
        const entryPrice = side === 'LONG' ? sig.price * (1 + SLIPPAGE_RATE_PER_SIDE) : sig.price * (1 - SLIPPAGE_RATE_PER_SIDE);
        const equity = state.cashUsd + state.openPositions.reduce((s, p) => s + p.notionalUsd, 0);
        const sizing = calculatePositionSize({ equityUsd: equity, cashUsd: state.cashUsd, entryPrice, stopLoss: sig.tradePlan.stopLoss });
        if (sizing.quantity > 0) {
          state.cashUsd = Number((state.cashUsd - sizing.notionalUsd).toFixed(2));
          state.openPositions.push({
            symbol,
            side,
            entryPrice,
            peakPrice: entryPrice,
            quantity: sizing.quantity,
            notionalUsd: sizing.notionalUsd,
            stopLoss: sig.tradePlan.stopLoss,
            trailingStop: sig.tradePlan.stopLoss,
            takeProfit: sig.tradePlan.takeProfit,
            atrAtEntry: sig.tradePlan.atrDistance,
            feeUsd: sizing.notionalUsd * FEE_RATE_PER_SIDE,
            regime: sig.regime,
            signalBreakdown: sig.moduleScores,
            openedAt: new Date().toISOString(),
          });
          console.log(`    -> OPENED PAPER ${side} ${symbol} @ $${entryPrice.toFixed(4)} ($${sizing.notionalUsd})`);
        }
      }
    } catch (err) {
      console.error(`  [ERROR] ${symbol}: ${err.message}`);
    }
  }

  const lastLearned = Number(state.lastLearnedTradeCount || 0);
  if (state.closedPositions.length >= 8 && state.closedPositions.length - lastLearned >= 8) {
    const learn = runExperienceLearning({
      closedTrades: state.closedPositions,
      currentWeights: state.weights,
      currentRegimeMultipliers: state.regimeMultipliers,
    });
    if (learn.updated) {
      state.weights = learn.newWeights;
      state.regimeMultipliers = learn.newRegimeMultipliers;
      state.strategyVersion += 1;
      state.lastLearnedTradeCount = state.closedPositions.length;
      state.learningLog.push({ at: new Date().toISOString(), summary: learn.summary });
      console.log(`  [SELF-LEARN v${state.strategyVersion}] ${learn.summary}`);
    }
  }

  const stats = computeTradeStats(state.closedPositions, state.initialCapitalUsd);
  console.log(`  Summary -> Cash: $${state.cashUsd} | Open: ${state.openPositions.length} | Closed: ${stats.totalTrades} | WinRate: ${stats.winRatePct}% | PF: ${stats.profitFactor}`);
  await fs.writeFile(STATE_FILE, JSON.stringify(state, null, 2));
}

await runTick();
if (!runOnce) {
  setInterval(runTick, intervalMin * 60_000);
}
