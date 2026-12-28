"use client";

import { useEffect, useState } from "react";
import { notifyManager, useQueryClient, type Query } from "@tanstack/react-query";
import { isRateLimited, isUnanswered } from "@/lib/rpcErrors";

/** Why reads on this page got no answer the last time they were tried; null when they all did. */
export type ReadTrouble = "limited" | "unanswered" | null;

/** wagmi's keys for contract reads: every read of hooks/chain. */
const isContractRead = (q: Query) => q.queryKey[0] === "readContract" || q.queryKey[0] === "readContracts";

function readTrouble(queries: readonly Query[], before: ReadTrouble): ReadTrouble {
  const reads = queries.filter((q) => isContractRead(q) && q.isActive());
  const errors = reads.map((q) => q.state.error);
  if (errors.some(isRateLimited)) return "limited";
  if (errors.some(isUnanswered)) return "unanswered";
  // A read without data drops its error while it is tried again: nothing new is known then.
  return reads.some((q) => q.state.status === "pending" && q.state.errorUpdateCount > 0) ? before : null;
}

/** Follows every contract read on the page, so one notice can say why figures are old or missing (FE-LIVE-4). */
export function useReadTrouble(): ReadTrouble {
  const cache = useQueryClient().getQueryCache();
  const [trouble, setTrouble] = useState<ReadTrouble>(null);
  useEffect(() => {
    // Batched: a component that mounts a read changes the cache while it renders.
    const update = notifyManager.batchCalls(() => setTrouble((before) => readTrouble(cache.getAll(), before)));
    update();
    return cache.subscribe(update);
  }, [cache]);
  return trouble;
}
