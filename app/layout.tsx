import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'ATOM ULTRON — Holographic Orb',
  description:
    'A holographic wireframe orb built with Three.js, controlled by bare-hand gestures via MediaPipe hand tracking and by voice commands.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
