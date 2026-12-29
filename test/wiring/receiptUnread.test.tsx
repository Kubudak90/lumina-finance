// @vitest-environment happy-dom
/**
 * FE-LIVE-2: a sent transaction whose receipt cannot be read (HTTP 429/503) stays "confirming" with
 * a lasting notice, and is read until its outcome is known; it is never reported as failed, which
 * would re-enable the button and invite a second send. The real useLuminaWrite, wagmi and viem
 * receipt code over a scripted chain; only the wallet and the simulation are stand-ins.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useState, type ReactNode } from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { focusManager, onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { encodeFunctionData, HttpRequestError } from "viem";
import { createConfig, custom, WagmiProvider } from "wagmi";
import { ERC20_ABI } from "@/lib/abis";

const HASH = `0x${"ab".repeat(32)}` as const;
const OTHER_HASH = `0x${"cd".repeat(32)}` as const;
const ALICE = "0x000000000000000000000000000000000000a11c" as const;
const TOKEN = "0x0000000000000000000000000000000000000001" as const;
const ARGS = ["0x0000000000000000000000000000000000000100", 100n] as const;
const INPUT = encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: ARGS });

const ctl = vi.hoisted(() => ({
  /** Which reads are refused with HTTP 429. */
  refuse: (() => false) as (method: string) => boolean,
  /** Latest block. */
  block: 100,
  /** Whether the node still knows the original transaction, and the block and status it was mined with. */
  known: true,
  mined: null as null | { block: number; status: "0x1" | "0x0" },
  /** A transaction with the same nonce that was mined instead. */
  replacement: null as null | { block: number; to: string; input: string },
  reads: {} as Record<string, number>,
  walletPrompts: 0,
  toasts: [] as { kind: string; title?: string; id?: unknown; options?: Record<string, unknown> }[],
}));

vi.mock("sonner", () => ({
  toast: {
    warning: (title: string, options: Record<string, unknown>) => ctl.toasts.push({ kind: "warning", title, id: options.id, options }),
    dismiss: (id: unknown) => ctl.toasts.push({ kind: "dismiss", id }),
  },
}));
vi.mock("wagmi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("wagmi")>()),
  useAccount: () => ({ address: "0x000000000000000000000000000000000000a11c", chainId: 19529, isConnected: true }),
  useWriteContract: () => {
    const [data, setData] = useState<`0x${string}` | undefined>(undefined);
    return {
      isPending: false,
      data,
      error: null,
      reset: () => setData(undefined),
      writeContractAsync: async () => {
        ctl.walletPrompts += 1;
        setData(HASH);
        return HASH;
      },
    };
  },
}));
vi.mock("wagmi/actions", () => ({ simulateContract: async (_: unknown, params: object) => ({ request: params }) }));
vi.mock("@/lib/deployments", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/deployments")>()), isDeployed: () => true }));
vi.mock("@/lib/chains", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/chains")>()), rpcUrlFor: () => "https://rpc.test" }));
vi.mock("@/lib/receiptRead", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/receiptRead")>()), receiptRetryDelay: () => 20, RECEIPT_POLL_MS: 20 }));

import { useLuminaWrite, useRpcChainStatus } from "@/hooks/chain";
import { luminaChain } from "@/lib/chains";

const hex = (n: number) => `0x${n.toString(16)}`;
const txOf = (hash: string, to: string, input: string, block: number | null) => ({
  hash, from: ALICE, to, input, value: "0x0", nonce: "0x7", gas: "0x5208", gasPrice: "0x1", type: "0x0", chainId: "0x4c49",
  blockNumber: block === null ? null : hex(block), blockHash: block === null ? null : HASH, transactionIndex: block === null ? null : "0x0",
  v: "0x1b", r: "0x1", s: "0x1",
}); // prettier-ignore
const receiptOf = (hash: string, block: number, status: string) => ({
  transactionHash: hash, blockHash: HASH, blockNumber: hex(block), transactionIndex: "0x0", from: ALICE, to: TOKEN, contractAddress: null,
  cumulativeGasUsed: "0x1", gasUsed: "0x1", effectiveGasPrice: "0x1", logs: [], logsBloom: "0x", type: "0x0", status,
}); // prettier-ignore

async function answer({ method, params }: { method: string; params?: readonly unknown[] }): Promise<unknown> {
  ctl.reads[method] = (ctl.reads[method] ?? 0) + 1;
  if (ctl.refuse(method)) throw new HttpRequestError({ url: "https://rpc.test", status: 429, details: "Too Many Requests" });
  switch (method) {
    case "eth_chainId":
      return "0x4c49";
    case "eth_blockNumber":
      return hex(ctl.block);
    case "eth_call":
      return "0x";
    case "eth_getTransactionByHash":
      return ctl.known ? txOf(HASH, TOKEN, INPUT, ctl.mined?.block ?? null) : null;
    case "eth_getTransactionReceipt":
      if (params?.[0] === OTHER_HASH) return ctl.replacement ? receiptOf(OTHER_HASH, ctl.replacement.block, "0x1") : null;
      return ctl.mined ? receiptOf(HASH, ctl.mined.block, ctl.mined.status) : null;
    case "eth_getTransactionCount": {
      const at = params?.[1] === "latest" ? ctl.block : Number(params?.[1]);
      const used = [ctl.mined, ctl.replacement].some((tx) => tx && tx.block <= at);
      return used ? "0x8" : "0x7";
    }
    case "eth_getBlockByNumber": {
      const rep = ctl.replacement;
      const here = rep && params?.[0] === hex(rep.block) ? [txOf(OTHER_HASH, rep.to, rep.input, rep.block)] : [];
      return { number: params?.[0], hash: HASH, timestamp: "0x1", gasLimit: "0x1", gasUsed: "0x1", size: "0x1", difficulty: "0x0", transactions: here };
    }
    default:
      throw new Error(`unscripted ${method}`);
  }
}

function setup() {
  const config = createConfig({
    chains: [luminaChain],
    transports: { [luminaChain.id]: custom({ request: answer }, { retryCount: 0 }) } as never,
    pollingInterval: 10,
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: 1, retryDelay: 1, refetchOnWindowFocus: true } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <WagmiProvider config={config} reconnectOnMount={false}>
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    </WagmiProvider>
  );
  return { ...renderHook(() => ({ write: useLuminaWrite(), rpc: useRpcChainStatus() }), { wrapper }), client };
}

async function sendOne() {
  const view = setup();
  await waitFor(() => expect(view.result.current.rpc.status).toBe("ok"));
  await act(async () => {
    await view.result.current.write.send({ address: TOKEN, abi: ERC20_ABI, functionName: "approve", args: ARGS });
  });
  return view;
}

const warnings = () => ctl.toasts.filter((t) => t.kind === "warning");
const dismissed = () => ctl.toasts.filter((t) => t.kind === "dismiss").map((t) => t.id);
const refuseReceipts = (method: string) => method === "eth_getTransactionReceipt";
const refuseAll = () => true;
/** Blocks from now. */
const later = (blocks: number) => ctl.block + blocks;
/** The original transaction was read, which is needed to recognise a replacement later. */
const originalSeen = () => waitFor(() => expect(ctl.reads.eth_getTransactionCount).toBeGreaterThan(0));

beforeEach(() => {
  Object.assign(ctl, { refuse: () => false, block: 100, known: true, mined: null, replacement: null, reads: {}, walletPrompts: 0, toasts: [] });
});
afterEach(() => {
  cleanup();
  focusManager.setFocused(undefined);
  onlineManager.setOnline(true);
});

describe("useLuminaWrite: the receipt cannot be read", () => {
  it.each([
    ["only the receipt reads are refused", refuseReceipts],
    ["every request is refused", refuseAll],
  ])("%s → confirming without an error, one notice, then the outcome", async (_, refuse) => {
    const { result } = await sendOne();
    await originalSeen();
    ctl.refuse = refuse;
    await waitFor(() => expect(warnings()).toHaveLength(1));
    const before = { ...ctl.reads };
    const total = () => Object.values(ctl.reads).reduce((a, b) => a + b, 0);
    const sum = Object.values(before).reduce((a, b) => a + b, 0);
    await waitFor(() => expect(total()).toBeGreaterThan(sum + 4)); // keeps reading, far past the global retry: 1
    expect(result.current.write.isConfirming).toBe(true);
    expect(result.current.write.error).toBeNull();
    expect(result.current.write.receiptError).toBeNull();
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0].title).toBe("Transaction sent, result not known yet");
    expect(warnings()[0].options).toMatchObject({ duration: Infinity, closeButton: true });
    expect(dismissed()).toEqual([]);

    Object.assign(ctl, { refuse: () => false, mined: { block: later(1), status: "0x1" }, block: later(1) });
    await waitFor(() => expect(result.current.write.isSuccess).toBe(true));
    expect(result.current.write.isConfirming).toBe(false);
    expect(result.current.write.hash).toBe(HASH);
    expect(dismissed()).toEqual([warnings()[0].id]);
    expect(ctl.walletPrompts).toBe(1);
  });

  it.each([
    ["receipts", refuseReceipts],
    ["everything", refuseAll],
  ])("cancelled in the wallet while %s could not be read → cancelled, not 'confirming' for ever", async (_, refuse) => {
    const { result } = await sendOne();
    await originalSeen();
    ctl.refuse = refuse;
    await waitFor(() => expect(warnings()).toHaveLength(1));
    // Mined early in an hour without an answer; the node has dropped the original.
    Object.assign(ctl, { known: false, replacement: { block: later(20), to: ALICE, input: "0x" }, block: later(3_600) });
    const reads = () => Object.values(ctl.reads).reduce((a, b) => a + b, 0);
    await act(() => new Promise((r) => setTimeout(r, 60)));
    ctl.refuse = () => false;
    const before = reads();
    await waitFor(() => expect(result.current.write.isCancelled).toBe(true));
    expect(reads() - before).toBeLessThan(30); // not one read per missed block
    expect(result.current.write.isConfirming).toBe(false);
    expect(result.current.write.isSuccess).toBe(false);
    expect(dismissed()).toEqual([warnings()[0].id]);
  });

  it("only block reads are refused → a mined transaction is still found", async () => {
    const { result } = await sendOne();
    await originalSeen();
    ctl.refuse = (method) => method === "eth_getBlockByNumber" || method === "eth_blockNumber";
    Object.assign(ctl, { mined: { block: later(1), status: "0x1" }, block: later(1) });
    await waitFor(() => expect(result.current.write.isSuccess).toBe(true));
    expect(warnings()).toHaveLength(0);
  });

  it("one failed read is not worth a lasting notice", async () => {
    const { result } = await sendOne();
    await originalSeen();
    let refused = 0;
    ctl.refuse = () => refused++ === 0;
    await waitFor(() => expect(refused).toBeGreaterThan(6));
    expect(result.current.write.isConfirming).toBe(true);
    expect(warnings()).toHaveLength(0);
  });

  it("sped up while nothing could be read → success, under the new hash", async () => {
    const { result } = await sendOne();
    await originalSeen();
    ctl.refuse = refuseAll;
    await waitFor(() => expect(warnings()).toHaveLength(1));
    Object.assign(ctl, { known: false, replacement: { block: later(2), to: TOKEN, input: INPUT }, block: later(6) });
    ctl.refuse = () => false;
    await waitFor(() => expect(result.current.write.isSuccess).toBe(true));
    expect(result.current.write.hash).toBe(OTHER_HASH);
  });

  it("offline right after the send → still confirming with a notice, then the outcome", async () => {
    const view = setup();
    await waitFor(() => expect(view.result.current.rpc.status).toBe("ok"));
    onlineManager.setOnline(false);
    ctl.refuse = refuseAll;
    await act(async () => {
      await view.result.current.write.send({ address: TOKEN, abi: ERC20_ABI, functionName: "approve", args: ARGS });
    });
    await waitFor(() => expect(warnings()).toHaveLength(1));
    expect(view.result.current.write.isConfirming).toBe(true);
    expect(view.result.current.write.error).toBeNull();
    onlineManager.setOnline(true);
    Object.assign(ctl, { refuse: () => false, mined: { block: later(1), status: "0x1" }, block: later(1) });
    await waitFor(() => expect(view.result.current.write.isSuccess).toBe(true));
  });

  it("a failed read while the tab is hidden (a wallet app in front) → no notice, and the outcome is found there", async () => {
    const { result } = await sendOne();
    await originalSeen();
    focusManager.setFocused(false);
    let refused = 0;
    ctl.refuse = () => refused++ === 0;
    await waitFor(() => expect(refused).toBeGreaterThan(3));
    expect(warnings()).toHaveLength(0);
    Object.assign(ctl, { mined: { block: later(1), status: "0x1" }, block: later(1) });
    await waitFor(() => expect(result.current.write.isSuccess).toBe(true));
  });

  it("found mined, but its receipt cannot be read any more → one notice, then success", async () => {
    let answers = 0;
    ctl.refuse = (method) => method === "eth_getTransactionReceipt" && answers++ > 0; // the finder's look gets through
    ctl.mined = { block: 100, status: "0x1" };
    const { result } = await sendOne();
    await waitFor(() => expect(warnings()).toHaveLength(1));
    expect(result.current.write.isConfirming).toBe(true);
    ctl.refuse = () => false;
    await waitFor(() => expect(result.current.write.isSuccess).toBe(true));
    expect(dismissed()).toEqual([warnings()[0].id]);
  });

  it("the RPC's chain can no longer be checked → confirming with a notice", async () => {
    const { result, client } = await sendOne();
    await originalSeen();
    ctl.refuse = (method) => method === "eth_chainId";
    await act(async () => void (await client.invalidateQueries({ queryKey: ["lumina", "rpc-chain-id"] })));
    await waitFor(() => expect(result.current.rpc.status).toBe("error"));
    expect(result.current.write.isConfirming).toBe(true);
    expect(warnings()).toHaveLength(1);
  });

  it("a cancellation is one error object, however often the dialog renders", async () => {
    const { result, rerender } = await sendOne();
    await originalSeen();
    Object.assign(ctl, { known: false, replacement: { block: later(2), to: ALICE, input: "0x" }, block: later(6) });
    await waitFor(() => expect(result.current.write.isCancelled).toBe(true));
    const { error } = result.current.write;
    rerender();
    expect(result.current.write.error).toBe(error); // the error toast shows every new object
  });

  it("closing the dialog leaves the notice up and stops the retries", async () => {
    const view = await sendOne();
    await originalSeen();
    ctl.refuse = refuseAll;
    await waitFor(() => expect(warnings()).toHaveLength(1));
    view.unmount();
    await new Promise((r) => setTimeout(r, 60));
    const reads = { ...ctl.reads };
    await new Promise((r) => setTimeout(r, 120));
    expect(ctl.reads).toEqual(reads);
    expect(dismissed()).toEqual([]);
  });
});

describe("useLuminaWrite: a known revert", () => {
  it("found after failed reads is a failure, and the notice goes away", async () => {
    const { result } = await sendOne();
    await originalSeen();
    ctl.refuse = refuseReceipts;
    await waitFor(() => expect(warnings()).toHaveLength(1));
    Object.assign(ctl, { refuse: () => false, mined: { block: later(1), status: "0x0" }, block: later(1) });
    await waitFor(() => expect(result.current.write.receiptError).not.toBeNull());
    expect(result.current.write.isConfirming).toBe(false);
    expect(result.current.write.isSuccess).toBe(false);
    expect(dismissed()).toEqual([warnings()[0].id]);
  });

  it("whose reason cannot be read says 'Transaction reverted', as one error object", async () => {
    Object.assign(ctl, { refuse: (m: string) => m === "eth_call", mined: { block: 100, status: "0x0" } });
    const { result, rerender } = await sendOne();
    await waitFor(() => expect(result.current.write.error?.message).toBe("Transaction reverted"));
    const error = result.current.write.error;
    rerender();
    expect(result.current.write.error).toBe(error); // the error toast shows every new object
    expect(warnings()).toHaveLength(0);
  });

  it("stays known when the tab is focused again or the reads are invalidated while the RPC is down", async () => {
    ctl.mined = { block: 100, status: "0x0" };
    const { result, client } = await sendOne();
    await waitFor(() => expect(result.current.write.receiptError).not.toBeNull());
    const error = result.current.write.receiptError;
    ctl.refuse = refuseReceipts;
    const reads = ctl.reads.eth_getTransactionReceipt;
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      void client.invalidateQueries();
      await new Promise((r) => setTimeout(r, 80));
    });
    expect(ctl.reads.eth_getTransactionReceipt).toBe(reads);
    expect(result.current.write.receiptError).toBe(error);
    expect(result.current.write.isConfirming).toBe(false);
    expect(warnings()).toHaveLength(0);
  });
});
