/**
 * Decimal helpers for money on the hot path.
 *
 * All values are decimal strings (Big.js under the hood). Numbers never touch
 * JS floats between the strategy and the wire. Quantity rounding is always
 * *down* to the lot step, so a rounded quantity can never exceed the balance
 * the strategy asked to spend.
 */
import Big from 'big.js';

// Keep plain notation for any value exchanges will ever see.
Big.PE = 40;
Big.NE = -40;

type BigT = InstanceType<typeof Big>;

const cache = new Map<string, number>();

/** Number of decimal places implied by a step/tick string ("0.00100000" -> 3). */
export function decimalsOf(step: string): number {
  const hit = cache.get(step);
  if (hit !== undefined) return hit;
  const s = step.toLowerCase();
  if (s.includes('e')) {
    const mant = s.split('e')[0] ?? '0';
    const e = Number(s.split('e')[1] ?? '0');
    const d = (mant.split('.')[1] ?? '').length;
    const dec = Math.max(0, d - e);
    cache.set(step, dec);
    return dec;
  }
  const dec = (s.split('.')[1] ?? '').replace(/0+$/, '').length;
  cache.set(step, dec);
  return dec;
}

export function b(x: string | number | BigT): BigT {
  return x instanceof Big ? x : new Big(String(x));
}

export function add(a: string, c: string): string {
  return b(a).plus(c).toString();
}
export function sub(a: string, c: string): string {
  return b(a).minus(c).toString();
}
export function mul(a: string, c: string): string {
  return b(a).times(c).toString();
}
export function div(a: string, c: string): string {
  return b(a).div(c).toString();
}
export function cmp(a: string, c: string): -1 | 0 | 1 {
  return b(a).cmp(c) as -1 | 0 | 1;
}
export function gt(a: string, c: string): boolean {
  return b(a).gt(c);
}
export function gte(a: string, c: string): boolean {
  return b(a).gte(c);
}
export function lt(a: string, c: string): boolean {
  return b(a).lt(c);
}
export function lte(a: string, c: string): boolean {
  return b(a).lte(c);
}
export function isZero(a: string): boolean {
  return b(a).eq(0);
}
export function max(...xs: string[]): string {
  return xs.reduce<BigT>((m, x) => (b(x).gt(m) ? b(x) : m), b(xs[0] ?? 0)).toString();
}
export function min(...xs: string[]): string {
  return xs.reduce<BigT>((m, x) => (b(x).lt(m) ? b(x) : m), b(xs[0] ?? 0)).toString();
}
export function clamp(x: string, lo: string, hi: string): string {
  return min(max(x, lo), hi);
}

/** Round DOWN to a multiple of `step` and render with the step's precision. */
export function floorToStep(value: string, step: string): string {
  const s = b(step);
  if (s.lte(0)) return value;
  const steps = b(value).div(s).round(0, Big.roundDown);
  return steps.times(s).toFixed(decimalsOf(step));
}

/** Round a price to the tick. `mode`: down | up | nearest. */
export function roundPrice(price: string, tick: string, mode: 'down' | 'up' | 'nearest' = 'nearest'): string {
  const t = b(tick);
  if (t.lte(0)) return price;
  const rm = mode === 'down' ? Big.roundDown : mode === 'up' ? Big.roundUp : Big.roundHalfUp;
  return b(price).div(t).round(0, rm).times(t).toFixed(decimalsOf(tick));
}

/** Render with the precision of the reference step (no value change). */
export function formatStep(value: string, step: string): string {
  return b(value).toFixed(decimalsOf(step));
}

export function toFixed(value: string, dp: number): string {
  return b(value).toFixed(dp);
}

/** price * qty */
export function notional(price: string, qty: string): string {
  return mul(price, qty);
}

/** True when price*qty >= minNotional (or when there is no minimum). */
export function meetsMinNotional(price: string, qty: string, minNotional: string): boolean {
  if (!minNotional || isZero(minNotional)) return true;
  return gte(notional(price, qty), minNotional);
}

/** Percentage helper: pct("50", 10) -> "5". */
export function pctOf(value: string, pct: string): string {
  return mul(value, div(pct, '100'));
}

/** Relative difference in basis points of `a` vs `ref`. */
export function bpsDiff(a: string, ref: string): number {
  if (isZero(ref)) return Number.POSITIVE_INFINITY;
  return b(a).minus(ref).div(ref).times(10000).toNumber();
}

/** Simple return of `later` vs `earlier` as a JS number (research/backtest only). */
export function ret(later: number, earlier: number): number {
  return earlier === 0 ? 0 : later / earlier - 1;
}
