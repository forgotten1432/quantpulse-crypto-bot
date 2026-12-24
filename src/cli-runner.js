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
  DEFAULT_REGIME_MULTIPLIERS,
  DEFAULT_SYMBOLS,
  DEFAULT_WEIGHTS,
  FEE_RATE_PER_SIDE,
  SLIPPAGE_RATE_PER_SIDE,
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
      strategyVersion: 1,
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
  console.log(`\n[QuantPulse CLI] Scanning ${DEFAULT_SYMBOLS.length} pairs at ${new Date().toISOString()}...`);
  for (const symbol of DEFAULT_SYMBOLS) {
    try {
      const mtf = await fetchMultiTimeframe(symbol, ['15m', '1h', '4h', '1d']);
      const sig = analyzeSymbol({
        symbol,
        ticker: mtf.ticker,
        candlesByTf: mtf.candlesByTf,
        weights: state.weights,
        regimeMultipliers: state.regimeMultipliers,
      });
      console.log(
        `  ${symbol.padEnd(9)} $${String(sig.price).padEnd(10)} | ${sig.regime.padEnd(15)} | ${sig.action.padEnd(4)} | Score ${sig.compositeScore} | Conf ${sig.confidenceScore}%`
      );

      // Manage existing position or open paper position
      const idx = state.openPositions.findIndex((p) => p.symbol === symbol);
      if (idx >= 0) {
        const pos = state.openPositions[idx];
        const hitSl = pos.side === 'LONG' ? sig.price <= pos.stopLoss : sig.price >= pos.stopLoss;
        const hitTp = pos.side === 'LONG' ? sig.price >= pos.takeProfit : sig.price <= pos.takeProfit;
        if (hitSl || hitTp) {
          const fill = pos.side === 'LONG' ? sig.price * (1 - SLIPPAGE_RATE_PER_SIDE) : sig.price * (1 + SLIPPAGE_RATE_PER_SIDE);
          const gross = pos.side === 'LONG' ? (fill - pos.entryPrice) * pos.quantity : (pos.entryPrice - fill) * pos.quantity;
          const fees = pos.feeUsd + Math.abs(fill * pos.quantity) * FEE_RATE_PER_SIDE;
          const netPnl = Number((gross - fees).toFixed(2));
          const risk = Math.max(Math.abs(pos.entryPrice - pos.stopLoss) * pos.quantity, 1);
          state.cashUsd = Number((state.cashUsd + pos.notionalUsd + netPnl).toFixed(2));
          state.closedPositions.push({
            ...pos,
            exitPrice: fill,
            pnlUsd: netPnl,
            rMultiple: Number((netPnl / risk).toFixed(2)),
            exitReason: hitTp ? 'TAKE_PROFIT' : 'STOP_LOSS',
            closedAt: new Date().toISOString(),
          });
          state.openPositions.splice(idx, 1);
          console.log(`    -> CLOSED ${pos.side} ${symbol} (${hitTp ? 'TP' : 'SL'}) PnL: $${netPnl}`);
        }
      } else if ((sig.action === 'BUY' || sig.action === 'SELL') && state.openPositions.length < 4) {
        const side = sig.action === 'BUY' ? 'LONG' : 'SHORT';
        const entryPrice = side === 'LONG' ? sig.price * (1 + SLIPPAGE_RATE_PER_SIDE) : sig.price * (1 - SLIPPAGE_RATE_PER_SIDE);
        const equity = state.cashUsd + state.openPositions.reduce((s, p) => s + p.notionalUsd, 0);
        const sizing = calculatePositionSize({ equityUsd: equity, cashUsd: state.cashUsd, entryPrice, stopLoss: sig.tradePlan.stopLoss });
        if (sizing.quantity > 0) {
          state.cashUsd = Number((state.cashUsd - sizing.notionalUsd).toFixed(2));
          state.openPositions.push({
            symbol,
            side,
            entryPrice,
            quantity: sizing.quantity,
            notionalUsd: sizing.notionalUsd,
            stopLoss: sig.tradePlan.stopLoss,
            takeProfit: sig.tradePlan.takeProfit,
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

  if (state.closedPositions.length >= 4 && state.closedPositions.length % 4 === 0) {
    const learn = runExperienceLearning({
      closedTrades: state.closedPositions,
      currentWeights: state.weights,
      currentRegimeMultipliers: state.regimeMultipliers,
    });
    if (learn.updated) {
      state.weights = learn.newWeights;
      state.regimeMultipliers = learn.newRegimeMultipliers;
      state.strategyVersion += 1;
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
