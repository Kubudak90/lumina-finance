// Writes out/_headers after a static build (npm run build:site): static hosting runs no next.config headers().
import { writeFileSync } from "node:fs";
import { cloudflareHeadersFile } from "../lib/security/csp.mjs";

const file = new URL("../out/_headers", import.meta.url);
writeFileSync(file, cloudflareHeadersFile({ rpcUrl: process.env.NEXT_PUBLIC_LIGHTER_DEVNET_RPC_URL }));
console.log("wrote out/_headers");
