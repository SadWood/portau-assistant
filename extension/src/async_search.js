import { searchReadingV2 } from "./search_engine.js";

const TIMEOUT_MS = 2000;
const COOLDOWN_MS = 5000;

export function createSearch() {
  let worker, active, pending, timer;
  let retryAt = 0, nextId = 0, cost = null;

  function finish(options) {
    clearTimeout(timer);
    if (active === pending) {
      if (options !== null) cost = performance.now() - active.start;
      pending.resolve(options);
      pending = null;
    }
    active = null;
    dispatch();
  }

  function searchLocally() {
    if (active !== pending) return finish(null);
    try {
      finish(searchReadingV2(...active.args));
    } catch (error) {
      console.error("[Portau] Local search failed", error);
      finish(null);
    }
  }

  function fallback(error) {
    worker?.terminate();
    worker = null;
    retryAt = performance.now() + COOLDOWN_MS;
    clearTimeout(timer);
    active = null;
    console.warn("[Portau] Falling back to local search", error);
    dispatch();
  }

  function startWorker() {
    const current = new Worker(new URL("./search-worker.js", import.meta.url), { type: "module" });
    current.onerror = current.onmessageerror = (event) => {
      if (worker === current) fallback(new Error(event?.message || "Search worker failed"));
    };
    current.onmessage = ({ data }) => {
      if (worker !== current || !active) return;
      if (data?.id == null) return fallback(new Error("Invalid search worker message"));
      if (data.id !== active.id) return;
      if (!Array.isArray(data.options)) return fallback(new Error(data.error || "Invalid search result"));
      finish(data.options);
    };
    return current;
  }

  function timeout(id) {
    if (worker && active?.id === id) fallback(new Error("Search timed out"));
  }

  // PiP can check the deadline when the opener's timers are throttled.
  function checkTimeout() {
    if (active && performance.now() - active.start >= TIMEOUT_MS) timeout(active.id);
  }

  // A synchronous search cannot read cancellation messages. Send one job at
  // a time and keep only the newest request here until the worker is free.
  function dispatch() {
    if (active || !pending) return;
    active = pending;
    active.start = performance.now();
    if (active.start < retryAt) return queueMicrotask(searchLocally);
    try {
      worker ??= startWorker();
      // Manual edits can run without a capture loop.
      timer = setTimeout(timeout, TIMEOUT_MS, active.id);
      worker.postMessage({ id: active.id, args: active.args });
    } catch (error) {
      fallback(error);
    }
  }

  function cancel() {
    pending?.resolve(null);
    pending = null;
  }

  function run(reading, ours, theirs, lockedArr, yielding = false) {
    cancel();
    return new Promise((resolve) => {
      const args = structuredClone(yielding === true ? [reading, ours, theirs, lockedArr, null, 4, 256, { yielding: true }] : [reading, ours, theirs, lockedArr]);
      pending = { id: ++nextId, args, resolve };
      dispatch();
    });
  }

  return { run, cancel, checkTimeout, get cost() { return cost; } };
}
