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

  constructor(video: HTMLVideoElement) {
    this.video = video;
  }

  /** Loads the MediaPipe WASM runtime + hand landmark model from CDN. */
  async init(): Promise<void> {
    const vision = await FilesetResolver.forVisionTasks(
      'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm'
    );
    this.landmarker = await HandLandmarker.createFromOptions(vision, {
      baseOptions: {
        modelAssetPath:
          'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
        delegate: 'GPU',
      },
      runningMode: 'VIDEO',
      numHands: 2,
    });
    this.ready = true;
  }

  /** Requests webcam access and starts the <video> element playing. */
  async startCamera(): Promise<void> {
    this.stream = await navigator.mediaDevices.getUserMedia({
      video: { width: 640, height: 480, facingMode: 'user' },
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
   * state for this frame. Call this once per animation frame.
   */
  detect(timestampMs: number): HandGestureState {
    const empty: HandGestureState = {
      handsVisible: 0,
      pinchedHands: 0,
      rotateDelta: null,
      zoomDelta: null,
    };
    if (!this.landmarker || !this.ready || this.video.readyState < 2) return empty;

    const result = this.landmarker.detectForVideo(this.video, timestampMs);
    const hands = result.landmarks ?? [];

    if (hands.length === 0) {
      this.lastSinglePinch = null;
      this.lastTwoHandDist = null;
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
      const dist = Math.hypot(a.midX - b.midX, a.midY - b.midY);
      let zoomDelta: number | null = null;
      if (this.lastTwoHandDist !== null) {
        // Spreading apart (dist growing) should zoom IN (camera closer),
        // so we invert the sign.
        zoomDelta = -(dist - this.lastTwoHandDist) * 20;
      }
      this.lastTwoHandDist = dist;
      this.lastSinglePinch = null;
      return { handsVisible: hands.length, pinchedHands: 2, rotateDelta: null, zoomDelta };
    }

    // ---- One hand pinched: spin the orb by dragging ----
    if (pinched.length === 1) {
      const p = pinched[0];
      let rotateDelta: { x: number; y: number } | null = null;
      if (this.lastSinglePinch !== null) {
        const dx = p.midX - this.lastSinglePinch.x;
        const dy = p.midY - this.lastSinglePinch.y;
        rotateDelta = { x: dy * 4, y: dx * 4 };
      }
      this.lastSinglePinch = { x: p.midX, y: p.midY };
      this.lastTwoHandDist = null;
      return { handsVisible: hands.length, pinchedHands: 1, rotateDelta, zoomDelta: null };
    }

    // ---- Hands visible but nothing pinched ----
    this.lastSinglePinch = null;
    this.lastTwoHandDist = null;
    return { handsVisible: hands.length, pinchedHands: 0, rotateDelta: null, zoomDelta: null };
  }

  dispose(): void {
    this.stopCamera();
    this.landmarker?.close();
    this.landmarker = null;
    this.ready = false;
  }
}
