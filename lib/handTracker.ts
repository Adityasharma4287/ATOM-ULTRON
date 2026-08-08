/* ==================================================================
   lib/handTracker.ts

   MediaPipe HandLandmarker running on the webcam feed. Pinch
   detection with hysteresis: one pinched hand spins the orb, two
   pinched hands zoom by spreading apart or together.
   ================================================================== */

import { HandLandmarker, FilesetResolver } from '@mediapipe/tasks-vision';

// Normalized-coordinate pinch thresholds (thumb-tip to index-tip
// distance, in 0..1 image space). Two different values (hysteresis)
// stop the pinch state from flickering right at the boundary.
const PINCH_ENGAGE = 0.045;
const PINCH_RELEASE = 0.075;

export interface HandGestureState {
  handsVisible: number;
  pinchedHands: number;
  /** Rotation delta to apply this frame (from a single pinched hand moving). */
  rotateDelta: { x: number; y: number } | null;
  /** Zoom delta to apply this frame (from two pinched hands spreading/closing). */
  zoomDelta: number | null;
}

interface HandPoint {
  pinched: boolean;
  midX: number;
  midY: number;
}

export class HandTracker {
  private landmarker: HandLandmarker | null = null;
  private video: HTMLVideoElement;
  private stream: MediaStream | null = null;
  private ready = false;

  // Per-hand-slot hysteresis + previous-frame state (slot = detection
  // index, not a stable hand identity — good enough for a demo).
  private pinchStateBySlot: boolean[] = [false, false];
  private lastSinglePinch: { x: number; y: number } | null = null;
  private lastTwoHandDist: number | null = null;

  // Smoothed (exponential-moving-average) landmark positions — raw
  // per-frame landmarks are noisy, which is what made rotation feel
  // jerky/jumpy. Smoothing them before computing deltas fixes that.
  private smoothSingle: { x: number; y: number } | null = null;
  private smoothDist: number | null = null;
  private readonly SMOOTHING = 0.35; // 0 = no smoothing, 1 = frozen

  constructor(video: HTMLVideoElement) {
    this.video = video;
  }

  /** Loads the MediaPipe WASM runtime + hand landmark model from CDN. */
  async init(): Promise<void> {
    const vision = await FilesetResolver.forVisionTasks(
      'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm'
    );
    // GPU delegate is faster but not supported on every device/browser —
    // fall back to CPU rather than leaving hand tracking broken.
    try {
      this.landmarker = await HandLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath:
            'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
          delegate: 'GPU',
        },
        runningMode: 'VIDEO',
        numHands: 2,
      });
    } catch (err) {
      console.warn('GPU delegate failed, falling back to CPU:', err);
      this.landmarker = await HandLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath:
            'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
          delegate: 'CPU',
        },
        runningMode: 'VIDEO',
        numHands: 2,
      });
    }
    this.ready = true;
  }

  /** Requests webcam access and starts the <video> element playing. */
  async startCamera(): Promise<void> {
    // Smaller capture resolution = much faster per-frame inference,
    // which is what actually caused the page to feel like it was
    // hanging (heavy detection work competing with rendering + voice
    // recognition on the same main thread every frame).
    this.stream = await navigator.mediaDevices.getUserMedia({
      video: { width: 320, height: 240, facingMode: 'user' },
      audio: false,
    });
    this.video.srcObject = this.stream;
    await this.video.play();
  }

  stopCamera(): void {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
  }

  get isReady(): boolean {
    return this.ready;
  }

  /**
   * Runs detection on the current video frame and returns the gesture
   * state for this frame. Callers should throttle how often this runs
   * (e.g. ~15-20 times per second) rather than every render frame —
   * detection is the expensive part, not the rendering.
   */
  detect(timestampMs: number): HandGestureState {
    const empty: HandGestureState = {
      handsVisible: 0,
      pinchedHands: 0,
      rotateDelta: null,
      zoomDelta: null,
    };
    if (!this.landmarker || !this.ready || this.video.readyState < 2) return empty;

    let hands: { x: number; y: number }[][] = [];
    try {
      const result = this.landmarker.detectForVideo(this.video, timestampMs);
      hands = (result.landmarks ?? []) as { x: number; y: number }[][];
    } catch (err) {
      // A single bad frame shouldn't break tracking — skip it.
      console.warn('Hand detection frame skipped:', err);
      return empty;
    }

    if (hands.length === 0) {
      this.lastSinglePinch = null;
      this.lastTwoHandDist = null;
      this.smoothSingle = null;
      this.smoothDist = null;
      this.pinchStateBySlot = [false, false];
      return { handsVisible: 0, pinchedHands: 0, rotateDelta: null, zoomDelta: null };
    }

    const points: HandPoint[] = hands.slice(0, 2).map((landmarks, slot) => {
      const thumbTip = landmarks[4];
      const indexTip = landmarks[8];
      const dist = Math.hypot(thumbTip.x - indexTip.x, thumbTip.y - indexTip.y);

      const wasPinched = this.pinchStateBySlot[slot];
      const nowPinched = wasPinched ? dist < PINCH_RELEASE : dist < PINCH_ENGAGE;
      this.pinchStateBySlot[slot] = nowPinched;

      return {
        pinched: nowPinched,
        midX: (thumbTip.x + indexTip.x) / 2,
        midY: (thumbTip.y + indexTip.y) / 2,
      };
    });

    const pinched = points.filter((p) => p.pinched);

    // ---- Two hands pinched: zoom by spreading apart / bringing together ----
    if (pinched.length === 2) {
      const [a, b] = pinched;
      const rawDist = Math.hypot(a.midX - b.midX, a.midY - b.midY);
      // Smooth the distance itself (EMA) before diffing frame-to-frame —
      // this is what removes the jumpy/jittery zoom feel.
      const dist =
        this.smoothDist === null
          ? rawDist
          : this.smoothDist * this.SMOOTHING + rawDist * (1 - this.SMOOTHING);
      this.smoothDist = dist;

      let zoomDelta: number | null = null;
      if (this.lastTwoHandDist !== null) {
        // Spreading apart (dist growing) should zoom IN (camera closer),
        // so we invert the sign.
        zoomDelta = -(dist - this.lastTwoHandDist) * 20;
      }
      this.lastTwoHandDist = dist;
      this.lastSinglePinch = null;
      this.smoothSingle = null;
      return { handsVisible: hands.length, pinchedHands: 2, rotateDelta: null, zoomDelta };
    }

    // ---- One hand pinched: spin the orb by dragging ----
    if (pinched.length === 1) {
      const raw = pinched[0];
      // Smooth the pinch point itself before diffing — same fix as above,
      // applied to rotation instead of zoom.
      const smoothed =
        this.smoothSingle === null
          ? { x: raw.midX, y: raw.midY }
          : {
              x: this.smoothSingle.x * this.SMOOTHING + raw.midX * (1 - this.SMOOTHING),
              y: this.smoothSingle.y * this.SMOOTHING + raw.midY * (1 - this.SMOOTHING),
            };
      this.smoothSingle = smoothed;

      let rotateDelta: { x: number; y: number } | null = null;
      if (this.lastSinglePinch !== null) {
        const dx = smoothed.x - this.lastSinglePinch.x;
        const dy = smoothed.y - this.lastSinglePinch.y;
        rotateDelta = { x: dy * 4, y: dx * 4 };
      }
      this.lastSinglePinch = { x: smoothed.x, y: smoothed.y };
      this.lastTwoHandDist = null;
      this.smoothDist = null;
      return { handsVisible: hands.length, pinchedHands: 1, rotateDelta, zoomDelta: null };
    }

    // ---- Hands visible but nothing pinched ----
    this.lastSinglePinch = null;
    this.lastTwoHandDist = null;
    this.smoothSingle = null;
    this.smoothDist = null;
    return { handsVisible: hands.length, pinchedHands: 0, rotateDelta: null, zoomDelta: null };
  }

  dispose(): void {
    this.stopCamera();
    this.landmarker?.close();
    this.landmarker = null;
    this.ready = false;
  }
}
