import type { ReactNode } from "react";
import { MARKETS } from "@/lib/constants";

/** The market pages are known at build time, so the site can be published as plain files. */
export function generateStaticParams() {
  return MARKETS.map((market) => ({ asset: market.symbol.toLowerCase() }));
}

export default function MarketLayout({ children }: { children: ReactNode }) {
  return children;
}
