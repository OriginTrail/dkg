// SPDX-License-Identifier: Apache-2.0
// Keep each intermediate block readable for historical eth_getCode calls.
async function mine(count, port) {
  if (!Number.isInteger(count) || count < 1 || count > 5000) return 2;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return 1;

  const calls = Array.from({ length: count }, (_, i) => ({
    jsonrpc: '2.0', id: i + 1, method: 'evm_mine', params: [],
  }));
  const response = await fetch(`http://127.0.0.1:${port}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(calls),
    signal: AbortSignal.timeout(120_000),
    redirect: 'error',
  });
  if (!response.ok) {
    await response.body?.cancel();
    return 1;
  }
  const answers = await response.json();
  if (!Array.isArray(answers) || answers.length !== count) return 1;

  // Batch responses may arrive in any order. A duplicate ID masks a missing block.
  const pending = new Set(calls.map(call => call.id));
  for (const answer of answers) {
    if (answer?.jsonrpc !== '2.0'
        || Object.hasOwn(answer, 'error') || !Object.hasOwn(answer, 'result')) return 1;
    if (!pending.delete(answer.id)) return 1;
  }
  return 0;
}

process.exitCode = await mine(Number(process.argv[2]), Number(process.argv[3])).catch(() => 1);
