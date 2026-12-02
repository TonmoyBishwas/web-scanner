import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { V3Outcome, V3StatusResponse } from './receive-v3';
import { lastStatusCheck, recheckAfterTimeout, watchReturns } from './receive-v3-recheck';

/**
 * 02/12 (Mevaser): Bnei Darom 2608060 / 2608133 showed "not confirmed by
 * Priority, the office was notified" although GR26000260 / GR26000281 were
 * already in Supabase: the page was hidden (back in WhatsApp) when the GR
 * arrived and, back on screen after the 120 s deadline, declared the timeout
 * on a read from before it was hidden.
 */

const status = (outcome: V3Outcome, extra: Partial<V3StatusResponse> = {}): V3StatusResponse => ({
  ok: true,
  erp: 'priority',
  form_status: 'done',
  outcome,
  docno: outcome === 'success' || outcome === 'partial' ? 'GR26000281' : null,
  office_lines: outcome === 'partial' ? 1 : null,
  submitted_at: '2026-12-01T11:44:12.173Z',
  ...extra,
});

describe('lastStatusCheck: one more read before the timeout', () => {
  it('the receipt found on that read wins (2608133: GR26000281 synced while the page was hidden)', async () => {
    const fetch = vi.fn().mockResolvedValue(status('success'));
    expect(await lastStatusCheck(fetch)).toEqual({ outcome: 'success', res: status('success') });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('partial keeps the office line count', async () => {
    const r = await lastStatusCheck(async () => status('partial'));
    expect(r.outcome).toBe('partial');
    expect(r.res?.office_lines).toBe(1);
  });

  it('failed and a server-side timeout are passed through', async () => {
    expect((await lastStatusCheck(async () => status('failed'))).outcome).toBe('failed');
    expect((await lastStatusCheck(async () => status('timeout'))).outcome).toBe('timeout');
  });

  it('still pending, no answer or a thrown read → the timeout, without a receipt', async () => {
    expect(await lastStatusCheck(async () => status('pending'))).toEqual({ outcome: 'timeout', res: null });
    expect(await lastStatusCheck(async () => null)).toEqual({ outcome: 'timeout', res: null });
    expect(await lastStatusCheck(() => Promise.reject(new Error('offline')))).toEqual({ outcome: 'timeout', res: null });
  });
});

describe('recheckAfterTimeout: the timeout on screen, the page is back', () => {
  it('success / partial → switch, with the read (GR number, office lines)', async () => {
    expect(await recheckAfterTimeout(async () => status('success'))).toEqual({ outcome: 'success', res: status('success') });
    expect(await recheckAfterTimeout(async () => status('partial'))).toEqual({ outcome: 'partial', res: status('partial') });
  });

  it('anything else keeps the timeout', async () => {
    for (const o of ['pending', 'timeout', 'failed'] as const) {
      expect(await recheckAfterTimeout(async () => status(o))).toBeNull();
    }
    expect(await recheckAfterTimeout(async () => null)).toBeNull();
    expect(await recheckAfterTimeout(() => Promise.reject(new Error('offline')))).toBeNull();
  });
});

describe('watchReturns: every return to the page', () => {
  const setup = () => {
    const doc = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
    const win = new EventTarget();
    const onReturn = vi.fn();
    const stop = watchReturns(doc, win, onReturn);
    return { doc, win, onReturn, stop };
  };

  it('visible again, pageshow and focus each call back; hidden does not', () => {
    const { doc, win, onReturn } = setup();
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(onReturn).not.toHaveBeenCalled();
    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(onReturn).toHaveBeenCalledTimes(1);
    win.dispatchEvent(new Event('pageshow'));
    win.dispatchEvent(new Event('focus'));
    expect(onReturn).toHaveBeenCalledTimes(3);
  });

  it('stop removes every listener', () => {
    const { doc, win, onReturn, stop } = setup();
    stop();
    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    win.dispatchEvent(new Event('pageshow'));
    win.dispatchEvent(new Event('focus'));
    expect(onReturn).not.toHaveBeenCalled();
  });
});

describe('useStatusFlow wiring (source guard: the hook has no DOM test here)', () => {
  const src = readFileSync(path.resolve(__dirname, '../components/receive/v3/StatusScreen.tsx'), 'utf8');

  it('never declares the timeout without the last read', () => {
    expect(src).not.toMatch(/showFinal\('timeout'/);
    expect(src).not.toMatch(/endStep2\('timeout'/);
    expect(src.match(/await lastStatusCheck\(fetchRef\.current\)/g)).toHaveLength(2);
  });

  it('re-reads on return while the timeout is on screen, and switches through the existing final state', () => {
    expect(src).toMatch(/const timeoutShown = erp !== 'none' && sx\.final && outcome === 'timeout'/);
    expect(src).toMatch(/watchReturns\(document, window,/);
    expect(src).toMatch(/recheckAfterTimeout\(fetchRef\.current\)[\s\S]{0,300}showFinal\(hit\.outcome, hit\.res, false\)/);
  });
});
