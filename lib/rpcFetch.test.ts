import { afterEach, describe, expect, it, vi } from "vitest";
import { createPublicClient, http, TimeoutError } from "viem";
import { fetchWithBody } from "./rpcFetch";

afterEach(() => vi.unstubAllGlobals());

/** A server that sends the headers and `sent`, then ends the body or leaves it open, as `ends` says. */
function serve(sent: string, { ends, ...init }: ResponseInit & { ends: boolean }) {
  const fetchSpy = vi.fn(async (_input: unknown, request?: RequestInit) => {
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(sent));
        if (ends) c.close();
        // As a browser does: aborting the request also ends its body.
        else request?.signal?.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
      },
    });
    return new Response(body, { headers: { "Content-Type": "application/json" }, ...init });
  });
  vi.stubGlobal("fetch", fetchSpy);
  return fetchSpy;
}
const client = (fetchFn?: typeof fetchWithBody) =>
  createPublicClient({ transport: http("https://rpc.test", { fetchFn, timeout: 40, retryCount: 0 }) });
const receipt = (c: ReturnType<typeof client>) => c.request({ method: "eth_getTransactionReceipt", params: [`0x${"ab".repeat(32)}`] });
const settled = (p: Promise<unknown>) =>
  Promise.race([p.then(() => "answered", (e: unknown) => e), new Promise((r) => setTimeout(() => r("still waiting"), 200))]);

describe("an RPC answer that stops half-way (TX-4)", () => {
  it("times out instead of hanging", async () => {
    serve('{"jsonrpc":"2.0","id":1,', { ends: false });
    expect(await settled(receipt(client(fetchWithBody)))).toBeInstanceOf(TimeoutError);
  });

  it("viem's own fetch would wait for it without a limit", async () => {
    serve('{"jsonrpc":"2.0","id":1,', { ends: false });
    expect(await settled(receipt(client()))).toBe("still waiting");
  });

  it("a whole answer, and an HTTP error with its status, arrive as before", async () => {
    serve('{"jsonrpc":"2.0","id":1,"result":"0x4c49"}', { ends: true });
    expect(await client(fetchWithBody).request({ method: "eth_chainId" })).toBe("0x4c49");
    serve('{"jsonrpc":"2.0","id":1,"error":{"code":-32016,"message":"over rate limit"}}', { ends: true, status: 429 });
    await expect(client(fetchWithBody).request({ method: "eth_chainId" })).rejects.toMatchObject({ name: "HttpRequestError", status: 429 });
  });

  it("a status that may not have a body gets none", async () => {
    vi.stubGlobal("fetch", async () => new Response(null, { status: 204 }));
    expect((await fetchWithBody("https://rpc.test")).status).toBe(204);
  });
});
