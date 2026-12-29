"use client";

import { useState } from "react";
import { formatUnits } from "viem";
import { useAccount } from "wagmi";
import { formatExactTokenAmount, safeParseUnits } from "@/lib/format";
import type { TxErrorContext } from "@/lib/txErrors";
import { WETH9_ABI } from "@/lib/abis";
import { LUMINA } from "@/lib/deployments";
import { useLuminaWrite } from "@/hooks/chain";
import { useNativeBalance } from "@/hooks/useNativeBalance";
import { useWalletBalance } from "@/hooks/useWalletBalance";
import { TxButton } from "@/components/common/TxButton";
import { AmountField, TxDialog, TxForm, TxNotice, TxSuccess, useTxErrorToast, useTxSuccessToast } from "@/components/tx/TxShell";
import { TxDetails } from "@/components/tx/TxDetails";
import { previewCall } from "@/components/tx/AfterStates";
import { formatToken } from "@/components/tx/format";

type Direction = "wrap" | "unwrap";

/** Wrapping with MAX keeps this much of the native token (0.0005) to pay for the next transactions. */
export const WRAP_GAS_RESERVE = 500_000_000_000_000n;

const CTX: Record<Direction, TxErrorContext> = {
  wrap: { venue: "core", action: "wrap" },
  unwrap: { venue: "core", action: "unwrap" },
};

/**
 * Native ETH ↔ WETH, one to one, through the WETH contract's own `deposit` and `withdraw`. The
 * markets only take WETH, and the devnet faucet pays ETH.
 */
export function WrapEthModal({ asset, symbol, decimals, onClose }: { asset: `0x${string}`; symbol: string; decimals: number; onClose: () => void }) {
  const native = LUMINA.nativeCurrency.symbol;
  const { address } = useAccount();
  const [direction, setDirection] = useState<Direction>("wrap");
  const [amount, setAmount] = useState("");
  /** What was sent, so the result never describes a later edit of the form. */
  const [sent, setSent] = useState<{ direction: Direction; amount: bigint } | null>(null);
  const tx = useLuminaWrite();
  const nativeBalance = useNativeBalance();
  const wrappedBalance = useWalletBalance(asset).value;

  const wrapping = direction === "wrap";
  const from = wrapping ? native : symbol;
  const to = wrapping ? symbol : native;
  const balance = wrapping ? nativeBalance : wrappedBalance;
  const max = balance === undefined ? undefined : !wrapping ? balance : balance > WRAP_GAS_RESERVE ? balance - WRAP_GAS_RESERVE : 0n;
  const parsedAmount = amount ? (safeParseUnits(amount, decimals) ?? 0n) : 0n;
  const overBalance = balance !== undefined && parsedAmount > balance;
  const lowGas = wrapping && max !== undefined && !overBalance && parsedAmount > max;
  const busy = tx.isSimulating || tx.isPending || tx.isConfirming;

  const sentDirection = sent?.direction ?? direction;
  useTxErrorToast(tx.error, sentDirection === "wrap" ? "Wrap failed" : "Unwrap failed", CTX[sentDirection]);
  useTxSuccessToast(tx.isSuccess, tx.hash, sentDirection === "wrap" ? "Wrap successful" : "Unwrap successful");

  const request = () =>
    wrapping
      ? { address: asset, abi: WETH9_ABI, functionName: "deposit", args: [], value: parsedAmount }
      : { address: asset, abi: WETH9_ABI, functionName: "withdraw", args: [parsedAmount] };

  const handleSend = () => {
    if (!address || parsedAmount === 0n || busy) return;
    setSent({ direction, amount: parsedAmount });
    void tx.send(request());
  };

  const choose = (next: Direction) => {
    if (next === direction) return;
    setDirection(next);
    setAmount("");
  };

  return (
    <TxDialog onClose={onClose}>
      {tx.isSuccess && sent ? (
        <TxSuccess
          title={sent.direction === "wrap" ? "Wrap Successful" : "Unwrap Successful"}
          message={`You turned ${formatExactTokenAmount(sent.amount, decimals)} ${sent.direction === "wrap" ? native : symbol} into ${sent.direction === "wrap" ? symbol : native}`}
          hash={tx.hash}
          onClose={onClose}
        />
      ) : (
        <TxForm title={`${wrapping ? "Wrap" : "Unwrap"} ${from}`}>
          <div className="grid grid-cols-2 gap-2" role="group" aria-label="Direction">
            {(["wrap", "unwrap"] as const).map((d) => (
              <button
                key={d}
                type="button"
                aria-pressed={direction === d}
                disabled={busy}
                onClick={() => choose(d)}
                className={`h-9 border text-[10px] font-mono uppercase tracking-wider transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                  direction === d ? "border-accent bg-accent/10 text-accent" : "border-border text-muted-foreground hover:text-foreground"
                }`}
              >
                {d === "wrap" ? `${native} to ${symbol}` : `${symbol} to ${native}`}
              </button>
            ))}
          </div>

          <p className="text-sm text-muted-foreground">
            {wrapping
              ? `The markets use ${symbol}. One ${native} becomes one ${symbol}, and you can turn it back at any time.`
              : `One ${symbol} becomes one ${native}.`}
          </p>

          <AmountField
            label="Amount"
            aside={<>Wallet: <span className="font-mono">{balance === undefined ? "—" : formatToken(balance, decimals, from)}</span></>}
            value={amount}
            decimals={decimals}
            onChange={setAmount}
            onMax={() => max !== undefined && setAmount(formatUnits(max, decimals))}
            maxDisabled={max === undefined || max === 0n}
          >
            {overBalance && <p className="text-xs text-destructive mt-1">Insufficient balance</p>}
            {lowGas && (
              <TxNotice testId="wrap-low-gas">
                This leaves less than {formatExactTokenAmount(WRAP_GAS_RESERVE, decimals)} {native} for network fees. You need some to send anything else.
              </TxNotice>
            )}
          </AmountField>

          <TxButton
            onClick={handleSend}
            isPending={tx.isPending}
            isSimulating={tx.isSimulating}
            isConfirming={tx.isConfirming}
            disabled={!address || parsedAmount === 0n || balance === undefined || overBalance}
          >
            {wrapping ? "Wrap" : "Unwrap"} to {to}
          </TxButton>

          <TxDetails calls={parsedAmount > 0n ? [previewCall(request())] : []} />
        </TxForm>
      )}
    </TxDialog>
  );
}
