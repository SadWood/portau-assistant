// Run offline with node tests/async_search.mjs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Worker as Thread } from "node:worker_threads";
import { createSearch } from "../extension/src/async_search.js";
import { PortauPosition, searchPortauV2 } from "../extension/src/search_engine.js";

const { strategyCases } = JSON.parse(readFileSync(new URL("./golden-vectors.json", import.meta.url)));

// Adapt just the browser messaging API. The actual module runs on a separate thread.
let thread, replies = 0;
globalThis.Worker = class {
  constructor(url, { type }) {
    assert.equal(type, "module");
    thread = new Thread(`
      const { parentPort, workerData } = require("node:worker_threads");
      globalThis.self = { postMessage: data => parentPort.postMessage(data) };
      import(workerData).then(() => parentPort.on("message", data => self.onmessage({ data })));
    `, { eval: true, workerData: url.href });
    thread.on("message", (data) => {
      replies++;
      this.onmessage({ data });
    });
  }
  postMessage(data) { thread.postMessage(data); }
  terminate() { thread.terminate(); }
};

try {
  const search = createSearch();
  assert.equal(search.cost, null);
  for (const tc of strategyCases) {
    const { reading, oursScore, theirsScore, lockedIndices } = tc;
    const left = Math.max(0, 4 - lockedIndices.length);
    const pos = PortauPosition.read(reading, oursScore, theirsScore, lockedIndices, left, 4);
    const options = await search.run(reading, oursScore, theirsScore, lockedIndices);
    assert.deepEqual(options, searchPortauV2(pos, 256), tc.name);
    // Some engine vectors specify a trade budget independent of the locked slots.
    if (tc.oursTradesLeft === left) {
      assert.deepEqual(options.map(o => o.label), tc.expectedOrderLabels, tc.name);
    }
    assert.ok(Number.isFinite(search.cost) && search.cost >= 0);
  }
  const { reading } = strategyCases[0];
  const finished = { ...reading, board: reading.board.map(card => card === "." ? "Q" : card) };
  assert.deepEqual(await search.run(finished, 18, 26, []), []);
  assert.deepEqual(await search.run(reading, 99, 26, []), []);
  const tc = strategyCases.find(c => c.name === "reg_02b_one_blank_exact_tie");
  const pos = PortauPosition.read(tc.reading, tc.oursScore, tc.theirsScore, [], 4, 4);
  const yielding = await search.run(tc.reading, tc.oursScore, tc.theirsScore, [], true);
  assert.deepEqual(yielding, searchPortauV2(pos, 256, undefined, { yielding: true }));
  assert.notDeepEqual(yielding[0].action, searchPortauV2(pos)[0].action);
  assert.equal(yielding[0].scenarios[0].losses, yielding[0].scenarios[0].resolved);
  assert.ok(yielding[0].scenarios[0].losses > 0);
  const safeLossReading = {
    board: ["A", "2", "3", "4", ".", "6", ".", "8", "9", "10", "J", "Q", "K"],
    ours: ["5", "7", "A", "2"],
    theirs: ["9", "10", "J", "Q"],
  };
  const fastYield = await search.run(safeLossReading, 2, 20, [], true);
  assert.equal(fastYield[0].action.kind, "play", "safely losing yield mode prefers quick play over stalling swaps");
  assert.equal(replies, strategyCases.length + 4, "local fallback must not mask a broken worker");
  console.log("[PASS] module worker matches the original 256-trial search, finished and invalid positions");
} finally {
  await thread?.terminate();
  delete globalThis.Worker;
}

// Hold the worker's replies so cancellation and delivery order are deterministic.
let worker;
class ManualWorker {
  messages = [];
  constructor() { worker = this; }
  postMessage(data) { this.messages.push(structuredClone(data)); }
  reply(index, options) { this.onmessage({ data: { id: this.messages[index].id, options } }); }
  terminate() { this.stopped = true; }
}

const { reading, oursScore, theirsScore, lockedIndices } = strategyCases.find(tc => tc.lockedIndices.length === 3);
const args = [reading, oursScore, theirsScore, lockedIndices];
const expected = searchPortauV2(PortauPosition.read(...args, 1, 4), 256);
globalThis.Worker = ManualWorker;
try {
  const search = createSearch();
  const old = [search.run(...args)];
  for (let i = 0; i < 20; i++) old.push(search.run(reading, i, theirsScore, []));
  const next = structuredClone(args);
  const latest = search.run(...next);
  next[0].board[0] = "?";
  next[3].pop();
  assert.equal(worker.messages.length, 1, "do not queue the burst on the worker");
  assert.deepEqual(await Promise.all(old), old.map(() => null));
  worker.reply(0, []);
  assert.equal(worker.messages.length, 2);
  assert.deepEqual(worker.messages[1].args, args, "only send the latest snapshot");
  assert.equal(search.cost, null);
  worker.reply(0, []);
  worker.reply(1, expected);
  assert.deepEqual(await latest, expected);

  const cost = search.cost;
  const running = search.run(...args);
  const waiting = search.run(...args);
  search.cancel();
  search.cancel();
  assert.deepEqual(await Promise.all([running, waiting]), [null, null]);
  worker.reply(2, []);
  assert.equal(worker.messages.length, 3, "cancel must also drop the waiting search");
  assert.equal(search.cost, cost);
  const fresh = search.run(...args);
  worker.reply(2, []);
  worker.reply(3, expected);
  assert.deepEqual(await fresh, expected);
  console.log("[PASS] supersession, bounded dispatch, cancellation and late replies");
} finally {
  delete globalThis.Worker;
}

const clock = globalThis.performance;
const setTimer = globalThis.setTimeout;
const warn = console.warn;
try {
  let now = 0, expire;
  globalThis.performance = { now: () => now };
  globalThis.setTimeout = (fn, ms, ...args) => {
    expire = () => { now += ms; fn(...args); };
  };
  for (const fault of ["startup", "post", "error", "messageerror", "response", "malformed", "timeout", "manual"]) {
    let attempts = 0, warnings = 0;
    console.warn = () => warnings++;
    globalThis.Worker = class extends ManualWorker {
      constructor() {
        super();
        attempts++;
        if (attempts === 1 && fault === "startup") throw new Error(fault);
      }
      postMessage(data) {
        if (attempts === 1 && fault === "post") throw new Error(fault);
        super.postMessage(data);
      }
    };
    const search = createSearch();
    const obsolete = fault === "manual" ? search.run(reading, 99, theirsScore, []) : null;
    const input = structuredClone(args);
    const result = search.run(...input);
    input[0].ours[0] = "?";
    if (fault === "error") worker.onerror({ message: fault });
    if (fault === "messageerror") worker.onmessageerror();
    if (fault === "response") worker.onmessage({ data: { id: worker.messages[0].id, error: fault } });
    if (fault === "malformed") worker.reply(0, "bad reply");
    if (fault === "manual") {
      assert.equal(await obsolete, null);
      expire(); // No capture loop to call checkTimeout.
    }
    if (fault === "timeout") {
      now += 100;
      search.checkTimeout();
      assert.ok(!worker.stopped);
      now += 2000;
      search.checkTimeout();
      assert.ok(worker.stopped);
      worker.reply(0, []);
    }
    assert.deepEqual(await result, expected, fault);
    assert.ok(Number.isFinite(search.cost));
    const failed = worker;
    now += 4999;
    const replaced = search.run(...args);
    const latest = search.run(...args);
    assert.equal(await replaced, null);
    assert.deepEqual(await latest, expected);
    const cancelled = search.run(...args);
    search.cancel();
    assert.equal(await cancelled, null);
    assert.equal(attempts, 1, fault);
    now++;
    search.checkTimeout();
    assert.equal(attempts, 1, "recovery must wait for a new request");
    const recovered = search.run(...args);
    assert.equal(attempts, 2, fault);
    if (failed.messages.length) failed.reply(0, []);
    failed.onerror?.({ message: "late failure" });
    failed.onmessageerror?.();
    now += 15;
    worker.reply(0, expected);
    assert.deepEqual(await recovered, expected, fault);
    assert.equal(search.cost, 15);
    assert.equal(warnings, 1, fault);
  }

  // A second failed attempt starts another cooldown, never a retry loop.
  let starts = 0;
  globalThis.Worker = class {
    constructor() { starts++; throw new Error("Worker unavailable"); }
  };
  const search = createSearch();
  for (const attempts of [1, 2]) {
    assert.deepEqual(await search.run(...args), expected);
    now += 4999;
    assert.deepEqual(await search.run(...args), expected);
    assert.equal(starts, attempts);
    now++;
  }
  console.log("[PASS] worker errors and both watchdogs, local fallback and recovery after 5 seconds");
} finally {
  delete globalThis.Worker;
  globalThis.performance = clock;
  globalThis.setTimeout = setTimer;
  console.warn = warn;
}
