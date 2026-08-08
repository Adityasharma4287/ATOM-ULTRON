'use client';

/* ==================================================================
   app/page.tsx

   Mounts the canvas, boots the Three.js orb (lib/orbScene.ts) and
   MediaPipe hand tracking (lib/handTracker.ts), wires up mouse/touch
   drag-to-rotate + scroll-to-zoom, voice commands (Web Speech API +
   an offline keyword fallback), keyboard shortcuts, screenshot, and
   fullscreen — then renders the HUD overlay.
   ================================================================== */

import { useEffect, useRef, useState, useCallback } from 'react';
import * as THREE from 'three';
import { OrbScene } from '@/lib/orbScene';
import { HandTracker, HandGestureState } from '@/lib/handTracker';

type Command = {
  action:
    | 'speed'
    | 'zoom'
    | 'color'
    | 'pause'
    | 'resume'
    | 'pulse'
    | 'reset'
    | 'particles'
    | 'unknown';
  value: unknown;
};

// ---- Offline keyword-based command interpreter -----------------------
// Primary interpreter for everyday use (works with no internet/API).
function localParseCommand(text: string): Command {
  const t = ' ' + text.toLowerCase() + ' ';

  const colorMap: [RegExp, string][] = [
    [/\bred\b|laal|lal/, '#ff3b3b'],
    [/\bblue\b|neela|nila/, '#4b9bff'],
    [/\bgreen\b|hara|hera/, '#39ff6a'],
    [/purple|baingani|voilet|violet/, '#b84bff'],
    [/yellow|\bgold\b|pila|peela/, '#ffd24b'],
    [/\bpink\b|gulabi/, '#ff6ec7'],
    [/orange|santra/, '#ff8c3b'],
    [/cyan|\bwhite\b|safed/, '#4bf5ff'],
  ];
  for (const [re, hex] of colorMap) {
    if (re.test(t)) return { action: 'color', value: hex };
  }

  if (/\bpause\b|\bruk|\brok|\bstop\b|\bfreeze\b|\bhalt\b/.test(t)) return { action: 'pause', value: true };
  if (/\bresume\b|\bchalu\b|\bstart\b|\bcontinue\b|\bplay\b/.test(t)) return { action: 'resume', value: true };
  if (/\breset\b|\bdefault\b|\bwapas\b|normal kar/.test(t)) return { action: 'reset', value: true };

  if (/\bfast(er)?\b|\btez\b|speed up|\bjaldi\b/.test(t)) return { action: 'speed', value: 2.2 };
  if (/\bslow(er)?\b|\bdheere\b|\bdhire\b/.test(t)) return { action: 'speed', value: 0.4 };
  if (/normal speed|speed normal/.test(t)) return { action: 'speed', value: 1 };

  if (/zoom in|\bpaas\b|\bclose\b|\bnear\b|bada kar|bigger/.test(t)) return { action: 'zoom', value: 5 };
  if (/zoom out|\bdoor\b|\bdur\b|\bfar\b|chota kar|smaller/.test(t)) return { action: 'zoom', value: 14 };
  if (/\bzoom\b/.test(t)) return { action: 'zoom', value: 5 };

  if (/\bpulse\b|dhadak|\bglow\b|\bbreath/.test(t)) {
    if (/\bmore\b|\bzyada\b|\btez\b|\bhigh\b/.test(t)) return { action: 'pulse', value: 2.2 };
    if (/\bless\b|\bkam\b|\blow\b/.test(t)) return { action: 'pulse', value: 0.3 };
    return { action: 'pulse', value: 2 };
  }

  if (/\bparticle/.test(t)) {
    if (/\bmore\b|\bzyada\b/.test(t)) return { action: 'particles', value: 'more' };
    if (/\bless\b|\bkam\b/.test(t)) return { action: 'particles', value: 'less' };
    return { action: 'particles', value: 'normal' };
  }

  return { action: 'unknown', value: null };
}

// ---- Best-effort AI interpretation (only works inside an authenticated
//      Claude/Anthropic-proxied environment; fails harmlessly elsewhere,
//      in which case the caller falls back to localParseCommand). -------
async function interpretCommandViaAI(spokenText: string): Promise<Command> {
  const systemPrompt = `You control a 3D holographic orb visualization.
Convert the user's spoken command (Hindi, English or Hinglish, any wording) into EXACTLY ONE JSON object and nothing else.
Allowed shape: {"action": one of ["speed","zoom","color","pause","resume","pulse","reset","particles","unknown"], "value": <matching value>}
speed: 0-4 number. zoom: 4-18 camera distance number (smaller=closer). color: hex string. pause/resume/reset: true. pulse: 0-3 number. particles: "more"|"less"|"normal". unknown: null.
Output ONLY the JSON object.`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: controller.signal,
    body: JSON.stringify({
      model: 'claude-sonnet-4-6',
      max_tokens: 200,
      system: systemPrompt,
      messages: [{ role: 'user', content: spokenText }],
    }),
  });
  clearTimeout(timeout);
  if (!response.ok) throw new Error('API error ' + response.status);
  const data = await response.json();
  const textBlock = (data.content ?? []).find((b: { type: string }) => b.type === 'text');
  const raw = textBlock ? textBlock.text.trim() : '{}';
  const cleaned = raw.replace(/```json|```/g, '').trim();
  const parsed = JSON.parse(cleaned);
  const validActions = ['speed', 'zoom', 'color', 'pause', 'resume', 'pulse', 'reset', 'particles', 'unknown'];
  if (!parsed || !validActions.includes(parsed.action)) throw new Error('Malformed AI response');
  return parsed as Command;
}

export default function Page() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const orbRef = useRef<OrbScene | null>(null);
  const handTrackerRef = useRef<HandTracker | null>(null);
  const handRafRef = useRef<number | null>(null);

  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState('ONLINE');
  const [coreTemp, setCoreTemp] = useState('--');
  const [handEnabled, setHandEnabled] = useState(false);
  const [handsVisible, setHandsVisible] = useState(0);
  const [pinchedHands, setPinchedHands] = useState(0);
  const [handError, setHandError] = useState<string | null>(null);

  const [micSupported, setMicSupported] = useState(true);
  const [listening, setListening] = useState(false);
  const [transcript, setTranscript] = useState('Tap the mic and speak a command...');
  const [actionText, setActionText] = useState('');
  const [history, setHistory] = useState<{ heard: string; result: string }[]>([]);

  // -------------------- Boot sequence: locked -> incoming call -> active --------------------
  const [appState, setAppState] = useState<'locked' | 'incoming' | 'active'>('locked');
  const CYAN = 0x4bf5ff;
  const ALERT_COLOR = 0xff5a2b;

  useEffect(() => {
    // A short "locked" beat before the incoming call rings in, matching
    // the reference clip's pacing.
    const t = setTimeout(() => setAppState('incoming'), 1800);
    return () => clearTimeout(t);
  }, []);

  const acceptCall = useCallback(() => {
    setAppState('active');
    const orb = orbRef.current;
    if (orb) {
      // Flash into an orange/red "alert" state on activation, then settle
      // back to the normal cyan idle color after a few seconds.
      orb.applyColor(ALERT_COLOR);
      orb.state.pulseIntensity = 2.5;
      setTimeout(() => {
        orb.applyColor(CYAN);
        orb.state.pulseIntensity = 1;
      }, 3000);
    }
  }, []);

  const declineCall = useCallback(() => {
    setAppState('locked');
    // Retry the call a couple seconds later instead of just giving up.
    setTimeout(() => setAppState('incoming'), 2500);
  }, []);

  // -------------------- Boot the Three.js scene --------------------
  useEffect(() => {
    if (!canvasRef.current) return;
    const canvas = canvasRef.current;
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;

    let orb: OrbScene;
    try {
      orb = new OrbScene(canvas);
      orbRef.current = orb;
      orb.start();
      setLoading(false);
    } catch (err) {
      console.error('Failed to start orb scene:', err);
      setStatus('ERROR');
      setLoading(false);
      return;
    }

    const onResize = () => {
      orb.resize(window.innerWidth, window.innerHeight);
    };
    window.addEventListener('resize', onResize);

    const tempInterval = setInterval(() => {
      const t = 36 + Math.sin(Date.now() / 2000) * 2;
      setCoreTemp(t.toFixed(1) + '°C');
    }, 400);

    return () => {
      window.removeEventListener('resize', onResize);
      clearInterval(tempInterval);
      orb.dispose();
    };
  }, []);

  // -------------------- Mouse / touch drag & zoom --------------------
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    let dragging = false;
    let prev = { x: 0, y: 0 };

    const down = (x: number, y: number) => {
      dragging = true;
      prev = { x, y };
    };
    const move = (x: number, y: number) => {
      if (!dragging || !orbRef.current) return;
      const dx = x - prev.x;
      const dy = y - prev.y;
      orbRef.current.rotationVelocity.y = dx * 0.005;
      orbRef.current.rotationVelocity.x = dy * 0.005;
      prev = { x, y };
    };
    const up = () => {
      dragging = false;
    };

    const onMouseDown = (e: MouseEvent) => down(e.clientX, e.clientY);
    const onMouseMove = (e: MouseEvent) => move(e.clientX, e.clientY);
    const onTouchStart = (e: TouchEvent) => down(e.touches[0].clientX, e.touches[0].clientY);
    const onTouchMove = (e: TouchEvent) => move(e.touches[0].clientX, e.touches[0].clientY);
    const onWheel = (e: WheelEvent) => {
      if (!orbRef.current) return;
      orbRef.current.state.targetZoom = THREE.MathUtils.clamp(
        orbRef.current.state.targetZoom + e.deltaY * 0.003,
        4,
        18
      );
    };

    canvas.addEventListener('mousedown', onMouseDown);
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', up);
    canvas.addEventListener('touchstart', onTouchStart, { passive: true });
    canvas.addEventListener('touchmove', onTouchMove, { passive: true });
    canvas.addEventListener('touchend', up);
    canvas.addEventListener('wheel', onWheel, { passive: true });

    return () => {
      canvas.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', up);
      canvas.removeEventListener('touchstart', onTouchStart);
      canvas.removeEventListener('touchmove', onTouchMove);
      canvas.removeEventListener('touchend', up);
      canvas.removeEventListener('wheel', onWheel);
    };
  }, []);

  // -------------------- Hand tracking (opt-in, needs webcam) --------------------
  const enableHandTracking = useCallback(async () => {
    if (!videoRef.current) return;
    setHandError(null);
    try {
      const tracker = new HandTracker(videoRef.current);
      await tracker.init();
      await tracker.startCamera();
      handTrackerRef.current = tracker;
      setHandEnabled(true);

      // Detection is the expensive part (MediaPipe inference). Running it
      // on every single rendered frame (60/s) was what made the whole page
      // feel like it was hanging and made voice-recognition events feel
      // unresponsive — both share the same JS main thread. Throttling
      // detection to ~18 times a second fixes both while keeping the orb's
      // own render loop (in orbScene.ts) running at full speed separately.
      const DETECT_INTERVAL_MS = 55;
      let lastDetectTime = 0;

      const loop = (now: number) => {
        const orb = orbRef.current;
        const t = handTrackerRef.current;
        if (orb && t && now - lastDetectTime >= DETECT_INTERVAL_MS) {
          lastDetectTime = now;
          const g: HandGestureState = t.detect(now);
          setHandsVisible((prev) => (prev === g.handsVisible ? prev : g.handsVisible));
          setPinchedHands((prev) => (prev === g.pinchedHands ? prev : g.pinchedHands));
          if (g.rotateDelta) {
            orb.rotationVelocity.x += g.rotateDelta.x;
            orb.rotationVelocity.y += g.rotateDelta.y;
          }
          if (g.zoomDelta) {
            orb.state.targetZoom = THREE.MathUtils.clamp(
              orb.state.targetZoom + g.zoomDelta,
              4,
              18
            );
          }
        }
        handRafRef.current = requestAnimationFrame(loop);
      };
      handRafRef.current = requestAnimationFrame(loop);
    } catch (err) {
      console.error('Hand tracking unavailable:', err);
      setHandError(
        err instanceof DOMException && err.name === 'NotAllowedError'
          ? 'Camera permission denied.'
          : 'Hand tracking unavailable (camera or model failed to load).'
      );
      setHandEnabled(false);
    }
  }, []);

  useEffect(() => {
    return () => {
      if (handRafRef.current) cancelAnimationFrame(handRafRef.current);
      handTrackerRef.current?.dispose();
    };
  }, []);

  // -------------------- Voice control --------------------
  const recognitionRef = useRef<any>(null);

  const logCommand = useCallback((heard: string, result: string) => {
    setHistory((prev) => [...prev.slice(-3), { heard, result }]);
  }, []);

  const executeCommand = useCallback(
    (cmd: Command) => {
      const orb = orbRef.current;
      if (!orb) return;
      switch (cmd.action) {
        case 'speed':
          orb.state.speedMultiplier = THREE.MathUtils.clamp(Number(cmd.value), -4, 4);
          orb.state.paused = false;
          setActionText('Speed set to ' + orb.state.speedMultiplier + 'x');
          break;
        case 'zoom':
          orb.state.targetZoom = THREE.MathUtils.clamp(Number(cmd.value), 4, 18);
          setActionText('Zoom set to ' + orb.state.targetZoom.toFixed(1));
          break;
        case 'color':
          try {
            orb.applyColor(new THREE.Color(cmd.value as string).getHex());
            setActionText('Color changed to ' + cmd.value);
          } catch {
            setActionText("Couldn't recognize that color");
          }
          break;
        case 'pause':
          orb.state.paused = true;
          setActionText('Paused');
          break;
        case 'resume':
          orb.state.paused = false;
          setActionText('Resumed');
          break;
        case 'pulse':
          orb.state.pulseIntensity = THREE.MathUtils.clamp(Number(cmd.value), 0, 3);
          setActionText('Pulse intensity set to ' + orb.state.pulseIntensity);
          break;
        case 'particles':
          orb.setParticleDensity(cmd.value as 'more' | 'less' | 'normal');
          setActionText('Particles: ' + cmd.value);
          break;
        case 'reset':
          orb.reset();
          setActionText('Reset to default');
          break;
        default:
          setActionText('Try: "red", "fast", "zoom in", "pause", "reset"...');
      }
    },
    []
  );

  const handleVoiceCommand = useCallback(
    async (spokenText: string) => {
      setStatus('THINKING');
      setActionText('');
      let cmd: Command;
      try {
        cmd = await interpretCommandViaAI(spokenText);
      } catch {
        cmd = localParseCommand(spokenText);
      }
      try {
        executeCommand(cmd);
        logCommand(spokenText, actionTextRef.current);
      } catch (err) {
        console.error(err);
        setActionText("Didn't understand that command");
        logCommand(spokenText, "Didn't understand");
      } finally {
        setStatus('ONLINE');
      }
    },
    [executeCommand, logCommand]
  );

  // Keep a ref mirror of actionText so logCommand can read the latest
  // value without becoming a dependency of handleVoiceCommand.
  const actionTextRef = useRef('');
  useEffect(() => {
    actionTextRef.current = actionText;
  }, [actionText]);

  useEffect(() => {
    const SpeechRecognition =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRecognition) {
      setMicSupported(false);
      setTranscript('Voice control needs Chrome or Edge.');
      return;
    }
    const recognition = new SpeechRecognition();
    recognition.continuous = false;
    recognition.interimResults = false;
    recognition.lang = 'en-IN';

    recognition.onstart = () => {
      setListening(true);
      setTranscript('Listening...');
      setStatus('LISTENING');
    };
    recognition.onresult = (event: any) => {
      const heard = event.results[0][0].transcript;
      setTranscript('"' + heard + '"');
      handleVoiceCommand(heard);
    };
    recognition.onerror = (event: any) => {
      const inIframe = window.self !== window.top;
      let message = 'Mic error: ' + event.error;
      if (event.error === 'not-allowed') {
        message = inIframe
          ? 'Mic blocked by preview. Open this app directly (not embedded).'
          : 'Mic permission denied. Allow it in your browser address bar.';
      } else if (event.error === 'audio-capture') {
        message = 'No microphone found.';
      } else if (event.error === 'no-speech') {
        message = "Didn't catch anything — try again.";
      } else if (event.error === 'network' || event.error === 'service-not-allowed') {
        message = 'Speech service unreachable.';
      }
      setTranscript(message);
      setStatus('ONLINE');
    };
    recognition.onend = () => {
      setListening(false);
      setStatus((s) => (s === 'LISTENING' ? 'ONLINE' : s));
    };

    recognitionRef.current = recognition;
  }, [handleVoiceCommand]);

  const toggleMic = () => {
    const r = recognitionRef.current;
    if (!r) return;
    if (listening) r.stop();
    else r.start();
  };

  // -------------------- Keyboard shortcuts, screenshot, fullscreen --------------------
  const takeScreenshot = useCallback(() => {
    const orb = orbRef.current;
    if (!orb) return;
    try {
      const dataUrl = orb.screenshotDataURL();
      const link = document.createElement('a');
      link.href = dataUrl;
      link.download = 'atom-ultron-' + Date.now() + '.png';
      link.click();
    } catch (err) {
      console.warn('Screenshot unavailable:', err);
      setActionText('Screenshot not supported in this browser');
    }
  }, []);

  const toggleFullscreen = useCallback(() => {
    try {
      if (!document.fullscreenElement) document.documentElement.requestFullscreen?.();
      else document.exitFullscreen?.();
    } catch (err) {
      console.warn('Fullscreen unavailable:', err);
    }
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
      const orb = orbRef.current;
      if (!orb) return;
      switch (e.code) {
        case 'Space':
          e.preventDefault();
          orb.state.paused = !orb.state.paused;
          setActionText(orb.state.paused ? 'Paused (keyboard)' : 'Resumed (keyboard)');
          break;
        case 'KeyR':
          orb.reset();
          setActionText('Reset to default');
          break;
        case 'KeyF':
          toggleFullscreen();
          break;
        case 'KeyS':
          takeScreenshot();
          break;
        case 'ArrowUp':
          orb.state.targetZoom = THREE.MathUtils.clamp(orb.state.targetZoom - 1, 4, 18);
          break;
        case 'ArrowDown':
          orb.state.targetZoom = THREE.MathUtils.clamp(orb.state.targetZoom + 1, 4, 18);
          break;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [takeScreenshot, toggleFullscreen]);

  return (
    <>
      {loading && <div id="loading">INITIALIZING ATOM ULTRON CORE...</div>}

      <div id="orb-canvas-wrap">
        <canvas ref={canvasRef} />
      </div>

      {/* Hidden video element MediaPipe reads frames from */}
      <div id="webcam-preview" style={{ display: handEnabled ? 'block' : 'none' }}>
        <video ref={videoRef} muted playsInline />
      </div>

      {appState !== 'active' && (
        <div id="lock-screen">
          <div id="lock-text">SYSTEM LOCKED</div>
          <div id="lock-sub">AWAITING AUTHORIZATION</div>
        </div>
      )}

      {appState === 'incoming' && (
        <div id="call-card">
          <div id="call-avatar" />
          <div id="call-name">ULTRON</div>
          <div id="call-sub">incoming call...</div>
          <div id="call-actions">
            <button className="call-btn decline" onClick={declineCall} title="Decline">
              ✕
            </button>
            <button className="call-btn accept" onClick={acceptCall} title="Accept">
              ✓
            </button>
          </div>
        </div>
      )}

      <div className="hud">
        <div className="hud-top">
          <div>
            <div className="hud-title">A · T · O · M &nbsp; U · L · T · R · O · N</div>
            <div className="hud-sub">Holographic Core // Next.js Build</div>
          </div>
          <div className="hud-status">
            STATUS: <span>{status}</span>
            <br />
            CORE TEMP: <span>{coreTemp}</span>
            <br />
            SYNC: <span>100%</span>
            <div className="top-actions">
              <button className="icon-btn" title="Toggle fullscreen (F)" onClick={toggleFullscreen}>
                ⛶
              </button>
              <button className="icon-btn" title="Save screenshot (S)" onClick={takeScreenshot}>
                📷
              </button>
            </div>
          </div>
        </div>

        <div className="hand-status">
          {!handEnabled ? (
            <button className="icon-btn" style={{ width: 'auto', padding: '0 10px' }} onClick={enableHandTracking}>
              ✋ Enable hand control
            </button>
          ) : (
            <>
              HANDS: {handsVisible} &nbsp; PINCHED: {pinchedHands}
              <span className={'dot' + (pinchedHands > 0 ? ' active' : '')} />
            </>
          )}
          {handError && <div style={{ color: 'var(--red)', marginTop: 4 }}>{handError}</div>}
        </div>

        <div className="hud-bottom">
          <div id="voice-panel">
            <button
              id="mic-btn"
              className={listening ? 'listening' : ''}
              title="Tap to speak a command"
              onClick={toggleMic}
              disabled={!micSupported}
            >
              🎤
            </button>
            <div id="voice-transcript">{transcript}</div>
            <div id="voice-action">{actionText}</div>
            <ul id="command-history">
              {history.map((h, i) => (
                <li key={i}>
                  "{h.heard}" → {h.result}
                </li>
              ))}
            </ul>
            <div style={{ marginTop: 4, opacity: 0.6 }}>
              Try: "red" · "fast" · "zoom in" · "pause" · "reset" · "more particles"
            </div>
            <div style={{ marginTop: 6 }}>
              DRAG / ONE-HAND PINCH TO ROTATE &nbsp;·&nbsp; SCROLL / TWO-HAND PINCH TO ZOOM &nbsp;·&nbsp; SPACE = PAUSE &nbsp;·&nbsp; R = RESET
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
