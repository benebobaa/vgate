/**
 * Results per day: bars stacked by outcome (one count axis), with manual results as a dashed line on the same axis.
 * Hand-written SVG: <title>/<desc> for screen readers, a legend (colour is never alone), a hover/focus tooltip and a
 * table view of the same numbers.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { Stats } from '../api/types.ts';
import { useI18n } from '../i18n/index.tsx';
import { STACK_ORDER } from '../lib/outcome.ts';
import { Button } from './ui.tsx';

type Day = Stats['daily'][number];

const COLORS: Record<(typeof STACK_ORDER)[number], string> = {
  passed: 'var(--chart-passed)',
  neutral: 'var(--chart-neutral)',
  attention: 'var(--chart-attention)',
  failed: 'var(--chart-failed)',
};

/** A "nice" axis maximum and step for counts (1, 2, 5 × 10^n). */
export function niceScale(max: number, ticks = 4): { max: number; step: number } {
  if (max <= 0) return { max: 4, step: 1 };
  const raw = max / ticks;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * pow).find((s) => s >= raw) ?? 10 * pow;
  const niceStep = Math.max(1, step);
  return { max: Math.ceil(max / niceStep) * niceStep, step: niceStep };
}

function total(day: Day): number {
  return day.passed + day.failed + day.attention + day.neutral;
}

export function DailyChart({ daily, days }: { daily: Day[]; days: number }) {
  const { t, fmt } = useI18n();
  const [asTable, setAsTable] = useState(false);
  const [hover, setHover] = useState<number | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const titleId = useId();
  const descId = useId();

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const observer = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w) setWidth(Math.max(260, Math.round(w)));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [asTable]);

  const height = width < 480 ? 180 : 220;
  const pad = { top: 12, right: 8, bottom: 26, left: 32 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;
  const scale = useMemo(() => niceScale(Math.max(1, ...daily.map((d) => Math.max(total(d), d.manual)))), [daily]);
  const slot = innerW / Math.max(1, daily.length);
  const barW = Math.max(2, Math.min(28, slot * 0.64));
  const y = (v: number) => pad.top + innerH - (v / scale.max) * innerH;
  const x = (i: number) => pad.left + slot * i + slot / 2;
  const labelEvery = Math.ceil(daily.length / Math.max(2, Math.floor(innerW / 64)));
  const ticks = Array.from({ length: Math.round(scale.max / scale.step) + 1 }, (_, i) => i * scale.step);

  const manualPath = daily
    .map((d, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(d.manual).toFixed(1)}`)
    .join(' ');
  const hovered = hover !== null ? daily[hover] : undefined;

  const legend = (
    <ul className="legend" aria-hidden={asTable ? undefined : true}>
      {STACK_ORDER.map((outcome) => (
        <li key={outcome}>
          <span className="legend__swatch" style={{ background: COLORS[outcome] }} />
          {t.outcome[outcome]}
        </li>
      ))}
      <li>
        <span className="legend__line" />
        {t.overview.manualLine}
      </li>
    </ul>
  );

  return (
    <div className="chart">
      <div className="chart__head">
        {legend}
        <Button size="sm" variant="ghost" onClick={() => setAsTable((v) => !v)} aria-pressed={asTable}>
          {asTable ? t.overview.showChart : t.overview.showTable}
        </Button>
      </div>
      {asTable ? (
        <div className="table-wrap" tabIndex={0}>
          <table className="table table--compact">
            <caption className="visually-hidden">{t.overview.chartTitle}</caption>
            <thead>
              <tr>
                <th scope="col">{t.overview.date}</th>
                {STACK_ORDER.map((o) => (
                  <th scope="col" key={o} className="num">
                    {t.outcome[o]}
                  </th>
                ))}
                <th scope="col" className="num">
                  {t.overview.manualLine}
                </th>
              </tr>
            </thead>
            <tbody>
              {daily.map((d) => (
                <tr key={d.date}>
                  <th scope="row">{fmt.date(d.date)}</th>
                  {STACK_ORDER.map((o) => (
                    <td key={o} className="num">
                      {fmt.number(d[o])}
                    </td>
                  ))}
                  <td className="num">{fmt.number(d.manual)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="chart__plot" ref={wrap} onMouseLeave={() => setHover(null)}>
          <svg width={width} height={height} role="img" aria-labelledby={`${titleId} ${descId}`}>
            <title id={titleId}>{t.overview.chartTitle}</title>
            <desc id={descId}>{t.overview.chartDesc(days)}</desc>
            {ticks.map((tick) => (
              <g key={tick}>
                <line
                  x1={pad.left}
                  x2={width - pad.right}
                  y1={y(tick)}
                  y2={y(tick)}
                  stroke="var(--chart-grid)"
                  strokeWidth={1}
                />
                <text x={pad.left - 8} y={y(tick)} dy="0.32em" textAnchor="end" className="chart__tick">
                  {fmt.number(tick)}
                </text>
              </g>
            ))}
            {daily.map((d, i) => {
              let acc = 0;
              const segments = STACK_ORDER.filter((o) => d[o] > 0);
              return (
                <g key={d.date} opacity={hover === null || hover === i ? 1 : 0.45}>
                  {segments.map((o, j) => {
                    const top = y(acc + d[o]);
                    const bottom = y(acc);
                    acc += d[o];
                    const isTop = j === segments.length - 1;
                    const h = Math.max(0, bottom - top - (j > 0 ? 2 : 0));
                    const r = isTop ? Math.min(4, barW / 2, h) : 0;
                    const x0 = x(i) - barW / 2;
                    // Only the data end (the top of the stack) is rounded; segments are parted by a 2px gap.
                    const path = `M${x0},${top + h} V${top + r} Q${x0},${top} ${x0 + r},${top} H${x0 + barW - r} Q${x0 + barW},${top} ${x0 + barW},${top + r} V${top + h} Z`;
                    return <path key={o} d={path} fill={COLORS[o]} />;
                  })}
                </g>
              );
            })}
            <path d={manualPath} fill="none" stroke="var(--chart-manual)" strokeWidth={2} strokeDasharray="5 4" />
            {hovered && hover !== null && (
              <circle
                cx={x(hover)}
                cy={y(hovered.manual)}
                r={4}
                fill="var(--chart-manual)"
                stroke="var(--surface)"
                strokeWidth={2}
              />
            )}
            {daily.map((d, i) =>
              i % labelEvery === 0 ? (
                <text key={d.date} x={x(i)} y={height - 8} textAnchor="middle" className="chart__tick">
                  {fmt.date(d.date)}
                </text>
              ) : null,
            )}
            {daily.map((d, i) => (
              <rect
                key={d.date}
                x={pad.left + slot * i}
                y={pad.top}
                width={slot}
                height={innerH}
                fill="transparent"
                onMouseEnter={() => setHover(i)}
              />
            ))}
          </svg>
          {hovered && hover !== null && (
            <div
              className="chart__tip"
              style={{
                left: Math.min(Math.max(x(hover), 90), width - 90),
                top: Math.max(0, y(Math.max(total(hovered), hovered.manual)) - 8),
              }}
            >
              <p className="chart__tip-date">{fmt.date(hovered.date)}</p>
              <dl>
                {[...STACK_ORDER].reverse().map((o) => (
                  <div key={o}>
                    <dt>
                      <span className="legend__swatch" style={{ background: COLORS[o] }} />
                      {t.outcome[o]}
                    </dt>
                    <dd>{fmt.number(hovered[o])}</dd>
                  </div>
                ))}
                <div>
                  <dt>
                    <span className="legend__line" />
                    {t.overview.manualLine}
                  </dt>
                  <dd>{fmt.number(hovered.manual)}</dd>
                </div>
              </dl>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
