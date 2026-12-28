// @vitest-environment happy-dom
/** FE-LIVE-3: ETH ↔ WETH in the app, through the WETH contract's own deposit and withdraw. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ALICE, fake, hashOf, mine, readKey, resetFake, setRead } from "../support/fakeChain";
import { WETH } from "../support/deployment";

vi.mock("@/hooks/chain", async () => (await import("../support/fakeChain")).chainModule);
vi.mock("wagmi", async () => (await import("../support/fakeChain")).wagmiModule);
vi.mock("@/lib/deployments", async (importOriginal) => (await import("../support/mockDeployments")).mockDeployments(importOriginal));

import { WrapEthModal, WRAP_GAS_RESERVE } from "@/components/actions/WrapEthModal";
import { LUMINA } from "@/lib/deployments";

const ETH = 10n ** 18n;
const button = (name: string | RegExp) => screen.getByRole("button", { name }) as HTMLButtonElement;
const amount = () => screen.getByLabelText("Amount") as HTMLInputElement;
const type = (value: string) => fireEvent.change(amount(), { target: { value } });
const open = () => render(<WrapEthModal asset={WETH} symbol="WETH" decimals={18} onClose={() => {}} />);

beforeEach(() => {
  resetFake();
  setRead(LUMINA.multicall3, "getEthBalance", ETH / 100n); // one faucet claim: 0.01 ETH
  setRead(WETH, "balanceOf", 2n * ETH);
});
afterEach(() => cleanup());

describe("WrapEthModal", () => {
  it("wraps: deposit() with the amount as value, then says what was wrapped", async () => {
    open();
    type("0.005");
    await act(async () => fireEvent.click(button("Wrap to WETH")));
    expect(fake.sends).toHaveLength(1);
    expect(fake.sends[0]).toMatchObject({ address: WETH, functionName: "deposit", args: [], value: 5n * 10n ** 15n });
    expect(button("WETH to ETH").disabled).toBe(true); // no switching while it confirms
    await act(async () => mine(hashOf(1)));
    expect(screen.getByText("Wrap Successful")).toBeTruthy();
    expect(screen.getByText("You turned 0.005 ETH into WETH")).toBeTruthy();
  });

  it("MAX keeps some ETH for fees; typing more than that warns but still sends", async () => {
    open();
    expect(fake.readArgs.get(readKey(LUMINA.multicall3, "getEthBalance"))).toEqual([ALICE]);
    fireEvent.click(button("MAX"));
    expect(amount().value).toBe("0.0095");
    expect(ETH / 100n - WRAP_GAS_RESERVE).toBe(95n * 10n ** 14n);
    expect(screen.queryByTestId("wrap-low-gas")).toBeNull();
    type("0.0099");
    expect(screen.getByTestId("wrap-low-gas").textContent).toContain("0.0005 ETH");
    expect(button("Wrap to WETH").disabled).toBe(false);
  });

  it("unwraps: withdraw(amount), no value, up to the whole WETH balance", async () => {
    open();
    type("0.005");
    fireEvent.click(button("WETH to ETH"));
    expect(amount().value).toBe(""); // an ETH amount does not carry over to WETH
    fireEvent.click(button("MAX"));
    expect(amount().value).toBe("2");
    await act(async () => fireEvent.click(button("Unwrap to ETH")));
    expect(fake.sends[0]).toMatchObject({ address: WETH, functionName: "withdraw", args: [2n * ETH] });
    expect(fake.sends[0].value).toBeUndefined();
  });

  it("cannot send nothing, more than the balance, or against an unread balance", () => {
    open();
    expect(button("Wrap to WETH").disabled).toBe(true);
    type("0.02");
    expect(screen.getByText("Insufficient balance")).toBeTruthy();
    expect(button("Wrap to WETH").disabled).toBe(true);
    cleanup();

    fake.reads.clear();
    open();
    type("0.001");
    expect(button("Wrap to WETH").disabled).toBe(true);
    expect(button("MAX").disabled).toBe(true);
  });

  it("the call preview shows the ETH that is sent along", () => {
    open();
    type("0.005");
    const toggle = screen.queryByRole("button", { name: /details/i });
    if (toggle) fireEvent.click(toggle);
    expect(document.body.textContent).toContain("ETH sent (wei)");
    expect(document.body.textContent).toContain("5000000000000000");
  });
});
