import { fileURLToPath } from "node:url";

/**
 * Security headers for every dashboard response. The dashboard only talks to
 * the PulseHook API from the server side (BFF), so the browser never needs
 * cross-origin connections: connect-src stays 'self'.
 */
const securityHeaders = [
  {
    key: "Content-Security-Policy",
    value: [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join("; "),
  },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "standalone",
  // Trace from the monorepo root so the standalone bundle includes hoisted
  // pnpm dependencies (required for the Docker image). A repository that
  // nests this one in a larger workspace sets NEXT_TRACING_ROOT to that root.
  outputFileTracingRoot: process.env.NEXT_TRACING_ROOT || fileURLToPath(new URL("../../", import.meta.url)),
  poweredByHeader: false,
  reactStrictMode: true,
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default nextConfig;
