// Read browser diagnostics only; periodic signaling is the application's job.
// A stale snapshot is not a failed delivery until the bounded wait expires.
export async function observePeerStates(read, predicate, { timeoutMs = 20_000, intervalMs = 100 } = {}) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const states = await read();
    if (predicate(states) || states.some(x => x.state === "failed" || x.state === "closed") ||
        performance.now() >= deadline) return states;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
}
