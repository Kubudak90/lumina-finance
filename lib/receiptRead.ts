/**
 * What an error from wagmi's `useWaitForTransactionReceipt` says about a transaction that was
 * already sent. Two very different things arrive through that one `error`:
 *
 * - The transaction was mined and reverted. wagmi then replays the call to find the reason. When
 *   the replay throws, that is viem's `CallExecutionError`. When the replay succeeds, wagmi throws a
 *   plain `Error` whose text is decoded from the call's normal return data, so it is not a reason.
 * - The receipt could not be read (HTTP 429/503, a timeout, the RPC guard). Nothing is known about
 *   the transaction: it may well be mined. Calling this "failed" invites a second send.
 *
 * Anything that is not one of the two revert forms counts as unread: an unknown error must never
 * turn a sent transaction into a failed one.
 */

const nameOf = (error: unknown): unknown =>
  typeof error === "object" && error !== null ? (error as { name?: unknown }).name : undefined;

/** The receipt was not read, so the outcome of the sent transaction is unknown. */
export function isReceiptUnread(error: unknown): boolean {
  if (error === null || error === undefined) return false;
  const name = nameOf(error);
  return name !== "Error" && name !== "CallExecutionError";
}

/**
 * The failure to report for a sent transaction, or null while its outcome is unknown. A replay
 * tells the reason only when it reverted as well: a replay that succeeded, a node that is behind
 * ("block not found"), one that no longer serves that block ("outside the Core read window") or
 * HTTP 429 says nothing about the transaction. What is known then is "Transaction reverted".
 */
export function receiptFailure(error: Error | null | undefined): Error | null {
  if (!error || isReceiptUnread(error)) return null;
  let cause: unknown = error.cause;
  for (let depth = 0; cause && depth < 10; depth++) {
    if (nameOf(cause) === "ExecutionRevertedError") return error;
    cause = (cause as { cause?: unknown }).cause;
  }
  return new Error("Transaction reverted");
}

/** How often a sent transaction is looked for while it is pending. */
export const RECEIPT_POLL_MS = 2_000;

/** Wait before reading an unread receipt again: 2 s, 4 s, 8 s, then every 15 s. */
export function receiptRetryDelay(attempt: number): number {
  return Math.min(2_000 * 2 ** attempt, 15_000);
}
