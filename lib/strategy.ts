export interface RateCurveParams {
  /** All as fractions (0.05 = 5%). */
  baseRate: number;
  slope1: number;
  slope2: number;
  optimalUtil: number;
  /** The reserve's own factor in basis points: the share of the interest suppliers do not get. */
  reserveFactorBps: number;
}

export interface RateCurvePoint {
  /** Percent, 0 to 100. */
  utilization: number;
  borrowRate: number;
  supplyRate: number;
}

/** Borrow and supply rate (percent) at every whole percent of utilization, as the strategy computes them. */
export function rateCurve({ baseRate, slope1, slope2, optimalUtil, reserveFactorBps }: RateCurveParams): RateCurvePoint[] {
  return Array.from({ length: 101 }, (_, i) => {
    const util = i / 100;
    let borrowRate: number;
    if (util <= optimalUtil) {
      borrowRate = baseRate + (util / optimalUtil) * slope1;
    } else {
      const excess = (util - optimalUtil) / (1 - optimalUtil);
      borrowRate = baseRate + slope1 + excess * slope2;
    }
    const supplyRate = borrowRate * util * (1 - reserveFactorBps / 10_000);
    return { utilization: i, borrowRate: borrowRate * 100, supplyRate: supplyRate * 100 };
  });
}

/**
 * Which interest-rate strategy the market page may read for its curve (Codex r1 #2): only the
 * manifest's `reserveInterestRateStrategy`, and only while the reserve reports that same address.
 * A different reported address (e.g. governance switched strategies before the manifest was
 * updated) makes the curve unavailable; the unlisted address is never called.
 */
export function curveStrategy(
  manifestStrategy: `0x${string}` | null,
  reportedStrategy: `0x${string}` | undefined,
): `0x${string}` | null {
  if (!manifestStrategy || !reportedStrategy) return null;
  return manifestStrategy.toLowerCase() === reportedStrategy.toLowerCase() ? manifestStrategy : null;
}
