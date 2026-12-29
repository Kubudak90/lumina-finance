// @vitest-environment happy-dom
/**
 * FE-LIVE-4, 5 and 7 over the real hooks/chain, wagmi, viem and react-query, on a scripted RPC:
 * a multicall the RPC refuses (HTTP 429) keeps its last answers and says why, a failed chain check
 * is repeated within seconds, and a read that waits for the first check is loading, not failed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, HttpRequestError, multicall3Abi, type Hex } from "viem";
import { createConfig, custom, WagmiProvider } from "wagmi";
import { ERC20_ABI } from "@/lib/abis";
import { defaultQueryClientOptions, QUERY } from "@/lib/queryPolicy";

const ALICE = "0x000000000000000000000000000000000000a11c" as const;
const TOKEN = "0x0000000000000000000000000000000000000001" as const;
const REVERTS = "0x0000000000000000000000000000000000000002" as const;

const rpc = vi.hoisted(() => ({
  /** Refused with HTTP 429 (or another status): by method, and the nth eth_call since it was set. */
  refuse: (() => false) as (method: string, nth: number) => boolean,
  status: 429,
  /** How long an answer takes, in ms. */
  delay: 0,
  balance: 7n,
  chainId: "0x4c49",
  reads: {} as Record<string, number>,
}));

vi.mock("@/lib/deployments", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/deployments")>()), isDeployed: () => true }));
vi.mock("@/lib/chains", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/chains")>()), rpcUrlFor: () => "https://rpc.test" }));

import { ReadNotice } from "@/components/layout/ReadNotice";
import { GuardNotice } from "@/components/common/GuardNotice";
import { afterReadStatus } from "@/components/tx/reads";
import { useLuminaMulticall, useLuminaReadContract, useRpcChainStatus, type ContractCall } from "@/hooks/chain";
import { luminaChain } from "@/lib/chains";

async function answer({ method, params }: { method: string; params?: readonly unknown[] }): Promise<unknown> {
  const nth = (rpc.reads[method] = (rpc.reads[method] ?? 0) + 1);
  if (rpc.delay) await new Promise((r) => setTimeout(r, rpc.delay));
  if (!onlineManager.isOnline()) throw new HttpRequestError({ url: "https://rpc.test" });
  if (rpc.refuse(method, nth)) throw new HttpRequestError({ url: "https://rpc.test", status: rpc.status });
  if (method === "eth_chainId") return rpc.chainId;
  if (method !== "eth_call") throw new Error(`unscripted ${method}`);
  const { args } = decodeFunctionData({ abi: multicall3Abi, data: (params![0] as { data: Hex }).data });
  return encodeFunctionResult({
    abi: multicall3Abi,
    functionName: "aggregate3",
    result: (args![0] as readonly { target: Hex }[]).map(({ target }) =>
      target.toLowerCase() === REVERTS
        ? { success: false, returnData: "0x" as Hex }
        : { success: true, returnData: encodeAbiParameters([{ type: "uint256" }], [rpc.balance]) },
    ),
  });
}

function providers() {
  const config = createConfig({
    chains: [luminaChain],
    transports: { [luminaChain.id]: custom({ request: answer }, { retryCount: 0 }) } as never,
  });
  const client = new QueryClient({ defaultOptions: defaultQueryClientOptions() });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <WagmiProvider config={config} reconnectOnMount={false}>
      <QueryClientProvider client={client}>
        <ReadNotice />
        {children}
      </QueryClientProvider>
    </WagmiProvider>
  );
  return { client, wrapper };
}
const balanceOf = (address: Hex): ContractCall => ({ address, abi: ERC20_ABI, functionName: "balanceOf", args: [ALICE] });
const useReads = (calls: readonly ContractCall[]) => ({
  chain: useRpcChainStatus().status,
  many: useLuminaMulticall(calls, { policy: QUERY.user }),
});
const start = (calls: readonly ContractCall[] = [balanceOf(TOKEN)]) => {
  const { client, wrapper } = providers();
  return { client, view: renderHook(() => useReads(calls), { wrapper }).result };
};
/** Lets the page live for `ms`. */
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const refuse = (which: typeof rpc.refuse, status = 429) => Object.assign(rpc, { refuse: which, status, reads: {} });
const notice = () => screen.queryByRole("status")?.textContent;

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(rpc, { refuse: () => false, status: 429, delay: 0, balance: 7n, chainId: "0x4c49", reads: {} });
});
afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  vi.useRealTimers();
});

describe("a multicall the RPC does not answer (FE-LIVE-4)", () => {
  it("keeps the last answers, is marked unconfirmed and says why; the next answer clears it", async () => {
    const { view } = start();
    await pass(100);
    expect(view.current.many).toMatchObject({ results: [{ status: "success", result: 7n }], unconfirmed: false, isError: false });
    expect(notice()).toBeUndefined();

    refuse((method) => method === "eth_call");
    await pass(15_000);
    expect(rpc.reads.eth_call).toBe(1); // over the limit nothing is tried again before the next poll
    expect(view.current.many).toMatchObject({ results: [{ status: "success", result: 7n }], unconfirmed: true, isError: true });
    expect(notice()).toMatch(/is limiting requests\. Figures may be old or missing/);

    refuse(() => false);
    rpc.balance = 8n;
    await pass(15_000);
    expect(view.current.many).toMatchObject({ results: [{ status: "success", result: 8n }], unconfirmed: false, isError: false });
    expect(notice()).toBeUndefined();
  });

  it("one refused part of a split multicall does not replace that part's answers", async () => {
    // 1,024 bytes of calldata per eth_call: 40 balanceOf calls (36 bytes each) go out in two.
    const { view } = start(Array.from({ length: 40 }, () => balanceOf(TOKEN)));
    await pass(100);
    expect(rpc.reads.eth_call).toBe(2);
    refuse((method, nth) => method === "eth_call" && nth === 2);
    rpc.balance = 8n;
    await pass(15_000);
    expect(view.current.many.unconfirmed).toBe(true);
    expect(view.current.many.results).toHaveLength(40);
    expect(view.current.many.results!.every((r) => r.status === "success" && r.result === 7n)).toBe(true);
  });

  it("a call the contract failed stays a failure of that call only", async () => {
    const { view } = start([balanceOf(TOKEN), balanceOf(REVERTS)]);
    await pass(100);
    expect(view.current.many.results!.map((r) => r.status)).toEqual(["success", "failure"]);
    expect(view.current.many.unconfirmed).toBe(false);
    expect(notice()).toBeUndefined();
  });

  it("refused from the start: no data, and it stays a failed read with its reason while it is tried again", async () => {
    refuse((method) => method === "eth_call");
    const { view, client } = start();
    await pass(100);
    expect(view.current.many).toMatchObject({ results: undefined, isLoading: false, unconfirmed: true });
    expect(notice()).toMatch(/is limiting requests/);
    // The next poll is under way: react-query has dropped the error of this read without data.
    rpc.delay = 2_000;
    await pass(15_500);
    const [query] = client.getQueryCache().findAll({ queryKey: ["readContracts"] });
    expect(query.state).toMatchObject({ status: "pending", error: null, fetchStatus: "fetching" });
    expect(notice()).toMatch(/is limiting requests/);
    // Still failed, not loading: a page would alternate between the two on every poll.
    expect(view.current.many).toMatchObject({ results: undefined, isLoading: false, isError: true, unconfirmed: true });
    refuse(() => false);
    await pass(20_000);
    expect(view.current.many).toMatchObject({ results: [{ result: 7n }], isLoading: false, isError: false, unconfirmed: false });
  });

  it("another failure (HTTP 503) is not called a limit; it is tried once more at once", async () => {
    const { view } = start();
    await pass(100);
    refuse((method) => method === "eth_call", 503);
    await pass(17_000);
    expect(rpc.reads.eth_call).toBe(2);
    expect(view.current.many).toMatchObject({ results: [{ result: 7n }], unconfirmed: true });
    expect(notice()).toMatch(/did not answer some requests/);
  });
});

describe("the browser is offline", () => {
  it("the next poll marks the old answers unconfirmed; back online they are read again at once", async () => {
    const { view } = start();
    await pass(100);
    expect(view.current.many).toMatchObject({ results: [{ result: 7n }], unconfirmed: false });
    act(() => onlineManager.setOnline(false));
    await pass(17_000);
    expect(view.current.many).toMatchObject({ results: [{ result: 7n }], unconfirmed: true });
    expect(notice()).toMatch(/did not answer some requests/);
    rpc.balance = 8n;
    act(() => onlineManager.setOnline(true));
    await pass(100); // well before the next poll
    expect(view.current.many).toMatchObject({ results: [{ result: 8n }], unconfirmed: false });
    expect(notice()).toBeUndefined();
  });
});

describe("the RPC chain check", () => {
  it("a multicall polls with its policy once the chain is verified", async () => {
    const { view, client } = start();
    expect(view.current.many.isLoading).toBe(true);
    await pass(100);
    const [query] = client.getQueryCache().findAll({ queryKey: ["readContracts"] });
    expect(query.observers.map((o) => [o.options.enabled, o.options.refetchInterval])).toEqual([[true, 15_000]]);
  });

  it("a multicall reads nothing from an RPC on another chain", async () => {
    rpc.chainId = "0x1";
    const { view } = start();
    await pass(20_000);
    expect(view.current.chain).toBe("mismatch");
    expect(view.current.many).toMatchObject({ results: undefined, isLoading: false, unconfirmed: true });
    expect(rpc.reads.eth_call).toBeUndefined();
  });

  it("a failed check is repeated within seconds, not after a minute (FE-LIVE-5)", async () => {
    const { view } = start();
    await pass(100);
    expect(view.current.chain).toBe("ok");
    refuse(() => true, 503);
    await pass(62_000);
    expect(view.current.chain).toBe("error");
    expect(view.current.many).toMatchObject({ results: [{ result: 7n }], unconfirmed: true });
    refuse(() => false);
    await pass(5_100);
    expect(view.current.chain).toBe("ok");
    await pass(15_000);
    expect(view.current.many.unconfirmed).toBe(false);
  });

  it("failing from the start: stays 'error' while it is repeated, never back to 'checking'", async () => {
    refuse(() => true, 503);
    const { client, wrapper } = providers();
    const seen: string[] = [];
    renderHook(() => void seen.push(useRpcChainStatus().status), { wrapper });
    await pass(1_500);
    await pass(12_000);
    expect(rpc.reads.eth_chainId).toBeGreaterThan(4);
    expect(client.getQueryCache().getAll()).toHaveLength(1);
    expect(seen.join(" ")).toMatch(/^(checking )+error( error)*$/);
  });
});

describe("a read that waits for the first chain check is loading (FE-LIVE-7)", () => {
  it("single and multicall reads, but only the ones that were asked for", () => {
    const { wrapper } = providers();
    const read = (address: Hex | undefined, enabled = true) => ({ address, abi: ERC20_ABI, functionName: "balanceOf", args: [ALICE], query: { enabled } }) as const;
    const { result } = renderHook(
      () => [
        useLuminaReadContract(read(TOKEN)).isLoading,
        useLuminaReadContract(read(TOKEN, false)).isLoading,
        useLuminaReadContract(read(undefined)).isLoading,
        useLuminaMulticall([balanceOf(TOKEN)], { policy: QUERY.user }).isLoading,
        useLuminaMulticall([balanceOf(TOKEN)], { policy: QUERY.user, enabled: false }).isLoading,
        useLuminaMulticall([], { policy: QUERY.user }).isLoading,
      ],
      { wrapper },
    );
    expect(result.current).toEqual([true, false, false, true, false, false]);
  });

  it("the borrow status is not called UNKNOWN before anything was read, only once the read failed", async () => {
    refuse((method) => method === "eth_call");
    const { wrapper } = providers();
    render(<GuardNotice venue="core" />, { wrapper });
    expect(screen.queryByText(/UNKNOWN/i)).toBeNull();
    await pass(100);
    expect(rpc.reads.eth_call).toBeGreaterThan(0);
    expect(screen.queryByText(/UNKNOWN/i)).not.toBeNull();
  });
});

describe("the state after a transaction, when a later poll fails", () => {
  const at = (number: bigint) => ({ number, timestamp: 1_700_000_000n });
  it.each([
    ["read after the receipt", { stamp: at(10n), failed: false, settled: true }, "ready"],
    ["read after the receipt, then a poll failed", { stamp: at(11n), failed: true, settled: true }, "ready"],
    ["only an older block so far", { stamp: at(9n), failed: false, settled: true }, "reading"],
    ["only an older block, and the poll failed", { stamp: at(9n), failed: true, settled: true }, "unavailable"],
    ["nothing read yet", { stamp: undefined, failed: false, settled: false }, "reading"],
    ["read without its block", { stamp: undefined, failed: false, settled: true }, "unavailable"],
  ])("%s", (_, read, status) => {
    expect(afterReadStatus({ receiptBlock: 10n, ...read })).toBe(status);
  });
});
