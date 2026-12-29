import { securityHeaders } from "./lib/security/csp.mjs";

const isDev = process.env.NODE_ENV === "development";
// `npm run build:site`: plain files in out/ for Cloudflare, with the headers in out/_headers.
const isStaticSite = process.env.LUMINA_STATIC_SITE === "1";

/** @type {import('next').NextConfig} */
const nextConfig = {
  transpilePackages: ["lighter-ts", "zklighter-perps"],
  serverExternalPackages: ["pino-pretty", "lokijs", "encoding"],
  turbopack: {
    resolveAlias: {
      "@react-native-async-storage/async-storage": "./lib/empty-module.ts",
    },
  },
  webpack: (config) => {
    config.resolve.fallback = {
      ...config.resolve.fallback,
      "@react-native-async-storage/async-storage": false,
    };
    config.externals.push("pino-pretty", "lokijs", "encoding");
    return config;
  },
  ...(isStaticSite
    ? { output: "export" }
    : {
        // FE-02: CSP + anti-framing on every route. The RPC origin is fixed at build time.
        async headers() {
          return [
            {
              source: "/:path*",
              headers: securityHeaders({
                rpcUrl: process.env.NEXT_PUBLIC_LIGHTER_DEVNET_RPC_URL,
                dev: isDev,
              }),
            },
          ];
        },
      }),
};

export default nextConfig;
