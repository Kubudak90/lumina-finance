import { describe, expect, it } from "vitest";
import { CallExecutionError, ExecutionRevertedError, HttpRequestError, RpcRequestError, TimeoutError, UnknownNodeError, WaitForTransactionReceiptTimeoutError } from "viem";
import { isReceiptUnread, receiptFailure, receiptRetryDelay } from "./receiptRead";
import { RpcChainMismatchError } from "./rpcGuard";

const url = "https://rpc.test";
const http = (status: number) => new HttpRequestError({ url, status, details: "busy" });
const rpc = (code: number, message: string) => new RpcRequestError({ url, body: {}, error: { code, message } });

describe("a receipt that could not be read is not a failed transaction (FE-LIVE-2)", () => {
  it.each([
    ["HTTP 429", http(429)],
    ["HTTP 503", http(503)],
    ["timeout", new TimeoutError({ url, body: {} })],
    ["JSON-RPC error", new RpcRequestError({ url, body: {}, error: { code: -32005, message: "limit" } })],
    ["receipt wait timeout", new WaitForTransactionReceiptTimeoutError({ hash: "0x01" })],
    ["RPC guard", new RpcChainMismatchError(19529, null)],
    ["an unknown error type", new TypeError("x")],
  ])("%s → unread, no failure", (_, error) => {
    expect(isReceiptUnread(error)).toBe(true);
    expect(receiptFailure(error)).toBeNull();
  });

  // wagmi's texts when the replay did not revert: it decodes the call's normal return data.
  it.each(["", "unknown reason", "\0\0\0"])("the replay succeeded (%j) → 'Transaction reverted'", (text) => {
    const reverted = new Error(text);
    expect(isReceiptUnread(reverted)).toBe(false);
    expect(receiptFailure(reverted)?.message).toBe("Transaction reverted");
  });

  it("the replay reverted as well → its reason", () => {
    const replay = new CallExecutionError(new ExecutionRevertedError({ message: "execution reverted: 51" }), {});
    expect(isReceiptUnread(replay)).toBe(false);
    expect(receiptFailure(replay)).toBe(replay);
  });

  // The two JSON-RPC errors are the devnet node's own answers (measured 2026-12-28).
  it.each([
    ["HTTP 429", http(429)],
    ["a block out of reach", rpc(-32603, "Revm error: fatal: Core state error: Core block 1 is outside the Core read window")],
    ["a node that is behind", rpc(-32001, "block not found: 0x6f274")],
  ])("the replay failed for its own reason (%s) → 'Transaction reverted', not that reason", (_, cause) => {
    const replay = new CallExecutionError(new UnknownNodeError({ cause }), {});
    expect(isReceiptUnread(replay)).toBe(false);
    expect(receiptFailure(replay)?.message).toBe("Transaction reverted");
  });

  it("no error → neither", () => {
    expect(isReceiptUnread(null)).toBe(false);
    expect(isReceiptUnread(undefined)).toBe(false);
    expect(receiptFailure(null)).toBeNull();
  });

  it("reads again after 2 s, 4 s, 8 s, then every 15 s", () => {
    expect([0, 1, 2, 3, 4, 50].map(receiptRetryDelay)).toEqual([2_000, 4_000, 8_000, 15_000, 15_000, 15_000]);
  });
});
