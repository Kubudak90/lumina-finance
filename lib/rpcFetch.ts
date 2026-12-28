/**
 * `fetch` that resolves once the whole body is in. viem's request timeout ends when `fetch` returns,
 * which is when the headers arrive; it then waits for the body without a limit. A body that stops
 * half-way would hang that request for ever and, as viem shares identical requests in flight, every
 * later receipt read of the same transaction too. Reading the body here keeps it under the timeout,
 * whose abort signal also ends the body.
 */
export async function fetchWithBody(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const response = await fetch(input, init);
  const body = await response.arrayBuffer();
  const { status, statusText, headers } = response;
  // A 204 or 304 may not be given a body, not even an empty one.
  return new Response(body.byteLength > 0 ? body : null, { status, statusText, headers });
}
