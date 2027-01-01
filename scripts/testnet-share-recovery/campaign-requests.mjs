import { getAllJobPages } from './job-pages.mjs';
import { performance } from 'node:perf_hooks';

export function campaignRequests({ base, token, log, timeoutMs, fetchImpl = fetch, deadline = ms => AbortSignal.timeout(ms) }) {
  async function request(route, body, label, timeout = timeoutMs, signal) {
    const startedAt = new Date().toISOString(), start = performance.now();
    try {
      const r = await fetchImpl(base + route, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: signal ?? AbortSignal.timeout(timeout) });
      const text = await r.text(); let value; try { value = JSON.parse(text); } catch { value = { text }; }
      const result = { label, route, startedAt, durationMs: performance.now() - start, status: r.status, value };
      log(result); return result;
    } catch (e) { const result = { label, route, startedAt, durationMs: performance.now() - start, status: null, error: e.message }; log(result); return result; }
  }
  // The publisher job list, a page at a time. A walk that cannot be completed is reported the way a failed request is, so the
  // observation loop keeps polling; a job missing from a walk is never taken as lost (it may have been accepted behind the cursor).
  async function requestAllJobs(route, label) {
    try {
      // The observer's timeout covers the walk, including any in-flight page.
      const signal = deadline(timeoutMs);
      return await getAllJobPages(pageRoute => request(pageRoute, undefined, label, undefined, signal), route, undefined, signal);
    }
    catch (e) { return { label, route, status: null, error: e.message }; }
  }
  return { request, requestAllJobs };
}
