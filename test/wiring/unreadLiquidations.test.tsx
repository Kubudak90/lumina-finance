// @vitest-environment happy-dom
/** READ-2: the liquidations page never says "none" about an address it could not read. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { fake, readKey, resetFake, setRead, update, type CallResult } from "../support/fakeChain";
import { PAIR_USDC_WETH, POOL, USDC, WETH } from "../support/deployment";
import { MAX_HF, defaultTxChain, txChain, type TxChainState } from "../support/txChain";

vi.mock("@/hooks/chain", async () => (await import("../support/fakeChain")).chainModule);
vi.mock("wagmi", async () => (await import("../support/fakeChain")).wagmiModule);
vi.mock("@/lib/deployments", async (importOriginal) => (await import("../support/mockDeployments")).mockDeployments(importOriginal));

import LiquidationsPage from "@/app/(app)/liquidations/page";

const BORROWER = "0x00000000000000000000000000000000000B0Bb0" as const;
const lc = (a: unknown) => String(a).toLowerCase();
const failed: CallResult = { status: "failure", error: new Error("HTTP 429") };
let chain: TxChainState;

function check() {
  render(<LiquidationsPage />);
  fireEvent.change(screen.getByPlaceholderText("0x... borrower address"), { target: { value: BORROWER } });
  fireEvent.click(screen.getByRole("button", { name: "Check" }));
}
const NONE = /No liquidation opportunities|No isolated debt|Healthy|\(no debt\)/;
const hf = (value: bigint) => setRead(POOL, "getUserAccountData", [0n, 0n, 0n, 0n, 0n, value]);

beforeEach(() => {
  resetFake();
  chain = defaultTxChain();
  chain.perShare = 1n;
  fake.multicall = txChain(chain);
});
afterEach(() => cleanup());

describe("liquidations: unread is not 'none'", () => {
  it("before an address is entered it only asks for one", () => {
    render(<LiquidationsPage />);
    expect(screen.getByText("Enter a borrower address above to check.")).toBeTruthy();
    expect(screen.queryByText(/No liquidation opportunities/)).toBeNull();
  });

  it("everything read, nothing owed → says none", () => {
    hf(MAX_HF);
    check();
    expect(screen.getByText("No liquidation opportunities found for this address.")).toBeTruthy();
    expect(screen.getByText("No isolated debt for this address.")).toBeTruthy();
  });

  it("nothing could be read → says so in both tables", () => {
    fake.multicall = () => undefined;
    check();
    expect(screen.getByText(/Could not read this address's positions/)).toBeTruthy();
    expect(screen.getByText(/Could not read USDC\/WETH and WETH\/USDC for this address/)).toBeTruthy();
    expect(screen.queryByText(/No liquidation opportunities|No isolated debt/)).toBeNull();
  });

  it("the RPC is still being checked → 'Checking…', then the answer", async () => {
    fake.rpcStatus = "checking";
    fake.multicall = () => undefined;
    check();
    expect(screen.getAllByText("Checking…")).toHaveLength(2);
    expect(screen.getByText("Loading health factor...")).toBeTruthy();
    await act(async () =>
      update((f) => {
        f.rpcStatus = "ok";
        f.multicall = txChain(chain);
        f.reads.set(`${lc(POOL)}:getUserAccountData`, [0n, 0n, 0n, 0n, 0n, MAX_HF]);
      }),
    );
    expect(screen.queryByText("Checking…")).toBeNull();
    expect(screen.getByText("No liquidation opportunities found for this address.")).toBeTruthy();
  });

  it.each([
    ["the health factor", "getUserAccountData"],
    ["the reserves", "getUserReserveData"],
    ["the isolated positions", "getUserSnapshot"],
  ])("%s still loading → 'Checking…', not 'could not read'", (_, functionName) => {
    hf(9n * 10n ** 17n);
    fake.loading.add(functionName);
    check();
    expect(screen.getAllByText("Checking…")).toHaveLength(1);
    // A health factor under 1 without reserves is the only other thing on the page.
    expect(screen.queryByText(/Could not read/)).toBeNull();
  });

  it("the first health factor read failed → unread, never 'may have no position'", () => {
    fake.readErrors.set(readKey(POOL, "getUserAccountData"), new Error("HTTP 429"));
    check();
    expect(screen.getByText("Could not read the health factor. This does not mean the address has no position.")).toBeTruthy();
    expect(screen.getByText(/Could not read this address's positions/)).toBeTruthy();
    expect(screen.queryByText(/No liquidation opportunities/)).toBeNull();
  });

  it("a later health factor read failed → the old answer is not repeated", async () => {
    hf(2n * 10n ** 18n);
    check();
    expect(screen.getByText(/Healthy/)).toBeTruthy();
    await act(async () => update((f) => f.readErrors.set(readKey(POOL, "getUserAccountData"), new Error("HTTP 429"))));
    expect(screen.queryByText(/Healthy|No liquidation opportunities/)).toBeNull();
    expect(screen.getByText(/Could not read this address's positions/)).toBeTruthy();
  });

  it("the RPC check failed after good data → neither table says 'none', and no 'Healthy'", async () => {
    hf(2n * 10n ** 18n);
    check();
    expect(screen.getAllByText(NONE).length).toBeGreaterThan(2);
    await act(async () => update((f) => void (f.rpcStatus = "error")));
    expect(screen.queryByText(NONE)).toBeNull();
    expect(screen.getByText(/Could not read this address's positions/)).toBeTruthy();
    expect(screen.getByText(/Could not read USDC\/WETH and WETH\/USDC for this address/)).toBeTruthy();
  });

  it("the latest reads were refused (HTTP 429) → found positions stay, an old 'none' is not repeated", async () => {
    hf(9n * 10n ** 17n);
    chain.accounts[lc(BORROWER)] = { supplied: { [lc(WETH)]: 10n ** 18n }, borrowed: { [lc(USDC)]: 1_900_000_000n }, collateral: { [lc(WETH)]: true } };
    const refuse = (...names: string[]) => act(async () => update((f) => void (f.unanswered = new Set(names))));
    check();
    expect(screen.getAllByRole("button", { name: "Liquidate" })).toHaveLength(1);
    expect(screen.getByText("No isolated debt for this address.")).toBeTruthy();
    await refuse("getUserReserveData", "getUserSnapshot");
    expect(screen.getAllByRole("button", { name: "Liquidate" })).toHaveLength(1);
    expect(screen.queryByText("No isolated debt for this address.")).toBeNull();
    expect(screen.getByText(/Could not read USDC\/WETH and WETH\/USDC for this address/)).toBeTruthy();
    cleanup();

    // Under 1.0 with nothing to seize: "none" while it was read, not after.
    chain.accounts[lc(BORROWER)] = { supplied: {}, borrowed: { [lc(USDC)]: 1_900_000_000n }, collateral: {} };
    await refuse();
    check();
    expect(screen.getByText("No liquidation opportunities found for this address.")).toBeTruthy();
    await refuse("getUserReserveData");
    expect(screen.queryByText("No liquidation opportunities found for this address.")).toBeNull();
    expect(screen.getByText(/Could not read this address's positions/)).toBeTruthy();
  });

  it("the modal says why its borrower left the list: healthy again, or the debt or collateral is gone (F3)", async () => {
    const owes = { supplied: { [lc(WETH)]: 10n ** 18n }, borrowed: { [lc(USDC)]: 1_900_000_000n }, collateral: { [lc(WETH)]: true } };
    const reason = () => screen.getByTestId("not-liquidatable").textContent;
    hf(9n * 10n ** 17n);
    chain.accounts[lc(BORROWER)] = owes;
    check();
    fireEvent.click(screen.getByRole("button", { name: "Liquidate" }));
    expect(screen.queryByTestId("not-liquidatable")).toBeNull();
    await act(async () => hf(10n ** 18n));
    expect(reason()).toBe("This borrower is no longer liquidatable (health factor at or above 1.0).");
    // Another liquidator took all of the collateral, or the debt: still under 1.0.
    await act(async () => hf(5n * 10n ** 17n));
    for (const gone of [{ ...owes, supplied: {} }, { ...owes, borrowed: {} }]) {
      await act(async () => update(() => void (chain.accounts[lc(BORROWER)] = gone)));
      expect(reason()).toBe("Nothing left to liquidate here: the borrower's USDC debt or WETH collateral is gone.");
    }
  });

  it("a position that cannot be re-read while its modal is open → the modal says that, not 'healed' or 'no debt left'", async () => {
    hf(9n * 10n ** 17n);
    chain.accounts[lc(BORROWER)] = { supplied: { [lc(WETH)]: 10n ** 18n }, borrowed: { [lc(USDC)]: 1_900_000_000n }, collateral: { [lc(WETH)]: true } };
    chain.snapshots[lc(BORROWER)] = [0n, 100_000_000n, 10n ** 17n];
    check();
    const answer = txChain(chain);
    const fail = (functionName: string) =>
      act(async () => update((f) => (f.multicall = (calls) => answer(calls).map((r, i) => (calls[i].functionName === functionName ? failed : r)))));
    const [core] = screen.getAllByRole("button", { name: "Liquidate" });

    fireEvent.click(core);
    expect(screen.queryByTestId("not-liquidatable")).toBeNull();
    await fail("getUserReserveData");
    expect(screen.getByTestId("not-liquidatable").textContent).toContain("could not be read");
    cleanup();

    await fail("");
    check();
    fireEvent.click(screen.getAllByRole("button", { name: "Liquidate" }).at(-1)!);
    expect(screen.queryByTestId("not-liquidatable")).toBeNull();
    await fail("getUserSnapshot");
    expect(screen.getByTestId("not-liquidatable").textContent).toContain("could not be read");
    chain.snapshots[lc(BORROWER)] = [0n, 0n, 0n];
    await fail("");
    expect(screen.getByTestId("not-liquidatable").textContent).toBe("The borrower has no debt left in this pair.");
  });

  it("the debt amount is '…' while it loads, 'unavailable' when it failed", () => {
    hf(MAX_HF);
    chain.snapshots[lc(BORROWER)] = [0n, 100_000_000n, 10n ** 17n];
    fake.loading.add("toBorrowAmount");
    check();
    expect(screen.getAllByText("…").length).toBeGreaterThan(0);
    expect(screen.queryByText("unavailable")).toBeNull();
  });

  it("names the address the answers are about, also after another one is typed", () => {
    hf(MAX_HF);
    check();
    fireEvent.change(screen.getByPlaceholderText("0x... borrower address"), { target: { value: `0x${"2".repeat(40)}` } });
    expect(screen.getByText(`Results for ${BORROWER}`)).toBeTruthy();
  });

  it("liquidatable, but one reserve failed → not 'none'", () => {
    hf(9n * 10n ** 17n);
    chain.accounts[lc(BORROWER)] = { supplied: { [lc(WETH)]: 10n ** 18n }, borrowed: { [lc(USDC)]: 1_900_000_000n }, collateral: { [lc(WETH)]: true } };
    const answer = txChain(chain);
    fake.multicall = (calls) =>
      answer(calls).map((r, i) => (calls[i].functionName === "getUserReserveData" && lc(calls[i].args?.[0]) === lc(USDC) ? failed : r));
    check();
    expect(screen.getByText(/Could not read this address's positions/)).toBeTruthy();
    expect(screen.queryByText(/No liquidation opportunities/)).toBeNull();
  });

  it("one pair read, the other failed → the read debt stays, with a note naming the other pair", () => {
    hf(MAX_HF);
    const answer = txChain(chain);
    chain.snapshots[lc(BORROWER)] = [0n, 100_000_000n, 10n ** 17n];
    fake.multicall = (calls) =>
      answer(calls).map((r, i) => (calls[i].functionName === "getUserSnapshot" && lc(calls[i].address) !== lc(PAIR_USDC_WETH) ? failed : r));
    check();
    expect(screen.getAllByRole("button", { name: "Liquidate" })).toHaveLength(1);
    expect(screen.getByTestId("isolated-unread").textContent).toContain("WETH/USDC");
    expect(screen.getByTestId("isolated-unread").textContent).not.toContain("USDC/WETH");
  });
});
