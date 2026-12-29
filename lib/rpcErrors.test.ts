import { describe, expect, it } from "vitest";
import { ContractFunctionExecutionError, ContractFunctionRevertedError, HttpRequestError, TimeoutError, type BaseError } from "viem";
import { ERC20_ABI } from "./abis";
import { causeChain, isRateLimited, isUnanswered } from "./rpcErrors";
import { RpcChainMismatchError } from "./rpcGuard";

const url = "https://rpc.test";
/** As viem reports a multicall call: the transport error or the revert is the cause. */
const failedCall = (cause: BaseError) => new ContractFunctionExecutionError(cause, { abi: ERC20_ABI, functionName: "balanceOf", args: ["0x0000000000000000000000000000000000000001"] });
const http = (status?: number) => new HttpRequestError({ url, status });

describe("what a failed request says about the RPC", () => {
  it.each([
    ["HTTP 429", failedCall(http(429)), true, true],
    ["the devnet's -32016", { cause: { code: -32016, message: "over rate limit" } }, true, true],
    ["-32005", { code: -32005 }, true, true],
    ["HTTP 503", failedCall(http(503)), false, true],
    ["no connection (no status)", failedCall(http()), false, true],
    ["a timeout", failedCall(new TimeoutError({ body: {}, url })), false, true],
    ["the RPC guard refused to ask", failedCall(new RpcChainMismatchError(1, 19529) as unknown as BaseError), false, true],
    ["a revert", failedCall(new ContractFunctionRevertedError({ abi: ERC20_ABI, functionName: "balanceOf" })), false, false],
    ["another error", new Error("HTTP 429"), false, false],
    ["nothing", null, false, false],
  ])("%s", (_, err, limited, unanswered) => {
    expect(isRateLimited(err)).toBe(limited);
    expect(isUnanswered(err)).toBe(unanswered);
  });

  it("a cause that points back to itself ends", () => {
    const err: { cause?: unknown } = {};
    err.cause = { cause: err };
    expect(causeChain(err)).toHaveLength(2);
    expect(isUnanswered(err)).toBe(false);
  });
});
