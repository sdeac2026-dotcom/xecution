import { Component, type ReactNode } from 'react';
import type { ParamSpec } from '../strategies/types';

export function Pill({ tone, children }: { tone?: 'ok' | 'warn' | 'bad' | 'muted' | 'accent'; children: ReactNode }) {
  return <span className={`pill pill-${tone ?? 'muted'}`}>{children}</span>;
}

export function Stat({ label, value, sub, tone, small }: { label: string; value: ReactNode; sub?: ReactNode; tone?: 'ok' | 'warn' | 'bad'; small?: boolean }) {
  return (
    <div className={`stat ${small ? 'stat-small' : ''} ${tone ? `stat-${tone}` : ''}`}>
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {sub ? <div className="stat-sub">{sub}</div> : null}
    </div>
  );
}

export function Card({ title, right, children, className }: { title?: ReactNode; right?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`card ${className ?? ''}`}>
      {title || right ? (
        <header className="card-head">
          <h3>{title}</h3>
          {right ? <div className="card-right">{right}</div> : null}
        </header>
      ) : null}
      {children}
    </section>
  );
}

export function Table<T extends Record<string, unknown>>({ rows, columns, empty }: { rows: T[]; columns: Array<{ key: keyof T & string; label: string; render?: (row: T) => ReactNode; align?: 'right' | 'left' }>; empty?: string }) {
  if (!rows.length) return <div className="empty">{empty ?? 'Nothing to show.'}</div>;
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key} className={c.align === 'right' ? 'num' : ''}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {columns.map((c) => (
                <td key={c.key} className={c.align === 'right' ? 'num' : ''}>
                  {c.render ? c.render(r) : String(r[c.key] ?? '')}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Inline SVG line chart for price history. */
export function Sparkline({ values, width = 160, height = 40 }: { values: number[]; width?: number; height?: number }) {
  if (values.length < 2) return <svg width={width} height={height} className="spark" aria-hidden />;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || 1;
  const pts = values.map((v, i) => `${(i / (values.length - 1)) * width},${height - ((v - min) / range) * (height - 4) - 2}`);
  const up = values[values.length - 1]! >= values[0]!;
  return (
    <svg width={width} height={height} className={`spark ${up ? 'up' : 'down'}`} viewBox={`0 0 ${width} ${height}`} aria-hidden>
      <polyline points={pts.join(' ')} fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

/** Equity curve versus benchmark, with a drawdown-shaded area. */
export function EquityChart({ series, height = 220 }: { series: Array<{ name: string; values: number[]; color: string }>; height?: number }) {
  const width = 720;
  const all = series.flatMap((s) => s.values);
  if (all.length < 2) return <div className="empty">Not enough data.</div>;
  const min = Math.min(...all);
  const max = Math.max(...all);
  const range = max - min || 1;
  const n = Math.max(...series.map((s) => s.values.length));
  const path = (vals: number[]) => vals.map((v, i) => `${(i / (n - 1)) * width},${height - ((v - min) / range) * (height - 8) - 4}`).join(' ');
  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="equity" preserveAspectRatio="none" role="img" aria-label="Equity curve">
      {[0.25, 0.5, 0.75].map((f) => (
        <line key={f} x1={0} x2={width} y1={height * f} y2={height * f} className="grid" />
      ))}
      {series.map((s) => (
        <polyline key={s.name} points={path(s.values)} fill="none" stroke={s.color} strokeWidth="1.8" />
      ))}
    </svg>
  );
}

export function Field({ spec, value, onChange }: { spec: ParamSpec; value: unknown; onChange: (v: unknown) => void }) {
  const label = <label className="field-label">{spec.label}</label>;
  if (spec.type === 'select' && spec.options) {
    return (
      <label className="field">
        {label}
        <select value={String(value ?? '')} onChange={(e) => onChange(e.target.value)}>
          {spec.options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
    );
  }
  const numeric = spec.type === 'number' || spec.type === 'percent' || spec.type === 'money';
  return (
    <label className="field">
      {label}
      <input
        type={numeric ? 'number' : 'text'}
        value={value === undefined || value === null ? '' : String(value)}
        step={spec.step ?? (numeric ? 'any' : undefined)}
        min={spec.min}
        max={spec.max}
        onChange={(e) => onChange(numeric ? (e.target.value === '' ? '' : Number(e.target.value)) : e.target.value)}
      />
      {spec.help ? <span className="field-help">{spec.help}</span> : null}
    </label>
  );
}

export function fmt(n: number | string | undefined, dp = 2): string {
  if (n === undefined || n === null || n === '') return '—';
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  return v.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
}

export function fmtPct(n: number | string | undefined, dp = 2, signed = true): string {
  if (n === undefined || n === null || n === '') return '—';
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  const s = v > 0 && signed ? '+' : '';
  return `${s}${v.toFixed(dp)}%`;
}

export function fmtMs(n: number): string {
  return n < 1 ? `${(n * 1000).toFixed(0)}µs` : `${n.toFixed(1)}ms`;
}

export function timeAgo(ts: number, now = Date.now()): string {
  if (!ts) return 'never';
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

export class ErrorBoundary extends Component<{ children: ReactNode }, { error: string | null }> {
  override state = { error: null as string | null };
  static getDerivedStateFromError(err: unknown) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  override render() {
    if (this.state.error) {
      return (
        <div className="card error-card">
          <h3>Something went wrong</h3>
          <p>{this.state.error}</p>
          <button className="btn" onClick={() => this.setState({ error: null })}>
            Try again
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
