import type { NextConfig } from "next";

const securityHeaders = [
  // Prevent clickjacking
  {
    key: 'X-Frame-Options',
    value: 'DENY',
  },
  // Prevent MIME type sniffing
  {
    key: 'X-Content-Type-Options',
    value: 'nosniff',
  },
  // Control referrer information
  {
    key: 'Referrer-Policy',
    value: 'strict-origin-when-cross-origin',
  },
  // Prevent DNS prefetch to avoid leaking hostnames
  {
    key: 'X-DNS-Prefetch-Control',
    value: 'off',
  },
  // Restrict browser features
  {
    key: 'Permissions-Policy',
    value: 'camera=(), microphone=(), geolocation=(), browsing-topics=()',
  },
  // Force HTTPS (should be set by proxy, but also set here as fallback)
  {
    key: 'Strict-Transport-Security',
    value: 'max-age=31536000; includeSubDomains',
  },
  // Content Security Policy
  {
    key: 'Content-Security-Policy',
    value: [
      "default-src 'self'",
      // 'unsafe-inline' is required by Next's inline bootstrap scripts (a
      // nonce would force dynamic rendering under cacheComponents).
      // 'unsafe-eval' is only needed by `next dev` (HMR / React Refresh); a
      // production build never evals, so it is omitted there.
      `script-src 'self' 'unsafe-inline'${process.env.NODE_ENV === 'production' ? '' : " 'unsafe-eval'"}`,
      "worker-src 'self'", // Service worker (PWA)
      "style-src 'self' 'unsafe-inline'", // Charts and positioned controls use inline styles.
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "upgrade-insecure-requests",
    ].join('; '),
  },
];

const nextConfig: NextConfig = {
  // Keep the idle Next badge off synthetic mobile controls. Errors still surface.
  ...(process.env.SAMPOLIO_SYNTHETIC_FIXTURE_DIR ? { devIndicators: false as const } : {}),
  // `next dev` prints every server action with its arguments: amounts, names and
  // search text have no place in a log.
  logging: { serverFunctions: false },
  // Deployed via `next start` from a git clone built in place (see scripts/).
  // We intentionally do NOT use `output: 'standalone'` — its dependency tracing
  // dropped @swc/helpers for this Next + pnpm combo, breaking the packaged server.

  // Isolate prod from dev builds. Prod (the launchd plist + deploy scripts) sets
  // NEXT_DIST_DIR=.next-prod, so `next build`/`next start` use `.next-prod`, while
  // the dev preview (`next dev`, no env) keeps `.next`. This stops a dev session
  // from clobbering the build that `next start` serves — without it, a reboot
  // after `next dev` would start prod against a dev build and fail (KeepAlive loop).
  distDir: process.env.NEXT_DIST_DIR || '.next',

  // The prod build type-checks with tsconfig.prod.json, whose `include` names
  // only `.next-prod/types` — never `.next/dev/types`, which a `next dev` run
  // leaves behind in the same clone. A stale file there (e.g. a validator for
  // a deleted route) used to fail the prod build's type check. The file
  // `extends` tsconfig.json, which also stops Next from rewriting it (Next
  // skips its tsconfig auto-edits for configs with `extends`). Dev keeps
  // tsconfig.json, where Next adds its `.next` patterns itself.
  typescript: {
    tsconfigPath: process.env.NEXT_DIST_DIR === '.next-prod' ? 'tsconfig.prod.json' : 'tsconfig.json',
  },

  // Enable Next.js 16 Cache Components ("use cache" directive)
  cacheComponents: true,
  // Preserve existing link prefetch behavior during the UI/dependency migration.
  // https://nextjs.org/docs/app/guides/adopting-partial-prefetching
  partialPrefetching: false,

  // Custom cache lifetime profiles
  cacheLife: {
    // Data never expires by time — only invalidated via updateTag or admin button
    indefinite: {
      stale: 31536000,    // 1 year
      revalidate: 31536000,
      expire: 31536000,   // 1 year (effectively indefinite)
    },
    // Background-synced data (bank balances/transactions, bank-sync anchor
    // snapshots). The bank scheduler writes to disk OUTSIDE any request scope,
    // so safeUpdateTags (bank/sync.ts) queues expiration in the change journal.
    // Live clients flush it through synchronizeDataChanges before refetching.
    // This bounded profile remains the eventual-consistency fallback when a
    // live client cannot synchronize. Request-scoped writes expire via tags.
    synced: {
      stale: 60,
      revalidate: 300,    // catch up to disk within ~5 min
      expire: 3600,
    },
  },

  // Disable image optimization for self-hosted deployment
  images: {
    unoptimized: true,
  },

  // Server external packages: bcryptjs (legacy hash verify) and the native
  // SQLCipher driver (`better-sqlite3` is a pnpm alias for
  // better-sqlite3-multiple-ciphers; its .node prebuild must be required from
  // node_modules at runtime, never bundled).
  serverExternalPackages: ['bcryptjs', 'better-sqlite3'],

  experimental: {
    // Keep production-server builds within the host resource budget.
    cpus: 2,
    serverActions: {
      // The Settings data-import action receives a whole backup JSON in one
      // request; the 1 MB default is too small for a real data set.
      bodySizeLimit: '20mb',
    },
  },

  // Security headers for all routes
  async headers() {
    return [
      {
        source: '/:path*',
        headers: securityHeaders,
      },
      {
        // The service worker must not be HTTP-cached, or an old SW could persist
        // across deploys. Re-checked on every load; updates take effect immediately.
        source: '/sw.js',
        headers: [
          { key: 'Cache-Control', value: 'no-cache, no-store, must-revalidate' },
          { key: 'Service-Worker-Allowed', value: '/' },
        ],
      },
    ];
  },

  // Disable x-powered-by header
  poweredByHeader: false,
};

export default nextConfig;
