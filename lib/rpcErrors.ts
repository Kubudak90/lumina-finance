/**
 * What a failed request says about the RPC. A read the RPC did not answer (HTTP 429/503, timeout, no
 * connection) says nothing about the contract; a revert is the contract's own answer.
 */

export type ErrorLike = {
  name?: unknown;
  message?: unknown;
  shortMessage?: unknown;
  details?: unknown;
  cause?: unknown;
  data?: unknown;
  raw?: unknown;
  reason?: unknown;
  signature?: unknown;
  code?: unknown;
  status?: unknown;
};

/** The error and its causes, outermost first (bounded, cycle-safe). */
export function causeChain(err: unknown): ErrorLike[] {
  const out: ErrorLike[] = [];
  let e: unknown = err;
  while (e && typeof e === "object" && out.length < 20 && !out.includes(e as ErrorLike)) {
    out.push(e as ErrorLike);
    e = (e as ErrorLike).cause;
  }
  return out;
}

/** The RPC refused the request because of its rate limit: HTTP 429, -32016 (Lighter), -32005 (EIP-1474). */
export function isRateLimited(err: unknown): boolean {
  return causeChain(err).some((e) => e.status === 429 || e.code === -32016 || e.code === -32005);
}

/** viem's transport errors, and the RPC guard refusing to ask (lib/rpcGuard.ts). */
const UNANSWERED: ReadonlySet<unknown> = new Set(["HttpRequestError", "TimeoutError", "RpcChainMismatchError"]);

/** The request got no answer from the chain, so nothing was read. */
export function isUnanswered(err: unknown): boolean {
  return isRateLimited(err) || causeChain(err).some((e) => UNANSWERED.has(e.name));
}
