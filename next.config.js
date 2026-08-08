/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // MediaPipe's WASM/task files are fetched from a CDN at runtime (see
  // lib/handTracker.ts), so nothing extra needs bundling here.
};

module.exports = nextConfig;
