/**
 * A weekly trend: one or more series over the same weeks on one axis (never two scales). Lines for counts, bars for a
 * single amount (cost). Hand-written SVG with <title>/<desc>, a legend with each series' dash pattern (colour is
 * never the only cue), a hover tooltip and a table view of the same numbers.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { useI18n } from '../i18n/index.tsx';
import { niceScale } from './DailyChart.tsx';
import { Button } from './ui.tsx';

export interface Series {
  key: string;
  label: string;
  color: string;
  dash?: string;
}

export interface TrendRow {
  x: string;
  label: string;
  values: Record<string, number>;
}

export function TrendChart({
  rows,
  series,
  title,
  desc,
  kind = 'line',
  format,
  xHeader,
}: {
  rows: TrendRow[];
  series: Series[];
  title: string;
  desc: string;
  kind?: 'line' | 'bar';
  format: (n: number) => string;
  xHeader: string;
}) {
  const { t } = useI18n();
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

  const height = width < 480 ? 170 : 200;
  const pad = { top: 12, right: 12, bottom: 26, left: kind === 'bar' ? 52 : 32 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;
  const max = Math.max(0, ...rows.flatMap((r) => series.map((s) => r.values[s.key] ?? 0)));
  const scale = niceScale(Math.max(1, max));
  const slot = innerW / Math.max(1, rows.length);
  const x = (i: number) => pad.left + slot * i + slot / 2;
  const y = (v: number) => pad.top + innerH - (v / scale.max) * innerH;
  const ticks = Array.from({ length: Math.round(scale.max / scale.step) + 1 }, (_, i) => i * scale.step);
  const labelEvery = Math.ceil(rows.length / Math.max(2, Math.floor(innerW / 70)));
  const hovered = hover !== null ? rows[hover] : undefined;

  return (
    <div className="chart">
      <div className="chart__head">
        <ul className="legend" aria-hidden={asTable ? undefined : true}>
          {series.map((s) => (
            <li key={s.key}>
              {kind === 'bar' ? (
                <span className="legend__swatch" style={{ background: s.color }} />
              ) : (
                <svg width="18" height="8" aria-hidden="true">
                  <line x1="1" x2="17" y1="4" y2="4" stroke={s.color} strokeWidth="2.5" strokeDasharray={s.dash} />
                </svg>
              )}
              {s.label}
            </li>
          ))}
        </ul>
        <Button size="sm" variant="ghost" onClick={() => setAsTable((v) => !v)} aria-pressed={asTable}>
          {asTable ? t.overview.showChart : t.overview.showTable}
        </Button>
      </div>
      {asTable ? (
        <div className="table-wrap" tabIndex={0}>
          <table className="table table--compact">
            <caption className="visually-hidden">{title}</caption>
            <thead>
              <tr>
                <th scope="col">{xHeader}</th>
                {series.map((s) => (
                  <th key={s.key} scope="col" className="num">
                    {s.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.x}>
                  <th scope="row">{r.label}</th>
                  {series.map((s) => (
                    <td key={s.key} className="num">
                      {format(r.values[s.key] ?? 0)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="chart__plot" ref={wrap} onMouseLeave={() => setHover(null)}>
          <svg width={width} height={height} role="img" aria-labelledby={`${titleId} ${descId}`}>
            <title id={titleId}>{title}</title>
            <desc id={descId}>{desc}</desc>
            {ticks.map((tick) => (
              <g key={tick}>
                <line x1={pad.left} x2={width - pad.right} y1={y(tick)} y2={y(tick)} stroke="var(--chart-grid)" />
                <text x={pad.left - 8} y={y(tick)} dy="0.32em" textAnchor="end" className="chart__tick">
                  {format(tick)}
                </text>
              </g>
            ))}
            {hover !== null && (
              <line x1={x(hover)} x2={x(hover)} y1={pad.top} y2={pad.top + innerH} stroke="var(--line-strong)" />
            )}
            {kind === 'bar'
              ? series.map((s) =>
                  rows.map((r, i) => {
                    const v = r.values[s.key] ?? 0;
                    const w = Math.max(2, Math.min(28, slot * 0.6));
                    const h = Math.max(0, y(0) - y(v));
                    const top = y(v);
                    const rr = Math.min(4, w / 2, h);
                    const x0 = x(i) - w / 2;
                    return v > 0 ? (
                      <path
                        key={`${s.key}-${r.x}`}
                        d={`M${x0},${top + h} V${top + rr} Q${x0},${top} ${x0 + rr},${top} H${x0 + w - rr} Q${x0 + w},${top} ${x0 + w},${top + rr} V${top + h} Z`}
                        fill={s.color}
                        opacity={hover === null || hover === i ? 1 : 0.45}
                      />
                    ) : null;
                  }),
                )
              : series.map((s) => (
                  <g key={s.key}>
                    <path
                      d={rows
                        .map((r, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(r.values[s.key] ?? 0).toFixed(1)}`)
                        .join(' ')}
                      fill="none"
                      stroke={s.color}
                      strokeWidth={2}
                      strokeDasharray={s.dash}
                      strokeLinejoin="round"
                    />
                    {hover !== null && rows[hover] && (
                      <circle
                        cx={x(hover)}
                        cy={y(rows[hover]?.values[s.key] ?? 0)}
                        r={4}
                        fill={s.color}
                        stroke="var(--surface)"
                        strokeWidth={2}
                      />
                    )}
                  </g>
                ))}
            {rows.map((r, i) =>
              i % labelEvery === 0 ? (
                <text key={r.x} x={x(i)} y={height - 8} textAnchor="middle" className="chart__tick">
                  {r.label}
                </text>
              ) : null,
            )}
            {rows.map((r, i) => (
              <rect
                key={r.x}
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
            <div className="chart__tip" style={{ left: Math.min(Math.max(x(hover), 90), width - 90), top: pad.top }}>
              <p className="chart__tip-date">
                {xHeader} {hovered.label}
              </p>
              <dl>
                {series.map((s) => (
                  <div key={s.key}>
                    <dt>
                      <span className="legend__swatch" style={{ background: s.color }} />
                      {s.label}
                    </dt>
                    <dd>{format(hovered.values[s.key] ?? 0)}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
