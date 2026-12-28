import { describe, expect, it } from "vitest";
import { QUERY, defaultQueryClientOptions } from "./queryPolicy";
import { describeWrite } from "./txPreview";

describe("query policy", () => {
  it("polls positions, HF, allowances and prices every 15 s (FE-07)", () => {
    expect(QUERY.user.refetchInterval).toBe(15_000);
    expect(QUERY.prices.refetchInterval).toBe(15_000);
    expect(QUERY.user.refetchInterval).toBeGreaterThanOrEqual(15_000);
    expect(QUERY.user.refetchInterval).toBeLessThanOrEqual(30_000);
  });

  it("has no global interval: each read picks its policy", () => {
    expect(defaultQueryClientOptions().queries.refetchInterval).toBe(false);
    expect(QUERY.market.refetchInterval).toBeGreaterThan(QUERY.user.refetchInterval);
    expect(QUERY.config.refetchInterval).toBe(60_000);
  });

  it("tries a failed read once more, but not over the RPC's rate limit (FE-LIVE-4)", () => {
    const { retry } = defaultQueryClientOptions().queries;
    expect([retry(0, new Error("down")), retry(1, new Error("down"))]).toEqual([true, false]);
    expect(retry(0, Object.assign(new Error("HTTP request failed."), { status: 429 }))).toBe(false);
  });
});

describe("describeWrite", () => {
  it("pairs ABI input names with bigint args", () => {
    const preview = describeWrite({
      address: "0xCe390a9B81841c077bC4541f16D53d2a01bdEb39",
      functionName: "supply",
      args: ["0x57d6EB79ea08D10d7e03865cb1820f01F82255c4", 1_000_000n, "0xabc", 0],
      abi: [
        {
          type: "function",
          name: "supply",
          inputs: [
            { name: "asset" },
            { name: "amount" },
            { name: "onBehalfOf" },
            { name: "referralCode" },
          ],
        },
      ],
    });
    expect(preview.functionName).toBe("supply");
    expect(preview.args).toEqual([
      { name: "asset", value: "0x57d6EB79ea08D10d7e03865cb1820f01F82255c4" },
      { name: "amount", value: "1000000" },
      { name: "onBehalfOf", value: "0xabc" },
      { name: "referralCode", value: "0" },
    ]);
  });
});
