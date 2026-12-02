/**
 * Receive form v3 status screen: the two re-reads that keep a finished
 * Priority receipt from showing as "not confirmed" (02/12, Mevaser).
 *
 * After "אישור ושליחה" the page sends the worker back to WhatsApp, so the
 * tab is hidden and its 3 s poll freezes. Bnei Darom 2608060 (29/11,
 * GR26000260) and 2608133 (01/12, GR26000281): the GR reached Supabase a few
 * seconds after the page was hidden; when the worker came back the 120 s
 * deadline had passed and the page declared the timeout on a read made
 * before it was hidden (01/12: 1.0 s after "visible", too soon for any new
 * request), never asking again.
 *
 *   1. `lastStatusCheck`: once the deadline has passed, read the status once
 *      more before declaring the timeout.
 *   2. `recheckAfterTimeout` + `watchReturns`: with the timeout on screen,
 *      every return to the page (visibilitychange → visible, pageshow, focus)
 *      reads it again; a receipt found switches the screen to the existing
 *      success (or partial) state.
 *
 * No text, no layout: only when the existing outcomes are shown. Pure, no React.
 */
import type { V3Outcome, V3StatusResponse } from './receive-v3';

type Final = Exclude<V3Outcome, 'pending'>;
type Fetch = () => Promise<V3StatusResponse | null>;

async function read(fetchStatus: Fetch): Promise<V3StatusResponse | null> {
  try {
    return await fetchStatus();
  } catch {
    return null;
  }
}

/** The deadline passed: one fresh read decides; still pending (or no answer) = the timeout. */
export async function lastStatusCheck(fetchStatus: Fetch): Promise<{ outcome: Final; res: V3StatusResponse | null }> {
  const res = await read(fetchStatus);
  if (res && res.outcome !== 'pending') return { outcome: res.outcome, res };
  return { outcome: 'timeout', res: null };
}

/** The timeout is on screen: a receipt now found (success / partial) replaces it; anything else keeps it. */
export async function recheckAfterTimeout(
  fetchStatus: Fetch,
): Promise<{ outcome: 'success' | 'partial'; res: V3StatusResponse } | null> {
  const res = await read(fetchStatus);
  if (res && (res.outcome === 'success' || res.outcome === 'partial')) return { outcome: res.outcome, res };
  return null;
}

interface DocLike {
  visibilityState: string;
  addEventListener(type: string, fn: () => void): void;
  removeEventListener(type: string, fn: () => void): void;
}
interface WinLike {
  addEventListener(type: string, fn: () => void): void;
  removeEventListener(type: string, fn: () => void): void;
}

/** Calls `onReturn` each time the page comes back (visible again, shown from the back/forward cache, focused). */
export function watchReturns(doc: DocLike, win: WinLike, onReturn: () => void): () => void {
  const onVisibility = () => {
    if (doc.visibilityState === 'visible') onReturn();
  };
  doc.addEventListener('visibilitychange', onVisibility);
  win.addEventListener('pageshow', onReturn);
  win.addEventListener('focus', onReturn);
  return () => {
    doc.removeEventListener('visibilitychange', onVisibility);
    win.removeEventListener('pageshow', onReturn);
    win.removeEventListener('focus', onReturn);
  };
}
