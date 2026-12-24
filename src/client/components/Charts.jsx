import React from 'react';

function fmtPrice(p) {
  if (!Number.isFinite(p)) return '0';
  if (p >= 1000) return p.toLocaleString('en-US', { maximumFractionDigits: 2 });
  if (p >= 1) return p.toFixed(3);
  return p.toFixed(5);
}

/**
 * Lightweight crisp SVG candlestick + support/resistance + SL/TP chart.
 */
export function CandlestickChart({ candles = [], tradePlan, supportResistance, symbol }) {
  if (!candles || candles.length < 5) {
    return (
      <div className="chart-empty">
        Grafik için canlı mum verisi bekleniyor...
      </div>
    );
  }

  const width = 760;
  const height = 250;
  const pad = { top: 18, right: 68, bottom: 26, left: 12 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const highs = candles.map((c) => c.high);
  const lows = candles.map((c) => c.low);
  const minP = Math.min(...lows) * 0.997;
  const maxP = Math.max(...highs) * 1.003;
  const range = Math.max(maxP - minP, 1e-8);

  const yOf = (price) => pad.top + ((maxP - price) / range) * plotH;
  const xStep = plotW / candles.length;
  const bodyW = Math.max(3, Math.min(11, xStep * 0.62));

  // Simple 10-bar & 24-bar moving averages overlay
  const closes = candles.map((c) => c.close);
  const maPath = (period) => {
    const pts = [];
    let sum = 0;
    for (let i = 0; i < closes.length; i++) {
      sum += closes[i];
      if (i >= period) sum -= closes[i - period];
      if (i >= period - 1) {
        const x = pad.left + (i + 0.5) * xStep;
        const y = yOf(sum / period);
        pts.push(`${pts.length === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`);
      }
    }
    return pts.join(' ');
  };

  const gridLevels = [0, 0.25, 0.5, 0.75, 1].map((t) => maxP - t * range);
  const srSup = supportResistance?.nearestSupport;
  const srRes = supportResistance?.nearestResistance;

  return (
    <div className="svg-chart-shell">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="svg-chart"
        role="img"
        aria-label={`${symbol} son 48 saatlik mum grafiği ve teknik seviyeler`}
      >
        {/* Horizontal price grid */}
        {gridLevels.map((lvl, idx) => {
          const y = yOf(lvl);
          return (
            <g key={idx}>
              <line
                x1={pad.left}
                x2={width - pad.right}
                y1={y}
                y2={y}
                className="chart-grid-line"
              />
              <text x={width - pad.right + 6} y={y + 4} className="chart-axis-text">
                {fmtPrice(lvl)}
              </text>
            </g>
          );
        })}

        {/* Support & Resistance dashed lines if within visible range */}
        {srSup && srSup >= minP && srSup <= maxP && (
          <g>
            <line
              x1={pad.left}
              x2={width - pad.right}
              y1={yOf(srSup)}
              y2={yOf(srSup)}
              className="chart-support-line"
            />
            <text x={pad.left + 6} y={yOf(srSup) - 4} className="chart-tag-bull">
              Destek {fmtPrice(srSup)}
            </text>
          </g>
        )}
        {srRes && srRes >= minP && srRes <= maxP && (
          <g>
            <line
              x1={pad.left}
              x2={width - pad.right}
              y1={yOf(srRes)}
              y2={yOf(srRes)}
              className="chart-resistance-line"
            />
            <text x={pad.left + 6} y={yOf(srRes) - 4} className="chart-tag-bear">
              Direnç {fmtPrice(srRes)}
            </text>
          </g>
        )}

        {/* Trade plan SL/TP markers if inside viewport */}
        {tradePlan?.stopLoss && tradePlan.stopLoss >= minP && tradePlan.stopLoss <= maxP && (
          <line
            x1={pad.left}
            x2={width - pad.right}
            y1={yOf(tradePlan.stopLoss)}
            y2={yOf(tradePlan.stopLoss)}
            className="chart-sl-line"
          />
        )}
        {tradePlan?.takeProfit && tradePlan.takeProfit >= minP && tradePlan.takeProfit <= maxP && (
          <line
            x1={pad.left}
            x2={width - pad.right}
            y1={yOf(tradePlan.takeProfit)}
            y2={yOf(tradePlan.takeProfit)}
            className="chart-tp-line"
          />
        )}

        {/* Candles */}
        {candles.map((c, i) => {
          const x = pad.left + (i + 0.5) * xStep;
          const bull = c.close >= c.open;
          const yHigh = yOf(c.high);
          const yLow = yOf(c.low);
          const yOpen = yOf(c.open);
          const yClose = yOf(c.close);
          const top = Math.min(yOpen, yClose);
          const h = Math.max(1.5, Math.abs(yClose - yOpen));
          return (
            <g key={c.time || i}>
              <line
                x1={x}
                x2={x}
                y1={yHigh}
                y2={yLow}
                className={bull ? 'candle-wick-bull' : 'candle-wick-bear'}
              />
              <rect
                x={x - bodyW / 2}
                y={top}
                width={bodyW}
                height={h}
                rx="1"
                className={bull ? 'candle-body-bull' : 'candle-body-bear'}
              />
            </g>
          );
        })}

        {/* Fast and slow MA lines */}
        <path d={maPath(9)} className="chart-ma-fast" fill="none" />
        <path d={maPath(21)} className="chart-ma-slow" fill="none" />
      </svg>
      <div className="chart-legend">
        <span><i className="dot dot-fast" /> MA9</span>
        <span><i className="dot dot-slow" /> MA21</span>
        <span><i className="dot dot-bull" /> Destek / TP</span>
        <span><i className="dot dot-bear" /> Direnç / SL</span>
      </div>
    </div>
  );
}

/**
 * Equity Curve SVG Chart for long-term paper trading tracking.
 */
export function EquityCurveChart({ snapshots = [], initialCapital = 10000 }) {
  const points =
    snapshots.length > 1
      ? snapshots
      : [
          { equityUsd: initialCapital, recordedAt: new Date().toISOString() },
          { equityUsd: initialCapital, recordedAt: new Date().toISOString() },
        ];

  const width = 760;
  const height = 210;
  const pad = { top: 18, right: 64, bottom: 26, left: 14 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const vals = points.map((p) => Number(p.equityUsd || initialCapital));
  const minV = Math.min(initialCapital * 0.98, ...vals) * 0.995;
  const maxV = Math.max(initialCapital * 1.02, ...vals) * 1.005;
  const range = Math.max(maxV - minV, 1);

  const xOf = (i) => pad.left + (i / Math.max(points.length - 1, 1)) * plotW;
  const yOf = (v) => pad.top + ((maxV - v) / range) * plotH;

  const linePath = points
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(Number(p.equityUsd || initialCapital)).toFixed(1)}`)
    .join(' ');

  const areaPath = `${linePath} L${xOf(points.length - 1).toFixed(1)},${(height - pad.bottom).toFixed(1)} L${pad.left},${(height - pad.bottom).toFixed(1)} Z`;

  const lastVal = vals[vals.length - 1];
  const isPositive = lastVal >= initialCapital;
  const ticks = [maxV, (maxV + minV) / 2, minV];

  return (
    <div className="svg-chart-shell">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="svg-chart"
        role="img"
        aria-label="Paper trading portföy özsermaye eğrisi"
      >
        {ticks.map((t, i) => {
          const y = yOf(t);
          return (
            <g key={i}>
              <line x1={pad.left} x2={width - pad.right} y1={y} y2={y} className="chart-grid-line" />
              <text x={width - pad.right + 6} y={y + 4} className="chart-axis-text">
                ${Math.round(t).toLocaleString('en-US')}
              </text>
            </g>
          );
        })}

        {/* Baseline initial capital */}
        <line
          x1={pad.left}
          x2={width - pad.right}
          y1={yOf(initialCapital)}
          y2={yOf(initialCapital)}
          className="chart-baseline"
        />

        <path d={areaPath} className={isPositive ? 'equity-area-pos' : 'equity-area-neg'} />
        <path d={linePath} fill="none" className={isPositive ? 'equity-line-pos' : 'equity-line-neg'} />
      </svg>
    </div>
  );
}
