'use client';

import { useEffect, useState, useRef, useCallback, type PointerEvent as ReactPointerEvent } from 'react';
import { AlertTriangle, ScanLine, Camera, Check, CheckCheck, X } from 'lucide-react';
import type { ParsedBarcode, BoxStickerOCR } from '@/types';
import { parseIsraeliBarcode } from '@/lib/barcode-parser';
import {
  thickenBars,
  orderReads,
  nextPass,
  ReadConfirmer,
  THICK_SMALL_SCALE,
  type DecodePass,
  type DroppedRead,
  type FrameRead,
  type ReadPolicy,
} from '@/lib/barcode-frame';
import { CartonCodeMemory } from '@/lib/frame-reads';
import { useT } from '@/lib/i18n';
import { useSettingsStore } from '@/stores/settings-store';
import { trace } from '@/lib/scanner-trace';
import { KeyThrottle, ScannerHealth } from '@/lib/scanner-health';

/** Heartbeat cadence of the `scanner_health` trace event while the camera is open. */
const HEALTH_MS = 15000;

/**
 * `read_dropped`: a value the confirmer let go without confirming — the real
 * "the camera saw it, nothing happened" (lib/barcode-frame.ts DroppedRead).
 * One event per value per throttle window.
 */
function traceDropped(throttle: KeyThrottle, dropped: DroppedRead[], now: number): void {
  for (const d of dropped) {
    if (!throttle.allow(d.value, now)) continue;
    trace('ui', 'read_dropped', {
      value: d.value, via: d.via, reads: d.reads, reason: d.reason, ms_from_first_read: now - d.first,
    });
  }
}

/**
 * Why the parent turned a read down — decides the colour and label of the hold.
 *
 * - 'duplicate': the carton is already on the list. Not a failure (on a pallet
 *   scanned in place it is the most common read there is), so where a decode
 *   IS the save (`holdClaim` 'saved') the hold is BLUE "Already counted".
 * - 'rejected': a misread (bad check digit, a fragment) — red, scan again.
 * - 'clash': another worker already has this carton (split jobs) — red; the
 *   page says whose pallet it is on.
 */
export type RejectKind = 'duplicate' | 'rejected' | 'clash';

interface SmartScannerProps {
  onBarcodeDetected: (barcode: string, data: ParsedBarcode, imageData?: string) => void;
  onManualCapture?: (imageData: string) => void;
  scannedBarcodes: Map<string, ParsedBarcode>;
  ocrResults: Map<string, BoxStickerOCR>;
  onError?: (error: string) => void;
  onScannerTypeDetected?: (type: 'native' | 'fallback') => void;
  onDuplicateFlash?: (triggerFn: (kind?: RejectKind) => void) => void;
  /**
   * Synchronous "have I already got this one?", asked the instant a barcode is
   * confirmed — BEFORE the ~400ms sharpest-frame capture that runs ahead of
   * `onBarcodeDetected`.
   *
   * Without it the scanner cannot tell a good scan from a duplicate at the
   * moment it has to paint one, so it would show its green "saved" state for
   * that whole window and only flip to red once the parent's own duplicate
   * check finally lands. Optional: a page that doesn't pass it simply keeps
   * the parent-driven `onDuplicateFlash` path, which arrives later.
   */
  isDuplicateBarcode?: (barcode: string) => boolean;
  /**
   * What the post-scan hold is allowed to claim.
   *
   * 'saved' (default): a confirmed decode IS a box added to the job, so the
   * hold says "Box N saved" — pallet-verify and the carton /scan page.
   * 'captured': the decode only *starts* something that can still fail (the
   * /issue page looks the box up on the server, and the worker then has to
   * confirm it), so the hold confirms the read without claiming the outcome.
   */
  holdClaim?: 'saved' | 'captured';
  /**
   * Cartons the page's header counts right now. When given, "Box N saved"
   * shows this carton's place on the list (listCount + 1 at the save), so it
   * matches the header: the instance's own count leaves out photos, copies
   * and New carton rows (IN264217183 P2: header 19, hold "Box 13", 01/12).
   */
  listCount?: number;
  className?: string;
  /**
   * Target-frame style. 'square' = legacy centered 240×240 box.
   * 'corner' = terminal-design corner frame, centred in the camera strip the
   * floating sheet leaves visible (see CORNER_* below).
   */
  frame?: 'square' | 'corner';
  /**
   * Keep the "Capture anyway" control calm: no pulse, no hint. Set by the page
   * while the worker is busy in the sheet (typing the pallet total), where an
   * orange pulse would only shout at a pause that is not a stuck barcode.
   */
  nudgeSuppressed?: boolean;
  /**
   * Freeze the scanner without tearing the camera down.
   *
   * Set while a full-screen editor is over the page: the detection loop stops
   * (so nothing in the worker's peripheral vision can be scanned while they
   * are typing) and the preview pauses, but the `MediaStream` stays open, so
   * coming back is instant and the per-pallet scan state survives. Unmounting
   * the scanner would do neither — it re-requests the camera and resets the
   * "Box N saved" counter.
   */
  paused?: boolean;
  /**
   * A product code (EAN-13 or shorter, or a fragment) that a carton code read
   * in the last 3 s carries — by either decoder — is not the carton: drop it
   * (lib/frame-reads.ts). Unrelated codes are kept and the nearest the centre
   * wins as before. Set by the inbound pages (pallet-verify, /scan), where a
   * carton is booked under the code it is read by; off elsewhere (/issue,
   * non-meat), which keep every read.
   */
  preferCartonCodes?: boolean;
  /**
   * Would the page take this confirmed value at all? (2026-10-15, David's
   * `501004`.) A value it answers `false` for — a fragment shorter than any
   * carton code that is not a known item code — is still handed over (so the
   * page can show its notice, at most once per value per 3 s), but it does
   * NOT arm the 3 s cooldown, flash or capture a photo: the cooldown it used
   * to start threw away the real carton code read a moment later. Omitted =
   * every value is taken, as before.
   */
  acceptValue?: (value: string) => boolean;
  /**
   * Per-value read policy for the confirmer (01/11, Glatt note 261062322 —
   * lib/barcode-frame.ts ReadPolicy): 'trust' confirms a format-strict code
   * of this note on one read, 'ignore' never confirms a read that cannot be a
   * carton. Omitted = two identical reads for every value, as before.
   */
  readPolicy?: ReadPolicy;
}

/**
 * Corner-frame geometry, in CSS px.
 *
 * Grown from 276×150: workers reported the old box was both small and sitting
 * high in the viewfinder, so they were tilting the phone up to fill it instead
 * of just pointing it at the carton.
 *
 * CORNER_BAND_PX is the shortest camera strip the frame will centre itself in —
 * the frame plus its label and padding. It must stay ≤ the sheet's
 * MIN_CAMERA_PX, which is what guarantees that much camera at peek/mid.
 */
/**
 * What separates a deliberate capture tap from an accidental brush.
 * 12px of travel is roughly a still finger on a handheld phone; 600ms is
 * comfortably longer than a tap and shorter than a rest.
 */
const TAP_MAX_MOVE_PX = 12;
const TAP_MAX_MS = 600;

/**
 * Headroom the manual-capture control keeps at the top of the camera region,
 * so an unusually tall sheet can push it up but never off the top edge.
 * Roughly the control's own height plus its gap.
 */
const CONTROL_BAND_PX = 56;
/**
 * Height of the manual-capture control WITH its hint chip, which is what the
 * scan frame must stay clear of. Used to lift the frame on a short camera
 * strip (a landscape tablet, the non-meat page's bounded camera) where
 * centring it would put it under the control. On a phone the strip is tall
 * enough that this term never wins and the frame stays exactly where it was.
 */
const CONTROL_STACK_PX = 100;
/**
 * When "Capture anyway" may pulse orange: a misread in the last NUDGE_REFUSED_MS
 * (the barcode really is fighting the camera), or no decode at all for
 * NUDGE_IDLE_MS. It used to pulse after 3.5 s of idle alone, so it shouted
 * whenever the worker paused to read the screen or type.
 */
const NUDGE_REFUSED_MS = 10_000;
const NUDGE_IDLE_MS = 6_000;

const CORNER_W = 320;
const CORNER_H = 196;
const CORNER_BAND_PX = 240;

/** The post-scan hold's fill and glow by tone: green saved, blue already
 *  counted, red rejected. */
const HOLD_FILL = {
  ok: 'rgba(34,197,94,.45)',
  info: 'rgba(19,164,236,.35)',
  danger: 'rgba(239,68,68,.45)',
} as const;
const HOLD_GLOW = {
  ok: '0 0 0 4px rgba(34,197,94,.35), 0 0 32px rgba(34,197,94,.6)',
  info: '0 0 0 4px rgba(19,164,236,.35), 0 0 32px rgba(19,164,236,.6)',
  danger: '0 0 0 4px rgba(239,68,68,.35), 0 0 32px rgba(239,68,68,.6)',
} as const;

// The slice of the Shape Detection API's BarcodeDetector this file uses.
interface NativeBarcodeDetector {
  detect(source: HTMLCanvasElement | ImageBitmap | ImageData): Promise<
    Array<{ rawValue: string; boundingBox?: { x: number; y: number; width: number; height: number } }>
  >;
}
interface NativeBarcodeDetectorCtor {
  new (options: { formats: string[] }): NativeBarcodeDetector;
  getSupportedFormats?: () => Promise<string[]>;
}
declare global {
  interface Window {
    BarcodeDetector: NativeBarcodeDetectorCtor;
  }
}

// localStorage key for the worker's preferred-camera deviceId. Survives
// the per-pallet SmartScanner remounts triggered by the `key` prop on
// pallet-verify, and across page reloads. Picked up at mount time;
// updated whenever the worker taps the camera-switch button.
const CAMERA_PREFERENCE_KEY = 'pallet-scanner:preferred-camera-device-id';

/**
 * Which decoder reads the frames.
 *
 * 'native' is Chrome's BarcodeDetector. On Android it is not a browser
 * feature but a thin wrapper over the Google Play Services barcode module —
 * and on a good many tablets that module is missing (no Play Services, a
 * stripped-down or enterprise image, or simply never downloaded). Chrome then
 * still exposes the class, `getSupportedFormats()` answers `[]`, and every
 * `detect()` rejects with NotSupportedError "Barcode detection service
 * unavailable". The loop used to swallow that rejection on every frame, so
 * the camera looked live while nothing ever decoded — which is exactly how
 * "auto-capture doesn't work on the tablet" presents.
 *
 * 'zxing' is the pure-JS ZXing reader (already a dependency, never wired).
 * Slower per frame and less forgiving of blur, but it works on any device
 * that can open a camera. It is the fallback for a missing BarcodeDetector,
 * for an empty format list, and for a native detector that rejects at
 * runtime.
 */
type DecodeEngine = 'native' | 'zxing';

const NATIVE_FORMATS = [
  'code_128',
  'code_39',
  'ean_13',
  'ean_8',
  'upc_a',
  'upc_e',
  'qr_code',
  'data_matrix',
];

/** Consecutive native `detect()` rejections before giving up on it. */
const NATIVE_MAX_ERRORS = 3;
/** ZXing is CPU-bound: cap it at ~10 fps so the preview stays smooth. */
const ZXING_MIN_INTERVAL_MS = 100;
/**
 * Native decode cadence. ML Kit needs ~40–80 ms per frame on a mid-range
 * Android SoC (Snapdragon 680 class); handing it a frame on every animation
 * frame only queued full-resolution copies behind the UI, which is what made a
 * 4 GB phone stutter on every touch. ~12 attempts/s is still 24+ reads per
 * 2-second hold — the two-identical-reads rule never waits on this.
 */
const NATIVE_MIN_INTERVAL_MS = 80;
/**
 * Adaptive pacing: the loop waits at least this many times the detector's own
 * (smoothed) wall time between attempts, capped at DECODE_MAX_INTERVAL_MS. On
 * a phone where a detect takes 150 ms the loop backs off to ~300 ms instead of
 * feeding the detector back to back — the UI keeps most of the main thread,
 * and a 2-second hold still yields 6+ reads for the two-identical-reads rule.
 */
const DECODE_BACKOFF_FACTOR = 2;
const DECODE_MAX_INTERVAL_MS = 400;
/**
 * Longest edge of the frame handed to the decoder. A 1080×1920 stream is kept
 * for the OCR capture (the sticker text needs it), but the barcode decoder
 * only ever sees the strip of camera the worker can SEE (above the bottom
 * sheet / beside the side panel), shrunk to this edge. A carton barcode filling
 * the 320px scan frame is still ≥3 px per module after the shrink.
 */
const DECODE_MAX_EDGE_PX = 1280;
/**
 * The thickened pass (lib/barcode-frame.ts) runs on the visible strip at the
 * camera's own resolution, up to this edge. Growing bars by a pixel only helps
 * while a module is ≥ ~2.5 px; after the 1280 shrink a 31-digit sticker held
 * at arm's length is ~1.8 px per module and the filter merges neighbouring
 * bars instead (bench 2026-10-03: 7/14 floor photos shrunk vs 12/14 full).
 */
const THICK_MAX_EDGE_PX = 1920;
/**
 * Fastest cadence for the Code 128 worker. Each post costs the main thread
 * one getImageData of the visible strip (~1–2 Mpx); the scan itself runs in
 * the worker, and a new frame is only sent once the last one is answered.
 */
const E2E_MIN_INTERVAL_MS = 100;

interface FrameDecoder {
  engine: DecodeEngine;
  /**
   * Every barcode in the frame, nearest the centre first ([] when none).
   * Throws only for engine failure. All of them, not just the first: stacked
   * cartons put several stickers in one frame (see lib/barcode-frame.ts).
   */
  detect(source: HTMLCanvasElement | ImageBitmap | ImageData): Promise<FrameRead[]>;
}

async function pickDecodeEngine(): Promise<DecodeEngine> {
  if (typeof window === 'undefined' || !('BarcodeDetector' in window)) return 'zxing';
  try {
    const fn = window.BarcodeDetector.getSupportedFormats;
    if (typeof fn === 'function') {
      const formats: unknown = await fn.call(window.BarcodeDetector);
      if (Array.isArray(formats) && formats.length === 0) {
        console.warn('[SmartScanner] BarcodeDetector present but supports no formats — using ZXing');
        return 'zxing';
      }
    }
  } catch (err) {
    console.warn('[SmartScanner] getSupportedFormats failed — using ZXing:', err);
    return 'zxing';
  }
  return 'native';
}

function createNativeDecoder(): FrameDecoder {
  const detector = new window.BarcodeDetector({ formats: NATIVE_FORMATS });
  return {
    engine: 'native',
    async detect(source) {
      const barcodes = await detector.detect(source);
      const cx = source.width / 2;
      const cy = source.height / 2;
      const diag = Math.hypot(source.width, source.height) || 1;
      return orderReads(
        barcodes.map((b) => {
          const box = b.boundingBox;
          const dist = box
            ? Math.hypot(box.x + box.width / 2 - cx, box.y + box.height / 2 - cy) / diag
            : Number.POSITIVE_INFINITY;
          return { value: String(b.rawValue), dist };
        }),
      );
    },
  };
}

async function createZxingDecoder(): Promise<FrameDecoder> {
  const [{ BrowserMultiFormatReader }, lib] = await Promise.all([
    import('@zxing/browser'),
    import('@zxing/library'),
  ]);
  const hints = new Map();
  hints.set(lib.DecodeHintType.POSSIBLE_FORMATS, [
    lib.BarcodeFormat.CODE_128,
    lib.BarcodeFormat.CODE_39,
    lib.BarcodeFormat.EAN_13,
    lib.BarcodeFormat.EAN_8,
    lib.BarcodeFormat.UPC_A,
    lib.BarcodeFormat.UPC_E,
    lib.BarcodeFormat.QR_CODE,
    lib.BarcodeFormat.DATA_MATRIX,
  ]);
  hints.set(lib.DecodeHintType.TRY_HARDER, true);
  const reader = new BrowserMultiFormatReader(hints);
  console.log('[SmartScanner] ZXing decoder ready');
  let lastAttempt = 0;
  return {
    engine: 'zxing',
    async detect(source) {
      // The loop only ever feeds ZXing a canvas; bitmap/ImageData are native-only.
      if (!(source instanceof HTMLCanvasElement)) return [];
      const now = performance.now();
      if (now - lastAttempt < ZXING_MIN_INTERVAL_MS) return [];
      lastAttempt = now;
      try {
        return [{ value: reader.decodeFromCanvas(source).getText(), dist: 0 }];
      } catch (err) {
        // "Nothing in this frame" is the normal case, not a failure.
        if (
          err instanceof lib.NotFoundException ||
          err instanceof lib.ChecksumException ||
          err instanceof lib.FormatException
        ) {
          return [];
        }
        throw err;
      }
    },
  };
}

/**
 * Relative sharpness score (gradient energy) of a canvas. Higher = sharper.
 * Downscales to ~`sample` px wide grayscale and sums squared differences of
 * horizontally-adjacent pixels — a cheap focus/motion-blur proxy. `scratch`
 * is reused across the burst so no canvas is allocated per frame.
 */
function sharpnessScore(
  source: CanvasImageSource,
  srcW: number,
  srcH: number,
  scratch: HTMLCanvasElement,
  sample = 320,
): number {
  if (!srcW || !srcH) return 0;
  const w = Math.min(sample, srcW);
  const h = Math.max(1, Math.round((srcH / srcW) * w));
  if (scratch.width !== w || scratch.height !== h) {
    scratch.width = w;
    scratch.height = h;
  }
  const cx = scratch.getContext('2d', { willReadFrequently: true });
  if (!cx) return 0;
  cx.drawImage(source, 0, 0, w, h);
  const { data } = cx.getImageData(0, 0, w, h);
  let energy = 0;
  for (let y = 0; y < h; y++) {
    const row = y * w * 4;
    let g0 = 0.299 * data[row] + 0.587 * data[row + 1] + 0.114 * data[row + 2];
    for (let x = 1; x < w; x++) {
      const i = row + x * 4;
      // luma (Rec. 601) of the two adjacent pixels
      const g1 = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      const d = g1 - g0;
      energy += d * d;
      g0 = g1;
    }
  }
  return energy / (w * h);
}

/** One full frame of the live video as a JPEG data URL (no burst, no scoring). */
function snapshotFrame(video: HTMLVideoElement, maxWidth = 1280): string {
  const vw = video.videoWidth || maxWidth;
  const vh = video.videoHeight || Math.round(maxWidth * 0.75);
  const w = Math.min(maxWidth, vw);
  const h = Math.max(1, Math.round((vh / vw) * w));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  ctx.drawImage(video, 0, 0, w, h);
  return canvas.toDataURL('image/jpeg', 0.9);
}

/**
 * Capture the OCR image: grab a short burst of FULL-frame stills from the live
 * video and return the SHARPEST one as a JPEG data URL. Fixes the two capture
 * problems behind bad Hebrew name OCR — (1) the frame grabbed at barcode-
 * confirmation is motion-blurred, and (2) the barcode-detection canvas is
 * cropped, cutting off the product name. Here we use the whole frame (capped
 * at `maxWidth`) at higher quality.
 *
 * The best frame is kept as pixels (one canvas copy) and JPEG-encoded exactly
 * once at the end. Encoding every candidate cost up to four 1080×1920 JPEG
 * encodes per scan — ~100 ms each on a low-end phone, all on the main thread.
 */
async function captureSharpestFrame(
  video: HTMLVideoElement,
  maxWidth = 1280,
  frames = 4,
  intervalMs = 110,
): Promise<string> {
  const vw = video.videoWidth || maxWidth;
  const vh = video.videoHeight || Math.round(maxWidth * 0.75);
  const w = Math.min(maxWidth, vw);
  const h = Math.max(1, Math.round((vh / vw) * w));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  const best = document.createElement('canvas');
  best.width = w;
  best.height = h;
  const bestCtx = best.getContext('2d');
  const scratch = document.createElement('canvas');
  if (!ctx || !bestCtx) return video as unknown as string; // unreachable; satisfies types

  let bestScore = -1;
  for (let f = 0; f < frames; f++) {
    ctx.drawImage(video, 0, 0, w, h);
    const score = sharpnessScore(canvas, w, h, scratch);
    if (score > bestScore) {
      bestScore = score;
      bestCtx.drawImage(canvas, 0, 0);
    }
    if (f < frames - 1) await new Promise((r) => setTimeout(r, intervalMs));
  }
  return best.toDataURL('image/jpeg', 0.9);
}

/**
 * The part of the camera the worker can actually see, in VIDEO pixels, plus
 * the size the decoder should get it at.
 *
 * The <video> is object-fit: cover inside `container`; BottomSheet publishes
 * the height it covers as `--sheet-h` (or the width it takes as `--sheet-w`
 * when docked as a side panel, at the inline end — the LEFT in RTL). Anything
 * under the sheet is invisible to the worker, so decoding it is pure waste —
 * at the mid snap that is ~40 % of every frame.
 */
function decodeRegion(video: HTMLVideoElement, container: HTMLElement | null) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const cw = container?.clientWidth || vw;
  const ch = container?.clientHeight || vh;

  let sheetH = 0;
  let sheetW = 0;
  let rtl = false;
  let dragging = false;
  if (container) {
    const cs = getComputedStyle(container);
    sheetH = parseFloat(cs.getPropertyValue('--sheet-h')) || 0;
    sheetW = parseFloat(cs.getPropertyValue('--sheet-w')) || 0;
    rtl = cs.direction === 'rtl';
    dragging = cs.getPropertyValue('--sheet-h-dur').trim() === '0s';
  }
  // Never shrink the visible strip below a third of the container — a stray
  // value in the variable must not blind the decoder.
  const visH = Math.max(ch / 3, ch - sheetH);
  const visW = Math.max(cw / 3, cw - sheetW);
  const visX = rtl && sheetW > 0 ? cw - visW : 0;

  // object-fit: cover — scale so the video fills the container, centred.
  const scale = Math.max(cw / vw, ch / vh);
  const offX = (cw - vw * scale) / 2;
  const offY = (ch - vh * scale) / 2;
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  const sx = clamp((visX - offX) / scale, 0, vw);
  const sy = clamp((0 - offY) / scale, 0, vh);
  const sw = clamp((visX + visW - offX) / scale, 0, vw) - sx;
  const sh = clamp((visH - offY) / scale, 0, vh) - sy;

  const k = Math.min(1, DECODE_MAX_EDGE_PX / Math.max(sw, sh, 1));
  return {
    sx,
    sy,
    sw: Math.max(1, sw),
    sh: Math.max(1, sh),
    dw: Math.max(1, Math.round(sw * k)),
    dh: Math.max(1, Math.round(sh * k)),
    scaled: k < 1,
    dragging,
  };
}

/**
 * SmartScanner - uses native BarcodeDetector API (hardware accelerated).
 * Shows unsupported browser message if BarcodeDetector is not available.
 */
export function SmartScanner({
  onBarcodeDetected,
  onManualCapture,
  scannedBarcodes,
  ocrResults,
  onError,
  onScannerTypeDetected,
  onDuplicateFlash,
  isDuplicateBarcode,
  holdClaim = 'saved',
  listCount,
  className,
  frame = 'square',
  paused = false,
  nudgeSuppressed = false,
  preferCartonCodes = false,
  acceptValue,
  readPolicy,
}: SmartScannerProps) {
  const tr = useT();
  // Tap anywhere on the camera = capture the label. Default ON — a torn or
  // glared barcode has no other way onto a pallet. See the settings store for
  // why this is no longer bundled with the Bluetooth-remote trigger.
  const tapCaptureEnabled = useSettingsStore((s) => s.tapCaptureEnabled);
  const hardwareTriggerEnabled = useSettingsStore((s) => s.hardwareTriggerEnabled);
  // Hidden by default — see `cameraSwitchEnabled` in the settings store.
  // Cycling lenses stays available via the drawer's Settings screen.
  const cameraSwitchEnabled = useSettingsStore((s) => s.cameraSwitchEnabled);
  const [isSupported, setIsSupported] = useState<boolean | null>(null);
  // Decoder currently in use. A ref, not state: the detect loop reads it on
  // every frame and may swap it mid-loop when the native detector fails.
  const engineRef = useRef<DecodeEngine>('native');
  const [cameras, setCameras] = useState<MediaDeviceInfo[]>([]);
  const [currentCameraIndex, setCurrentCameraIndex] = useState(0);
  const [currentCameraLabel, setCurrentCameraLabel] = useState('Back Camera');
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const animationFrameRef = useRef<number>(0);
  const lastScannedRef = useRef<string>('');
  const lastScanTimeRef = useRef<number>(0);
  const isMountedRef = useRef(true);
  const [flashColor, setFlashColor] = useState<'green' | 'blue' | 'red' | null>(null);
  const [isInCooldown, setIsInCooldown] = useState(false);
  const [cooldownTimeLeft, setCooldownTimeLeft] = useState(0);
  const [captureCount, setCaptureCount] = useState(0); // 0 | 1 | 2 | 3
  // A first read that never gets its confirming second read (the barcode left
  // the frame) used to leave the trail half-lit until the next decode. Now
  // that "reading" is loud, it must also let go: back to idle after 1.5s
  // unless the second read landed (captureCount moved on).
  useEffect(() => {
    if (captureCount !== 1) return;
    const t = setTimeout(() => setCaptureCount((c) => (c === 1 ? 0 : c)), 1500);
    return () => clearTimeout(t);
  }, [captureCount]);
  const [isDuplicate, setIsDuplicate] = useState(false);
  // Why the parent rejected the read: a duplicate says "already scanned";
  // a misread (bad check digit, fragment) must NOT — on 2026-09-23 a worker
  // was told "already scanned" on his first carton with zero counted.
  const [rejectKind, setRejectKind] = useState<RejectKind>('duplicate');
  const duplicateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /**
   * What the 3-second post-scan hold is actually reporting.
   *
   * This window used to be painted as an error — red border, big red numeral,
   * red status dot — which is the SAME treatment the duplicate state gets. So a
   * good scan read as: 200ms of green flash, then three seconds of red. Workers
   * could not tell "saved" from "already scanned" by sight; only the sound
   * differed. The hold is not a failure, it is "captured — reading the sticker",
   * so it is now coloured by its outcome.
   *
   * `outcomeRef` mirrors the state because `triggerRedFlash` (the parent saying
   * "actually, rejected") must read it synchronously.
   */
  const [scanOutcome, setScanOutcome] = useState<'saved' | 'duplicate'>('saved');
  const outcomeRef = useRef<'saved' | 'duplicate'>('saved');
  // Boxes saved through THIS scanner instance. pallet-verify keys the scanner
  // per pallet, so it reads as "box N on this pallet"; /scan and /issue mount
  // once, so it counts the session. Only ever used as a label.
  const savedCountRef = useRef(0);
  // The number the hold shows, frozen at the save: the page adds the carton
  // during the hold, and listCount + 1 read then would be one too many.
  const [savedNumber, setSavedNumber] = useState(0);
  const listCountRef = useRef(listCount);
  useEffect(() => {
    listCountRef.current = listCount;
  }, [listCount]);
  // Read by triggerRedFlash to decide whether a rejection lands inside the hold
  // it needs to correct, or is a standalone one (a rejected manual capture).
  const inCooldownRef = useRef(false);
  // The duplicate predicate lives behind a ref: `detect` is a long-lived rAF
  // closure and would otherwise capture the first render's prop forever.
  const isDupRef = useRef(isDuplicateBarcode);
  useEffect(() => {
    isDupRef.current = isDuplicateBarcode;
  }, [isDuplicateBarcode]);
  const holdClaimRef = useRef(holdClaim);
  useEffect(() => {
    holdClaimRef.current = holdClaim;
  }, [holdClaim]);
  // Read by `consume` inside the long-lived detection closure.
  const preferCartonCodesRef = useRef(preferCartonCodes);
  useEffect(() => {
    preferCartonCodesRef.current = preferCartonCodes;
  }, [preferCartonCodes]);
  // `detect` is a long-lived rAF closure, so the pause flag has to reach it
  // through a ref — reading the prop would pin the first render's value.
  const readPolicyRef = useRef(readPolicy);
  useEffect(() => {
    readPolicyRef.current = readPolicy;
  }, [readPolicy]);
  const acceptValueRef = useRef(acceptValue);
  useEffect(() => {
    acceptValueRef.current = acceptValue;
  }, [acceptValue]);
  // Trace throttles (lib/scanner-health.ts): one event per value per window.
  const droppedThrottleRef = useRef(new KeyThrottle(5000));
  const cooldownThrottleRef = useRef(new KeyThrottle(5000));
  const refusedThrottleRef = useRef(new KeyThrottle(3000));
  const healthRef = useRef(new ScannerHealth());
  const pausedRef = useRef(paused);
  useEffect(() => {
    pausedRef.current = paused;
    const v = videoRef.current;
    if (!v) return;
    if (paused) v.pause();
    else v.play().catch(() => {});
  }, [paused]);
  // Manual OCR-capture fallback (for boxes whose barcode won't decode — glare,
  // a label folded around a corner, or a torn/half barcode). `lastActivityRef`
  // tracks the last confirmed decode (or mount); when no decode has happened in
  // a few seconds the "capture anyway" button surfaces prominently.
  const lastActivityRef = useRef<number>(Date.now());
  // Last misread the parent refused ('rejected'): the strongest sign that the
  // label needs the photo path. 0 = none yet.
  const lastRefusedRef = useRef<number>(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const [showCaptureHint, setShowCaptureHint] = useState(false);
  const [captureBusy, setCaptureBusy] = useState(false);
  // Visible diagnostic state — surfaces silent camera failures to the user.
  const [diag, setDiag] = useState<
    | { state: 'init' }
    | { state: 'ready' }
    | { state: 'no_cameras' }
    | { state: 'error'; message: string }
  >({ state: 'init' });

  // Multi-read validation: two identical reads within 3 s, counted per value
  // so a second sticker in the frame cannot keep resetting the aimed one.
  const confirmerRef = useRef(new ReadConfirmer(2, 3000));
  // Carton codes read in the last 3 s, by either decoder (preferCartonCodes).
  const cartonCodesRef = useRef(new CartonCodeMemory(3000));
  // Background thread running the edge-to-edge Code 128 reader (see
  // scanContinuously). Owned by the scan loop; stopped with the camera.
  const e2eWorkerRef = useRef<Worker | null>(null);

  // GS1-128 checksum validation
  const validateGS1Checksum = (barcode: string): boolean => {
    if (barcode.length !== 31 && barcode.length !== 25) return false;

    // Calculate GS1-128 check digit (modulo 10)
    let sum = 0;
    for (let i = barcode.length - 2; i >= 0; i--) {
      const digit = parseInt(barcode[i]);
      if ((barcode.length - 1 - i) % 2 === 0) {
        sum += digit * 3;
      } else {
        sum += digit;
      }
    }
    const checkDigit = (10 - (sum % 10)) % 10;
    const expectedCheckDigit = parseInt(barcode[barcode.length - 1]);

    return checkDigit === expectedCheckDigit;
  };

  // Enumerate available cameras and pick a sensible default.
  //
  // On Samsung phones (S21 FE, S25 Ultra) the OS often returns the
  // ULTRAWIDE camera for `facingMode: 'environment'`, even though the
  // worker wants the MAIN lens. Labels alone don't disambiguate either
  // (some labels are just "camera2 0", with no descriptive text). The
  // signal that DOES discriminate reliably is `track.getCapabilities()`:
  // main back cameras virtually always advertise `zoom.max >= 2`;
  // ultrawide / fixed-FoV lenses report no zoom or zoom.max == 1.
  //
  // Selection priority (first hit wins):
  //   1. Worker's saved preference from localStorage.
  //   2. Lowest-numbered back camera (`camera 0, facing back` over
  //      `camera 2, facing back`). Samsung's Camera2 HAL consistently
  //      puts the main lens at camera 0; its facingMode='environment'
  //      default is the ULTRAWIDE (camera 2) which ALSO reports zoom>=2,
  //      so all the capability-based rules below pick wrong on Samsung.
  //      The label number is the only reliable discriminator. Falls
  //      through cleanly when labels don't match (iOS, custom skins).
  //   3. OS-picked rear camera, IF its capabilities advertise zoom — i.e.
  //      it's the main lens on most phones. Free check: we already have
  //      the stream open from the permission probe.
  //   4. Probe the other back cameras one at a time (briefly) and pick
  //      the first one with `zoom.max >= 2`. ~500ms per probe; only
  //      runs on first mount when nothing's saved AND the OS default
  //      is the wrong lens.
  //   5. OS-picked rear camera (even without zoom).
  //   6. Label heuristic that prefers main/wide and avoids
  //      ultrawide / telephoto / macro tags.
  //   7. Any back-labelled camera.
  //   8. First device.
  const enumerateCameras = useCallback(async () => {
    try {
      // Helper: open a track briefly, return whether it has zoom >= 2.
      const probeHasZoom = async (deviceId: string): Promise<boolean> => {
        let stream: MediaStream | null = null;
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            video: { deviceId: { exact: deviceId } },
            audio: false,
          });
          const track = stream.getVideoTracks()[0];
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const caps = (track?.getCapabilities?.() as any) || {};
          return !!(caps.zoom && typeof caps.zoom.max === 'number' && caps.zoom.max >= 2);
        } catch {
          return false;
        } finally {
          stream?.getTracks().forEach((t) => t.stop());
        }
      };

      // Step 1: probe with facingMode='environment' to (a) trigger the
      // permission prompt so labels populate, (b) read the deviceId the
      // OS picked, and (c) check whether that camera supports zoom.
      let osDefaultDeviceId: string | undefined;
      let osDefaultHasZoom = false;
      try {
        const tempStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
        });
        const track = tempStream.getVideoTracks()[0];
        osDefaultDeviceId = track?.getSettings().deviceId;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const caps = (track?.getCapabilities?.() as any) || {};
        osDefaultHasZoom = !!(caps.zoom && typeof caps.zoom.max === 'number' && caps.zoom.max >= 2);
        tempStream.getTracks().forEach((t) => t.stop());
      } catch (probeErr) {
        console.warn('[SmartScanner] facingMode probe failed:', probeErr);
      }

      // Step 2: full enumeration (labels are now populated thanks to step 1).
      const devices = await navigator.mediaDevices.enumerateDevices();
      const videoDevices = devices.filter((d) => d.kind === 'videoinput');

      console.log(
        '[SmartScanner] Found cameras:',
        videoDevices.map((d) => ({
          id: d.deviceId.slice(0, 8) + '...',
          label: d.label,
          isOsDefault: d.deviceId === osDefaultDeviceId,
          osDefaultHasZoom: d.deviceId === osDefaultDeviceId ? osDefaultHasZoom : undefined,
        })),
      );

      if (videoDevices.length === 0) {
        console.error('[SmartScanner] No cameras found');
        setDiag({ state: 'no_cameras' });
        return;
      }

      setCameras(videoDevices);

      let chosenIndex = -1;
      let pickedBy = '';

      // (1) Saved preference — user previously hit camera-switch.
      try {
        const saved = window.localStorage?.getItem(CAMERA_PREFERENCE_KEY);
        if (saved) {
          const i = videoDevices.findIndex((d) => d.deviceId === saved);
          if (i !== -1) {
            chosenIndex = i;
            pickedBy = 'saved-preference';
          }
        }
      } catch {
        // localStorage may throw (privacy mode); ignore.
      }

      // (2) Lowest-numbered back camera. On Samsung's Camera2 HAL labels
      // ("camera 0, facing back", "camera 2, facing back", …) camera 0 is
      // consistently the main lens — but the OS default for
      // facingMode='environment' returns the ULTRAWIDE (camera 2) and
      // even reports zoom>=2, defeating the rules below. The label
      // numbering is the only reliable discriminator on this hardware.
      // Falls through cleanly when labels don't match this format
      // (iOS Safari, custom Android skins, etc.).
      if (chosenIndex === -1) {
        const isBack = (s: string) =>
          /back|rear|environment|traseira/i.test(s);
        const numberedBacks = videoDevices
          .map((d, i) => {
            if (!isBack(d.label || '')) return null;
            const m = /\bcamera\s*(\d+)/i.exec(d.label || '');
            return m ? { device: d, index: i, number: parseInt(m[1], 10) } : null;
          })
          .filter((x): x is { device: MediaDeviceInfo; index: number; number: number } => x !== null);
        if (numberedBacks.length >= 2) {
          numberedBacks.sort((a, b) => a.number - b.number);
          const winner = numberedBacks[0];
          chosenIndex = winner.index;
          pickedBy = `lowest-back-number(camera ${winner.number})`;
        }
      }

      // (3) OS default + has zoom — that's the main lens on most phones.
      if (chosenIndex === -1 && osDefaultDeviceId && osDefaultHasZoom) {
        const i = videoDevices.findIndex((d) => d.deviceId === osDefaultDeviceId);
        if (i !== -1) {
          chosenIndex = i;
          pickedBy = 'os-default-with-zoom';
        }
      }

      // (4) Probe other back cameras for zoom support — finds the main
      // lens on Samsung where the OS default is the ultrawide.
      if (chosenIndex === -1) {
        const isFront = (s: string) => /front|user|face/i.test(s);
        const candidates = videoDevices
          .map((d, i) => ({ device: d, index: i }))
          .filter(
            ({ device }) =>
              !isFront(device.label) && device.deviceId !== osDefaultDeviceId,
          );
        for (const { device, index } of candidates) {
          // eslint-disable-next-line no-await-in-loop
          const hasZoom = await probeHasZoom(device.deviceId);
          if (hasZoom) {
            chosenIndex = index;
            pickedBy = 'probe-zoom-capable';
            break;
          }
        }
      }

      // (5) OS default (fallback even if it had no zoom — better than nothing).
      if (chosenIndex === -1 && osDefaultDeviceId) {
        const i = videoDevices.findIndex((d) => d.deviceId === osDefaultDeviceId);
        if (i !== -1) {
          chosenIndex = i;
          pickedBy = 'os-default-fallback';
        }
      }

      // (6) Label heuristic — prefer main/wide, skip ultra/tele/macro.
      if (chosenIndex === -1) {
        const isBack = (s: string) =>
          /back|rear|environment|traseira/i.test(s);
        const isAuxLens = (s: string) =>
          /ultra|tele|macro|wide-?angle|2\s*x|3\s*x|5\s*x/i.test(s);
        const i = videoDevices.findIndex(
          (d) => isBack(d.label) && !isAuxLens(d.label),
        );
        if (i !== -1) {
          chosenIndex = i;
          pickedBy = 'label-heuristic';
        }
      }

      // (7) Any back-labelled camera.
      if (chosenIndex === -1) {
        const i = videoDevices.findIndex((d) =>
          /back|rear|environment|traseira/i.test(d.label),
        );
        if (i !== -1) {
          chosenIndex = i;
          pickedBy = 'any-back';
        }
      }

      // (8) Fallback to first device.
      if (chosenIndex === -1) {
        chosenIndex = 0;
        pickedBy = 'first-device';
      }

      const chosen = videoDevices[chosenIndex];
      console.log(
        `[SmartScanner] Default camera (${pickedBy}): ${chosen.label || 'unlabelled'}`,
      );
      setCurrentCameraIndex(chosenIndex);
      setCurrentCameraLabel(chosen.label || 'Camera');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[SmartScanner] Failed to enumerate cameras:', err);
      setDiag({ state: 'error', message });
      onError?.(message);
    }
  }, [onError]);

  useEffect(() => {
    // Re-arm the mounted flag every time this effect runs so a key-driven
    // remount doesn't leave us stuck with isMountedRef.current === false
    // from a previous instance's cleanup.
    isMountedRef.current = true;

    // The only hard requirement is a camera. The decoder is negotiable: native
    // BarcodeDetector when it genuinely works here, ZXing otherwise (see
    // DecodeEngine). "Browser not supported" used to fire on every device
    // without BarcodeDetector, which excluded whole classes of tablets.
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      console.log('[SmartScanner] mediaDevices.getUserMedia not available');
      setIsSupported(false);
    } else {
      let cancelled = false;
      pickDecodeEngine().then((engine) => {
        if (cancelled || !isMountedRef.current) return;
        engineRef.current = engine;
        console.log(`[SmartScanner] Decode engine: ${engine}`);
        setIsSupported(true);
        onScannerTypeDetected?.(engine === 'native' ? 'native' : 'fallback');
        enumerateCameras();
      });
      return () => {
        cancelled = true;
        isMountedRef.current = false;
        stopNativeScanning();
      };
    }

    return () => {
      isMountedRef.current = false;
      stopNativeScanning();
    };
  }, [onScannerTypeDetected, enumerateCameras]);

  // Function to trigger duplicate indicator (called by parent on duplicate detection)
  // The parent rejecting a scan the predicate could not have known about — a
  // split-assignment clash, or a manual capture whose OCR resolved to a box
  // another worker already has. If it lands inside a hold we are currently
  // painting as "saved", correct that hold (and take the box back off the
  // label count) so it can never end on a green "saved" for a rejected box.
  const triggerRedFlash = useCallback((kind: RejectKind = 'duplicate') => {
    setRejectKind(kind);
    if (kind === 'rejected') lastRefusedRef.current = Date.now();
    if (inCooldownRef.current && outcomeRef.current === 'saved') {
      outcomeRef.current = 'duplicate';
      setScanOutcome('duplicate');
      if (holdClaimRef.current === 'saved') {
        savedCountRef.current = Math.max(0, savedCountRef.current - 1);
      }
    }
    setIsDuplicate(true);
    if (duplicateTimerRef.current) clearTimeout(duplicateTimerRef.current);
    duplicateTimerRef.current = setTimeout(() => setIsDuplicate(false), 1000);
  }, []);

  // Expose flash trigger to parent
  useEffect(() => {
    if (onDuplicateFlash) {
      onDuplicateFlash(triggerRedFlash);
    }
  }, [onDuplicateFlash, triggerRedFlash]);

  // Surface the "capture anyway" button prominently when the barcode looks
  // like it is fighting the camera: a misread just now, or a long spell with
  // no decode at all (glare / a damaged barcode). Never while the page says
  // the worker is busy in the sheet, and never while the sheet is pulled up
  // over the camera — the worker is reading the list, not aiming.
  useEffect(() => {
    const id = setInterval(() => {
      const now = Date.now();
      const root = rootRef.current;
      const sheetPx = root ? parseFloat(getComputedStyle(root).getPropertyValue('--sheet-h')) || 0 : 0;
      const sheetOverCamera = !!root && root.clientHeight - sheetPx < CORNER_BAND_PX;
      setShowCaptureHint(
        !isInCooldown && !nudgeSuppressed && !sheetOverCamera && (
          now - lastRefusedRef.current < NUDGE_REFUSED_MS
          || now - lastActivityRef.current >= NUDGE_IDLE_MS
        ),
      );
    }, 1000);
    return () => clearInterval(id);
  }, [isInCooldown, nudgeSuppressed]);

  // Manual OCR capture: grab the sharpest full frame and hand it to the parent
  // WITHOUT a decoded barcode. OCR then reads the name/weight AND the printed
  // digit string under the barcode (used as the dedupe ID). Guarded against the
  // post-scan cooldown and rapid re-taps.
  const handleManualCaptureClick = useCallback(async () => {
    if (isInCooldown || captureBusy || !onManualCapture) return;
    const video = videoRef.current;
    if (!video) return;
    setCaptureBusy(true);
    setFlashColor('green');
    setTimeout(() => setFlashColor(null), 200);
    try {
      const imageData = await captureSharpestFrame(video).catch(() => snapshotFrame(video));
      if (imageData) onManualCapture(imageData);
      lastActivityRef.current = Date.now();
      setShowCaptureHint(false);
    } finally {
      setTimeout(() => setCaptureBusy(false), 1200);
    }
  }, [isInCooldown, captureBusy, onManualCapture]);

  // ── Tap-anywhere-on-the-camera capture ──
  // A tap has to be a TAP: one finger, almost no travel, and let go quickly.
  // That distinction is the whole reason this can be on by default — a swipe
  // across the viewfinder, a drag that started on the camera and ended on the
  // sheet, a second finger pinching to zoom, or a hand resting on the glass
  // while the worker lifts a carton all fail one of the three tests and
  // capture nothing. A phantom box costs the worker a delete, so the gesture
  // errs towards doing nothing.
  const tapStartRef = useRef<{ id: number; x: number; y: number; t: number } | null>(null);

  const handleTapPointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    // Any non-primary pointer means a multi-touch gesture (pinch-zoom) — arm
    // nothing, and disarm whatever the first finger armed.
    if (!e.isPrimary) {
      tapStartRef.current = null;
      return;
    }
    tapStartRef.current = { id: e.pointerId, x: e.clientX, y: e.clientY, t: e.timeStamp };
  }, []);

  const handleTapPointerUp = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const start = tapStartRef.current;
      tapStartRef.current = null;
      if (!start || start.id !== e.pointerId) return;
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > TAP_MAX_MOVE_PX) return;
      if (e.timeStamp - start.t > TAP_MAX_MS) return;
      handleManualCaptureClick();
    },
    [handleManualCaptureClick]
  );

  const handleTapPointerCancel = useCallback(() => {
    tapStartRef.current = null;
  }, []);

  // ── Hardware capture trigger: Bluetooth remote keystroke ──
  // Opt-in (settings). A paired BT camera-remote / ring clicker emits a real
  // keydown; we fire the same manual-capture path. Deterministic — one press =
  // one capture (handleManualCaptureClick is debounced by cooldown/captureBusy,
  // so a held or repeated key can't double-fire). Ignored while typing.
  useEffect(() => {
    if (!hardwareTriggerEnabled || !onManualCapture) return;
    const TRIGGER_KEYS = new Set([
      'Enter', ' ', 'Spacebar', 'ArrowUp', 'ArrowDown',
      'AudioVolumeUp', 'AudioVolumeDown', 'VolumeUp', 'VolumeDown',
      'MediaPlayPause',
    ]);
    function onKey(e: KeyboardEvent) {
      const tgt = e.target as HTMLElement | null;
      if (
        tgt &&
        (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA' || tgt.isContentEditable)
      ) {
        return; // don't hijack count inputs / the edit modal
      }
      if (!TRIGGER_KEYS.has(e.key)) return;
      e.preventDefault();
      handleManualCaptureClick();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [hardwareTriggerEnabled, onManualCapture, handleManualCaptureClick]);

  const stopNativeScanning = () => {
    // The scanner is going away: what it saw and never confirmed is reported
    // now or never. A camera restart (switch, resume) keeps the counts.
    if (!isMountedRef.current) {
      traceDropped(droppedThrottleRef.current, confirmerRef.current.drain('camera_stop'), Date.now());
    }
    if (animationFrameRef.current) {
      cancelAnimationFrame(animationFrameRef.current);
    }
    e2eWorkerRef.current?.terminate();
    e2eWorkerRef.current = null;
    if (streamRef.current) {
      streamRef.current.getTracks().forEach(track => track.stop());
      streamRef.current = null;
    }
  };

  const switchCamera = useCallback(() => {
    if (cameras.length === 0) return;

    stopNativeScanning();

    // Cycle to next camera
    const nextIndex = (currentCameraIndex + 1) % cameras.length;
    const nextCamera = cameras[nextIndex];

    setCurrentCameraIndex(nextIndex);

    // Persist this explicit choice — survives the per-pallet
    // SmartScanner remount (driven by the `key` prop on pallet-verify)
    // and across page reloads. Without this the worker had to switch
    // away from ultrawide on every single pallet.
    try {
      window.localStorage?.setItem(CAMERA_PREFERENCE_KEY, nextCamera.deviceId);
    } catch {
      // localStorage may throw (privacy mode); preference just won't persist.
    }

    // Create informative label
    let label = nextCamera.label || `Camera ${nextIndex + 1}`;

    // Simplify label (remove technical IDs in parentheses)
    label = label.replace(/\([^)]*\)/g, '').trim();

    // Add position indicator
    label = `${label} (${nextIndex + 1}/${cameras.length})`;

    setCurrentCameraLabel(label);

    console.log('[SmartScanner] Switching to camera:', nextCamera.label, nextCamera.deviceId.slice(0, 8) + '...');
  }, [cameras, currentCameraIndex]);

  const startNativeScanning = async () => {
    try {
      const currentCamera = cameras[currentCameraIndex];

      if (!currentCamera) {
        console.error('[SmartScanner] No camera selected');
        return;
      }

      console.log('[SmartScanner] Starting camera:', currentCamera.label, currentCamera.deviceId.slice(0, 8) + '...');

      // Try with deviceId first, with flexible constraints
      let stream: MediaStream | null = null;

      try {
        // Attempt 1: Use specific deviceId (preferred method)
        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            deviceId: { exact: currentCamera.deviceId },
            width: { ideal: 1920 },
            height: { ideal: 1080 },
          },
          audio: false,
        });
        console.log('[SmartScanner] Camera started with deviceId');
      } catch (deviceIdError) {
        console.warn('[SmartScanner] Failed with deviceId, trying with facingMode fallback:', deviceIdError);

        // Attempt 2: Fallback to facingMode (less precise but more compatible)
        const isFrontCamera = currentCamera.label.toLowerCase().includes('front') ||
                              currentCamera.label.toLowerCase().includes('user') ||
                              currentCamera.label.toLowerCase().includes('face');

        const facingMode = isFrontCamera ? 'user' : 'environment';

        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: facingMode },
            width: { ideal: 1280 }, // Lower resolution for compatibility
            height: { ideal: 720 },
          },
          audio: false,
        });
        console.log('[SmartScanner] Camera started with facingMode:', facingMode);
      }

      if (!stream) {
        throw new Error('Failed to get camera stream');
      }

      streamRef.current = stream;

      if (videoRef.current && isMountedRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
        setDiag({ state: 'ready' });
        try {
          const settings = stream.getVideoTracks()[0]?.getSettings?.();
          trace('ui', 'cam_start', {
            engine: engineRef.current,
            camera: currentCamera.label || undefined,
            width: settings?.width, height: settings?.height,
          });
        } catch { /* tracing never breaks the camera */ }
        scanContinuously();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[SmartScanner] Camera error:', err);
      trace('ui', 'cam_error', { name: err instanceof Error ? err.name : undefined, message: message.slice(0, 300) });
      setDiag({ state: 'error', message });
      onError?.(message);
    }
  };

  const scanContinuously = async () => {
    if (!videoRef.current || !canvasRef.current || !isMountedRef.current) return;

    const video = videoRef.current;
    const canvas = canvasRef.current;
    // Both decoders read this canvas back every frame (ZXing via getImageData,
    // the native detector from the pixel buffer); the hint keeps it CPU-backed
    // so those reads don't stall on a GPU round-trip.
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;

    // Decoder for this loop. Starts on whatever pickDecodeEngine chose; a
    // native detector that rejects at runtime is swapped for ZXing in place,
    // without restarting the camera.
    let decoder: FrameDecoder | null = null;
    let decoderLoading: Promise<void> | null = null;
    let nativeErrors = 0;
    let lastDecodeAt = 0;
    // Smoothed wall time of one decode attempt (bitmap/canvas prep + detect).
    let decodeCostMs = 0;
    let bitmapPath = typeof createImageBitmap === 'function';
    // Raw frames and "thickened" frames take turns (lib/barcode-frame.ts):
    // thin-printed or glary stickers only decode once their bars are grown a
    // pixel, bold ones only decode raw. A pass that read something is kept.
    let pass: DecodePass = 'raw';
    let thickScratch: Uint8Array | undefined;
    // Own canvas, so alternating passes never resize the shared one.
    const thickCanvas = document.createElement('canvas');
    const thickCtx = thickCanvas.getContext('2d', { willReadFrequently: true });

    // Confirm and hand over a frame's reads — from the platform detector
    // (`via` = its pass) or from the edge-to-edge worker. Both feed the same
    // two-reads rule, so one read from each confirms as well as two from one.
    const consume = async (reads: FrameRead[], via: string) => {
      const now = Date.now();

      // A carton code and the product code it carries: the carton code is the
      // carton (David's Well Done 48288, 2026-10-11 — the EAN-13 on the brand
      // sticker won the race and booked every carton as one). The two
      // decoders hand over their reads of one frame separately, so carton
      // codes are remembered for the confirmer's window, and a product code
      // already counting from earlier frames loses its count once its carton
      // code shows up. A fragment of the carton code goes the same way (it
      // would confirm, be refused as too short, and start the 3 s cooldown
      // that then discards the carton code's own confirmation).
      let frameReads = reads;
      if (preferCartonCodesRef.current) {
        const memory = cartonCodesRef.current;
        frameReads = memory.filter(reads, now);
        traceDropped(droppedThrottleRef.current, confirmerRef.current.forget((v) => memory.claims(v)), now);
      }

      // Multi-read validation: 2 identical reads within 3 seconds, per value.
      // A first read is not traced on its own any more: nearly every one
      // confirms on the next frame (25/10: all 99 cartons, 0.34 s median), so
      // `read_unconfirmed` made every carton look refused. What is traced is
      // the confirmation and each value that left unconfirmed.
      const { confirmed, progress, confirmedFirstAt, confirmedReads, dropped } = confirmerRef.current.add(
        frameReads, now, via, readPolicyRef.current,
      );
      traceDropped(droppedThrottleRef.current, dropped, now);
      if (!confirmed) {
        setCaptureCount(progress);
        return;
      }
      const barcode = confirmed;

      // SUCCESS: 2 identical reads confirmed
      console.log('[SmartScanner] Barcode confirmed:', barcode, `(${via})`);
      setCaptureCount(0);
      healthRef.current.confirm(now);
      // The carton just taken, re-read inside its cooldown, is the normal tail
      // of every scan — neither a confirmation nor a drop worth a trace row.
      // A refused value has no cooldown, so a camera resting on it confirms
      // every pair of frames: its trace rides the refused throttle instead.
      const sinceLastScan = now - lastScanTimeRef.current;
      const accept = acceptValueRef.current;
      const refused = !!accept && !accept(barcode);
      const refusedAllowed = refused && refusedThrottleRef.current.allow(barcode, now);
      if (refused ? refusedAllowed : !(sinceLastScan < 3000 && barcode === lastScannedRef.current)) {
        trace('ui', 'scan_confirmed', {
          value: barcode, via, ms_from_first_read: now - (confirmedFirstAt ?? now), reads: confirmedReads,
        });
      }

      // A value the page refuses outright (a short fragment that is not a
      // known item code): tell the page, but never arm the cooldown for it —
      // that cooldown discarded the carton's real code (2026-10-15).
      if (refused) {
        if (refusedAllowed) {
          const parsedRefused = parseIsraeliBarcode(barcode) || {
            type: 'unknown', sku: barcode, weight: 0, expiry: '', raw_barcode: barcode,
            expiry_source: 'ocr_required' as const,
          };
          onBarcodeDetected(barcode, parsedRefused, undefined);
        }
        return;
      }

      // Check cooldown
      const timeSinceLastScan = now - lastScanTimeRef.current;
      if (timeSinceLastScan < 3000) {
        console.log('[SmartScanner] Cooldown active, ignoring confirmed scan');
        if (barcode !== lastScannedRef.current && cooldownThrottleRef.current.allow(barcode, now)) {
          trace('ui', 'cooldown_drop', { value: barcode, held_by: lastScannedRef.current, ms: timeSinceLastScan });
        }
        return;
      }

      // Process confirmed scan
      lastScannedRef.current = barcode;
      lastScanTimeRef.current = now;
      lastActivityRef.current = now; // a decode just happened — reset the manual-capture nudge

      // Decide saved-vs-duplicate NOW, while we still have to paint
      // something. The parent's own duplicate verdict only arrives after
      // the sharpest-frame capture below (~400ms), which is far too late
      // to be showing a green "saved" in the meantime.
      const isDup = isDupRef.current?.(barcode) ?? false;
      outcomeRef.current = isDup ? 'duplicate' : 'saved';
      setScanOutcome(outcomeRef.current);
      if (isDup) setRejectKind('duplicate');
      if (!isDup && holdClaimRef.current === 'saved') {
        savedCountRef.current += 1;
        setSavedNumber(listCountRef.current != null ? listCountRef.current + 1 : savedCountRef.current);
      }

      // Set cooldown state
      inCooldownRef.current = true;
      setIsInCooldown(true);
      setCooldownTimeLeft(3);

      // Start cooldown countdown timer
      let countdown = 3;
      const countdownInterval = setInterval(() => {
        countdown--;
        setCooldownTimeLeft(countdown);
        if (countdown <= 0) {
          clearInterval(countdownInterval);
          inCooldownRef.current = false;
          setIsInCooldown(false);
        }
      }, 1000);

      // Long enough to register as a deliberate confirmation rather than a
      // blink. A re-read keeps the old short blink — blue where a decode
      // is the save ("already counted"), red where it is a rejection
      // (/issue) — and the frame behind it carries the message.
      setFlashColor(isDup ? (holdClaimRef.current === 'saved' ? 'blue' : 'red') : 'green');
      setTimeout(() => setFlashColor(null), isDup ? 200 : 420);

      // Vibration handled by parent component with settings check

      const parsedData = parseIsraeliBarcode(barcode) || {
        type: 'unknown',
        sku: barcode,
        weight: 0,
        expiry: '',
        raw_barcode: barcode,
        expiry_source: 'ocr_required' as const
      };

      // OCR image: sharpest of a short burst of FULL-frame stills (not the
      // cropped barcode region) so the whole sticker is captured and motion
      // blur from the aiming moment is avoided. Runs inside the 3s cooldown.
      const imageData = await captureSharpestFrame(video).catch(() => snapshotFrame(video));
      onBarcodeDetected(barcode, parsedData, imageData);
    };

    // Edge-to-edge Code 128 reader (lib/code128-e2e.ts) in a worker. It reads
    // the thin-printed supplier stickers the platform detector misses (and
    // the misprinted ones with a dead printhead dot), and runs beside it, not
    // instead of it. One frame in flight at a time; if the worker cannot be
    // created the loop simply runs without it.
    let e2e: Worker | null = null;
    let e2eBusy = false;
    let e2eLastPost = 0;
    const e2eCanvas = document.createElement('canvas');
    const e2eCtx = e2eCanvas.getContext('2d', { willReadFrequently: true });
    try {
      e2eWorkerRef.current?.terminate();
      const worker = new Worker(new URL('../../lib/code128.worker.ts', import.meta.url));
      e2e = worker;
      e2eWorkerRef.current = worker;
      worker.onmessage = (ev: MessageEvent<{ reads: FrameRead[] }>) => {
        e2eBusy = false;
        if (!isMountedRef.current || pausedRef.current || e2eWorkerRef.current !== worker) return;
        const { reads } = ev.data;
        healthRef.current.e2e(reads.length, reads.map((r) => r.value));
        if (reads.length > 0) void consume(reads, 'e2e');
      };
      worker.onerror = (err) => {
        console.warn('[SmartScanner] Code 128 worker failed — platform detector only:', err.message);
        worker.terminate();
        if (e2e === worker) e2e = null;
      };
    } catch (err) {
      console.warn('[SmartScanner] Code 128 worker unavailable — platform detector only:', err);
      e2e = null;
    }

    const ensureDecoder = () => {
      if (decoder && decoder.engine === engineRef.current) return;
      if (decoderLoading) return;
      const loading = (async () => {
        try {
          if (engineRef.current === 'native') {
            try {
              decoder = createNativeDecoder();
            } catch (err) {
              console.warn('[SmartScanner] BarcodeDetector constructor threw — using ZXing:', err);
              trace('ui', 'engine_fallback', { from: 'native', to: 'zxing', reason: 'constructor threw' });
              engineRef.current = 'zxing';
              decoder = await createZxingDecoder();
              onScannerTypeDetected?.('fallback');
            }
          } else {
            decoder = await createZxingDecoder();
          }
        } catch (err) {
          console.error('[SmartScanner] Could not create any decoder:', err);
        }
      })();
      // Cleared from a continuation, never from inside the IIFE: the native
      // branch has no await, so a `finally` in there would run BEFORE this
      // assignment and leave the flag set forever.
      decoderLoading = loading;
      loading.finally(() => {
        if (decoderLoading === loading) decoderLoading = null;
      });
    };

    const switchToZxing = async (reason: string) => {
      if (engineRef.current === 'zxing') return;
      console.warn(`[SmartScanner] Switching to ZXing decoder: ${reason}`);
      trace('ui', 'engine_fallback', { from: engineRef.current, to: 'zxing', reason: reason.slice(0, 200) });
      engineRef.current = 'zxing';
      decoder = null;
      ensureDecoder();
      await decoderLoading;
      onScannerTypeDetected?.('fallback');
    };
    ensureDecoder();

    const detect = async () => {
      if (!isMountedRef.current) return;

      // Paused: keep the loop alive (so resuming needs no restart) but read
      // nothing. Deliberately before the readyState check — a paused <video>
      // still reports readyState 4, so this must short-circuit first.
      if (pausedRef.current) {
        animationFrameRef.current = requestAnimationFrame(detect);
        return;
      }

      if (!video.readyState || video.readyState < 2) {
        animationFrameRef.current = requestAnimationFrame(detect);
        return;
      }

      // Pace the decoder instead of running it on every animation frame. The
      // skipped frames cost nothing — no video readback, no canvas draw.
      const nowMs = performance.now();
      const baseInterval =
        engineRef.current === 'zxing' ? ZXING_MIN_INTERVAL_MS : NATIVE_MIN_INTERVAL_MS;
      const minInterval = Math.min(
        DECODE_MAX_INTERVAL_MS,
        Math.max(baseInterval, decodeCostMs * DECODE_BACKOFF_FACTOR),
      );
      if (nowMs - lastDecodeAt < minInterval) {
        animationFrameRef.current = requestAnimationFrame(detect);
        return;
      }
      lastDecodeAt = nowMs;

      try {
        ensureDecoder();
        const active = decoder;
        if (!active) {
          animationFrameRef.current = requestAnimationFrame(detect);
          return;
        }

        const roi = decodeRegion(video, video.parentElement);
        // While the sheet is being dragged (BottomSheet publishes
        // `--sheet-h-dur: 0s` for exactly that window) give the finger the
        // whole main thread; the loop resumes the moment it settles.
        if (roi.dragging) {
          lastDecodeAt = 0;
          animationFrameRef.current = requestAnimationFrame(detect);
          return;
        }

        // Hand the visible strip to the Code 128 worker at camera resolution
        // (a starved 1-module bar is ~2 px; any shrink loses it). The `thick`
        // pass reads exactly these pixels anyway, so it shares its copy below;
        // every other pass grabs its own.
        const e2eDue = !!e2e && !!e2eCtx && !e2eBusy && nowMs - e2eLastPost >= E2E_MIN_INTERVAL_MS;
        const postE2E = (pixels: Uint8ClampedArray, width: number, height: number) => {
          if (!e2e) return;
          e2eBusy = true;
          e2eLastPost = nowMs;
          e2e.postMessage({ buffer: pixels.buffer, width, height }, [pixels.buffer]);
        };
        if (e2eDue && e2eCtx && !(pass === 'thick' && active.engine === 'native' && thickCtx)) {
          const k = Math.min(1, THICK_MAX_EDGE_PX / Math.max(roi.sw, roi.sh));
          const ew = Math.max(1, Math.round(roi.sw * k));
          const eh = Math.max(1, Math.round(roi.sh * k));
          if (e2eCanvas.width !== ew || e2eCanvas.height !== eh) {
            e2eCanvas.width = ew;
            e2eCanvas.height = eh;
          }
          e2eCtx.drawImage(video, roi.sx, roi.sy, roi.sw, roi.sh, 0, 0, ew, eh);
          postE2E(e2eCtx.getImageData(0, 0, ew, eh).data, ew, eh);
        }

        // Native path: crop + shrink straight from the video into an
        // ImageBitmap (GPU-side in Chrome), so the only pixels that ever reach
        // the CPU are the ones the detector needs. Falls back to the canvas
        // permanently if this browser can't do it.
        let source: HTMLCanvasElement | ImageBitmap | ImageData = canvas;
        let bitmap: ImageBitmap | null = null;
        const thick = pass !== 'raw';
        if (active.engine === 'native' && bitmapPath && !thick) {
          try {
            bitmap = await createImageBitmap(
              video,
              roi.sx,
              roi.sy,
              roi.sw,
              roi.sh,
              roi.scaled
                ? { resizeWidth: roi.dw, resizeHeight: roi.dh, resizeQuality: 'low' }
                : undefined,
            );
            if (!bitmap.width || !bitmap.height) {
              bitmap.close();
              bitmap = null;
              bitmapPath = false;
            } else {
              source = bitmap;
            }
          } catch (err) {
            bitmapPath = false;
            console.warn('[SmartScanner] createImageBitmap(video) unavailable — using canvas:', err);
          }
        }
        if (thick && thickCtx) {
          const k =
            Math.min(1, THICK_MAX_EDGE_PX / Math.max(roi.sw, roi.sh)) *
            (pass === 'thickSmall' ? THICK_SMALL_SCALE : 1);
          const tw = Math.max(1, Math.round(roi.sw * k));
          const th = Math.max(1, Math.round(roi.sh * k));
          if (thickCanvas.width !== tw || thickCanvas.height !== th) {
            thickCanvas.width = tw;
            thickCanvas.height = th;
          }
          thickCtx.drawImage(video, roi.sx, roi.sy, roi.sw, roi.sh, 0, 0, tw, th);
          const px = thickCtx.getImageData(0, 0, tw, th);
          if (e2eDue && pass === 'thick' && active.engine === 'native') {
            postE2E(new Uint8ClampedArray(px.data), tw, th);
          }
          thickScratch = thickenBars(px, thickScratch);
          // BarcodeDetector takes the pixels as they are; ZXing reads a canvas.
          if (active.engine === 'native') {
            source = px;
          } else {
            thickCtx.putImageData(px, 0, 0);
            source = thickCanvas;
          }
        } else if (!bitmap) {
          // Resizing a canvas reallocates its backing store; only do it when
          // the visible region actually changed (sheet moved, rotation).
          if (canvas.width !== roi.dw || canvas.height !== roi.dh) {
            canvas.width = roi.dw;
            canvas.height = roi.dh;
          }
          ctx.drawImage(video, roi.sx, roi.sy, roi.sw, roi.sh, 0, 0, roi.dw, roi.dh);
          source = canvas;
        }

        let reads: FrameRead[] = [];
        try {
          reads = await active.detect(source);
          if (active.engine === 'native') nativeErrors = 0;
          const took = performance.now() - nowMs;
          decodeCostMs = decodeCostMs === 0 ? took : decodeCostMs * 0.7 + took * 0.3;
        } catch (err) {
          if (active.engine === 'native') {
            nativeErrors += 1;
            const name = err instanceof Error ? err.name : '';
            // NotSupportedError is the "service unavailable" case and is
            // permanent for this session; anything else gets a few chances.
            if (name === 'NotSupportedError' || nativeErrors >= NATIVE_MAX_ERRORS) {
              await switchToZxing(`native detect() failed ${nativeErrors}× (${name || String(err)})`);
            } else {
              console.warn('[SmartScanner] native detect() error:', err);
            }
          } else {
            throw err;
          }
        } finally {
          bitmap?.close();
        }
        // Native only: the JS ZXing fallback read none of the thin stickers
        // thickened either (bench 2026-10-03), so it keeps its full raw cadence.
        pass = active.engine === 'native' ? nextPass(pass, reads.length > 0) : 'raw';
        healthRef.current.frame(reads.length, reads.map((r) => r.value));

        if (reads.length > 0) await consume(reads, `${pass} pass`);
      } catch (err) {
        console.error('[SmartScanner] Detection error:', err);
      }

      animationFrameRef.current = requestAnimationFrame(detect);
    };

    detect();
  };

  useEffect(() => {
    if (isSupported === true && cameras.length > 0) {
      startNativeScanning();
    }
    return () => {
      stopNativeScanning();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSupported, currentCameraIndex, cameras.length]);

  // `scanner_health` heartbeat (trace only): every 15 s while the camera is
  // open — frames decoded, frames with a read (each decoder), values seen,
  // time since the last confirmed read and since the last read of any kind.
  // It also reports values whose 3 s window closed since the last frame with
  // a read. Silent while paused or before the stream exists.
  useEffect(() => {
    if (isSupported !== true) return;
    const id = setInterval(() => {
      if (!streamRef.current || pausedRef.current) return;
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      const now = Date.now();
      traceDropped(droppedThrottleRef.current, confirmerRef.current.sweep(now), now);
      trace('ui', 'scanner_health', healthRef.current.snapshot(now, { engine: engineRef.current }));
    }, HEALTH_MS);
    return () => clearInterval(id);
  }, [isSupported]);

  // Resume the camera after the page comes back from background. Mobile
  // browsers freeze MediaStream tracks while the tab is hidden; on return
  // they don't restart, so the worker sees a frozen frame until reload.
  // We restart only when we can prove the existing stream is dead (a track
  // is no longer `live` OR the <video> is paused) — so a clean foreground
  // tab-switch doesn't cause an unnecessary camera flicker.
  useEffect(() => {
    function isStreamDead() {
      const s = streamRef.current;
      if (!s) return false; // never started yet — let the normal effects handle it
      if (videoRef.current?.paused) return true;
      return !s.getVideoTracks().some((t) => t.readyState === 'live');
    }
    function maybeRestart() {
      if (!isMountedRef.current) return;
      if (document.visibilityState !== 'visible') return;
      if (isSupported !== true || cameras.length === 0) return;
      if (!isStreamDead()) return;
      console.log('[SmartScanner] Resuming from background — stream dead, restarting');
      stopNativeScanning();
      startNativeScanning();
    }
    document.addEventListener('visibilitychange', maybeRestart);
    window.addEventListener('pageshow', maybeRestart);
    return () => {
      document.removeEventListener('visibilitychange', maybeRestart);
      window.removeEventListener('pageshow', maybeRestart);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSupported, cameras.length]);

  // Loading state
  if (isSupported === null) {
    return (
      <div className={`w-full bg-cam-scrim rounded-xl flex items-center justify-center ${className || 'aspect-square'}`}>
        <p className="text-cam-ink-muted">{tr('scanner.initializing')}</p>
      </div>
    );
  }

  // Browser not supported
  if (!isSupported) {
    return (
      <div className={`w-full bg-cam-scrim rounded-xl flex flex-col items-center justify-center gap-3 p-6 ${className || 'aspect-square'}`}>
        <AlertTriangle className="w-10 h-10 text-warn" />
        <p className="text-cam-ink font-medium text-center">{tr('scanner.notSupportedTitle')}</p>
        <p className="text-cam-ink-muted text-sm text-center">
          {tr('scanner.notSupportedDesc')}
        </p>
      </div>
    );
  }

  // How a rejection reads. "Already counted" (a duplicate where a decode IS
  // the save) is information, not a failure: blue. A misread, a clash with
  // another worker, and any rejection on /issue stay red.
  const rejectTone: 'info' | 'danger' = rejectKind === 'duplicate' && holdClaim === 'saved' ? 'info' : 'danger';
  const holdTone: 'ok' | 'info' | 'danger' = scanOutcome === 'saved' ? 'ok' : rejectTone;
  const rejectLabel = holdClaim !== 'saved'
    ? tr('scanner.scanRejected')
    : rejectKind === 'duplicate'
      ? tr('scanner.alreadyCounted')
      : rejectKind === 'rejected'
        ? tr('scanner.badRead')
        : tr('scanner.alreadyScanned');
  // Calm unless the page lets it nudge (see `nudgeSuppressed`) — derived here
  // so a suppression takes effect at once, not at the next interval tick.
  const nudge = showCaptureHint && !nudgeSuppressed;

  // Native scanner
  return (
    <div ref={rootRef} className={`relative w-full bg-black rounded-xl overflow-hidden ${className || 'aspect-square'}`}>
      <video
        ref={videoRef}
        className="absolute inset-0 w-full h-full object-cover"
        playsInline
        muted
      />
      <canvas ref={canvasRef} className="hidden" />

      {/* Tap-anywhere capture. A full-area transparent layer that fires the same
          manual capture as the on-screen button — no aiming for a small target
          with a carton in the other hand. Placed BEFORE the control buttons in
          the DOM so the camera-switch / capture buttons (later siblings,
          pointer-events-auto) paint on top and still receive their own taps;
          they are siblings, not children, so tapping one cannot also fire this.
          Unmounted during the cooldown so a tap can't queue a capture mid-hold
          (the handler bails on cooldown too). Not focusable and aria-hidden:
          the "capture anyway" button below is the accessible control, and a
          full-screen tab stop would only get in the way. */}
      {tapCaptureEnabled && onManualCapture && !isInCooldown && (
        <div
          onPointerDown={handleTapPointerDown}
          onPointerUp={handleTapPointerUp}
          onPointerCancel={handleTapPointerCancel}
          className="absolute inset-0 z-0"
          style={{ touchAction: 'manipulation' }}
          aria-hidden
        />
      )}

      {/* Camera flash overlay */}
      {flashColor && (
        <div
          className={`absolute inset-0 pointer-events-none ${flashColor === 'green' ? 'bg-ok/70' : flashColor === 'blue' ? 'bg-brand/70' : 'bg-danger/70'
            }`}
          style={{
            animation: `cameraFlash ${flashColor === 'green' ? '0.42s' : '0.2s'} ease-out forwards`,
            zIndex: 10
          }}
        />
      )}

      {/* Whole-camera tint for the post-scan hold. The frame alone is a small
          box in the middle of a busy video; tinting everything green (or red)
          for the full 3s is what makes the outcome readable from arm's length.
          Decodes are ignored during the hold anyway, so nothing is lost. */}
      {isInCooldown && (
        <div
          className={`absolute inset-0 pointer-events-none ${holdTone === 'ok' ? 'bg-ok/20' : holdTone === 'info' ? 'bg-brand/20' : 'bg-danger/20'}`}
          style={{ zIndex: 5 }}
        />
      )}

      {/* Diagnostic overlay — visible camera state for debugging silent failures */}
      {diag.state !== 'ready' && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-cam-scrim text-cam-ink p-6 text-center">
          {diag.state === 'init' && (
            <>
              <div className="animate-spin rounded-full h-10 w-10 border-2 border-line-strong border-t-brand mb-4" />
              <p className="text-base font-bold">{tr('scanner.requestingPermission')}</p>
              <p className="text-xs text-cam-ink-muted mt-2">{tr('scanner.permissionHint')}</p>
            </>
          )}
          {diag.state === 'no_cameras' && (
            <>
              <AlertTriangle className="w-10 h-10 text-warn mb-3" />
              <p className="text-base font-extrabold">{tr('scanner.noCamerasTitle')}</p>
              <p className="text-xs text-cam-ink-muted mt-2 max-w-xs">
                {tr('scanner.noCamerasDesc')}
              </p>
              <button
                onClick={() => {
                  setDiag({ state: 'init' });
                  enumerateCameras();
                }}
                className="mt-4 tap-target bg-brand hover:bg-brand-hover active:bg-brand-active text-ink-inverse px-5 py-2 rounded-xl text-sm font-extrabold"
              >
                {tr('common.retry')}
              </button>
            </>
          )}
          {diag.state === 'error' && (
            <>
              <AlertTriangle className="w-10 h-10 text-danger mb-3" />
              <p className="text-base font-extrabold">{tr('scanner.cameraErrorTitle')}</p>
              <p className="text-xs text-danger-weak-ink mt-2 break-words max-w-xs font-mono" dir="ltr">
                {diag.message}
              </p>
              <p className="text-xs text-cam-ink-muted mt-3 max-w-xs">
                {tr('scanner.cameraErrorHint')}
              </p>
              <button
                onClick={() => {
                  setDiag({ state: 'init' });
                  enumerateCameras();
                }}
                className="mt-4 tap-target bg-brand hover:bg-brand-hover active:bg-brand-active text-ink-inverse px-5 py-2 rounded-xl text-sm font-extrabold"
              >
                {tr('common.retry')}
              </button>
            </>
          )}
        </div>
      )}

      {/* Minimal scanning indicator. `--sheet-w` is set by BottomSheet when it
          docks as a side panel (wide landscape hosts — tablets on their side);
          every overlay here then keeps to the camera the worker can see
          instead of centring under the panel. 0 on a bottom sheet. */}
      <div
        className="absolute inset-0 pointer-events-none"
        style={{ insetInlineEnd: 'var(--sheet-w, 0px)' }}
      >
        {/* Target box — centered square (legacy) or terminal corner frame */}
        <div
          className={
            frame === 'corner'
              ? 'absolute inset-x-0 top-0 flex flex-col items-center justify-center px-6 py-3'
              : 'absolute inset-0 flex items-center justify-center'
          }
          style={
            frame === 'corner'
              ? {
                  // Centre the frame in the camera the worker can actually SEE:
                  // the strip above the bottom sheet, not the whole element.
                  // `--sheet-h` is published by BottomSheet as it drags and
                  // snaps (a CSS var, not a prop — the height changes on every
                  // pointermove and re-rendering the live camera at that rate
                  // is not affordable). The min() keeps CORNER_BAND_PX of room
                  // so the tall snap can't centre the frame under the sheet;
                  // there it stays top-anchored, as it always was.
                  // Centre the frame in the visible strip, EXCEPT that its
                  // bottom edge must clear the capture control + hint stacked
                  // above the sheet (CONTROL_STACK_PX). With the frame centred
                  // in a wrapper whose bottom is B, its bottom edge sits at
                  // (100% + B)/2 − CORNER_BAND/2, so clearing the control needs
                  // B ≥ 2·sheet + CORNER_BAND + 2·CONTROL_STACK − 100%. On a
                  // tall strip that term is negative and the plain sheet
                  // height wins; on a short one it lifts the frame just enough.
                  bottom: `min(max(var(--sheet-h, 0px), calc(2 * var(--sheet-h, 0px) + ${CORNER_BAND_PX + 2 * CONTROL_STACK_PX}px - 100%)), calc(100% - ${CORNER_BAND_PX}px))`,
                  transition: 'bottom var(--sheet-h-dur, 0s) cubic-bezier(.4,0,.2,1)',
                }
              : undefined
          }
        >
          {frame === 'corner' && (
            <span className="text-[10px] font-semibold mb-2" style={{ color: 'rgba(226,232,240,.5)' }}>
              {tr('terminal.tapToScan')}
            </span>
          )}
          <div
            className={frame === 'corner' ? 'relative w-full' : 'relative'}
            style={frame === 'corner' ? { maxWidth: CORNER_W, height: CORNER_H } : { width: 240, height: 240 }}
          >

            {/* === POST-SCAN HOLD — green "saved", blue "already counted", or
                red "misread / rejected" === */}
            {isInCooldown && (
              <>
                {/* Thick border + a near-solid fill: the 3px line + 10% tint
                    it replaced was invisible against a bright carton. */}
                <div
                  className={`absolute inset-0 border-[6px] rounded-xl ${
                    holdTone === 'ok' ? 'border-ok' : holdTone === 'info' ? 'border-brand' : 'border-danger'
                  }`}
                  style={{
                    background: HOLD_FILL[holdTone],
                    boxShadow: HOLD_GLOW[holdTone],
                    animation: 'scanHoldIn .32s cubic-bezier(.2,1.3,.4,1)',
                  }}
                />
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5">
                  {holdTone === 'ok' ? (
                    <>
                      <Check
                        className={frame === 'corner' ? 'w-16 h-16 text-white' : 'w-20 h-20 text-white'}
                        strokeWidth={4}
                        style={{
                          animation: 'scanSavedPop .28s cubic-bezier(.2,1.3,.4,1)',
                          filter: 'drop-shadow(0 2px 6px rgba(0,0,0,.5))',
                        }}
                      />
                      <span className="px-4 py-1.5 rounded-full bg-ok text-canvas text-base font-black tracking-[.3px] uppercase shadow-lg">
                        {holdClaim === 'saved'
                          ? tr('scanner.boxSaved', { n: savedNumber })
                          : tr('scanner.boxCaptured')}
                      </span>
                    </>
                  ) : (
                    <>
                      {holdTone === 'info' ? (
                        <CheckCheck
                          className={frame === 'corner' ? 'w-16 h-16 text-white' : 'w-20 h-20 text-white'}
                          strokeWidth={4}
                          style={{
                            animation: 'scanSavedPop .28s cubic-bezier(.2,1.3,.4,1)',
                            filter: 'drop-shadow(0 2px 6px rgba(0,0,0,.5))',
                          }}
                        />
                      ) : (
                        <X
                          className={frame === 'corner' ? 'w-16 h-16 text-white' : 'w-20 h-20 text-white'}
                          strokeWidth={4}
                          style={{
                            animation: 'scanSavedPop .28s cubic-bezier(.2,1.3,.4,1)',
                            filter: 'drop-shadow(0 2px 6px rgba(0,0,0,.5))',
                          }}
                        />
                      )}
                      <span
                        className={`px-4 py-1.5 rounded-full text-white text-base font-black tracking-[.3px] uppercase shadow-lg ${
                          holdTone === 'info' ? 'bg-brand' : 'bg-danger'
                        }`}
                      >
                        {/* "Already counted" is only true where a decode IS the
                            save. On /issue a rejection can equally be not-found,
                            already-issued or a network error — the toast says
                            which, so the frame stays a neutral "Rejected". */}
                        {rejectLabel}
                      </span>
                    </>
                  )}
                  {/* The wait is still real — the scanner ignores decodes for
                      3s — but it no longer shouts. It was a full-height red
                      numeral, which is what made a good scan look like a fault. */}
                  <span
                    className="font-mono text-[11px] font-bold text-white/80"
                    dir="ltr"
                  >
                    {cooldownTimeLeft}
                  </span>
                </div>
              </>
            )}

            {/* === REJECTION OUTSIDE A HOLD (a manual capture turned down) === */}
            {!isInCooldown && isDuplicate && (
              <>
                <div
                  className={`absolute inset-0 border-[6px] rounded-xl ${rejectTone === 'info' ? 'border-brand' : 'border-danger'}`}
                  style={{
                    background: HOLD_FILL[rejectTone],
                    boxShadow: rejectTone === 'info' ? '0 0 0 4px rgba(19,164,236,.35)' : '0 0 0 4px rgba(239,68,68,.35)',
                  }}
                />
                <div className="absolute inset-0 flex items-center justify-center">
                  <span
                    className={`flex items-center gap-1.5 px-4 py-1.5 rounded-full text-white text-base font-black uppercase shadow-lg ${
                      rejectTone === 'info' ? 'bg-brand' : 'bg-danger'
                    }`}
                  >
                    {rejectTone === 'info' && <CheckCheck className="w-5 h-5" strokeWidth={3} />}
                    {rejectLabel}
                  </span>
                </div>
              </>
            )}

            {/* === IDLE / CAPTURING STATE === */}
            {!isInCooldown && !isDuplicate && (
              <>
                {frame === 'corner' ? (
                  <>
                    {/* Terminal corner frame: faint brand fill + 4 L-corners */}
                    <div
                      className="absolute inset-0 rounded-[12px]"
                      style={{
                        border: '1px solid rgba(19,164,236,.2)',
                        // Reading = the frame lights up, not just its outline.
                        background: captureCount > 0 ? 'rgba(19,164,236,.28)' : 'rgba(19,164,236,.05)',
                        boxShadow: captureCount > 0 ? '0 0 0 3px rgba(19,164,236,.35), 0 0 28px rgba(19,164,236,.55)' : 'none',
                        transition: 'background .15s ease-out, box-shadow .15s ease-out',
                      }}
                    />
                    <span className="absolute -top-px -left-px w-6 h-6 border-t-4 border-l-4 border-brand rounded-tl-[10px]" />
                    <span className="absolute -top-px -right-px w-6 h-6 border-t-4 border-r-4 border-brand rounded-tr-[10px]" />
                    <span className="absolute -bottom-px -left-px w-6 h-6 border-b-4 border-l-4 border-brand rounded-bl-[10px]" />
                    <span className="absolute -bottom-px -right-px w-6 h-6 border-b-4 border-r-4 border-brand rounded-br-[10px]" />
                  </>
                ) : (
                  /* Dim green base border (shows unfilled portion) */
                  <div className="absolute inset-0 border-[3px] border-ok/25 rounded-xl" />
                )}

                {/* SVG capture-progress trail. The stroke follows the frame's
                    own hue — the corner frame is brand blue, and stroking its
                    progress in green made the two colours bleed into each
                    other mid-scan. Green stays reserved for the confirmed-scan
                    flash, where it actually means "captured". */}
                <svg
                  className="absolute inset-0 w-full h-full pointer-events-none"
                  viewBox={frame === 'corner' ? `0 0 ${CORNER_W} ${CORNER_H}` : '0 0 240 240'}
                  preserveAspectRatio="none"
                  xmlns="http://www.w3.org/2000/svg"
                >
                  <rect
                    x="1.5" y="1.5"
                    width={frame === 'corner' ? CORNER_W - 3 : 237}
                    height={frame === 'corner' ? CORNER_H - 3 : 237}
                    rx="10"
                    fill="none"
                    stroke={frame === 'corner' ? 'var(--brand)' : 'var(--ok)'}
                    strokeWidth="7"
                    strokeLinecap="round"
                    pathLength="1"
                    strokeDasharray="1"
                    strokeDashoffset={
                      captureCount === 0 ? 1 :
                      captureCount === 1 ? 0.5 : 0
                    }
                    style={{
                      transition: captureCount > 0 ? 'stroke-dashoffset 0.25s ease-out' : 'none',
                    }}
                  />
                </svg>

                {/* "Reading…" — a decode is in progress (first of the two
                    required reads landed). The worker's question at this
                    moment is "is it seeing the barcode?", and a 3px stroke
                    creeping round the frame did not answer it. */}
                {captureCount > 0 && (
                  <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 pointer-events-none">
                    <span
                      className="flex items-center gap-2 px-4 py-1.5 rounded-full bg-brand text-white text-base font-black uppercase shadow-lg"
                      style={{ animation: 'scanSavedPop .18s ease-out' }}
                    >
                      <span className="w-2.5 h-2.5 rounded-full bg-white animate-pulse" />
                      {tr('scanner.reading')}
                    </span>
                    <span className="text-[11px] font-semibold text-white/85" style={{ textShadow: '0 1px 3px rgba(0,0,0,.7)' }}>
                      {tr('scanner.holdStill')}
                    </span>
                  </div>
                )}
              </>
            )}

          </div>
        </div>
        {/* Active scanner indicator. Glass chip (same treatment as the camera
            switch) with the state carried by the dot — the old solid green /
            red fill was a loud block of colour sitting right beside the brand
            frame. */}
        <div className="absolute top-2 left-2">
          <div className={`flex items-center gap-1 px-2 py-1 rounded-full border ${
            isInCooldown
              ? holdTone === 'ok' ? 'bg-ok border-ok' : holdTone === 'info' ? 'bg-brand border-brand' : 'bg-danger border-danger'
              : captureCount > 0
                ? 'bg-brand border-brand'
                : 'border-cam-border bg-cam-chip'
          }`}>
            <div className={`w-2 h-2 rounded-full ${
              isInCooldown || captureCount > 0
                ? 'bg-white'
                : isDuplicate ? (rejectTone === 'info' ? 'bg-brand' : 'bg-danger') : 'bg-ok animate-pulse'
            }`}></div>
            {isInCooldown ? (
              <span className={`text-xs font-bold ${holdTone === 'ok' ? 'text-canvas' : 'text-white'}`} dir="ltr">
                {holdTone === 'danger' ? '✕' : '✓'} {cooldownTimeLeft}s
              </span>
            ) : captureCount > 0 ? (
              <span className="text-white text-xs font-bold">{tr('scanner.reading')}</span>
            ) : isDuplicate ? (
              <span className="text-cam-ink text-xs font-bold">
                {rejectTone === 'info' ? tr('scanner.alreadyCounted') : tr('scanner.duplicateBadge')}
              </span>
            ) : (
              <ScanLine className="w-3 h-3 text-cam-ink" />
            )}
          </div>
        </div>
        {/* Camera switch button — off unless enabled in Settings */}
        {cameraSwitchEnabled && cameras.length > 1 && (
          <div className="absolute top-2 right-2 pointer-events-auto">
            <button
              onClick={switchCamera}
              className="flex items-center gap-1.5 bg-cam-chip hover:bg-cam-chip-hover px-3 py-2 rounded-full text-cam-ink text-xs font-medium transition-colors border border-cam-border"
              aria-label={tr('scanner.switchCamera')}
              title={tr('scanner.tapToSwitch')}
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
              </svg>
              <span className="max-w-[140px] truncate">
                {currentCameraLabel || tr('scanner.cameraGeneric')}
              </span>
            </button>
          </div>
        )}

        {/* Manual OCR-capture fallback — registers a box whose barcode won't
            decode (glare / folded / torn). Subtle by default; pulses after a
            misread or a long spell with no decode (see NUDGE_*).

            Anchored to the top of the BOTTOM SHEET, not to the bottom of this
            element. The camera runs full height *behind* the floating sheet on
            every page that wires `onManualCapture`, so the old `bottom-3` put
            this control — and the hint that explains it — permanently off
            screen: the fallback for a damaged barcode had no reachable UI at
            all. `--sheet-h` is the same live variable the corner frame reads,
            but NOT with the frame's clamp: `min(sheet, 100% - band)` is there
            to let a tall sheet cover the frame and keep it top-anchored, which
            for this control means sliding straight back under the sheet — the
            exact bug being fixed. Here the offset tracks the sheet outright and
            the min() only stops it running off the TOP of the camera region.
            The 0px fallback leaves a sheetless page exactly as it was.

            The hint above the button is all-or-nothing. The stack is a
            column-reverse box from the camera's top edge down to the button,
            and it wraps: when the strip is too short for the hint (a tall
            sheet clamps the button near the top), the hint drops into a second
            flex line, which starts one full width to the side and is clipped
            by overflow-hidden. It used to stick out over the progress header,
            showing only "…camera to capture the label". The padding keeps the
            button exactly where it was (12px above the sheet, 56px band). */}
        {onManualCapture && !isInCooldown && (
          <div
            className="absolute inset-x-0 top-0 flex flex-col-reverse flex-wrap content-start gap-2 pt-2 pb-3 overflow-hidden"
            style={{
              bottom: `min(var(--sheet-h, 0px), calc(100% - ${CONTROL_BAND_PX + 12}px))`,
              transition: 'bottom var(--sheet-h-dur, 0s) cubic-bezier(.4,0,.2,1)',
            }}
          >
            <div className="w-full flex justify-center px-4">
              <button
                onClick={handleManualCaptureClick}
                disabled={captureBusy}
                className={`pointer-events-auto flex items-center gap-1.5 px-4 py-2 rounded-full text-sm font-bold transition-all border disabled:opacity-50 ${
                  nudge
                    ? 'bg-warn text-canvas border-warn animate-pulse shadow-lg scale-105'
                    : 'bg-cam-chip text-cam-ink border-cam-border'
                }`}
              >
                <Camera className="w-4 h-4" /> {tr('scanner.captureAnyway')}
                {/* Tap-anywhere is the default, so it needs no badge — the hint
                    above says it when it matters. The remote is opt-in hardware,
                    and a worker who paired one wants to see the page listening. */}
                {hardwareTriggerEnabled && (
                  <span className={`ms-1 text-[10px] font-semibold ${nudge ? 'text-canvas/80' : 'text-ok-weak-ink'}`}>
                    {tr('scanner.hardwareTriggerOn')}
                  </span>
                )}
              </button>
            </div>
            {nudge && (
              <div className="w-full flex justify-center px-4">
                <span className="text-xs font-semibold text-warn-weak-ink bg-cam-chip border border-cam-border px-3 py-1 rounded-full text-center max-w-[280px]">
                  {tr('scanner.captureHint')}
                </span>
              </div>
            )}
          </div>
        )}

      </div>

      {/* Flash animation CSS */}
      <style jsx>{`
        @keyframes cameraFlash {
          0% { opacity: 1; }
          100% { opacity: 0; }
        }
        @keyframes scanSavedPop {
          0%   { transform: scale(.5); opacity: 0; }
          100% { transform: scale(1);  opacity: 1; }
        }
        @keyframes scanHoldIn {
          0%   { transform: scale(.92); opacity: .3; }
          100% { transform: scale(1);   opacity: 1; }
        }
      `}</style>
    </div>
  );
}
