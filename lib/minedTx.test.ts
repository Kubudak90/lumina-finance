import { describe, expect, it, vi } from "vitest";
import { TransactionNotFoundError, TransactionReceiptNotFoundError } from "viem";
import { minedTxFinder, type MinedTxClient } from "./minedTx";

const H1 = `0x${"11".repeat(32)}` as const;
const H2 = `0x${"22".repeat(32)}` as const;
const ALICE = "0x000000000000000000000000000000000000a11c" as const;
const POOL = "0x0000000000000000000000000000000000000200" as const;

/** A chain where ALICE's nonce 7 is H1 until a transaction with that nonce is mined. */
function chain() {
  const original = { hash: H1, from: ALICE, to: POOL as `0x${string}`, value: 5n, input: "0xabcd" as `0x${string}`, nonce: 7 };
  const state = {
    latest: 1_000n,
    known: true,
    receipt: true,
    fail: false,
    mined: null as null | { block: bigint; tx: typeof original },
    reads: 0,
    original,
  };
  const read = <T,>(answer: () => T) =>
    vi.fn(async (...args: unknown[]) => {
      state.reads += 1;
      if (state.fail) throw new Error("HTTP 429");
      return (answer as (...a: unknown[]) => T)(...args);
    });
  const client = {
    getBlockNumber: read(() => state.latest),
    getTransaction: read(() => {
      if (!state.known) throw new TransactionNotFoundError({ hash: H1 });
      return original;
    }),
    getTransactionReceipt: read(() => {
      if (state.mined?.tx.hash !== H1 || !state.receipt) throw new TransactionReceiptNotFoundError({ hash: H1 });
      return {};
    }),
    getTransactionCount: read(((p: { blockNumber?: bigint }) => (state.mined && state.mined.block <= (p.blockNumber ?? state.latest) ? 8 : 7)) as () => number),
    getBlock: read(((p: { blockNumber: bigint }) => ({
      transactions: state.mined?.block === p.blockNumber ? [{ ...original, from: POOL, hash: `0x${"33".repeat(32)}` }, { ...original, nonce: 6, input: "0x01", hash: `0x${"44".repeat(32)}` }, { ...state.mined.tx, from: "0x000000000000000000000000000000000000A11C" }] : [],
    })) as () => unknown), // prettier-ignore
  };
  return { state, find: minedTxFinder(client as unknown as MinedTxClient, H1), client };
}
const replaceWith = (c: ReturnType<typeof chain>, tx: object, block = 1_020n, latest = 1_030n) => {
  c.state.mined = { block, tx: { ...c.state.original, hash: H2, ...tx } };
  Object.assign(c.state, { known: false, latest });
};

describe("minedTxFinder", () => {
  it("pending → null; mined → itself, and then it reads nothing more", async () => {
    const c = chain();
    await expect(c.find()).resolves.toBeNull();
    c.state.mined = { block: 1_001n, tx: c.state.original };
    await expect(c.find()).resolves.toEqual({ hash: H1 });
    const { reads } = c.state;
    c.state.fail = true;
    await expect(c.find()).resolves.toEqual({ hash: H1 });
    expect(c.state.reads).toBe(reads);
  });

  it.each([
    ["the same call at another price", {}, "repriced"],
    ["a 0-value transfer to itself", { to: ALICE, value: 0n, input: "0x" }, "cancelled"],
    ["another calldata", { input: "0xffff" }, "replaced"],
    ["another value", { value: 6n }, "replaced"],
  ])("%s with the same nonce → %s", async (_, tx, reason) => {
    const c = chain();
    await c.find();
    replaceWith(c, tx);
    await expect(c.find()).resolves.toMatchObject({ hash: H2, replacement: { reason, replacedTransaction: { hash: H1 }, transaction: { hash: H2 } } });
  });

  it.each([1_001n, 1_002n, 1_020n, 87_399n, 87_400n])("after a day without an answer it finds block %s in a few reads", async (block) => {
    const c = chain();
    await c.find();
    c.state.fail = true;
    await expect(c.find()).rejects.toThrow("HTTP 429");
    c.state.fail = false;
    replaceWith(c, {}, block, 87_400n);
    const { reads } = c.state;
    await expect(c.find()).resolves.toMatchObject({ hash: H2 });
    expect(c.state.reads - reads).toBeLessThan(25);
  });

  it("the first look came from a node that was behind → still found", async () => {
    const c = chain();
    await c.find();
    replaceWith(c, {}, 950n);
    await expect(c.find()).resolves.toMatchObject({ hash: H2 });
  });

  it("mined, but the receipt is not there yet → itself, never a replacement", async () => {
    const c = chain();
    await c.find();
    Object.assign(c.state, { receipt: false, latest: 1_005n, mined: { block: 1_003n, tx: c.state.original } });
    await expect(c.find()).resolves.toEqual({ hash: H1 });
  });

  it("the block with that nonce is not served right → an error to try again, not an answer", async () => {
    const c = chain();
    await c.find();
    replaceWith(c, {});
    c.client.getBlock.mockResolvedValueOnce({ transactions: [] });
    await expect(c.find()).rejects.toThrow("nonce 7 is used");
    await expect(c.find()).resolves.toMatchObject({ hash: H2 });
  });

  it("never seen by the node → pending", async () => {
    const c = chain();
    replaceWith(c, {});
    await expect(c.find()).resolves.toBeNull();
  });
});
