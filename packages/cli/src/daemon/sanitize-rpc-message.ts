// SPDX-License-Identifier: Apache-2.0

/**
 * Strip http(s) URLs from a chain error message before it is returned in an
 * HTTP response body. The adapter's multi-provider `RPC_ENDPOINTS_EXHAUSTED`
 * message embeds `this.rpcUrls.join(', ')`, and with default-backup inheritance
 * an operator-set private `chain.rpcUrl` may carry an API key — so a response
 * body must never echo raw RPC URLs (the failover logger is already host-only).
 *
 * A login, path or query string may hold commas, closing brackets and quotes, so
 * an address runs to the next space, the next listed address or a closing quote.
 * Where we cannot tell, we hide more: `url=https://host/k,code=429` gives `url=[rpc]`.
 */
export function sanitizeRpcMessage(msg: string): string {
  return msg.replace(/https?:\/\/(?:(?![,)'"]https?:\/\/)\S)+/gi, (found: string, at: number) => {
    // Marks at the very end may belong to the sentence around the address.
    let end = found.length;
    while (/[,:;.!?)\]}>'"]/.test(found[end - 1])) end--;
    // A scheme named on its own, as in `"https://"`, is not an address.
    const host = found.indexOf("//") + 2;
    if (end === host && /[,)'"]/.test(found[host])) return found;
    // Whatever a login holds is part of the address, so we step over it first.
    const login = /^https?:\/\/(?:[^/?#]*@)?/i.exec(found)![0].length;
    const quote = msg[at - 1];
    if (quote === '"' || quote === "'") {
      const close = found.slice(login).search(quote === '"' ? /"(?=[,:;)\]}]|$)/ : /'(?=[,:;)\]}]|$)/);
      // The rest of the run may hold another address, so we read it too.
      if (close >= 0) return `[rpc]${sanitizeRpcMessage(found.slice(login + close))}`;
    }
    const mark = found.slice(end).search(/[,)'"]/);
    return mark < 0 ? "[rpc]" : `[rpc]${found.slice(end + mark)}`;
  });
}
