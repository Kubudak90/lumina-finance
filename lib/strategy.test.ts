import { describe, expect, it } from "vitest";
import { curveStrategy, rateCurve } from "./strategy";

const LISTED = "0x1111111111111111111111111111111111111111" as const;
const OTHER = "0x2222222222222222222222222222222222222222" as const;

describe("rate-curve strategy (Codex #2)", () => {
  it("reads only the manifest's strategy while the reserve reports the same one", () => {
    expect(curveStrategy(LISTED, LISTED)).toBe(LISTED);
    expect(curveStrategy(LISTED, LISTED.toUpperCase().replace("0X", "0x") as `0x${string}`)).toBe(LISTED);
  });

  it("never returns an unlisted address", () => {
    expect(curveStrategy(LISTED, OTHER)).toBeNull();
    expect(curveStrategy(null, OTHER)).toBeNull();
    expect(curveStrategy(LISTED, undefined)).toBeNull();
  });
});

describe("rateCurve", () => {
  const params = { baseRate: 0, slope1: 0.04, slope2: 0.6, optimalUtil: 0.8 };

  it("suppliers get what the reserve's own factor leaves: 85% for WETH (15%), 90% for USDC (10%)", () => {
    const at80 = (reserveFactorBps: number) => rateCurve({ ...params, reserveFactorBps })[80];
    // Borrow rate at the kink is slope1 = 4%; supply = 4% × 80% × (1 − factor).
    expect(at80(1_500).borrowRate).toBeCloseTo(4, 10);
    expect(at80(1_500).supplyRate).toBeCloseTo(2.72, 10);
    expect(at80(1_000).supplyRate).toBeCloseTo(2.88, 10);
  });

  it("covers 0 to 100% utilization, with the steep slope past the kink", () => {
    const curve = rateCurve({ ...params, reserveFactorBps: 0 });
    expect(curve.map((p) => p.utilization)).toEqual(Array.from({ length: 101 }, (_, i) => i));
    expect(curve[0]).toEqual({ utilization: 0, borrowRate: 0, supplyRate: 0 });
    expect(curve[90].borrowRate).toBeCloseTo(34, 10);
    expect(curve[100].borrowRate).toBeCloseTo(64, 10);
    expect(curve[100].supplyRate).toBeCloseTo(64, 10);
  });
});
