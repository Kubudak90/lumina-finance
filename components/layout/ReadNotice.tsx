"use client";

import { useReadTrouble } from "@/hooks/useReadTrouble";
import { NETWORK_NAME } from "@/lib/chains";

/**
 * Says why figures are old or missing while the RPC leaves reads unanswered (FE-LIVE-4). It blocks
 * nothing: it stays in view at the bottom, clear of the banners.
 */
export function ReadNotice() {
  const trouble = useReadTrouble();
  if (!trouble) return null;
  return (
    <div
      role="status"
      className="sticky bottom-4 z-30 mt-6 bg-warning-surface backdrop-blur-md border border-warning-border text-warning-fg px-4 py-2.5 text-sm font-medium"
    >
      {trouble === "limited" ? `The ${NETWORK_NAME} RPC is limiting requests.` : `The ${NETWORK_NAME} RPC did not answer some requests.`}{" "}
      Figures may be old or missing until it answers again.
    </div>
  );
}
