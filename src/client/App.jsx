import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  Brain,
  CheckCircle2,
  Download,
  ExternalLink,
  Gauge,
  LineChart,
  Lock,
  LogIn,
  LogOut,
  Pause,
  Play,
  RefreshCw,
  Settings,
  ShieldCheck,
  Sliders,
  Sparkles,
  TrendingDown,
  TrendingUp,
  XCircle,
} from 'lucide-react';
import { collection, doc, onSnapshot, query, where } from 'firebase/firestore';
import {
  OperationType,
  auth,
  db,
  getStandaloneBrowserUrl,
  handleFirestoreError,
  isEmbeddedIframe,
  onAuthStateChanged,
  signInWithGoogle,
  signOutUser,
} from './firebase.js';
import { CandlestickChart, EquityCurveChart } from './components/Charts.jsx';
import { computeTradeStats, evaluateLiveReadiness } from '../learning.js';
import { DEFAULT_SYMBOLS, DEFAULT_WEIGHTS } from '../strategy.js';

const MODULE_LABELS = {
  trend: 'Trend Yapısı (EMA/Supertrend/Ichimoku/ADX)',
  momentum: 'Momentum (RSI + Uyumsuzluk + MACD + StochRSI)',
  volatility: 'Volatilite & Bollinger/Keltner Squeeze',
  volume: 'Hacim Akışı (OBV + Hacim Z-Skoru + VWAP)',
  structure: 'Piyasa Yapısı (Destek/Direnç + BOS)',
  mtfAlignment: 'Üst Zaman Dilimi Uyumu (15d / 1s / 4s / 1g)',
  candlePatterns: 'Mum Formasyonları (Engulfing / Pin Bar)',
  newsSentiment: 'Haberler, Fear & Greed ve Vadeli Fonlama',
};

const REGIME_LABELS = {
  TRENDING_UP: 'Yükseliş Trendi',
  TRENDING_DOWN: 'Düşüş Trendi',
  RANGING: 'Yatay / Bant Piyasası',
  HIGH_VOLATILITY: 'Yüksek Volatilite',
};

function fmtPrice(p) {
  const n = Number(p || 0);
  if (n >= 1000) return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (n >= 1) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(5)}`;
}

function fmtUsd(v) {
  const n = Number(v || 0);
  const sign = n > 0 ? '+' : '';
  return `${sign}$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtDate(iso) {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString('tr-TR', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

export default function App() {
  const [activeTab, setActiveTab] = useState('radar');
  const [user, setUser] = useState(null);
  const [authReady, setAuthReady] = useState(false);
  const [authFallbackUrl, setAuthFallbackUrl] = useState(null);

  // Live public preview signals + authenticated Firestore live state
  const [previewSignals, setPreviewSignals] = useState([]);
  const [selectedSymbol, setSelectedSymbol] = useState('BTCUSDT');
  const [botConfig, setBotConfig] = useState(null);
  const [positions, setPositions] = useState([]);
  const [savedSignals, setSavedSignals] = useState([]);
  const [learningCycles, setLearningCycles] = useState([]);
  const [equitySnapshots, setEquitySnapshots] = useState([]);

  // Settings form state
  const [formState, setFormState] = useState({
    botName: 'QuantPulse 365G Paper Bot',
    symbolsText: DEFAULT_SYMBOLS.join(', '),
    riskPerTradePct: 1.5,
    maxOpenPositions: 4,
    maxDrawdownLimitPct: 15,
    minRiskReward: 1.8,
    minConfidenceScore: 60,
    targetEvaluationDays: 365,
    autoLearnEnabled: true,
    status: 'ACTIVE',
  });

  // Walk-forward lab controls
  const [wfSymbol, setWfSymbol] = useState('BTCUSDT');
  const [wfTimeframe, setWfTimeframe] = useState('4h');
  const [wfApply, setWfApply] = useState(true);

  // UI feedback
  const [busyAction, setBusyAction] = useState('');
  const [notice, setNotice] = useState(null);
  const [errorMsg, setErrorMsg] = useState('');

  // 1. Fetch public live technical radar immediately on page load (no login wall)
  const loadPreview = async (symbolsParam) => {
    try {
      const qs = symbolsParam ? `?symbols=${encodeURIComponent(symbolsParam)}` : '';
      const res = await fetch(`/api/market/preview${qs}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Piyasa verisi alınamadı');
      setPreviewSignals(data.signals || []);
      if (data.signals?.length > 0 && !data.signals.some((s) => s.symbol === selectedSymbol)) {
        setSelectedSymbol(data.signals[0].symbol);
      }
    } catch (err) {
      setErrorMsg(err.message);
    }
  };

  useEffect(() => {
    loadPreview();
  }, []);

  // 2. Auth listener + scoped Firestore subscriptions (strictly gated on auth.currentUser)
  useEffect(() => {
    let unsubs = [];
    const clearSubs = () => {
      unsubs.forEach((fn) => fn?.());
      unsubs = [];
    };

    const stopAuth = onAuthStateChanged(auth, async (currentUser) => {
      clearSubs();
      setUser(currentUser);
      setAuthReady(true);

      if (!currentUser) {
        setBotConfig(null);
        setPositions([]);
        setSavedSignals([]);
        setLearningCycles([]);
        setEquitySnapshots([]);
        return;
      }

      // Ensure user's paper bot config is initialized on the backend
      try {
        const token = await currentUser.getIdToken();
        await fetch('/api/bot/init', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
        });
      } catch (err) {
        console.error('Bot init warning:', err);
      }

      // Attach owner-scoped realtime listeners
      unsubs.push(
        onSnapshot(
          doc(db, 'botConfigs', currentUser.uid),
          (snap) => {
            if (snap.exists()) {
              const cfg = snap.data();
              setBotConfig(cfg);
              setFormState({
                botName: cfg.botName || 'QuantPulse 365G Paper Bot',
                symbolsText: (cfg.symbols || DEFAULT_SYMBOLS).join(', '),
                riskPerTradePct: cfg.riskPerTradePct ?? 1.5,
                maxOpenPositions: cfg.maxOpenPositions ?? 4,
                maxDrawdownLimitPct: cfg.maxDrawdownLimitPct ?? 15,
                minRiskReward: cfg.minRiskReward ?? 1.8,
                minConfidenceScore: cfg.minConfidenceScore ?? 60,
                targetEvaluationDays: cfg.targetEvaluationDays ?? 365,
                autoLearnEnabled: Boolean(cfg.autoLearnEnabled ?? true),
                status: cfg.status || 'ACTIVE',
              });
            }
          },
          (err) => {
            try {
              handleFirestoreError(err, OperationType.GET, `botConfigs/${currentUser.uid}`);
            } catch (e) {
              setErrorMsg(e.message);
            }
          }
        )
      );

      unsubs.push(
        onSnapshot(
          query(collection(db, 'paperPositions'), where('ownerId', '==', currentUser.uid)),
          (snap) => {
            const list = snap.docs
              .map((d) => ({ id: d.id, ...d.data() }))
              .sort((a, b) => new Date(b.openedAt).getTime() - new Date(a.openedAt).getTime());
            setPositions(list);
          },
          (err) => {
            try {
              handleFirestoreError(err, OperationType.LIST, 'paperPositions');
            } catch (e) {
              setErrorMsg(e.message);
            }
          }
        )
      );

      unsubs.push(
        onSnapshot(
          query(collection(db, 'marketSignals'), where('ownerId', '==', currentUser.uid)),
          (snap) => {
            const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
            setSavedSignals(list);
          },
          (err) => {
            try {
              handleFirestoreError(err, OperationType.LIST, 'marketSignals');
            } catch (e) {
              setErrorMsg(e.message);
            }
          }
        )
      );

      unsubs.push(
        onSnapshot(
          query(collection(db, 'learningCycles'), where('ownerId', '==', currentUser.uid)),
          (snap) => {
            const list = snap.docs
              .map((d) => ({ id: d.id, ...d.data() }))
              .sort((a, b) => (b.cycleNumber || 0) - (a.cycleNumber || 0));
            setLearningCycles(list);
          },
          (err) => {
            try {
              handleFirestoreError(err, OperationType.LIST, 'learningCycles');
            } catch (e) {
              setErrorMsg(e.message);
            }
          }
        )
      );

      unsubs.push(
        onSnapshot(
          query(collection(db, 'equitySnapshots'), where('ownerId', '==', currentUser.uid)),
          (snap) => {
            const list = snap.docs
              .map((d) => ({ id: d.id, ...d.data() }))
              .sort((a, b) => new Date(a.recordedAt).getTime() - new Date(b.recordedAt).getTime());
            setEquitySnapshots(list);
          },
          (err) => {
            try {
              handleFirestoreError(err, OperationType.LIST, 'equitySnapshots');
            } catch (e) {
              setErrorMsg(e.message);
            }
          }
        )
      );
    });

    return () => {
      clearSubs();
      stopAuth();
    };
  }, []);

  // Ensure authenticated before any mutating/bot action (deferred Google Sign-In)
  const ensureSignedIn = async () => {
    setErrorMsg('');
    if (auth.currentUser) return auth.currentUser;
    try {
      const res = await signInWithGoogle();
      if (res.redirectedToLocalhost) return null;
      setAuthFallbackUrl(null);
      return res.user;
    } catch (err) {
      const code = err?.code || '';
      if (
        isEmbeddedIframe() ||
        [
          'auth/popup-blocked',
          'auth/popup-closed-by-user',
          'auth/cancelled-popup-request',
          'auth/unauthorized-domain',
        ].includes(code)
      ) {
        setAuthFallbackUrl(getStandaloneBrowserUrl());
      }
      setErrorMsg(`Google ile giriş tamamlanamadı (${code || err.message}).`);
      return null;
    }
  };

  const authedFetch = async (url, options = {}) => {
    const activeUser = await ensureSignedIn();
    if (!activeUser) return null;
    const token = await activeUser.getIdToken();
    const res = await fetch(url, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...(options.headers || {}),
      },
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  };

  // Actions
  const handleRunScan = async () => {
    setBusyAction('scan');
    setNotice(null);
    setErrorMsg('');
    try {
      const data = await authedFetch('/api/bot/scan', { method: 'POST' });
      if (!data) return;
      await loadPreview((botConfig?.symbols || DEFAULT_SYMBOLS).join(','));
      setNotice({
        type: 'success',
        text: `Canlı tarama tamamlandı: ${data.scannedCount} parite analiz edildi, ${data.openedCount} yeni paper pozisyon açıldı, ${data.closedCount} pozisyon kapandı.${data.learningTriggered ? ` | Öğrenme: ${data.learningTriggered}` : ''}`,
      });
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setBusyAction('');
    }
  };

  const handleToggleStatus = async () => {
    setBusyAction('status');
    setErrorMsg('');
    try {
      const nextStatus = botConfig?.status === 'ACTIVE' ? 'PAUSED' : 'ACTIVE';
      const data = await authedFetch('/api/bot/config', {
        method: 'PUT',
        body: JSON.stringify({ status: nextStatus }),
      });
      if (data) {
        setNotice({
          type: 'info',
          text: nextStatus === 'ACTIVE' ? 'Paper trading botu AKTİF duruma alındı.' : 'Bot DURAKLATILDI (yeni işlem açmaz).',
        });
      }
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setBusyAction('');
    }
  };

  const handleClosePosition = async (positionId) => {
    setBusyAction(`close-${positionId}`);
    setErrorMsg('');
    try {
      const data = await authedFetch(`/api/bot/close-position/${positionId}`, { method: 'POST' });
      if (data) {
        setNotice({
          type: 'info',
          text: `Pozisyon canlı fiyattan kapatıldı. Net K/Z: ${fmtUsd(data.pnlUsd)} (${data.rMultiple}R).`,
        });
      }
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setBusyAction('');
    }
  };

  const handleRunExperienceLearn = async () => {
    setBusyAction('learn');
    setErrorMsg('');
    try {
      const data = await authedFetch('/api/bot/learn', { method: 'POST' });
      if (data?.cycle) {
        setNotice({
          type: data.cycle.applied ? 'success' : 'info',
          text: data.cycle.summary,
        });
      }
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setBusyAction('');
    }
  };

  const handleRunWalkForward = async (e) => {
    e.preventDefault();
    setBusyAction('wf');
    setErrorMsg('');
    try {
      const data = await authedFetch('/api/bot/walk-forward', {
        method: 'POST',
        body: JSON.stringify({
          symbol: wfSymbol,
          timeframe: wfTimeframe,
          applyIfPassed: wfApply,
        }),
      });
      if (data?.cycle) {
        setNotice({
          type: data.cycle.overfitPassed ? 'success' : 'info',
          text: data.cycle.summary,
        });
      }
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setBusyAction('');
    }
  };

  const handleSaveSettings = async (e) => {
    e.preventDefault();
    setBusyAction('save');
    setErrorMsg('');
    try {
      const symbols = formState.symbolsText
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      const data = await authedFetch('/api/bot/config', {
        method: 'PUT',
        body: JSON.stringify({
          botName: formState.botName,
          symbols,
          riskPerTradePct: Number(formState.riskPerTradePct),
          maxOpenPositions: Number(formState.maxOpenPositions),
          maxDrawdownLimitPct: Number(formState.maxDrawdownLimitPct),
          minRiskReward: Number(formState.minRiskReward),
          minConfidenceScore: Number(formState.minConfidenceScore),
          targetEvaluationDays: Number(formState.targetEvaluationDays),
          autoLearnEnabled: Boolean(formState.autoLearnEnabled),
          status: formState.status,
        }),
      });
      if (data) {
        setNotice({ type: 'success', text: 'Strateji ve risk parametreleri kaydedildi.' });
        loadPreview((data.config?.symbols || DEFAULT_SYMBOLS).join(','));
      }
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setBusyAction('');
    }
  };

  const handleExportJson = async () => {
    setBusyAction('export');
    setErrorMsg('');
    try {
      const data = await authedFetch('/api/bot/export', { method: 'GET' });
      if (!data) return;
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `quantpulse-strategy-v${botConfig?.strategyVersion || 1}.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setBusyAction('');
    }
  };

  // Merge live preview candles & news context with user's persisted signals
  const mergedSignals = useMemo(() => {
    const previewMap = new Map(previewSignals.map((s) => [s.symbol, s]));
    if (savedSignals.length === 0) return previewSignals;
    return savedSignals
      .map((s) => ({
        ...s,
        recentCandles: previewMap.get(s.symbol)?.recentCandles || [],
        newsContext: s.newsContext || previewMap.get(s.symbol)?.newsContext || null,
      }))
      .sort((a, b) => Math.abs(b.compositeScore || 0) - Math.abs(a.compositeScore || 0));
  }, [previewSignals, savedSignals]);

  const activeSignal = useMemo(() => {
    return (
      mergedSignals.find((s) => s.symbol === selectedSymbol) ||
      previewSignals.find((s) => s.symbol === selectedSymbol) ||
      mergedSignals[0] ||
      null
    );
  }, [mergedSignals, previewSignals, selectedSymbol]);

  const openPositions = useMemo(() => positions.filter((p) => p.status === 'OPEN'), [positions]);
  const closedPositions = useMemo(() => positions.filter((p) => p.status === 'CLOSED'), [positions]);

  const initialCap = Number(botConfig?.initialCapitalUsd ?? 10000);
  const cashUsd = Number(botConfig?.cashUsd ?? initialCap);
  const openNotional = openPositions.reduce((s, p) => s + Number(p.notionalUsd || 0), 0);
  const unrealizedPnl = openPositions.reduce((s, p) => s + Number(p.pnlUsd || 0), 0);
  const equityUsd = cashUsd + openNotional + unrealizedPnl;
  const totalReturnPct = initialCap > 0 ? ((equityUsd - initialCap) / initialCap) * 100 : 0;

  const stats = useMemo(
    () => computeTradeStats(closedPositions, initialCap),
    [closedPositions, initialCap]
  );

  const readiness = useMemo(
    () => evaluateLiveReadiness({ config: botConfig, closedTrades: closedPositions, learningCycles }),
    [botConfig, closedPositions, learningCycles]
  );

  const activeWeights = botConfig?.weights || DEFAULT_WEIGHTS;

  const tabs = [
    { id: 'radar', label: 'Canlı Teknik Radar', icon: Activity },
    { id: 'portfolio', label: `Paper Portföy (${openPositions.length})`, icon: LineChart },
    { id: 'learning', label: `Öğrenme & Walk-Forward (${learningCycles.length})`, icon: Brain },
    { id: 'readiness', label: '1 Yıllık Hazırlık Karnesi', icon: ShieldCheck },
    { id: 'settings', label: 'Strateji & Risk Ayarları', icon: Settings },
  ];

  const handleTabKeyDown = (e, idx) => {
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      setActiveTab(tabs[(idx + 1) % tabs.length].id);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setActiveTab(tabs[(idx - 1 + tabs.length) % tabs.length].id);
    }
  };

  return (
    <div className="app-shell">
      {/* Header */}
      <header className="topbar">
        <div className="brand-wrap">
          <div className="brand-icon" aria-hidden="true">
            <Gauge size={22} />
          </div>
          <div>
            <h1 className="brand-title">{botConfig?.botName || 'QuantPulse — Teknik Kripto Paper Botu'}</h1>
            <p className="brand-sub">
              v4 Motor: 4s Kapalı Mum + 1g Trend Uyumu + ADX≥28 + Chandelier Trailing • Overfitting Korumalı Öğrenme
            </p>
          </div>
        </div>

        <div className="topbar-actions">
          <span className="mode-pill" title="Gerçek sermaye işlemi varsayılan olarak kilitlidir">
            <Lock size={14} aria-hidden="true" />
            SADECE PAPER MOD (KİLİTLİ)
          </span>

          {user && botConfig && (
            <span
              className={`status-pill ${botConfig.status === 'ACTIVE' ? 'status-pill-active' : 'status-pill-paused'}`}
              role="status"
              aria-live="polite"
              title={botConfig.lastScanAt ? `Son otomatik tarama: ${fmtDate(botConfig.lastScanAt)}` : 'Henüz tarama yapılmadı'}
            >
              <span className="status-dot" aria-hidden="true" />
              {botConfig.status === 'ACTIVE'
                ? `BOT AKTİF (7/24)${botConfig.lastScanAt ? ` · Son: ${new Date(botConfig.lastScanAt).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' })}` : ''}`
                : 'BOT DURAKLATILDI'}
            </span>
          )}

          {user ? (
            <>
              <button
                type="button"
                className="btn btn-primary"
                onClick={handleRunScan}
                disabled={busyAction !== ''}
              >
                <RefreshCw size={15} className={busyAction === 'scan' ? 'spin' : ''} aria-hidden="true" />
                {busyAction === 'scan' ? 'Taranıyor...' : 'Canlı Tara & İşlem Kontrol Et'}
              </button>
              <button
                type="button"
                className={`btn ${botConfig?.status === 'ACTIVE' ? 'btn-bear' : 'btn-bull'}`}
                onClick={handleToggleStatus}
                disabled={busyAction !== ''}
              >
                {botConfig?.status === 'ACTIVE' ? <Pause size={15} /> : <Play size={15} />}
                {botConfig?.status === 'ACTIVE' ? 'Duraklat' : 'Aktifleştir'}
              </button>
              <button type="button" className="btn" onClick={() => signOutUser()} title={user.email || ''}>
                <LogOut size={15} aria-hidden="true" />
                Çıkış
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn btn-primary"
              onClick={async () => {
                const signed = await ensureSignedIn();
                if (signed) {
                  setNotice({ type: 'success', text: 'Giriş yapıldı! Kişisel 365 günlük Paper Trading botunuz hazır.' });
                }
              }}
            >
              <LogIn size={15} aria-hidden="true" />
              Google ile Giriş Yap & Botu Başlat
            </button>
          )}
        </div>
      </header>

      {/* Embedded preview fallback link if OAuth popup blocked */}
      {(authFallbackUrl || (!user && isEmbeddedIframe())) && (
        <div className="banner banner-info" role="status">
          <span>
            Gömülü önizleme penceresinde Google giriş penceresi engellenebilir. Kesintisiz oturum için uygulamayı yeni sekmede açabilirsiniz.
          </span>
          <a
            href={authFallbackUrl || getStandaloneBrowserUrl()}
            target="_blank"
            rel="noopener noreferrer"
            className="btn btn-primary btn-sm"
          >
            <ExternalLink size={14} aria-hidden="true" />
            Open in Browser to Sign In
          </a>
        </div>
      )}

      {errorMsg && (
        <div className="banner banner-error" role="alert">
          <span>
            <AlertTriangle size={15} style={{ verticalAlign: 'middle', marginRight: 6 }} />
            {errorMsg}
          </span>
          <button type="button" className="btn btn-sm" onClick={() => setErrorMsg('')}>
            Kapat
          </button>
        </div>
      )}

      {notice && (
        <div className={`banner ${notice.type === 'success' ? 'banner-success' : 'banner-info'}`} role="status">
          <span>{notice.text}</span>
          <button type="button" className="btn btn-sm" onClick={() => setNotice(null)}>
            Tamam
          </button>
        </div>
      )}

      {!user && authReady && (
        <div className="banner banner-info">
          <span>
            Şu an canlı borsa verileriyle <strong>Salt-Okunur Teknik Radar</strong> modundasınız. Kendi 1 yıllık sanal portföyünüzü kaydetmek, otomatik paper işlem açmak ve Walk-Forward öğrenme döngüleri çalıştırmak için Google ile giriş yapın.
          </span>
        </div>
      )}

      {/* KPI Strip */}
      <section className="kpi-grid" aria-label="Portföy ve bot özet metrikleri">
        <div className="kpi-card">
          <div className="kpi-label">
            <span>Sanal Özsermaye (Paper)</span>
            <span className={`badge ${totalReturnPct >= 0 ? 'badge-bull' : 'badge-bear'}`}>
              {totalReturnPct >= 0 ? '▲' : '▼'} {totalReturnPct.toFixed(2)}%
            </span>
          </div>
          <div className="kpi-value mono">${equityUsd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>
          <div className="kpi-sub mono">
            Nakit: ${cashUsd.toLocaleString('en-US', { maximumFractionDigits: 2 })} • Açık K/Z: {fmtUsd(unrealizedPnl)}
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">
            <span>Performans & Disiplin</span>
            <span className="badge badge-neutral">v{botConfig?.strategyVersion || 1}</span>
          </div>
          <div className="kpi-value mono">
            PF {stats.profitFactor.toFixed(2)} <span style={{ fontSize: '0.9rem', fontWeight: 500 }}>({stats.winRatePct}% WR)</span>
          </div>
          <div className="kpi-sub mono">
            {stats.totalTrades} kapanan işlem • Ort. {stats.avgRMultiple}R • MaxDD %{stats.maxDrawdownPct}
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">
            <span>Öğrenme & Optimizasyon</span>
            <span className="badge badge-accent">{botConfig?.autoLearnEnabled ? 'Oto-Öğrenme Açık' : 'Manuel'}</span>
          </div>
          <div className="kpi-value mono">{learningCycles.length} Döngü</div>
          <div className="kpi-sub">
            Son tarama: {botConfig?.lastScanAt ? fmtDate(botConfig.lastScanAt) : 'Henüz yapılmadı'}
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">
            <span>1 Yıllık Gerçek Trade Hazırlığı</span>
            <span className={`badge ${readiness.passedCount === 6 ? 'badge-bull' : 'badge-warn'}`}>
              {readiness.passedCount}/{readiness.totalPillars} Kriter
            </span>
          </div>
          <div className="kpi-value mono">{readiness.overallScore} / 100</div>
          <div className="kpi-sub">
            {readiness.elapsedDays}/{readiness.targetDays} gün • {readiness.verdict}
          </div>
        </div>
      </section>

      {/* Accessible Single-Row Tabs */}
      <div className="tablist-wrap">
        <div role="tablist" aria-label="Bot yönetim sekmeleri" className="tablist">
          {tabs.map((t, idx) => {
            const Icon = t.icon;
            const selected = activeTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                role="tab"
                id={`tab-${t.id}`}
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                className="tab-btn"
                onClick={() => setActiveTab(t.id)}
                onKeyDown={(e) => handleTabKeyDown(e, idx)}
              >
                <Icon size={16} aria-hidden="true" />
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>

        <button
          type="button"
          className="btn btn-sm"
          onClick={handleExportJson}
          disabled={busyAction !== ''}
        >
          <Download size={14} aria-hidden="true" />
          Stratejiyi JSON İndir
        </button>
      </div>

      {/* TAB 1: LIVE TECHNICAL RADAR */}
      <section role="tabpanel" aria-labelledby="tab-radar" hidden={activeTab !== 'radar'}>
        <div className="panel-inner">
          <div className="card">
            <div className="card-header">
              <h2 className="card-title">
                <Activity size={18} aria-hidden="true" />
                Canlı Çoklu Zaman Dilimi Teknik Analiz Matrisi
              </h2>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => loadPreview((botConfig?.symbols || DEFAULT_SYMBOLS).join(','))}
              >
                <RefreshCw size={14} aria-hidden="true" />
                Fiyatları Yenile
              </button>
            </div>

            <div tabindex="0" role="region" aria-labelledby="radar-table-cap" className="table-wrapper">
              <table className="data-table">
                <caption id="radar-table-cap">Takip edilen kripto paritelerin canlı teknik analiz ve sinyal tablosu</caption>
                <thead>
                  <tr>
                    <th>Parite</th>
                    <th>Canlı Fiyat</th>
                    <th>24s</th>
                    <th>Piyasa Rejimi</th>
                    <th>MTF (15d/1s/4s/1g)</th>
                    <th>RSI / ADX / ATR%</th>
                    <th>Teknik Skor</th>
                    <th>Sinyal & R:R</th>
                  </tr>
                </thead>
                <tbody>
                  {mergedSignals.length === 0 ? (
                    <tr>
                      <td colSpan={8} style={{ textAlign: 'center', padding: 28 }}>
                        Canlı borsa mum verileri yükleniyor...
                      </td>
                    </tr>
                  ) : (
                    mergedSignals.map((sig) => {
                      const isSelected = activeSignal?.symbol === sig.symbol;
                      return (
                        <tr
                          key={sig.symbol}
                          className={`clickable ${isSelected ? 'row-selected' : ''}`}
                          onClick={() => setSelectedSymbol(sig.symbol)}
                        >
                          <th>{sig.symbol}</th>
                          <td data-label="Fiyat" className="mono">{fmtPrice(sig.price)}</td>
                          <td data-label="24s Değişim" className={`mono ${sig.change24hPct >= 0 ? 'text-bull' : 'text-bear'}`}>
                            {sig.change24hPct >= 0 ? '▲' : '▼'} {Math.abs(sig.change24hPct || 0).toFixed(2)}%
                          </td>
                          <td data-label="Rejim">
                            <span className={`badge ${sig.regime === 'TRENDING_UP' ? 'badge-bull' : sig.regime === 'TRENDING_DOWN' ? 'badge-bear' : sig.regime === 'HIGH_VOLATILITY' ? 'badge-warn' : 'badge-neutral'}`}>
                              {REGIME_LABELS[sig.regime] || sig.regime}
                            </span>
                          </td>
                          <td data-label="MTF Uyumu">
                            <div className="mtf-row">
                              {['15m', '1h', '4h', '1d'].map((tf) => {
                                const b = sig.timeframeAlignment?.[tf] || 'NEUTRAL';
                                return (
                                  <span
                                    key={tf}
                                    className={`tf-chip ${b === 'BULLISH' ? 'tf-bull' : b === 'BEARISH' ? 'tf-bear' : 'tf-flat'}`}
                                    title={`${tf}: ${b}`}
                                  >
                                    {tf}:{b === 'BULLISH' ? '↑' : b === 'BEARISH' ? '↓' : '·'}
                                  </span>
                                );
                              })}
                            </div>
                          </td>
                          <td data-label="İndikatörler" className="mono">
                            R:{sig.indicators?.rsi14 ?? '—'} · A:{sig.indicators?.adx14 ?? '—'} · %{sig.indicators?.atrPct ?? '—'}
                          </td>
                          <td data-label="Skor & Güven" className="mono">
                            <span className={sig.compositeScore >= 15 ? 'text-bull' : sig.compositeScore <= -15 ? 'text-bear' : ''}>
                              {sig.compositeScore > 0 ? '+' : ''}{sig.compositeScore}
                            </span>{' '}
                            <span className="text-muted">(%{sig.confidenceScore})</span>
                          </td>
                          <td data-label="Sinyal">
                            {sig.action === 'BUY' ? (
                              <span className="badge badge-bull">
                                <TrendingUp size={13} aria-hidden="true" /> AL • 1:{sig.tradePlan?.riskReward || 2}
                              </span>
                            ) : sig.action === 'SELL' ? (
                              <span className="badge badge-bear">
                                <TrendingDown size={13} aria-hidden="true" /> SAT • 1:{sig.tradePlan?.riskReward || 2}
                              </span>
                            ) : (
                              <span className="badge badge-neutral">BEKLE (HOLD)</span>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Deep Technical Inspector for Selected Coin */}
          {activeSignal && (
            <div className="two-col">
              <div className="card">
                <div className="card-header">
                  <h3 className="card-title">
                    {activeSignal.symbol} — 1 Saatlik Fiyat Yapısı & ATR Risk Planı
                  </h3>
                  <span className="mono text-muted">
                    SL: {fmtPrice(activeSignal.tradePlan?.stopLoss)} • TP: {fmtPrice(activeSignal.tradePlan?.takeProfit)}
                  </span>
                </div>

                <CandlestickChart
                  candles={activeSignal.recentCandles}
                  tradePlan={activeSignal.tradePlan}
                  supportResistance={activeSignal.supportResistance}
                  symbol={activeSignal.symbol}
                />

                <h4 style={{ margin: '16px 0 8px', fontSize: '0.88rem' }}>Tahminin Dayandığı Teknik & Haber Kuralları</h4>
                <ul className="reason-list">
                  {(activeSignal.reasons || []).map((r, i) => (
                    <li key={i}>{r}</li>
                  ))}
                </ul>

                {activeSignal.newsContext && (
                  <div style={{ marginTop: 16 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <h4 style={{ margin: 0, fontSize: '0.88rem' }}>
                        Canlı Haber Akışı & Şok Koruması ({activeSignal.newsContext.headlineCount || 0} ilgili haber)
                      </h4>
                      {activeSignal.newsContext.shockVeto && activeSignal.newsContext.shockVeto !== 'NONE' ? (
                        <span className="badge badge-bear">
                          <AlertTriangle size={12} /> VETO AKTİF: {activeSignal.newsContext.shockVeto}
                        </span>
                      ) : (
                        <span className="badge badge-bull">Şok Vetosu: Temiz</span>
                      )}
                    </div>
                    {activeSignal.newsContext.headlines?.length > 0 ? (
                      <div className="news-list">
                        {activeSignal.newsContext.headlines.map((h, idx) => (
                          <div key={idx} className="news-item">
                            <div>
                              {h.link ? (
                                <a href={h.link} target="_blank" rel="noopener noreferrer" className="news-link">
                                  {h.title}
                                </a>
                              ) : (
                                <span className="news-link">{h.title}</span>
                              )}
                              <div className="news-meta mono">
                                {h.source} • {h.scope} • {h.ageHours}s önce
                              </div>
                            </div>
                            <span
                              className={`badge ${h.sentiment === 'BULLISH' ? 'badge-bull' : h.sentiment === 'BEARISH' ? 'badge-bear' : 'badge-neutral'}`}
                            >
                              {h.sentiment === 'BULLISH' ? 'POZİTİF' : h.sentiment === 'BEARISH' ? 'NEGATİF' : 'NÖTR'}
                            </span>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p className="text-muted" style={{ fontSize: '0.82rem', margin: '6px 0 0' }}>
                        Son 48 saatte bu pariteyle doğrudan eşleşen kritik haber başlığı bulunmadı.
                      </p>
                    )}
                  </div>
                )}
              </div>

              <div className="card">
                <div className="card-header">
                  <h3 className="card-title">8 Modüllü Teknik & Haber Skor Dağılımı</h3>
                  <span className="badge badge-accent">Güven %{activeSignal.confidenceScore}</span>
                </div>

                <div className="module-list">
                  {Object.entries(MODULE_LABELS).map(([key, label]) => {
                    const val = Number(activeSignal.moduleScores?.[key] ?? 0);
                    const pct = Math.min(100, Math.abs(val));
                    const w = Number(activeWeights?.[key] ?? DEFAULT_WEIGHTS[key]);
                    return (
                      <div key={key} className="module-item">
                        <div className="module-item-head">
                          <span>{label}</span>
                          <span className={`mono ${val > 0 ? 'text-bull' : val < 0 ? 'text-bear' : 'text-muted'}`}>
                            {val > 0 ? '+' : ''}{val} (Ağırlık %{(w * 100).toFixed(0)})
                          </span>
                        </div>
                        <div className="bar-track">
                          <div
                            className={`bar-fill ${val >= 0 ? 'bar-fill-bull' : 'bar-fill-bear'}`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>

                <h4 style={{ margin: '16px 0 8px', fontSize: '0.88rem' }}>Ham İndikatör & Piyasa Duyarlılığı Okumaları</h4>
                <div className="indicator-grid mono">
                  <div className="ind-box">
                    <div className="ind-label">Fear & Greed Endeksi</div>
                    <div className="ind-val">
                      {activeSignal.newsContext?.fearGreed?.value ?? activeSignal.indicators?.fearGreedValue ?? 50} ·{' '}
                      {activeSignal.newsContext?.fearGreed?.classification || 'Neutral'}
                    </div>
                  </div>
                  <div className="ind-box">
                    <div className="ind-label">Vadeli Fonlama (8s)</div>
                    <div className="ind-val">
                      {Number(activeSignal.newsContext?.fundingRatePct ?? activeSignal.indicators?.fundingRatePct ?? 0).toFixed(4)}%
                    </div>
                  </div>
                  <div className="ind-box">
                    <div className="ind-label">RSI(14) / EMA21 Uzama</div>
                    <div className="ind-val">
                      {activeSignal.indicators?.rsi14} · {activeSignal.indicators?.extensionAtr ?? 0}×ATR
                    </div>
                  </div>
                  <div className="ind-box">
                    <div className="ind-label">ADX(14) / Supertrend</div>
                    <div className="ind-val">{activeSignal.indicators?.adx14} · {activeSignal.indicators?.supertrend}</div>
                  </div>
                  <div className="ind-box">
                    <div className="ind-label">Bollinger %B / Squeeze</div>
                    <div className="ind-val">{activeSignal.indicators?.bbPercentB} · {activeSignal.indicators?.ttmSqueeze ? 'SIKIŞMA' : 'Normal'}</div>
                  </div>
                  <div className="ind-box">
                    <div className="ind-label">OBV / Hacim Z-Skoru</div>
                    <div className="ind-val">{activeSignal.indicators?.obvTrend === 'ACCUMULATION' ? 'Birikim' : 'Dağıtım'} · Z={activeSignal.indicators?.volumeZScore}</div>
                  </div>
                  <div className="ind-box">
                    <div className="ind-label">Destek Mesafesi</div>
                    <div className="ind-val">{fmtPrice(activeSignal.supportResistance?.nearestSupport)} (-%{activeSignal.supportResistance?.distToSupportPct})</div>
                  </div>
                  <div className="ind-box">
                    <div className="ind-label">Direnç Mesafesi</div>
                    <div className="ind-val">{fmtPrice(activeSignal.supportResistance?.nearestResistance)} (+%{activeSignal.supportResistance?.distToResistancePct})</div>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* TAB 2: PAPER PORTFOLIO & TRADE JOURNAL */}
      <section role="tabpanel" aria-labelledby="tab-portfolio" hidden={activeTab !== 'portfolio'}>
        <div className="panel-inner">
          <div className="card">
            <div className="card-header">
              <h2 className="card-title">
                <LineChart size={18} aria-hidden="true" />
                Sanal Portföy Özsermaye Eğrisi (Komisyon %0.10 + Kayma %0.04 Dahil)
              </h2>
              <span className="mono text-muted">{equitySnapshots.length} kayıt noktası</span>
            </div>
            <EquityCurveChart snapshots={equitySnapshots} initialCapital={initialCap} />
          </div>

          <div className="card">
            <div className="card-header">
              <h3 className="card-title">Açık Paper Pozisyonlar ({openPositions.length})</h3>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={handleRunScan}
                disabled={busyAction !== ''}
              >
                <RefreshCw size={14} aria-hidden="true" />
                SL / TP / Trailing Güncelle
              </button>
            </div>

            {openPositions.length === 0 ? (
              <p className="text-muted" style={{ margin: 0 }}>
                Şu anda açık paper pozisyon yok. Canlı tarama çalıştırdığınızda tüm teknik kural kapılarını (güven eşiği, R:R oranı, üst zaman dilimi uyumu) geçen sinyaller otomatik olarak sanal pozisyona dönüşür.
              </p>
            ) : (
              <div tabindex="0" role="region" aria-labelledby="open-pos-cap" className="table-wrapper">
                <table className="data-table">
                  <caption id="open-pos-cap">Açık sanal pozisyonlar tablosu</caption>
                  <thead>
                    <tr>
                      <th>Parite</th>
                      <th>Yön</th>
                      <th>Giriş / Canlı</th>
                      <th>Büyüklük</th>
                      <th>Trailing SL / TP</th>
                      <th>Rejim & Güven</th>
                      <th>Açık K/Z</th>
                      <th>İşlem</th>
                    </tr>
                  </thead>
                  <tbody>
                    {openPositions.map((p) => (
                      <tr key={p.id}>
                        <th>{p.symbol}</th>
                        <td data-label="Yön">
                          <span className={`badge ${p.side === 'LONG' ? 'badge-bull' : 'badge-bear'}`}>
                            {p.side === 'LONG' ? <ArrowUpRight size={13} /> : <ArrowDownRight size={13} />}
                            {p.side}
                          </span>
                        </td>
                        <td data-label="Fiyat" className="mono">
                          {fmtPrice(p.entryPrice)} → {fmtPrice(p.currentPrice)}
                        </td>
                        <td data-label="Büyüklük" className="mono">${Number(p.notionalUsd).toFixed(2)}</td>
                        <td data-label="SL / TP" className="mono">
                          {fmtPrice(p.trailingStop || p.stopLoss)} / {fmtPrice(p.takeProfit)}
                        </td>
                        <td data-label="Rejim">
                          <span className="badge badge-neutral">{REGIME_LABELS[p.regime] || p.regime} (%{p.confidenceScore})</span>
                        </td>
                        <td data-label="K/Z" className={`mono ${p.pnlUsd >= 0 ? 'text-bull' : 'text-bear'}`}>
                          {fmtUsd(p.pnlUsd)} ({p.rMultiple}R)
                        </td>
                        <td data-label="Kapat">
                          <button
                            type="button"
                            className="btn btn-bear btn-sm"
                            onClick={() => handleClosePosition(p.id)}
                            disabled={busyAction !== ''}
                          >
                            Kapat
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="card">
            <div className="card-header">
              <h3 className="card-title">Kapanan İşlemler & Deneyim Defteri ({closedPositions.length})</h3>
            </div>
            {closedPositions.length === 0 ? (
              <p className="text-muted" style={{ margin: 0 }}>
                Henüz kapanmış paper işlem bulunmuyor. İşlemler SL, TP, Trailing Stop veya teknik dönüş sinyali ile kapandığında burada tüm istatistikleri ve öğrenme verileriyle arşivlenir.
              </p>
            ) : (
              <div tabindex="0" role="region" aria-labelledby="closed-pos-cap" className="table-wrapper">
                <table className="data-table">
                  <caption id="closed-pos-cap">Kapanmış paper trading işlemleri ve deneyim kayıtları</caption>
                  <thead>
                    <tr>
                      <th>Parite</th>
                      <th>Yön / Versiyon</th>
                      <th>Giriş → Çıkış</th>
                      <th>Rejim</th>
                      <th>Çıkış Nedeni</th>
                      <th>Net K/Z (Komisyon Düş.)</th>
                      <th>R-Katı</th>
                      <th>Kapanış</th>
                    </tr>
                  </thead>
                  <tbody>
                    {closedPositions.map((p) => (
                      <tr key={p.id}>
                        <th>{p.symbol}</th>
                        <td data-label="Yön">
                          <span className={`badge ${p.side === 'LONG' ? 'badge-bull' : 'badge-bear'}`}>{p.side}</span>{' '}
                          <span className="text-muted mono">v{p.strategyVersion}</span>
                        </td>
                        <td data-label="Fiyat" className="mono">
                          {fmtPrice(p.entryPrice)} → {fmtPrice(p.exitPrice)}
                        </td>
                        <td data-label="Rejim">{REGIME_LABELS[p.regime] || p.regime}</td>
                        <td data-label="Çıkış">
                          <span className="badge badge-neutral">{p.exitReason}</span>
                        </td>
                        <td data-label="Net K/Z" className={`mono ${p.pnlUsd >= 0 ? 'text-bull' : 'text-bear'}`}>
                          {fmtUsd(p.pnlUsd)} ({p.pnlPct}%)
                        </td>
                        <td data-label="R-Katı" className={`mono ${p.rMultiple >= 0 ? 'text-bull' : 'text-bear'}`}>
                          {p.rMultiple}R
                        </td>
                        <td data-label="Tarih" className="mono text-muted">{fmtDate(p.closedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* TAB 3: SELF-IMPROVEMENT & WALK-FORWARD OPTIMIZATION */}
      <section role="tabpanel" aria-labelledby="tab-learning" hidden={activeTab !== 'learning'}>
        <div className="panel-inner">
          <div className="two-col">
            <div className="card">
              <div className="card-header">
                <h2 className="card-title">
                  <Sparkles size={18} aria-hidden="true" />
                  Walk-Forward Optimizasyon Laboratuvarı (Overfitting Korumalı)
                </h2>
              </div>
              <p className="text-muted" style={{ marginTop: 0, fontSize: '0.86rem' }}>
                Gerçek geçmiş borsa mumlarını kronolojik olarak <strong>%70 Eğitim (In-Sample)</strong> ve <strong>%30 Kör Doğrulama (Out-of-Sample)</strong> pencerelerine böler. Sadece komisyon (%0.10) + kayma (%0.04) sonrası Out-of-Sample testini geçen aday ağırlıklar onaylanır.
              </p>

              <form onSubmit={handleRunWalkForward} className="form-grid" style={{ marginBottom: 14 }}>
                <div className="field">
                  <label htmlFor="wf-symbol">Test Paritesi</label>
                  <select id="wf-symbol" value={wfSymbol} onChange={(e) => setWfSymbol(e.target.value)}>
                    {(botConfig?.symbols || DEFAULT_SYMBOLS).map((s) => (
                      <option key={s} value={s}>{s}</option>
                    ))}
                  </select>
                </div>
                <div className="field">
                  <label htmlFor="wf-tf">Zaman Dilimi (Çoklu TF + 1g Uyum)</label>
                  <select id="wf-tf" value={wfTimeframe} onChange={(e) => setWfTimeframe(e.target.value)}>
                    <option value="4h">4 Saatlik (1800 mum · ~300 gün · Önerilen)</option>
                    <option value="1h">1 Saatlik (1400 mum · ~58 gün)</option>
                    <option value="1d">Günlük (750 mum · ~2 Yıl)</option>
                  </select>
                </div>
                <div className="field" style={{ justifyContent: 'flex-end' }}>
                  <label className="checkbox-field">
                    <input
                      type="checkbox"
                      checked={wfApply}
                      onChange={(e) => setWfApply(e.target.checked)}
                    />
                    <span>OOS testini geçerse ağırlıkları uygula</span>
                  </label>
                </div>
                <div className="field" style={{ justifyContent: 'flex-end' }}>
                  <button type="submit" className="btn btn-primary" disabled={busyAction !== ''}>
                    <Brain size={15} aria-hidden="true" />
                    {busyAction === 'wf' ? 'Optimizasyon Çalışıyor...' : 'Walk-Forward Testi Başlat'}
                  </button>
                </div>
              </form>

              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', paddingTop: 10, borderTop: '1px solid var(--border)' }}>
                <button
                  type="button"
                  className="btn btn-bull"
                  onClick={handleRunExperienceLearn}
                  disabled={busyAction !== ''}
                >
                  <Sliders size={15} aria-hidden="true" />
                  {busyAction === 'learn' ? 'Analiz Ediliyor...' : 'Kapanan Paper İşlemlerden Öğren (Bayesian)'}
                </button>
              </div>
            </div>

            <div className="card">
              <div className="card-header">
                <h3 className="card-title">Aktif Teknik Modül Ağırlıkları (Strateji v{botConfig?.strategyVersion || 4})</h3>
              </div>
              <div className="module-list">
                {Object.entries(MODULE_LABELS).map(([k, label]) => {
                  const curr = Number(activeWeights?.[k] ?? DEFAULT_WEIGHTS[k]);
                  const base = DEFAULT_WEIGHTS[k];
                  const diffPct = (curr - base) * 100;
                  return (
                    <div key={k} className="module-item">
                      <div className="module-item-head">
                        <span>{label}</span>
                        <span className="mono">
                          %{(curr * 100).toFixed(1)}{' '}
                          <span className={diffPct > 0.2 ? 'text-bull' : diffPct < -0.2 ? 'text-bear' : 'text-muted'}>
                            ({diffPct >= 0 ? '+' : ''}{diffPct.toFixed(1)}%)
                          </span>
                        </span>
                      </div>
                      <div className="bar-track">
                        <div className="bar-fill" style={{ width: `${Math.min(100, curr * 260)}%` }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="card">
            <div className="card-header">
              <h3 className="card-title">Kendi Kendini Geliştirme & Denetim Geçmişi</h3>
            </div>
            {learningCycles.length === 0 ? (
              <p className="text-muted" style={{ margin: 0 }}>
                Henüz bir öğrenme veya Walk-Forward testi çalıştırılmadı. Yukarıdan hemen 1200 mumluk gerçek geçmiş veriyle ilk v4 Walk-Forward doğrulamanızı başlatabilirsiniz.
              </p>
            ) : (
              <div tabIndex={0} role="region" aria-labelledby="learn-cap" className="table-wrapper">
                <table className="data-table">
                  <caption id="learn-cap">Öğrenme döngüleri ve Walk-Forward doğrulama kayıtları</caption>
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>Tür & Parite</th>
                      <th>Örneklem</th>
                      <th>In-Sample (Eğitim)</th>
                      <th>Out-of-Sample (Kör Test)</th>
                      <th>Overfit Koruması</th>
                      <th>Özet</th>
                    </tr>
                  </thead>
                  <tbody>
                    {learningCycles.map((c) => (
                      <tr key={c.id}>
                        <th className="mono">#{c.cycleNumber}</th>
                        <td data-label="Tür">
                          <span className="badge badge-accent">
                            {c.type === 'WALK_FORWARD_OPTIMIZATION' ? 'Walk-Forward' : 'Bayesian Deneyim'}
                          </span>
                          <div className="mono text-muted" style={{ fontSize: '0.75rem', marginTop: 3 }}>
                            {c.symbol} • v{c.previousVersion}→v{c.newVersion}
                          </div>
                        </td>
                        <td data-label="Örneklem" className="mono">{c.sampleSize}</td>
                        <td data-label="In-Sample" className="mono">
                          PF {c.inSampleMetrics?.profitFactor ?? '—'} · Sh {c.inSampleMetrics?.sharpeRatio ?? '—'} · DD %{c.inSampleMetrics?.maxDrawdownPct ?? '—'}
                        </td>
                        <td data-label="Out-of-Sample" className="mono">
                          {c.type === 'WALK_FORWARD_OPTIMIZATION'
                            ? `PF ${c.outOfSampleMetrics?.profitFactor ?? '—'} · Sh ${c.outOfSampleMetrics?.sharpeRatio ?? '—'} · DD %${c.outOfSampleMetrics?.maxDrawdownPct ?? '—'}`
                            : 'Canlı Deneyim'}
                        </td>
                        <td data-label="Sonuç">
                          {c.overfitPassed ? (
                            <span className="badge badge-bull">
                              <CheckCircle2 size={13} /> {c.applied ? 'GEÇTİ & UYGULANDI' : 'GEÇTİ'}
                            </span>
                          ) : (
                            <span className="badge badge-warn">
                              <XCircle size={13} /> REDDEDİLDİ (KORUNDU)
                            </span>
                          )}
                        </td>
                        <td data-label="Özet" style={{ maxWidth: 340 }}>{c.summary}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* TAB 4: 1-YEAR LIVE-TRADE READINESS SCORECARD */}
      <section role="tabpanel" aria-labelledby="tab-readiness" hidden={activeTab !== 'readiness'}>
        <div className="panel-inner">
          <div className="card">
            <div className="card-header">
              <div>
                <h2 className="card-title">
                  <ShieldCheck size={20} aria-hidden="true" />
                  1 Yıllık Gerçek Trade Karar Karnesi — {readiness.verdict}
                </h2>
                <p className="text-muted" style={{ margin: '6px 0 0', fontSize: '0.88rem' }}>
                  {readiness.recommendation}
                </p>
              </div>
              <div style={{ textAlign: 'right' }}>
                <div className="kpi-value mono" style={{ margin: 0 }}>{readiness.overallScore} / 100</div>
                <span className="text-muted mono" style={{ fontSize: '0.8rem' }}>
                  Hedef Süre İlerlemesi: %{readiness.progressPct} ({readiness.elapsedDays}/{readiness.targetDays} gün)
                </span>
              </div>
            </div>

            <div className="bar-track" style={{ height: 12, marginBottom: 16 }}>
              <div
                className={`bar-fill ${readiness.overallScore >= 80 ? 'bar-fill-bull' : readiness.overallScore >= 50 ? 'bar-fill-warn' : ''}`}
                style={{ width: `${Math.max(3, readiness.overallScore)}%` }}
              />
            </div>

            <div className="pillar-grid">
              {readiness.pillars.map((p) => (
                <div key={p.id} className="pillar-card">
                  <div className="pillar-head">
                    <strong>{p.label}</strong>
                    {p.passed ? (
                      <span className="badge badge-bull"><CheckCircle2 size={13} /> SAĞLANDI</span>
                    ) : (
                      <span className="badge badge-neutral"><AlertTriangle size={13} /> BEKLENİYOR</span>
                    )}
                  </div>
                  <div className="mono" style={{ fontSize: '0.86rem' }}>
                    Mevcut: <strong>{p.current}</strong>
                  </div>
                  <div className="text-muted mono" style={{ fontSize: '0.78rem' }}>
                    Hedef Eşik: {p.target}
                  </div>
                  <div className="bar-track">
                    <div
                      className={`bar-fill ${p.passed ? 'bar-fill-bull' : 'bar-fill-warn'}`}
                      style={{ width: `${Math.max(2, p.score)}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* TAB 5: STRATEGY & RISK SETTINGS */}
      <section role="tabpanel" aria-labelledby="tab-settings" hidden={activeTab !== 'settings'}>
        <div className="panel-inner">
          <div className="card">
            <div className="card-header">
              <h2 className="card-title">
                <Settings size={18} aria-hidden="true" />
                Paper Trading & Risk Yönetimi Kuralları
              </h2>
            </div>

            <form onSubmit={handleSaveSettings}>
              <div className="form-grid">
                <div className="field">
                  <label htmlFor="botName">Bot Adı</label>
                  <input
                    id="botName"
                    value={formState.botName}
                    onChange={(e) => setFormState({ ...formState, botName: e.target.value })}
                    maxLength={80}
                  />
                </div>
                <div className="field">
                  <label htmlFor="symbolsText">Takip Edilen Pariteler (virgülle)</label>
                  <input
                    id="symbolsText"
                    value={formState.symbolsText}
                    onChange={(e) => setFormState({ ...formState, symbolsText: e.target.value })}
                    placeholder="BTCUSDT, ETHUSDT, SOLUSDT"
                  />
                </div>
                <div className="field">
                  <label htmlFor="riskPct">İşlem Başı Sermaye Riski (%)</label>
                  <input
                    id="riskPct"
                    type="number"
                    step="0.25"
                    min="0.25"
                    max="5"
                    value={formState.riskPerTradePct}
                    onChange={(e) => setFormState({ ...formState, riskPerTradePct: e.target.value })}
                  />
                </div>
                <div className="field">
                  <label htmlFor="maxPos">Maks. Eşzamanlı Açık Pozisyon</label>
                  <input
                    id="maxPos"
                    type="number"
                    min="1"
                    max="10"
                    value={formState.maxOpenPositions}
                    onChange={(e) => setFormState({ ...formState, maxOpenPositions: e.target.value })}
                  />
                </div>
                <div className="field">
                  <label htmlFor="maxDd">Maks. Çekilme Sigortası (Circuit Breaker %)</label>
                  <input
                    id="maxDd"
                    type="number"
                    min="5"
                    max="40"
                    value={formState.maxDrawdownLimitPct}
                    onChange={(e) => setFormState({ ...formState, maxDrawdownLimitPct: e.target.value })}
                  />
                </div>
                <div className="field">
                  <label htmlFor="minRR">Minimum Risk/Ödül Oranı (R:R)</label>
                  <input
                    id="minRR"
                    type="number"
                    step="0.1"
                    min="1.2"
                    max="5"
                    value={formState.minRiskReward}
                    onChange={(e) => setFormState({ ...formState, minRiskReward: e.target.value })}
                  />
                </div>
                <div className="field">
                  <label htmlFor="minConf">Minimum Teknik Güven Eşiği (45-92)</label>
                  <input
                    id="minConf"
                    type="number"
                    min="45"
                    max="92"
                    value={formState.minConfidenceScore}
                    onChange={(e) => setFormState({ ...formState, minConfidenceScore: e.target.value })}
                  />
                </div>
                <div className="field">
                  <label htmlFor="targetDays">Hedef Paper Test Süresi (Gün)</label>
                  <input
                    id="targetDays"
                    type="number"
                    min="30"
                    max="1095"
                    value={formState.targetEvaluationDays}
                    onChange={(e) => setFormState({ ...formState, targetEvaluationDays: e.target.value })}
                  />
                </div>
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, alignItems: 'center', marginTop: 16 }}>
                <label className="checkbox-field">
                  <input
                    type="checkbox"
                    checked={formState.autoLearnEnabled}
                    onChange={(e) => setFormState({ ...formState, autoLearnEnabled: e.target.checked })}
                  />
                  <span>Her 8 kapanan işlemden sonra otomatik Bayesian ağırlık öğrenmesini çalıştır</span>
                </label>

                <button type="submit" className="btn btn-primary" disabled={busyAction !== ''}>
                  {busyAction === 'save' ? 'Kaydediliyor...' : 'Ayarları Kaydet'}
                </button>
              </div>
            </form>
          </div>

          <div className="card">
            <h3 className="card-title" style={{ marginBottom: 8 }}>Kendi Bilgisayarınızda veya VPS Sunucuda 7/24 Çalıştırma</h3>
            <p className="text-muted" style={{ margin: 0, fontSize: '0.86rem' }}>
              Aynı teknik analiz ve öğrenme motorunu isterseniz kendi sunucunuzda da kesintisiz çalıştırabilirsiniz:
            </p>
            <pre className="code-block mono">
{`# Tek seferlik canlı çoklu zaman dilimi tarama:
npm run bot:cli -- --once

# 7/24 her 15 dakikada bir otomatik paper trading ve öğrenme döngüsü:
npm run bot:cli -- --interval-min=15`}
            </pre>
          </div>
        </div>
      </section>
    </div>
  );
}
