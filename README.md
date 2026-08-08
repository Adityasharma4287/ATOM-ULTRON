# ATOM ULTRON — Holographic Orb

A holographic wireframe orb built with Three.js — layered wireframe shells,
spiral inner core, floating code-text sprites, orbiting particle debris,
scan rings, and a bloom + chromatic-aberration post-processing stack —
controlled by **bare-hand gestures** (webcam + MediaPipe hand tracking) and
by **voice commands** (Web Speech API).

This is a full Next.js + TypeScript project (not a single HTML file), so it
needs to be run with Node.js — it can't just be double-clicked.

## Controls

| Input | Action |
|---|---|
| Drag mouse / one finger | Rotate the orb |
| Scroll wheel / two-finger pinch (touch) | Zoom |
| **One hand, pinched (thumb+index), moving** | Rotate the orb |
| **Two hands, both pinched, spreading apart / together** | Zoom in / out |
| Tap 🎤 and speak | Voice command (see list below) |
| `Space` | Pause / resume |
| `R` | Reset |
| `F` | Fullscreen |
| `S` | Screenshot |
| `↑ / ↓` | Zoom in / out |

### Voice commands
Say one clear word: `red`, `blue`, `green`, `purple`, `yellow`, `pink`,
`orange`, `fast`, `slow`, `zoom in`, `zoom out`, `pause`, `resume`, `reset`,
`more particles`, `less particles`, `pulse more`, `pulse less`. Hindi/Hinglish
equivalents work too (`laal`, `tez`, `dheere`, `ruk jao`, `wapas chalu karo`...).

## Requirements

- [Node.js](https://nodejs.org) 18.18 or newer
- Chrome or Edge (for voice control — Web Speech API isn't supported in
  Firefox/Safari)
- A webcam (only needed if you want hand-gesture control — it's opt-in via
  the "✋ Enable hand control" button, the app works fully without it)

## Setup

```bash
# 1. Install dependencies
npm install

# 2. Run the dev server
npm run dev

# 3. Open the app
# Visit http://localhost:3000 in Chrome or Edge
```

To build a production version:

```bash
npm run build
npm run start
```

## Project structure

```
atom-ultron/
├── app/
│   ├── layout.tsx        # Root HTML layout + page metadata
│   ├── page.tsx          # Main page: mounts the orb, wires up hand
│   │                      # tracking, voice control, keyboard shortcuts,
│   │                      # screenshot, fullscreen, and the HUD overlay
│   └── globals.css        # Dark holographic HUD theme
├── lib/
│   ├── orbScene.ts        # All Three.js scene logic (the orb itself)
│   └── handTracker.ts     # MediaPipe hand-landmark tracking + pinch
│                           # detection with hysteresis
├── package.json
├── tsconfig.json
└── next.config.js
```

## Notes on hand tracking

- Clicking "✋ Enable hand control" asks for webcam permission and loads the
  MediaPipe hand-landmark model from Google's CDN the first time (needs
  internet on first load; after that the model is cached by the browser).
- Pinch detection compares the distance between your thumb tip and index
  fingertip, with **hysteresis** (a lower distance to "engage" the pinch
  than to "release" it) so the gesture doesn't flicker on and off at the
  boundary.
- One hand pinched + moving → rotates the orb.
- Two hands both pinched, moving apart or together → zooms in/out.
- If the model or camera fails to load, the on-screen hand status shows why
  — the rest of the app (mouse/voice control) keeps working regardless.

## Notes on voice control

Voice commands are understood by a built-in offline keyword parser (works
with no internet). The code also attempts a smarter, free-form AI
interpretation step first — that step only succeeds when this app happens to
be running inside an authenticated Anthropic/Claude environment; everywhere
else (including your own `npm run dev`) it fails harmlessly and the app
automatically falls back to the offline parser, so voice control always
works either way.

## Troubleshooting

- **Mic says "not-allowed":** click the lock/site-info icon in your browser's
  address bar and allow microphone access, then reload.
- **Hand tracking says camera denied:** same fix, but for the camera
  permission.
- **Nothing shows / blank screen:** open the browser console (F12) — the app
  is built to fail gracefully and log a message there instead of crashing
  silently.
