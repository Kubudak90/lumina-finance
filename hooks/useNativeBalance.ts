"use client";

import { useAccount } from "wagmi";
import { MULTICALL3_ABI } from "@/lib/abis";
import { LUMINA } from "@/lib/deployments";
import { QUERY } from "@/lib/queryPolicy";
import { useLuminaReadContract } from "@/hooks/chain";

/**
 * The connected wallet's native balance (ETH), polled. Read through Multicall3 `getEthBalance`, so
 * it goes through the same pinned contract reads as every other balance.
 */
export function useNativeBalance(): bigint | undefined {
  const { address } = useAccount();
  const read = useLuminaReadContract({
    address: LUMINA.multicall3,
    abi: MULTICALL3_ABI,
    functionName: "getEthBalance",
    args: address ? [address] : undefined,
    query: { enabled: !!address, ...QUERY.user },
  });
  return read.data as bigint | undefined;
}
