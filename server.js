/**
 * QuantPulse Crypto Paper-Trading Bot & Technical Analysis Server.
 * Serves the React frontend from ./dist and exposes verified Firebase Auth API routes
 * backed by Firestore Enterprise and live multi-timeframe Binance market data.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import { getFirestore as getAdminFirestore } from 'firebase-admin/firestore';

import { fetchCandles, fetchMultiTimeframe, fetchPaginatedCandles, normalizeSymbol } from './src/exchange.js';
import {
  buildSymbolNewsContext,
  fetchFundingRate,
  getSharedMarketSentiment,
} from './src/newsSentiment.js';
import {
  DEFAULT_REGIME_MULTIPLIERS,
  DEFAULT_SYMBOLS,
  DEFAULT_WEIGHTS,
  FEE_RATE_PER_SIDE,
  SLIPPAGE_RATE_PER_SIDE,
  V4_DEFAULTS,
  analyzeSymbol,
} from './src/strategy.js';
import {
  computeTradeStats,
  evaluateLiveReadiness,
  runExperienceLearning,
  runWalkForwardOptimization,
} from './src/learning.js';
import { createDefaultBotConfig, executePaperScanCycle } from './src/paperEngine.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const firebaseConfigPath = path.join(__dirname, 'firebase-applet-config.json');
const firebaseConfig = JSON.parse(fs.readFileSync(firebaseConfigPath, 'utf8'));

const adminApp =
  getApps().length > 0
    ? getApps()[0]
    : initializeApp({ projectId: firebaseConfig.projectId });

const adminAuth = getAdminAuth(adminApp);
const db = getAdminFirestore(adminApp, firebaseConfig.firestoreDatabaseId);

const app = express();
app.use(express.json({ limit: '512kb' }));

// Security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// Verify Firebase ID Token middleware for all user-owned bot actions
async function requireAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Kimlik doğrulama gerekli (Bearer token eksik).' });
    }
    const token = authHeader.slice(7).trim();
    if (!token) {
      return res.status(401).json({ error: 'Geçersiz oturum anahtarı.' });
    }
    const decoded = await adminAuth.verifyIdToken(token);
    req.uid = decoded.uid;
    req.userEmail = decoded.email || null;
    return next();
  } catch (err) {
    return res.status(401).json({ error: `Oturum doğrulanamadı: ${err.message}` });
  }
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'quantpulse-crypto-bot', engineVersion: 'v4', timestamp: new Date().toISOString() });
});

/**
 * Public read-only live market technical + news sentiment preview (zero Firestore reads).
 */
app.get('/api/market/preview', async (req, res) => {
  try {
    const requested = req.query.symbols
      ? String(req.query.symbols)
          .split(',')
          .map(normalizeSymbol)
          .filter((s) => /^[A-Z0-9]{2,12}USDT$/.test(s))
          .slice(0, 12)
      : DEFAULT_SYMBOLS;

    const sharedSentiment = await getSharedMarketSentiment();

    const results = await Promise.allSettled(
      requested.map(async (sym) => {
        const [mtf, funding] = await Promise.all([
          fetchMultiTimeframe(sym, ['15m', '1h', '4h', '1d']),
          fetchFundingRate(sym),
        ]);
        const newsContext = buildSymbolNewsContext({
          symbol: sym,
          sharedSentiment,
          funding,
        });
        return analyzeSymbol({
          symbol: sym,
          ticker: mtf.ticker,
          candlesByTf: mtf.candlesByTf,
          weights: DEFAULT_WEIGHTS,
          regimeMultipliers: DEFAULT_REGIME_MULTIPLIERS,
          newsContext,
        });
      })
    );

    const signals = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
    const errors = results
      .map((r, i) => (r.status === 'rejected' ? { symbol: requested[i], error: r.reason?.message } : null))
      .filter(Boolean);

    res.json({
      signals,
      errors,
      fearGreed: sharedSentiment.fearGreed,
      weights: DEFAULT_WEIGHTS,
      engineVersion: 'v4',
      primaryTimeframe: V4_DEFAULTS.primaryTimeframe,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({ error: `Piyasa önizlemesi alınamadı: ${err.message}` });
  }
});

/**
 * Initialize or retrieve authenticated user's paper-trading bot state and readiness report.
 */
app.post('/api/bot/init', requireAuth, async (req, res) => {
  try {
    const configRef = db.collection('botConfigs').doc(req.uid);
    const snap = await configRef.get();
    let config;
    if (!snap.exists) {
      config = createDefaultBotConfig(req.uid);
      await configRef.set(config);
      await db.collection('equitySnapshots').add({
        ownerId: req.uid,
        equityUsd: config.initialCapitalUsd,
        cashUsd: config.cashUsd,
        unrealizedPnlUsd: 0,
        realizedPnlUsd: 0,
        drawdownPct: 0,
        openPositionsCount: 0,
        totalClosedTrades: 0,
        winRatePct: 0,
        recordedAt: config.startedAt,
      });
    } else {
      config = snap.data();
    }
    res.json({ ok: true, config });
  } catch (err) {
    res.status(500).json({ error: `Bot başlatılamadı: ${err.message}` });
  }
});

/**
 * Update user's paper-trading configuration with strict validation.
 */
app.put('/api/bot/config', requireAuth, async (req, res) => {
  try {
    const configRef = db.collection('botConfigs').doc(req.uid);
    const snap = await configRef.get();
    const existing = snap.exists ? snap.data() : createDefaultBotConfig(req.uid);
    const body = req.body || {};

    const cleanSymbols = Array.isArray(body.symbols)
      ? [...new Set(body.symbols.map(normalizeSymbol).filter((s) => /^[A-Z0-9]{2,12}USDT$/.test(s)))].slice(0, 12)
      : existing.symbols;

    if (cleanSymbols.length === 0) {
      return res.status(400).json({ error: 'En az bir geçerli USDT paritesi seçilmelidir.' });
    }

    const patch = {
      botName: String(body.botName ?? existing.botName).trim().slice(0, 80) || existing.botName,
      status: body.status === 'PAUSED' ? 'PAUSED' : 'ACTIVE',
      tradingMode: 'PAPER', // Hard-locked safety rail
      symbols: cleanSymbols,
      riskPerTradePct: Math.min(5, Math.max(0.25, Number(body.riskPerTradePct ?? existing.riskPerTradePct))),
      maxOpenPositions: Math.min(10, Math.max(1, Math.round(Number(body.maxOpenPositions ?? existing.maxOpenPositions)))),
      maxDrawdownLimitPct: Math.min(40, Math.max(5, Number(body.maxDrawdownLimitPct ?? existing.maxDrawdownLimitPct))),
      minRiskReward: Math.min(5, Math.max(1.2, Number(body.minRiskReward ?? existing.minRiskReward))),
      minConfidenceScore: Math.min(92, Math.max(45, Number(body.minConfidenceScore ?? existing.minConfidenceScore))),
      minAdx: Math.min(40, Math.max(15, Number(body.minAdx ?? existing.minAdx ?? V4_DEFAULTS.minAdx))),
      targetEvaluationDays: Math.min(1095, Math.max(30, Math.round(Number(body.targetEvaluationDays ?? existing.targetEvaluationDays)))),
      autoLearnEnabled: Boolean(body.autoLearnEnabled ?? existing.autoLearnEnabled),
      updatedAt: new Date().toISOString(),
    };

    await configRef.set({ ...existing, ...patch }, { merge: true });
    res.json({ ok: true, config: { ...existing, ...patch } });
  } catch (err) {
    res.status(500).json({ error: `Ayarlar kaydedilemedi: ${err.message}` });
  }
});

/**
 * Trigger a full live multi-timeframe technical scan and paper-trading execution cycle.
 */
app.post('/api/bot/scan', requireAuth, async (req, res) => {
  try {
    const result = await executePaperScanCycle(db, req.uid);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: `Tarama döngüsü başarısız: ${err.message}` });
  }
});

/**
 * Manually close an open paper position owned by the authenticated user at live market price.
 */
app.post('/api/bot/close-position/:id', requireAuth, async (req, res) => {
  try {
    const posRef = db.collection('paperPositions').doc(req.params.id);
    const posSnap = await posRef.get();
    if (!posSnap.exists) {
      return res.status(404).json({ error: 'Pozisyon bulunamadı.' });
    }
    const pos = posSnap.data();
    if (pos.ownerId !== req.uid) {
      return res.status(403).json({ error: 'Bu pozisyon üzerinde yetkiniz yok.' });
    }
    if (pos.status !== 'OPEN') {
      return res.status(400).json({ error: 'Pozisyon zaten kapalı.' });
    }

    const mtf = await fetchMultiTimeframe(pos.symbol, ['1h']);
    const livePrice = mtf.ticker.price;
    const isLong = pos.side === 'LONG';
    const fillPrice = isLong
      ? livePrice * (1 - SLIPPAGE_RATE_PER_SIDE)
      : livePrice * (1 + SLIPPAGE_RATE_PER_SIDE);
    const grossPnl = isLong
      ? (fillPrice - pos.entryPrice) * pos.quantity
      : (pos.entryPrice - fillPrice) * pos.quantity;
    const exitFee = Math.abs(fillPrice * pos.quantity) * FEE_RATE_PER_SIDE;
    const totalFee = Number((Number(pos.feeUsd || 0) + exitFee).toFixed(4));
    const netPnl = Number((grossPnl - totalFee).toFixed(2));
    const pnlPct = pos.notionalUsd > 0 ? Number(((netPnl / pos.notionalUsd) * 100).toFixed(2)) : 0;
    const riskUsd = Math.max(Math.abs(pos.entryPrice - pos.stopLoss) * pos.quantity, 1);
    const rMultiple = Number((netPnl / riskUsd).toFixed(2));
    const nowIso = new Date().toISOString();

    await posRef.update({
      status: 'CLOSED',
      currentPrice: livePrice,
      exitPrice: Number(fillPrice.toFixed(fillPrice > 100 ? 2 : 5)),
      feeUsd: totalFee,
      pnlUsd: netPnl,
      pnlPct,
      rMultiple,
      exitReason: 'MANUAL_CLOSE',
      closedAt: nowIso,
    });

    const configRef = db.collection('botConfigs').doc(req.uid);
    const configSnap = await configRef.get();
    if (configSnap.exists) {
      const cfg = configSnap.data();
      const newCash = Number((Number(cfg.cashUsd || 0) + pos.notionalUsd + netPnl).toFixed(2));
      await configRef.update({ cashUsd: newCash, updatedAt: nowIso });
    }

    res.json({ ok: true, pnlUsd: netPnl, rMultiple, exitPrice: fillPrice });
  } catch (err) {
    res.status(500).json({ error: `Pozisyon kapatılamadı: ${err.message}` });
  }
});

/**
 * Run Bayesian experience weight update based on closed paper trades.
 */
app.post('/api/bot/learn', requireAuth, async (req, res) => {
  try {
    const configRef = db.collection('botConfigs').doc(req.uid);
    const configSnap = await configRef.get();
    const config = configSnap.exists ? configSnap.data() : createDefaultBotConfig(req.uid);

    const posSnap = await db
      .collection('paperPositions')
      .where('ownerId', '==', req.uid)
      .get();
    const closedTrades = posSnap.docs.map((d) => d.data()).filter((p) => p.status === 'CLOSED');

    const learnRes = runExperienceLearning({
      closedTrades,
      currentWeights: config.weights || DEFAULT_WEIGHTS,
      currentRegimeMultipliers: config.regimeMultipliers || DEFAULT_REGIME_MULTIPLIERS,
    });

    const cyclesSnap = await db.collection('learningCycles').where('ownerId', '==', req.uid).get();
    const nowIso = new Date().toISOString();
    const prevVersion = Number(config.strategyVersion || 1);
    const nextVersion = learnRes.updated ? prevVersion + 1 : prevVersion;

    const cycleDoc = {
      ownerId: req.uid,
      cycleNumber: cyclesSnap.size + 1,
      type: 'EXPERIENCE_UPDATE',
      symbol: 'PORTFOLIO',
      sampleSize: learnRes.sampleSize,
      inSampleMetrics: computeTradeStats(closedTrades, config.initialCapitalUsd || 10000),
      outOfSampleMetrics: {},
      overfitPassed: learnRes.overfitPassed,
      applied: learnRes.updated,
      previousVersion: prevVersion,
      newVersion: nextVersion,
      previousWeights: learnRes.previousWeights,
      newWeights: learnRes.newWeights,
      summary: learnRes.summary,
      createdAt: nowIso,
    };

    await db.collection('learningCycles').add(cycleDoc);

    if (learnRes.updated) {
      await configRef.set(
        {
          ...config,
          weights: learnRes.newWeights,
          regimeMultipliers: learnRes.newRegimeMultipliers,
          strategyVersion: nextVersion,
          lastLearnedTradeCount: closedTrades.length,
          updatedAt: nowIso,
        },
        { merge: true }
      );
    }

    res.json({ ok: true, cycle: cycleDoc });
  } catch (err) {
    res.status(500).json({ error: `Deneyim öğrenme döngüsü başarısız: ${err.message}` });
  }
});

/**
 * Run overfitting-guarded historical Walk-Forward Optimization on real Binance candles
 * with genuine aligned daily (1d) higher-timeframe candles and v4 Chandelier exits.
 */
app.post('/api/bot/walk-forward', requireAuth, async (req, res) => {
  try {
    const symbol = normalizeSymbol(req.body?.symbol || 'BTCUSDT');
    const timeframe = ['1h', '4h', '1d'].includes(req.body?.timeframe) ? req.body.timeframe : '4h';
    const applyIfPassed = Boolean(req.body?.applyIfPassed ?? true);

    const configRef = db.collection('botConfigs').doc(req.uid);
    const configSnap = await configRef.get();
    const config = configSnap.exists ? configSnap.data() : createDefaultBotConfig(req.uid);

    const primaryBars = timeframe === '4h' ? 1800 : timeframe === '1h' ? 1400 : 750;
    const [candles, dailyCandles] = await Promise.all([
      fetchPaginatedCandles(symbol, timeframe, primaryBars),
      timeframe === '1d' ? Promise.resolve(null) : fetchCandles(symbol, '1d', 600),
    ]);

    const wfResult = runWalkForwardOptimization({
      symbol: `${symbol} (${timeframe})`,
      candles,
      dailyCandles,
      currentWeights: config.weights || DEFAULT_WEIGHTS,
      currentConfidence: Number(config.minConfidenceScore || 60),
    });

    const shouldApply = applyIfPassed && wfResult.overfitPassed;
    const prevVersion = Number(config.strategyVersion || 4);
    const nextVersion = shouldApply ? prevVersion + 1 : prevVersion;
    const nowIso = new Date().toISOString();

    const cyclesSnap = await db.collection('learningCycles').where('ownerId', '==', req.uid).get();
    const cycleDoc = {
      ownerId: req.uid,
      cycleNumber: cyclesSnap.size + 1,
      type: 'WALK_FORWARD_OPTIMIZATION',
      symbol: `${symbol} (${timeframe})`,
      sampleSize: wfResult.sampleSize,
      inSampleMetrics: wfResult.inSampleMetrics,
      outOfSampleMetrics: wfResult.outOfSampleMetrics,
      overfitPassed: wfResult.overfitPassed,
      applied: shouldApply,
      previousVersion: prevVersion,
      newVersion: nextVersion,
      previousWeights: wfResult.previousWeights,
      newWeights: wfResult.newWeights,
      summary: wfResult.summary,
      createdAt: nowIso,
    };

    await db.collection('learningCycles').add(cycleDoc);

    if (shouldApply) {
      await configRef.set(
        {
          ...config,
          weights: wfResult.newWeights,
          minConfidenceScore: wfResult.recommendedConfidence,
          strategyVersion: nextVersion,
          updatedAt: nowIso,
        },
        { merge: true }
      );
    }

    res.json({ ok: true, cycle: cycleDoc, baselineOutOfSample: wfResult.baselineOutOfSample });
  } catch (err) {
    res.status(500).json({ error: `Walk-forward testi başarısız: ${err.message}` });
  }
});

/**
 * Export complete strategy weights, 1-year readiness audit, and trade history as JSON.
 */
app.get('/api/bot/export', requireAuth, async (req, res) => {
  try {
    const [configSnap, posSnap, cycleSnap] = await Promise.all([
      db.collection('botConfigs').doc(req.uid).get(),
      db.collection('paperPositions').where('ownerId', '==', req.uid).get(),
      db.collection('learningCycles').where('ownerId', '==', req.uid).get(),
    ]);
    const config = configSnap.exists ? configSnap.data() : createDefaultBotConfig(req.uid);
    const positions = posSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
    const learningCycles = cycleSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
    const closedTrades = positions.filter((p) => p.status === 'CLOSED');
    const readiness = evaluateLiveReadiness({ config, closedTrades, learningCycles });

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', 'attachment; filename="quantpulse-strategy-export.json"');
    res.json({
      exportedAt: new Date().toISOString(),
      config,
      readiness,
      positions,
      learningCycles,
    });
  } catch (err) {
    res.status(500).json({ error: `Dışa aktarım hatası: ${err.message}` });
  }
});

// Background periodic scan loop for ACTIVE bots (every 15 minutes when awake,
// or triggered 24/7 by an external scheduler via /api/cron/tick)
const CRON_MIN_INTERVAL_MS = 12 * 60_000;
let cronInFlight = false;

async function runScheduledActiveBots() {
  if (cronInFlight) {
    return { skipped: true, reason: 'already_running', botsChecked: 0, botsScanned: 0 };
  }
  cronInFlight = true;
  let botsChecked = 0;
  let botsScanned = 0;
  try {
    const activeSnap = await db.collection('botConfigs').where('status', '==', 'ACTIVE').limit(20).get();
    botsChecked = activeSnap.size;
    for (const doc of activeSnap.docs) {
      const cfg = doc.data();
      const lastScanMs = cfg.lastScanAt ? new Date(cfg.lastScanAt).getTime() : 0;
      if (Date.now() - lastScanMs < CRON_MIN_INTERVAL_MS) continue;
      await executePaperScanCycle(db, doc.id);
      botsScanned += 1;
    }
    return { skipped: false, botsChecked, botsScanned };
  } catch (err) {
    console.error('[Scheduler] Active bot scan error:', err.message);
    throw err;
  } finally {
    cronInFlight = false;
  }
}

async function handleCronTick(_req, res) {
  try {
    const summary = await runScheduledActiveBots();
    res.json({ ok: true, ...summary, timestamp: new Date().toISOString() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
}

app.get('/api/cron/tick', handleCronTick);
app.post('/api/cron/tick', handleCronTick);

// Serve static frontend build
const distDir = path.join(__dirname, 'dist');
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/')) return next();
    return res.sendFile(path.join(distDir, 'index.html'));
  });
}

setInterval(() => {
  runScheduledActiveBots().catch(() => {});
}, 15 * 60_000).unref();

const port = Number(process.env.PORT || 8080);
const host = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';

app.listen(port, host, () => {
  console.log(`QuantPulse Crypto Bot server listening at http://localhost:${port}`);
});
