/**
 * Which transaction was mined for a sent hash: that one, or another with the same nonce (sped up,
 * cancelled or overwritten in the wallet).
 *
 * viem's `waitForTransactionReceipt` follows replacements too, but block by block, and only while it
 * runs: one failed read ends the wait, a new one no longer knows the original transaction, and the
 * blocks in between are never looked at. This asks the account's nonce instead. Every look is
 * complete on its own, so a failed one is simply repeated, and an outage of any length costs a few
 * reads (a binary search for the block that used the nonce).
 *
 * Not covered: a transaction replaced before it was read once. Its nonce is unknown then, so nobody
 * can tell what took its place, and it stays pending.
 */
import type { PublicClient } from "viem";
import type { ReplacementEventLike } from "@/lib/txReplacement";

type Hash = `0x${string}`;

export type MinedTxClient = Pick<
  PublicClient,
  "getTransactionReceipt" | "getTransaction" | "getTransactionCount" | "getBlockNumber" | "getBlock"
>;

export interface MinedTx {
  hash: Hash;
  /** Set when another transaction took the sent one's place. */
  replacement?: ReplacementEventLike;
}

/** How far behind a node may be when it first shows the transaction (blocks, about 1 s each). */
const NODE_LAG_BLOCKS = 100n;

/** `read()`, or null when the node answers that it does not have it (yet). */
async function orNull<T>(read: Promise<T>, notFound: string): Promise<T | null> {
  try {
    return await read;
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name === notFound) return null;
    throw error;
  }
}

const same = (a: string | null | undefined, b: string | null | undefined) => (a ?? "").toLowerCase() === (b ?? "").toLowerCase();

/**
 * A function that looks once: the mined transaction, or null while there is none. It throws when a
 * read fails; call it again. It remembers the original transaction and the answer between calls.
 */
export function minedTxFinder(client: MinedTxClient, hash: Hash): () => Promise<MinedTx | null> {
  let original: { tx: Awaited<ReturnType<typeof client.getTransaction>>; seenAt: bigint } | undefined;
  let mined: MinedTx | undefined;

  return async () => {
    if (mined) return mined;
    if (await orNull(client.getTransactionReceipt({ hash }), "TransactionReceiptNotFoundError")) return (mined = { hash });
    if (!original) {
      const seenAt = await client.getBlockNumber({ cacheTime: 0 });
      const tx = await orNull(client.getTransaction({ hash }), "TransactionNotFoundError");
      if (!tx) return null;
      original = { tx, seenAt };
    }
    const { tx, seenAt } = original;
    const nonceUsed = async (at: { blockNumber: bigint } | { blockTag: "latest" }) =>
      (await client.getTransactionCount({ address: tx.from, ...at })) > tx.nonce;
    if (!(await nonceUsed({ blockTag: "latest" }))) return null;

    // The first block after which the nonce is used holds the transaction that used it.
    let before = seenAt > NODE_LAG_BLOCKS ? seenAt - NODE_LAG_BLOCKS : 0n;
    let after = await client.getBlockNumber({ cacheTime: 0 });
    while (after - before > 1n) {
      const middle = (before + after) / 2n;
      if (await nonceUsed({ blockNumber: middle })) after = middle;
      else before = middle;
    }
    const block = await client.getBlock({ blockNumber: after, includeTransactions: true });
    const next = block.transactions.find((t) => same(t.from, tx.from) && t.nonce === tx.nonce);
    if (!next) throw new Error(`nonce ${tx.nonce} is used, but its transaction is not in block ${after}`);
    if (same(next.hash, hash)) return (mined = { hash });
    const sameCall = same(next.to, tx.to) && next.value === tx.value && same(next.input, tx.input);
    const reason = sameCall ? "repriced" : same(next.from, next.to) && next.value === 0n ? "cancelled" : "replaced";
    return (mined = { hash: next.hash, replacement: { reason, replacedTransaction: tx, transaction: next } });
  };
}
