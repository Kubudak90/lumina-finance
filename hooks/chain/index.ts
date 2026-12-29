"use client";

/**
 * The only place the app touches wagmi's contract hooks (ESLint `no-restricted-imports` and
 * `lib/scope.test.ts` enforce it). Every read and write here is pinned to the Lumina chain
 * (19529), whatever chain the wallet is on (FE-03), and nothing reads, simulates or writes until
 * the configured RPC has answered eth_chainId = 19529 (Codex r1 #1).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient, type UseQueryOptions } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  useAccount,
  useConfig,
  usePublicClient,
  useReadContract,
  useWaitForTransactionReceipt,
  useWriteContract,
  type Config,
  type ResolvedRegister,
  type UseReadContractParameters,
  type UseReadContractReturnType,
  type UseReadContractsParameters,
  type UseReadContractsReturnType,
} from "wagmi";
import { simulateContract } from "wagmi/actions";
import { hashFn, readContractsQueryOptions, structuralSharing, type ReadContractData, type ReadContractsData } from "wagmi/query";
import { encodeFunctionData, type Abi, type ContractFunctionArgs, type ContractFunctionName } from "viem";
import { estimateContractGas } from "viem/actions";
import { LUMINA_CHAIN_ID, isDeployed } from "@/lib/deployments";
import { NETWORK_NAME, rpcUrlFor } from "@/lib/chains";
import { executePinnedWrite, pinChainId, pinContracts, type WriteRequest } from "@/lib/chainPin";
import { explorerToastAction } from "@/lib/explorer";
import { minedTxFinder, type MinedTxClient } from "@/lib/minedTx";
import { isReceiptUnread, receiptFailure, receiptRetryDelay, RECEIPT_POLL_MS } from "@/lib/receiptRead";
import { isUnanswered } from "@/lib/rpcErrors";
import { parseChainId } from "@/lib/rpcGuard";
import { describeWrite, type TxPreview } from "@/lib/txPreview";
import { classifyReplacement, resolveWriteReceipt, type ExpectedCall, type VerifiedReplacement } from "@/lib/txReplacement";
import { useMountedRef } from "@/hooks/useMountedRef";

export { LUMINA_CHAIN_ID };

// ---------------------------------------------------------------------------------------------
// RPC chain verification
// ---------------------------------------------------------------------------------------------

export type RpcChainStatus =
  | { status: "unconfigured"; rpcChainId: undefined }
  | { status: "checking"; rpcChainId: undefined }
  | { status: "error"; rpcChainId: undefined }
  | { status: "mismatch"; rpcChainId: number | undefined }
  | { status: "ok"; rpcChainId: number };

/** Re-check the RPC's chain id every minute; the transport also refuses requests on a mismatch. */
const RPC_CHAIN_CHECK_MS = 60_000;
/** After a failed check, ask again soon: every read and button waits for the answer (FE-LIVE-5). */
const RPC_CHAIN_RETRY_MS = 5_000;

export function useRpcChainStatus(): RpcChainStatus {
  const client = usePublicClient({ chainId: LUMINA_CHAIN_ID });
  const configured = Boolean(rpcUrlFor(LUMINA_CHAIN_ID));
  const query = useQuery({
    queryKey: ["lumina", "rpc-chain-id", LUMINA_CHAIN_ID],
    queryFn: async () => parseChainId(await client!.request({ method: "eth_chainId" })),
    enabled: configured && !!client,
    staleTime: RPC_CHAIN_CHECK_MS,
    refetchInterval: ({ state }) => (state.status === "success" ? RPC_CHAIN_CHECK_MS : RPC_CHAIN_RETRY_MS),
    retry: 1,
  });
  if (!configured) return { status: "unconfigured", rpcChainId: undefined };
  // Until the first answer react-query drops the error while it asks again: that is no new "checking".
  if (query.isError || (query.data === undefined && query.errorUpdateCount > 0)) return { status: "error", rpcChainId: undefined };
  if (query.data === undefined) return { status: "checking", rpcChainId: undefined };
  if (query.data !== LUMINA_CHAIN_ID) return { status: "mismatch", rpcChainId: query.data ?? undefined };
  return { status: "ok", rpcChainId: query.data };
}

// ---------------------------------------------------------------------------------------------
// Pinned reads
// ---------------------------------------------------------------------------------------------

/** `useReadContract`, always on the Lumina chain, and only once the RPC chain is verified. */
export function useLuminaReadContract<
  const abi extends Abi | readonly unknown[],
  functionName extends ContractFunctionName<abi, "pure" | "view">,
  args extends ContractFunctionArgs<abi, "pure" | "view", functionName>,
  config extends Config = ResolvedRegister["config"],
  selectData = ReadContractData<abi, functionName, args>,
>(
  parameters: UseReadContractParameters<abi, functionName, args, config, selectData>,
): UseReadContractReturnType<abi, functionName, args, selectData> {
  const rpc = useRpcChainStatus();
  const wanted = !!parameters.address && !!(parameters.query?.enabled ?? true);
  const query = { ...(parameters.query ?? {}), enabled: rpc.status === "ok" && wanted };
  const result = useReadContract(pinChainId({ ...parameters, query }, LUMINA_CHAIN_ID) as typeof parameters);
  return gateRead(result, rpc.status, wanted);
}

/**
 * A read while the RPC chain is not verified. An explicit `.refetch()` bypasses `enabled: false`, so
 * it is gated too: it reads nothing and resolves with no data (Gemini r2 m1). A wanted read without
 * data is loading while the chain is first checked; react-query calls a disabled query idle, and an
 * idle read without data looks like a failed one (FE-LIVE-7).
 */
function gateRead<R extends { data: unknown; isLoading: boolean; refetch: (...args: never[]) => Promise<unknown> }>(
  result: R,
  rpcStatus: RpcChainStatus["status"],
  wanted: boolean,
): R {
  if (rpcStatus === "ok") return result;
  return {
    ...result,
    isLoading: result.isLoading || (rpcStatus === "checking" && wanted && result.data === undefined),
    refetch: (async () => ({ ...result, data: undefined, status: "error" })) as unknown as R["refetch"],
  };
}

/**
 * viem reports a multicall the RPC did not answer (HTTP 429, a timeout) as one failure per call, which
 * would replace good answers. Such a multicall fails as a whole, so its last answers stay; a call
 * that the contract itself failed stays a failure of that call.
 */
function assertAnswered<T>(results: T): T {
  for (const r of results as readonly CallResult[]) {
    if (r?.status === "failure" && isUnanswered(r.error)) throw r.error;
  }
  return results;
}

/**
 * `useReadContracts`, every contract pinned to the Lumina chain, gated on the RPC chain check.
 * `unconfirmed`: the latest try got no answer, or the RPC cannot be used. `data` is then what was
 * read before, if anything: show it, but do not conclude from it that something is not there now.
 */
export function useLuminaReadContracts<
  const contracts extends readonly unknown[],
  allowFailure extends boolean = true,
  config extends Config = ResolvedRegister["config"],
  selectData = ReadContractsData<contracts, allowFailure>,
>(
  parameters: UseReadContractsParameters<contracts, allowFailure, config, selectData>,
): UseReadContractsReturnType<contracts, allowFailure, selectData> & { unconfirmed: boolean } {
  type Result = UseReadContractsReturnType<contracts, allowFailure, selectData>;
  const rpc = useRpcChainStatus();
  const config = useConfig();
  const { query, ...read } = parameters;
  const contractList = (parameters.contracts ?? []) as unknown as readonly { address?: string | null }[];
  const wanted = contractList.length > 0 && contractList.every((c) => !!c.address) && !!(query?.enabled ?? true);
  // As wagmi's useReadContracts, except for the query function: it has no option for that.
  const options = readContractsQueryOptions(config, {
    ...read,
    contracts: pinContracts(contractList, LUMINA_CHAIN_ID),
    chainId: LUMINA_CHAIN_ID,
  } as Parameters<typeof readContractsQueryOptions>[1]);
  const result = useQuery({
    structuralSharing,
    ...query,
    queryKey: options.queryKey,
    queryKeyHashFn: hashFn,
    queryFn: async (context: Parameters<typeof options.queryFn>[0]) => assertAnswered(await options.queryFn(context)),
    // Offline is a read without an answer: a paused poll would leave the old figures looking confirmed.
    networkMode: "always",
    refetchOnReconnect: true, // off by default with "always"
    enabled: rpc.status === "ok" && wanted,
  } as unknown as UseQueryOptions) as unknown as Result;
  // Without data react-query calls each new try "pending" again. Until it is answered the read stays a
  // failed one, or a page would fall back to its loading state on every poll.
  const neverAnswered = result.data === undefined && result.errorUpdateCount > 0;
  const gated = gateRead(result, rpc.status, wanted);
  // Added to react-query's result object, not spread: a spread reads, so subscribes to, every field.
  return Object.assign(neverAnswered ? { ...gated, isLoading: false, isError: true } : gated, {
    queryKey: options.queryKey,
    unconfirmed: result.isError || neverAnswered || (rpc.status !== "ok" && rpc.status !== "checking"),
  }) as Result & { unconfirmed: boolean };
}

/**
 * A one-off read straight from the chain (not the poll cache), for checks right before a send
 * (Gemini r2 M3). Resolves to one result per call; refuses while the RPC chain is not verified.
 */
export function useLuminaReader() {
  const client = usePublicClient({ chainId: LUMINA_CHAIN_ID });
  const rpc = useRpcChainStatus();
  const ok = rpc.status === "ok";
  return useCallback(
    async (calls: readonly ContractCall[]): Promise<readonly CallResult[]> => {
      if (!ok || !client) throw new Error("RPC chain not verified; nothing read");
      if (calls.some((c) => !c.address)) throw new Error("unknown contract address");
      const results = await client.multicall({ contracts: calls as never, allowFailure: true });
      return results as unknown as readonly CallResult[];
    },
    [client, ok],
  );
}

/** Public client of the Lumina chain (never the wallet's current chain). */
export function useLuminaPublicClient() {
  return usePublicClient({ chainId: LUMINA_CHAIN_ID });
}

// ---------------------------------------------------------------------------------------------
// Action gate
// ---------------------------------------------------------------------------------------------

export type ActionGate = { ready: true; reason: null } | { ready: false; reason: string };

/**
 * Whether a transaction button may be enabled: RPC configured and verified on chain 19529,
 * manifest deployed, wallet connected to chain 19529. Every TxButton uses this (FE-03).
 */
export function useActionGate(): ActionGate {
  const { isConnected, chainId } = useAccount();
  const rpc = useRpcChainStatus();
  if (rpc.status === "unconfigured") return { ready: false, reason: "RPC not configured" };
  if (rpc.status === "mismatch") return { ready: false, reason: "RPC on the wrong chain" };
  if (rpc.status === "error") return { ready: false, reason: "RPC unavailable" };
  if (rpc.status === "checking") return { ready: false, reason: "Checking RPC…" };
  if (!isDeployed()) return { ready: false, reason: "Not deployed yet" };
  if (!isConnected) return { ready: false, reason: "Connect wallet" };
  if (chainId !== LUMINA_CHAIN_ID) return { ready: false, reason: `Switch to ${NETWORK_NAME}` };
  return { ready: true, reason: null };
}

// ---------------------------------------------------------------------------------------------
// Pinned writes and receipts
// ---------------------------------------------------------------------------------------------

/** The component that started a send unmounted (its dialog closed) before the wallet prompt. */
class UnmountedBeforeWalletError extends Error {
  constructor() {
    super("the dialog was closed before the wallet prompt; nothing was sent");
    this.name = "UnmountedBeforeWalletError";
  }
}

/**
 * While the receipt of a sent transaction cannot be read, one lasting toast says so and links to
 * the transaction. It goes away when the outcome is known. It stays if the dialog is closed first:
 * the transaction is still out there, and the link is the way to check it.
 */
function useUnreadReceiptToast(hash: `0x${string}` | undefined, unread: boolean, settled: boolean) {
  const shown = useRef<string | null>(null);
  useEffect(() => {
    if (!hash) return;
    const id = `receipt-unread-${hash}`;
    if (settled) {
      if (shown.current === id) toast.dismiss(id);
      shown.current = null;
      return;
    }
    if (!unread || shown.current === id) return;
    shown.current = id;
    const action = explorerToastAction(hash);
    toast.warning("Transaction sent, result not known yet", {
      id,
      duration: Infinity,
      closeButton: true,
      description: `The network did not answer when we checked. Look at the transaction before you send it again.${action ? "" : ` Hash: ${hash}`}`,
      action,
    });
  }, [hash, unread, settled]);
}

/** The last look for a sent transaction: what was mined, if anything, and how many looks failed in a row. */
interface MinedLook {
  mined: { hash: `0x${string}`; replacement: VerifiedReplacement | null } | null;
  failures: number;
}

/**
 * Validate → simulate on the Lumina chain → send with `chainId` → await the receipt on the Lumina
 * chain → invalidate reads. `send` resolves to the transaction hash (undefined on failure).
 * A receipt that cannot be read is read again until it can: the transaction stays "confirming" (its
 * button busy) and is never reported as failed, because it may be mined (lib/receiptRead.ts,
 * lib/minedTx.ts). An outcome, once known, is final: the receipt is not read again.
 * A send whose component unmounted while it simulated opens no wallet prompt and resolves to
 * undefined (U4 review r1 #4): closing a dialog during "Simulating…" sends nothing.
 */
export function useLuminaWrite() {
  const { address, chainId: walletChainId } = useAccount();
  const config = useConfig();
  const publicClient = usePublicClient({ chainId: LUMINA_CHAIN_ID });
  const rpc = useRpcChainStatus();
  const queryClient = useQueryClient();
  const write = useWriteContract();
  const expectedCallsRef = useRef<Map<string, ExpectedCall>>(new Map());
  const pendingCallRef = useRef<ExpectedCall | undefined>(undefined);
  const sentHash = write.data;
  const rpcOk = rpc.status === "ok";
  // Receipts are read from the RPC too: only while its chain is verified (Gemini r2 m1).
  // First which transaction was mined, the sent one or a replacement (N-FE-02 / F8), then its receipt.
  const findMined = useMemo(
    () => (publicClient && sentHash ? minedTxFinder(publicClient as unknown as MinedTxClient, sentHash) : undefined),
    [publicClient, sentHash],
  );
  // A failed look is an answer too (`failures`, in a row): react-query's own retry stops while the tab
  // is hidden, which it is when a wallet app is in front.
  const { data: look } = useQuery({
    queryKey: ["lumina", "mined-tx", LUMINA_CHAIN_ID, sentHash],
    queryFn: async ({ client, queryKey }): Promise<MinedLook> => {
      const last = client.getQueryData<MinedLook>(queryKey);
      if (last?.mined) return last;
      try {
        const found = await findMined!();
        if (!found?.replacement) return { mined: found && { hash: found.hash, replacement: null }, failures: 0 };
        const expected = expectedCallsRef.current.get(sentHash!.toLowerCase()) ?? pendingCallRef.current;
        return { mined: { hash: found.hash, replacement: classifyReplacement(found.replacement, expected) }, failures: 0 };
      } catch {
        return { mined: null, failures: (last?.failures ?? 0) + 1 };
      }
    },
    enabled: rpcOk && !!findMined,
    networkMode: "always", // offline is a failed look
    refetchInterval: ({ state: { data } }) =>
      data?.mined ? false : data?.failures ? receiptRetryDelay(data.failures - 1) : RECEIPT_POLL_MS,
    refetchIntervalInBackground: true,
  });
  const mined = look?.mined;
  /** The sent transaction whose outcome is known. */
  const [settledHash, setSettledHash] = useState<`0x${string}` | null>(null);
  const receipt = useWaitForTransactionReceipt({
    hash: mined?.hash,
    chainId: LUMINA_CHAIN_ID,
    // It is mined: its receipt is there, or this node is behind.
    checkReplacement: false,
    timeout: 10_000,
    query: {
      // A settled receipt is not read again: a failing re-read would turn a known revert into "unknown".
      enabled: rpcOk && !!mined && settledHash !== sentHash,
      networkMode: "always",
      retry: (_count: number, error: Error) => isReceiptUnread(error),
      retryDelay: receiptRetryDelay,
    },
  });
  // One Error object per receipt error: the error toast shows each new object once.
  const failure = useMemo(() => receiptFailure(receipt.error), [receipt.error]);
  const awaitingReceipt = !!sentHash && receipt.data === undefined && failure === null;
  if (sentHash && !awaitingReceipt && settledHash !== sentHash) setSettledHash(sentHash);
  // Two failures in a row: a node that is one block behind is not worth a lasting notice.
  const receiptUnread = awaitingReceipt && (!rpcOk || (look?.failures ?? 0) > 1 || receipt.failureCount > 1);
  useUnreadReceiptToast(sentHash, receiptUnread, !awaitingReceipt);
  const [preview, setPreview] = useState<TxPreview | null>(null);
  const [simulating, setSimulating] = useState(false);
  const [simulationError, setSimulationError] = useState<Error | null>(null);
  // Flips at the unmounting commit (layout effect), so the check below sees a closed dialog even
  // when the simulation resolves before the passive effects run.
  const mountedRef = useMountedRef();

  const replacement = mined?.replacement ?? null;
  // Memoized for the same reason as `failure`: a cancellation is one Error object, shown once.
  const resolved = useMemo(
    () =>
      resolveWriteReceipt({
        sentHash,
        receipt: receipt.data
          ? {
              transactionHash: receipt.data.transactionHash,
              status: receipt.data.status,
              blockNumber: receipt.data.blockNumber,
              logs: receipt.data.logs,
            }
          : undefined,
        receiptError: failure,
        replacement,
      }),
    [sentHash, receipt.data, failure, replacement],
  );

  useEffect(() => {
    if (!resolved.isSuccess) return;
    void queryClient.invalidateQueries();
  }, [resolved.isSuccess, queryClient]);

  const send = useCallback(
    async (request: WriteRequest): Promise<`0x${string}` | undefined> => {
      setSimulating(true);
      setSimulationError(null);
      setPreview(describeWrite(request as Parameters<typeof describeWrite>[0]));
      let expectedCall: ExpectedCall | undefined;
      try {
        const data = encodeFunctionData({
          abi: request.abi as Abi,
          functionName: request.functionName,
          args: request.args,
        });
        expectedCall = { to: request.address, value: request.value ?? 0n, data };
      } catch {
        expectedCall = undefined;
      }
      pendingCallRef.current = expectedCall;
      try {
        let simulatorChainId: number | undefined;
        try {
          simulatorChainId = (config.getClient({ chainId: LUMINA_CHAIN_ID }).chain as { id: number }).id;
        } catch {
          simulatorChainId = undefined;
        }
        const hash = await executePinnedWrite({
          request,
          account: address,
          expectedChainId: LUMINA_CHAIN_ID,
          walletChainId,
          simulatorChainId,
          rpcChainId: rpc.rpcChainId,
          // `simulating` ends right before the wallet prompt: during the prompt only `isPending`
          // is set, so the flags are exclusive (simulating → confirm in wallet → confirming).
          simulate: async (params) => {
            return (await simulateContract(config, params as never)) as { request: object };
          },
          estimateGas: async (params) => {
            const call = {
              address: params.address,
              abi: params.abi,
              functionName: params.functionName,
              args: params.args,
              value: params.value,
              account: params.account,
            };
            if (publicClient && "estimateContractGas" in publicClient && typeof publicClient.estimateContractGas === "function") {
              return publicClient.estimateContractGas(call as never);
            }
            const client = config.getClient({ chainId: LUMINA_CHAIN_ID });
            return estimateContractGas(client, call as never);
          },
          // Right before the wallet prompt (after the simulation's await): still mounted?
          write: (params) => {
            setSimulating(false);
            if (!mountedRef.current) throw new UnmountedBeforeWalletError();
            return write.writeContractAsync(params as never);
          },
        });
        if (hash && expectedCall) {
          expectedCallsRef.current.set(hash.toLowerCase(), expectedCall);
        }
        return hash;
      } catch (err) {
        if (err instanceof UnmountedBeforeWalletError) return undefined; // nothing to report: no dialog
        setSimulationError(err instanceof Error ? err : new Error(String(err)));
        return undefined;
      } finally {
        setSimulating(false);
      }
    },
    [address, walletChainId, config, publicClient, write, rpc.rpcChainId, mountedRef],
  );

  const reset = useCallback(() => write.reset(), [write]);

  return {
    send,
    preview,
    isSimulating: simulating,
    isPending: write.isPending,
    /** Sent, and its outcome is not known yet (also while the receipt cannot be read). */
    isConfirming: awaitingReceipt,
    isSuccess: resolved.isSuccess,
    isCancelled: resolved.isCancelled,
    replacementKind: resolved.replacementKind,
    /** Effective hash: the verified replacement hash when repriced, else the sent hash. */
    hash: resolved.hash,
    /** Hash originally broadcast before any replacement. */
    sentHash: write.data,
    /**
     * Verified receipt of the last transaction sent by this hook instance (original or verified
     * same-call repriced replacement), with the block it was mined in and its logs.
     */
    receipt: resolved.receipt,
    /**
     * The transaction reverted, was cancelled, or was replaced by a different call: it will not
     * report success. A receipt that could not be read is not an error (see `isConfirming`).
     */
    receiptError: resolved.receiptError,
    error: simulationError ?? write.error ?? resolved.receiptError,
    reset,
  };
}

// ---------------------------------------------------------------------------------------------
// Loosely typed multicall for heterogeneous reads (results are parsed by the caller)
// ---------------------------------------------------------------------------------------------

export interface ContractCall {
  address: `0x${string}` | null | undefined;
  abi: Abi | readonly unknown[];
  functionName: string;
  args?: readonly unknown[];
}

export type CallResult = { status: "success"; result: unknown } | { status: "failure"; error: Error };

/**
 * One pinned multicall (Multicall3 from the manifest). Disabled while any address is unknown, so a
 * template manifest never produces a read against a guessed address.
 */
export function useLuminaMulticall(
  calls: readonly ContractCall[],
  options: { enabled?: boolean; policy: { staleTime: number; refetchInterval: number | false } },
) {
  const query = useLuminaReadContracts({
    contracts: calls as never,
    query: {
      enabled: options.enabled ?? true,
      staleTime: options.policy.staleTime,
      refetchInterval: options.policy.refetchInterval,
    },
  });
  const results = query.data as readonly CallResult[] | undefined;
  return { ...query, results };
}

/**
 * Result of call `i`, or undefined if it failed or has not loaded. Callers treat undefined as
 * "unavailable", never as zero.
 */
export function resultAt<T>(results: readonly CallResult[] | undefined, i: number): T | undefined {
  const r = results?.[i];
  return r && r.status === "success" ? (r.result as T) : undefined;
}

/** bigint result of call `i`, or undefined if it failed, is missing or is not a bigint. */
export function bigintAt(results: readonly CallResult[] | undefined, i: number): bigint | undefined {
  const v = resultAt<unknown>(results, i);
  return typeof v === "bigint" ? v : undefined;
}
