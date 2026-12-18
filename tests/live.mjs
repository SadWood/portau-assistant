import assert from "node:assert/strict";
import { captureLatest } from "../extension/src/capture-worker.js";
import { FrameSource } from "../extension/src/frame_source.js";
import { detectViewport } from "../extension/src/geometry.js";
import { MatchRecorder } from "../extension/src/recorder.js";
import * as state from "../extension/src/state_machine.js";
import { constrainedDecode21, decodeBoardSlot } from "../extension/src/recognizer.js";
import { PATCH_FLOATS } from "../extension/src/geometry.js";

// Without evidence of a cropped card row, preserve the centered 16:9 fit.
for (const [w, h, x, y] of [[1600, 900, 0, 0], [1640, 900, 20, 0], [1600, 1000, 0, 50]]) {
  const vp = detectViewport(new Uint8Array(w * h * 4).fill(95), w, h);
  assert.deepEqual(vp, { x, y, w: 1600, h: 900, ...(x ? { hudOffsetX: x } : {}) });
}
// At half resolution the window title may be less than 12 pixels high.
{
  const w = 1280, h = 720;
  const pixels = new Uint8Array(w * h * 4).fill(230);
  pixels.fill(40, 11 * w * 4, (h - 25) * w * 4);
  assert.deepEqual(detectViewport(pixels, w, h), { x: 32, y: 11, w: 1216, h: 684, hudOffsetX: 32 });
}

const reading = { board: [..."..3.....9...."], ours: ["A", "2", "Q", "K"], theirs: ["4", "5", "6", "7"] };
const fixed = { ...reading, board: [..."..3.....*...."] };
const meta = { inGame: true, ourScore: 2, theirScore: 4, turn: "ours" };
const sm = new state.MatchStateMachine();
sm.step(reading, meta);
assert.deepEqual([...sm.step(reading, meta, [], new Set([3])).lockedSlots], [3]);
assert.equal(sm.step(fixed, meta).kind, "ignored");
sm.correct(fixed, meta, new Set([3]));
assert.equal(sm.lastCommitted.reading.board[8], "*");
assert.deepEqual([...sm.lockedSlots], [3]);
assert.equal(sm.step({ ...fixed, board: [...".23.....*...."] }, { ...meta, ourScore: 4 }).kind, "committed");
const advice = { ...reading, ...meta };
assert.ok(state.matchesAdvice(advice, { ...reading, ours: ["?", "2", "Q", "K"] }, meta));
assert.ok(!state.matchesAdvice(advice, { ...reading, ours: ["K", "?", "Q", "K"] }, meta));
assert.ok(!state.matchesAdvice(advice, { ...reading, theirs: ["?", "2", "6", "7"] }, meta));
assert.ok(!state.matchesAdvice(advice, fixed, meta));
assert.ok(!state.matchesAdvice(advice, reading, { ...meta, turn: "theirs" }));

const stream = { getVideoTracks: () => [{ readyState: "live", muted: false }] };
const video = {
  readyState: 4,
  getVideoPlaybackQuality() { return { totalVideoFrames: this.frames, droppedVideoFrames: 0 }; },
  async play() {},
};
for (const mode of ["timeout", "error", "done"]) {
  video.frames = 0;
  let count = 0, stalls = 0, closed = 0;
  const frame = { close() { closed++; } };
  let finish;
  const reader = {
    read() {
      if (!count) return Promise.resolve({ value: frame, done: false });
      return new Promise((resolve, reject) => {
        finish = () => mode === "error" ? reject(new Error("test reader failure")) : resolve({ done: true });
      });
    },
    async cancel() { finish(); },
  };
  globalThis.MediaStreamTrackProcessor = class {
    readable = { getReader: () => reader };
  };
  const source = new FrameSource(stream, video, () => count++, () => stalls++);
  const warn = console.warn;
  let logged;
  if (mode === "error") console.warn = (_, error) => { logged = error; };
  const pump = source.start();
  await Promise.resolve();
  assert.equal(source.take(), frame);
  assert.equal(source.take(), null, "same frame must not vote twice");
  if (mode === "timeout") {
    source.arrival -= 4100;
    source.check();
  } else finish();
  try {
    await pump;
  } finally {
    console.warn = warn;
  }
  if (mode === "error") assert.equal(logged.message, "test reader failure");
  assert.equal(video.srcObject, stream);
  assert.equal(stalls, 1);
  assert.equal(closed, 1);
  assert.equal(source.take(), null);
  video.frames = 1;
  source.check();
  assert.equal(source.take(), video);
  source.bindVideo();
  source.check();
  assert.equal(source.take(), null, "moving into PiP must not duplicate the last frame");
  video.frames++;
  source.check();
  assert.equal(source.take(), video, "reparented video should keep updating");
  source.close();
  assert.equal(source.take(), null);
  assert.equal(video.srcObject, null);
}
delete globalThis.MediaStreamTrackProcessor;
console.log("[PASS] manual correction, hover, distinct frames, reader timeout/error/end and recovery");

const prev = { reading, ...meta };
const moved = { ...reading, board: [...".23.....9...."], ours: ["A", "8", "Q", "K"] };
const sample = (r = moved, m = {}, extra = {}) => ({
  det: { reading: r, visualLockedSlots: new Set(), minAcceptedConfidence: 0.96,
    inferred: Array(21).fill(true), ...extra },
  meta: { ...meta, ourScore: 4, minDigitConfidence: 0.99, ...m },
});
const pair = (a, b, baseline = prev) => state.canConfirmPair([a, b], baseline, new Set());
assert.ok(pair(sample(), sample()));
assert.ok(pair(sample(reading, { ourScore: 2, turn: "theirs" }), sample(reading, { ourScore: 2, turn: "theirs" })));
assert.ok(!pair(sample(), sample(moved, { ourScore: 5 })));
assert.ok(!pair(sample(), sample(moved, { inGame: false })));
assert.ok(!pair(sample(reading, { ourScore: 4 }), sample(reading, { ourScore: 4 })));
assert.ok(!pair(sample(), sample(), null));
assert.ok(!pair(sample(), sample(reading)));
assert.ok(!pair(sample(), sample(moved, { turn: "theirs" })));
assert.ok(!pair(sample(), sample(moved, {}, { minAcceptedConfidence: 0.8 })));
assert.ok(!pair(sample(), sample(moved, {}, { inferred: Array(21).fill(false) })));
for (const make of [
  () => sample(moved, { ourScore: 2 }),
  () => sample(moved, { minDigitConfidence: 0.6 }),
  () => sample(fixed), () => sample(moved, { ourScore: null }),
  () => sample(moved, { turn: "unknown" }), () => sample(moved, { ourScore: 1 }),
  () => sample(moved, {}, { visualLockedSlots: new Set([3]) }),
  () => sample({ ...moved, theirs: ["?", "5", "6", "7"] }),
  () => sample({ ...moved, ours: ["A", "Joker", "Q", "K"] }),
]) assert.ok(!pair(make(), make()));
assert.deepEqual(state.slotsToRecheck([moved], reading), [5, 9]);
assert.deepEqual(state.slotsToRecheck([reading, { ...reading, theirs: ["?", "5", "6", "7"] }], reading), [0]);
assert.ok(state.needsMoreMeta([meta, meta, { ...meta, ourScore: 3 }]));
assert.ok(state.needsMoreMeta([meta, meta, { ...meta, turn: "theirs" }]));
assert.ok(!state.needsMoreMeta([meta, meta, { ...meta, turn: "unknown" }]));
console.log("[PASS] two-frame confirmation, strict transitions, selective rechecks and score/turn conflicts");

{
  let plays = 0, stalls = 0;
  const frozen = { ...video, frames: 0, paused: false, async play() { plays++; } };
  const source = new FrameSource(stream, frozen, () => {}, () => stalls++);
  await source.start();
  frozen.frames = 9;
  source.check();
  assert.equal(source.take(), frozen);
  source.arrival -= 4100;
  source.check();
  assert.equal(plays, 2, "frozen but unpaused video must be reattached");
  source.check();
  assert.equal(plays, 2, "do not restart on every tick");
  assert.equal(stalls, 1);
  assert.equal(source.take(), null);
  frozen.frames = 1;
  source.check();
  assert.equal(source.take(), frozen);
  source.close();
}

{
  const source = new FrameSource(stream, video, () => {}, () => {});
  for (let i = 0; i < 4; i++) source.recordCost(performance.now() - 60);
  source.arrived();
  assert.ok(source.slow);
  assert.equal(source.take(), null, "throttling should defer readback");
  source.arrived();
  source.nextRead = 0;
  assert.equal(source.take(), video);
  assert.equal(source.take(), null, "throttling must not queue old frames");
  for (let i = 0; i < 12; i++) source.recordCost(performance.now());
  assert.ok(!source.slow);
  source.close();
}
console.log("[PASS] frozen video recovery and adaptive readback rate");

// A play followed by a single trade. Either one must retire the tip on
// the first contradictory observation, even when confirmation needs three.
{
  const before = { board: [..."...4...8....K"], ours: ["7", "9", "Q", "Joker"], theirs: ["2", "A", "10", "A"] };
  const played = { board: [".", ".", ".", "4", ".", "*", ".", "8", ".", "10", ".", ".", "K"],
    ours: ["7", "9", "Q", "7"], theirs: ["2", "A", "A", "K"] };
  const traded = { ...played, ours: ["9", "Q", "7", "5"] };
  const next = { ...meta, ourScore: 9, theirScore: 8 };
  const playTip = { ...before, ...meta, lockedSlots: new Set(), topOption: { action: {kind: "play", slot: 5, card: 13} } };
  const tradeTip = { ...played, ...next, lockedSlots: new Set(), topOption: { action: {kind: "tradeOne", index: 0} } };
  const occupied = { ...before, board: [..."...4.*.8....K"] };
  const hidden = { ...before, ours: ["7", "9", "Q", "?"] };
  const pending = { ...before, ...meta, lockedSlots: new Set() };
  assert.ok(!state.shouldRetireAdvice(pending, before, meta, new Set()));
  assert.ok(state.shouldRetireAdvice(pending, played, next, new Set()));
  assert.ok(state.shouldRetireAdvice(pending, before, meta, new Set([1])));
  assert.ok(state.shouldRetireAdvice(playTip, played, next, new Set()));
  assert.ok(state.shouldRetireAdvice(playTip, occupied, meta, new Set()));
  assert.ok(!state.shouldRetireAdvice(playTip, hidden, meta, new Set()));
  assert.ok(state.shouldRetireAdvice(tradeTip, traded, { ...next, ourScore: 8 }, new Set([3])));
  assert.ok(state.shouldRetireAdvice(tradeTip, played, next, new Set([3])));
  assert.ok(state.shouldRetireAdvice(tradeTip, played, { ...next, ourScore: 8 }, new Set()));
  assert.ok(!state.shouldRetireAdvice(tradeTip, played, next, new Set()));
}

// A grab wakes the live track. Only the reader can supply a vote, including
// when a real frame arrives before the pending grab resolves.
{
  const source = new FrameSource(stream, video, () => {}, () => {});
  let requests = 0, closed = 0, finish;
  const original = globalThis.ImageCapture;
  globalThis.ImageCapture = class {
    grabFrame() {
      requests++;
      return new Promise((resolve) => { finish = () => resolve({ close() { closed++; } }); });
    }
  };
  try {
    source.arrival -= 200;
    source.check();
    assert.equal(requests, 0);
    source.check(true);
    assert.equal(requests, 1);
    source.refreshAfter = 0;
    source.check(true);
    assert.equal(requests, 1, "only one refresh may run at once");
    source.arrived();
    assert.equal(source.take(), video);
    finish();
    await Promise.resolve();
    assert.equal(source.take(), null, "the grab must not duplicate a reader vote");
    assert.equal(closed, 1);
    source.arrival -= 200;
    source.check(true);
    source.close();
    finish();
    await Promise.resolve();
    assert.equal(closed, 2);
    assert.equal(source.take(), null);
  } finally {
    if (original) globalThis.ImageCapture = original;
    else delete globalThis.ImageCapture;
  }
}
console.log("[PASS] obsolete play and trade tips, pending refresh, no duplicate or late votes");

// If grabbing from the shared track succeeds while the reader is stuck,
// do not wait for the full signal-loss timeout or count the grab as a vote.
{
  const original = globalThis.ImageCapture;
  const backup = { ...video, frames: 0 };
  const source = new FrameSource(stream, backup, () => {}, () => {});
  globalThis.ImageCapture = class {
    async grabFrame() { return { close() {} }; }
  };
  try {
    source.arrival -= 650;
    source.check();
    await Promise.resolve();
    source.check();
    assert.ok(!source.usingVideo, "let a racing reader deliver the refresh");
    await new Promise(resolve => setTimeout(resolve, 210));
    source.check(true);
    assert.ok(!source.usingVideo, "one refresh must tolerate 210 ms of delayed delivery");
    await Promise.resolve();
    source.arrived();
    assert.equal(source.take(), backup);
    assert.equal(source.take(), null);
    // Two successful probes and a sustained silent reader still warrant recovery.
    source.arrival -= 650;
    source.refreshAfter = 0;
    source.check();
    await Promise.resolve();
    source.refreshAfter = 0;
    source.check();
    await Promise.resolve();
    source.arrival -= 300;
    source.check();
    assert.equal(backup.srcObject, stream, "live track with silent reader should switch early");
    assert.equal(source.take(), null);
    backup.frames++;
    source.check();
    assert.equal(source.take(), backup);
    assert.equal(source.take(), null);
  } finally {
    source.close();
    if (original) globalThis.ImageCapture = original;
    else delete globalThis.ImageCapture;
  }
}
console.log("[PASS] early recovery from a silent reader on a live track");

// Once the backup video also freezes, the next attempt needs a new reader.
// Completing an abandoned read must not knock its replacement back to video.
{
  let delayed, deliver, readers = 0, closed = 0;
  globalThis.MediaStreamTrackProcessor = class {
    readable = { getReader() {
      const first = ++readers === 1;
      return {
        read: () => new Promise(resolve => { if (first) delayed = resolve; else deliver = resolve; }),
        async cancel() {},
      };
    }};
  };
  const backup = { ...video, frames: 0 };
  const source = new FrameSource(stream, backup, () => {}, () => {});
  try {
    const initial = source.start();
    source.arrival -= 1300;
    source.check();
    assert.equal(backup.srcObject, stream);
    source.arrival -= 1300;
    source.check();
    assert.equal(readers, 2);
    assert.equal(backup.srcObject, null);
    delayed({value: {close() { closed++; }}});
    await initial;
    assert.equal(closed, 1);
    assert.equal(source.take(), null);
    const fresh = {close() { closed++; }};
    deliver({value: fresh});
    await Promise.resolve();
    assert.equal(source.take(), fresh);
    assert.equal(source.take(), null);
    assert.equal(backup.srcObject, null);
  } finally {
    source.close();
    delete globalThis.MediaStreamTrackProcessor;
  }
  assert.equal(closed, 2);
}
console.log("[PASS] repeated stalls recover automatically, late reader cannot replace the new one");

// UI backpressure: a burst only signals readiness once. The last static
// frame must remain available, and each frame has exactly one owner.
{
  let feed;
  const stream = new ReadableStream({ start(controller) { feed = controller; } });
  const events = [], closed = [];
  const take = captureLatest(stream, message => events.push(message));
  for (let i = 1; i <= 4; i++) feed.enqueue({ i, close: () => closed.push(i) });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events.map(e => e.ready), [1]);
  assert.deepEqual(closed, [1, 2, 3]);
  const { frame, count } = take();
  assert.equal(count, 4);
  assert.equal(frame.i, 4);
  frame.close();
  assert.equal(take().frame, null);
  feed.enqueue({ close: () => closed.push(5) });
  feed.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(closed, [1, 2, 3, 4, 5]);
  assert.ok(events.at(-1).ended);
}
console.log("[PASS] bounded capture notifications, latest frame ownership and shutdown");

// The capture timer can run first after a busy UI thread. A fresh worker
// frame may already be waiting in the next task on that same thread.
{
  const readable = {};
  const workers = [];
  globalThis.MediaStreamTrackProcessor = class { readable = readable; };
  globalThis.Worker = class {
    constructor() { workers.push(this); }
    postMessage(data, transfers) {
      if (data.readable) assert.deepEqual(transfers, [readable]);
      else this.ack = data;
    }
    terminate() { this.stopped = true; }
  };
  const track = { readyState: "live", muted: false, stats: { deliveredFrames: 1 } };
  const source = new FrameSource({getVideoTracks: () => [track]}, {...video}, () => {}, () => {});
  try {
    await source.start();
    const worker = workers[0];
    assert.ok(worker, "transfer the stream to a worker");
    const send = (count, age = 0) => worker.onmessage({ data: {
      ready: count, time: performance.timeOrigin + performance.now() - age,
    }});
    source.lastCheck -= 2250;
    source.arrival -= 2250;
    track.stats.deliveredFrames += 40;
    source.check();
    assert.equal(source.reconnects, 0, "let queued frames run before changing channel");
    send(1, 2100);
    assert.equal(source.take(), null);
    send(2, 520);
    const input = source.take();
    assert.equal(input, worker, "keep the latest frame in the worker across short UI stalls");
    const task = source.recognize(input, { reset: true, recheck: [13] });
    assert.deepEqual(worker.ack, { reset: true, recheck: [13] });
    worker.onmessage({ data: { sample: { ok: true }, time: performance.timeOrigin + performance.now() - 540 } });
    assert.ok((await task).ok);
    assert.equal(source.take(), null);
    send(3);
    const expired = source.recognize(source.take(), { reset: false, recheck: [] });
    worker.onmessage({ data: { sample: { ok: false }, time: performance.timeOrigin + performance.now() - 2100 } });
    assert.equal(await expired, null, "never vote on stale results");
    track.muted = true;
    source.arrival -= 1400;
    let probes = 0;
    track.requestFrame = () => probes++;
    source.check();
    assert.equal(probes, 1);
    assert.equal(source.reconnects, 0);
    track.muted = false;
    source.check();
    assert.ok(worker.stopped);
    send(4);
    assert.equal(source.take(), null);
  } finally {
    source.close();
    delete globalThis.Worker;
    delete globalThis.MediaStreamTrackProcessor;
  }
}
console.log("[PASS] delayed PiP checks, muted track probes and late worker frames");

// A timeout must release the caller, rebuild the worker and ignore its late reply.
{
  const track = { readyState: "live", muted: false };
  globalThis.MediaStreamTrackProcessor = class { readable = {}; };
  globalThis.Worker = class {
    postMessage() {}
    terminate() { this.stopped = true; }
  };
  const source = new FrameSource({ getVideoTracks: () => [track] }, {...video}, () => {}, () => {});
  try {
    await source.start();
    const old = source.worker;
    const notify = (w) => w.onmessage({data: {ready: 1, time: performance.timeOrigin + performance.now()}});
    notify(old);
    const task = source.recognize(source.take(), {reset: true, recheck: []});
    source.pending.start -= 2100;
    source.lastCheck -= 2100;
    source.check();
    assert.ok(!old.stopped, "let a queued result run before hitting the watchdog on UI resume");
    source.pending.graceUntil = performance.now() - 1;
    const warn = console.warn;
    const failures = [];
    try {
      console.warn = (_, error) => failures.push(error);
      source.check();
    } finally {
      console.warn = warn;
    }
    assert.deepEqual(failures, ["Recognition timed out"]);
    assert.equal(await task, null);
    assert.ok(old.stopped && source.worker && source.worker !== old);
    notify(source.worker);
    const next = source.recognize(source.take(), {reset: true, recheck: []});
    old.onmessage({data: {sample: {stale: true}}});
    source.worker.onmessage({data: {sample: {fresh: true}, time: performance.timeOrigin + performance.now()}});
    assert.deepEqual(await next, {fresh: true});
  } finally {
    source.close();
    delete globalThis.Worker;
    delete globalThis.MediaStreamTrackProcessor;
  }
}
console.log("[PASS] vision timeout recovery and isolation from stale replies");

// Video fallback can transfer a snapshot without a UI canvas readback.
{
  const backup = { ...video, frames: 0 };
  const original = globalThis.VideoFrame;
  globalThis.VideoFrame = class {
    constructor(element) { assert.equal(element, backup); }
  };
  globalThis.Worker = class {
    postMessage(data, transfer) {
      if (data.frame) {
        assert.deepEqual(transfer, [data.frame]);
        assert.equal(data.rgba, undefined);
        this.onmessage({ data: { time: data.time, sample: { ok: true } } });
      }
    }
    terminate() {}
  };
  const source = new FrameSource(stream, backup, () => {}, () => {});
  try {
    await source.start();
    backup.frames++;
    source.check();
    const input = source.take();
    assert.equal(input, backup);
    assert.ok((await source.recognize(input, { reset: true, recheck: [] })).ok);
    assert.equal(source.take(), null);
  } finally {
    source.close();
    delete globalThis.Worker;
    if (original) globalThis.VideoFrame = original;
    else delete globalThis.VideoFrame;
  }
}
console.log("[PASS] backup video snapshot avoids UI readback");

// A browser may have both APIs but reject transfer of a processor stream.
{
  let stopped = false;
  let cancelled = false;
  let resolveRead;
  const reader = {
    read: () => new Promise(resolve => { resolveRead = resolve; }),
    async cancel() { cancelled = true; resolveRead({ done: true }); },
  };
  globalThis.MediaStreamTrackProcessor = class { readable = { getReader: () => reader }; };
  globalThis.Worker = class {
    postMessage() { throw new DOMException("Unsupported transfer", "DataCloneError"); }
    terminate() { stopped = true; }
  };
  const warn = console.warn;
  const source = new FrameSource(stream, video, () => {}, () => {});
  try {
    let failure;
    console.warn = (_, err) => { failure = err; };
    const pump = source.start();
    assert.equal(failure.name, "DataCloneError");
    assert.ok(stopped && !source.worker);
    const fresh = {close() {}};
    resolveRead({ value: fresh });
    await Promise.resolve();
    assert.equal(source.take(), fresh);
    source.close();
    await pump;
    assert.ok(cancelled);
  } finally {
    console.warn = warn;
    source.close();
    delete globalThis.Worker;
    delete globalThis.MediaStreamTrackProcessor;
  }
}
console.log("[PASS] unsupported transfer continues with the direct reader");

// The 4–6 screenshot. A mistaken ordinary 6 should not block every later
// batch of independent Joker readings. This is a correction, not a play.
{
  const atSix = {
    board: [".", ".", ".", ".", "5", "6", ".", ".", ".", "10", ".", ".", "K"],
    ours: ["Joker", "A", "A", "7"], theirs: ["3", "Q", "10", "Joker"],
  };
  const real = { ...atSix, board: atSix.board.with(5, "*") };
  const scores = { ...meta, ourScore: 4, theirScore: 6 };
  const observation = (p = 0.99, fresh = true, r = real) => ({
    reading: r, inferred: Array(21).fill(fresh),
    boardProbs: r.board.map(() => Object.assign(Array(15).fill(0), {13: p, 5: 1 - p})),
  });
  const strong = () => Array.from({ length: 5 }, () => observation());
  const game = new state.MatchStateMachine();
  game.step(atSix, scores, [], new Set([3]));
  const submit = (frames, r = real) => game.step(r, scores, [], new Set(), frames);
  for (const frames of [
    [], strong().slice(1), strong().with(0, observation(0.76)),
    strong().with(1, observation(1, false)), strong().with(2, observation(1, true, atSix)),
  ]) assert.equal(submit(frames).kind, "ignored");
  for (const r of [
    { ...real, board: real.board.with(4, ".") },
    { ...real, ours: ["Joker", "Joker", "Joker", "7"] },
  ]) {
    assert.equal(submit(strong().map(() => observation(1, true, r)), r).kind, "ignored");
    assert.equal(game.lastCommitted.reading.board[5], "6");
  }
  // Multi-slot Joker self-correction (e.g. 9 & 10 both miscommitted -> recovered together)
  {
    const multi = new state.MatchStateMachine();
    const bothWrong = { ...atSix, board: atSix.board.with(4, "5").with(5, "6") };
    const bothRight = { ...atSix, board: atSix.board.with(4, "*").with(5, "*") };
    const multiObs = Array.from({ length: 5 }, () => ({
      reading: bothRight,
      inferred: Array(21).fill(true),
      boardProbs: bothRight.board.map(() => Object.assign(Array(15).fill(0), { 13: 0.85, 5: 0.15 })),
    }));
    multi.step(bothWrong, scores);
    assert.equal(multi.step(bothRight, scores, [], new Set(), multiObs).kind, "committed");
    assert.equal(multi.lastCommitted.reading.board[4], "*");
    assert.equal(multi.lastCommitted.reading.board[5], "*");
  }
  assert.equal(submit(strong()).kind, "committed");
  assert.deepEqual([...game.lockedSlots], [3]);
  assert.equal(game.oursTradesThisMatch, 0);
  assert.equal(game.lastCommitted.reading.board[5], "*");
  assert.equal(submit([]).kind, "committed");
  game.correct(atSix, scores, new Set(), 5);
  assert.equal(submit(strong()).kind, "ignored", "protect a manually restored ordinary card");
  game.resetMatch();
  game.step(atSix, scores);
  assert.equal(submit(strong()).kind, "committed");
  assert.equal(game.step(atSix, scores).kind, "committed", "legal reclaim is still possible");
  const recorder = new MatchRecorder();
  recorder.recordStep({reading: atSix, meta: scores, lockedSlots: []});
  const played = { ...real, board: real.board.with(0, "A") };
  const after = { ...scores, ourScore: 6, turn: "theirs" };
  const result = game.step(played, after, [], new Set(), strong().map(() => observation(1, true, played)));
  assert.equal(result.correctedJokerSlot, 5);
  recorder.recordStep({reading: played, meta: after, ...result});
  assert.equal(recorder.steps[0].inferredActionData?.slot, 0, "record the real play alongside the correction");
}
console.log("[PASS] independent Joker correction, manual priority, locks and conservation");

// Conservation elimination rescue in constrainedDecode21.
{
  const mk = (vals) => Object.assign(Array(15).fill(0), vals);
  const emptyBoard = Array.from({ length: 13 }, () => mk({ 14: 1 }));
  const board = emptyBoard.map((p, i) => (i === 0 ? mk({ 0: 0.99, 14: 0.01 }) : p));
  const hand = [
    mk({ 0: 0.96, 2: 0.04 }),
    mk({ 0: 0.96, 3: 0.04 }),
    mk({ 4: 0.96, 5: 0.04 }),
    mk({ 6: 0.96, 7: 0.04 }),
    mk({ 1: 0.60, 0: 0.25, 2: 0.15 }),
    mk({ 0: 0.96, 8: 0.04 }),
    mk({ 9: 0.96, 10: 0.04 }),
    mk({ 11: 0.96, 12: 0.04 }),
  ];
  assert.equal(constrainedDecode21(hand, board).ours[0], "2");
  const threeAces = hand.with(0, mk({ 12: 0.96, 2: 0.04 }));
  assert.equal(constrainedDecode21(threeAces, board).ours[0], "?");
}

// Same-match hand continuity and rule-prior score recovery.
{
  const base = {
    board: ["A", ".", ".", "4", ".", ".", "7", ".", ".", ".", "J", "*", "K"],
    ours: ["2", "Q", "8", "J"],
    theirs: ["10", "5", "9", "8"],
  };
  const prevSnap = {
    reading: base,
    ourScore: 10,
    theirScore: 8,
    turn: "ours",
    ourPatches: Array.from({ length: 4 }, (_, i) => new Float32Array(PATCH_FLOATS).fill(0.2 * (i + 1))),
    theirPatches: Array.from({ length: 4 }, (_, i) => new Float32Array(PATCH_FLOATS).fill(0.15 * (i + 1))),
  };
  const occluded = { ...base, ours: ["?", "?", "8", "J"] };
  const probs = [
    Array(15).fill(0.01),
    Object.assign(Array(15).fill(0.01), { 11: 0.50, 12: 0.20, 14: 0.10 }),
    Array(15).fill(0.01),
    Array(15).fill(0.01),
  ];
  const currPatches = prevSnap.ourPatches.map((p, i) => (i === 0 ? p : new Float32Array(PATCH_FLOATS).fill(0.9)));
  const rec = state.recoverSameMatchHandRanks(occluded, probs, currPatches, prevSnap, { inGame: true, ourScore: 10, theirScore: 8, turn: "ours" });
  assert.deepEqual(rec.ours, ["2", "Q", "8", "J"]);

  // Opponent hand recovery during our turn + guardrails against opponent tradeAll / tradeOne
  const occludedTheirs = { ...base, theirs: ["?", "?", "9", "8"] };
  const theirProbs = [
    Array(15).fill(0.01),
    Object.assign(Array(15).fill(0.01), { 4: 0.52, 5: 0.20, 14: 0.10 }),
    Array(15).fill(0.01),
    Array(15).fill(0.01),
  ];
  const currTheirPatches = prevSnap.theirPatches.map((p, i) => (i === 0 ? p : new Float32Array(PATCH_FLOATS).fill(0.95)));
  const recTheirs = state.recoverSameMatchHandRanks(
    occludedTheirs, probs, currPatches, prevSnap,
    { inGame: true, ourScore: 10, theirScore: 8, turn: "ours" },
    theirProbs, currTheirPatches
  );
  assert.deepEqual(recTheirs.theirs, ["10", "5", "9", "8"]);
  assert.deepEqual(
    state.recoverSameMatchHandRanks(
      occludedTheirs, probs, currPatches, { ...prevSnap, turn: "theirs" },
      { inGame: true, ourScore: 10, theirScore: 8, turn: "ours" },
      theirProbs, currTheirPatches
    ).theirs,
    ["?", "?", "9", "8"],
    "opponent tradeAll turn switch must block their hand recovery"
  );
  assert.deepEqual(
    state.recoverSameMatchHandRanks(
      occludedTheirs, probs, currPatches, { ...prevSnap, turn: "theirs" },
      { inGame: true, ourScore: 10, theirScore: 7, turn: "theirs" },
      theirProbs, currTheirPatches
    ).theirs,
    ["?", "?", "9", "8"],
    "opponent -1 score tradeOne must block their hand recovery"
  );

  assert.deepEqual(
    state.recoverSameMatchHandRanks(occluded, probs, currPatches, prevSnap, { inGame: true, ourScore: 9, theirScore: 8 }).ours,
    ["?", "?", "8", "J"]
  );
  const fourQs = { ...occluded, theirs: ["Q", "Q", "Q", "Q"] };
  assert.deepEqual(
    state.recoverSameMatchHandRanks(fourQs, probs, currPatches, prevSnap, { inGame: true, ourScore: 10, theirScore: 8 }).ours,
    ["2", "?", "8", "J"]
  );

  const fusedMissing = { inGame: true, ourScore: null, theirScore: 8, turn: "ours" };
  const rawValid = [
    { inGame: true, ourScore: 9, theirScore: 8, turn: "ours" },
    { inGame: true, ourScore: null, theirScore: 8, turn: "ours" },
    { inGame: true, ourScore: null, theirScore: 8, turn: "ours" },
  ];
  assert.equal(state.resolveMetaScoresWithPrior(fusedMissing, rawValid, base, prevSnap).ourScore, 9, "single -1 trade delta allowed");
  const rawBadDelta = [{ inGame: true, ourScore: 15, theirScore: 8, turn: "ours" }];
  assert.equal(state.resolveMetaScoresWithPrior(fusedMissing, rawBadDelta, base, prevSnap).ourScore, null, "illegal delta refused");
  const rawConflict = [
    { inGame: true, ourScore: 9, theirScore: 8, turn: "ours" },
    { inGame: true, ourScore: 10, theirScore: 8, turn: "ours" },
  ];
  assert.equal(state.resolveMetaScoresWithPrior(fusedMissing, rawConflict, base, prevSnap).ourScore, null, "conflicting scores refused");

  const afterPlay = { ...base, board: ["A", "2", ".", "4", ".", ".", "7", ".", ".", ".", "J", "*", "K"] };
  const rawPlay = [{ inGame: true, ourScore: 14, theirScore: 8, turn: "theirs" }];
  assert.equal(state.resolveMetaScoresWithPrior(fusedMissing, rawPlay, afterPlay, prevSnap).ourScore, 14, "+4 play delta allowed");

  // Single-frame k=4 disambiguation (trade_btn present, single-trade dropzone absent)
  const smK4 = new state.MatchStateMachine();
  const resK4 = smK4.step(base, {
    inGame: true, ourScore: 10, theirScore: 8, turn: "ours",
    hasTradeBtn: true, hasSingleTradeZone: false,
  });
  assert.deepEqual([...resK4.lockedSlots].sort((a, b) => a - b), [0, 1, 2, 3], "k=4 single-frame inference locks all 4 slots");
  assert.equal(resK4.midTurnLockUncertain, false);

  // Mid-turn join without visual lock gap/zone clear signal marks midTurnLockUncertain until turn change
  const smMid = new state.MatchStateMachine();
  const resMid1 = smMid.step(base, {
    inGame: true, ourScore: 10, theirScore: 8, turn: "ours",
    hasTradeBtn: false, hasSingleTradeZone: true,
  });
  assert.deepEqual([...resMid1.lockedSlots], []);
  assert.equal(resMid1.midTurnLockUncertain, true);
  const resMidNextTurn = smMid.step(base, {
    inGame: true, ourScore: 10, theirScore: 8, turn: "theirs",
    hasTradeBtn: false, hasSingleTradeZone: true,
  });
  assert.equal(resMidNextTurn.midTurnLockUncertain, false);
}
// Hover guard & unscored-slot auto-rollback regressions + numeric/conservation Joker guards.
{
  const hoverSM = new state.MatchStateMachine();
  const base9 = {
    board: ["A", "2", "3", ".", "5", "6", "7", ".", "*", ".", "J", "Q", "."],
    ours: ["4", "4", "K", "Joker"],
    theirs: ["7", "Joker", "Q", "8"],
  };
  const baseMeta = { inGame: true, ourScore: 20, theirScore: 18, turn: "theirs" };
  assert.equal(hoverSM.step(base9, baseMeta).kind, "committed");
  // Opponent hovers 8 over slot 8 (index 7) with 0 score change on theirs turn -> ignored!
  const hover8 = { ...base9, board: base9.board.with(7, "8"), theirs: ["7", "Joker", "Q", "Q"] };
  const hoverRes = hoverSM.step(hover8, baseMeta);
  assert.equal(hoverRes.kind, "ignored");
  assert.equal(hoverRes.reasonSpec.key, "sm.unscoredHover");
  // Opponent actually drops Joker onto slot 10 (index 9) -> commits both * on 9 & 10!
  const real10 = {
    board: ["A", "2", "3", ".", "5", "6", "7", ".", "*", "*", "J", "Q", "."],
    ours: ["4", "4", "K", "Joker"],
    theirs: ["7", "Q", "8", "K"],
  };
  const afterMeta = { inGame: true, ourScore: 20, theirScore: 25, turn: "ours" };
  assert.equal(hoverSM.step(real10, afterMeta).kind, "committed");
  assert.equal(hoverSM.lastCommitted.reading.board[8], "*");
  assert.equal(hoverSM.lastCommitted.reading.board[9], "*");

  // Unscored-slot auto-rollback when a 0:0 turn-flipped bogus card previously committed
  const rbSM = new state.MatchStateMachine();
  assert.equal(rbSM.step(base9, baseMeta).kind, "committed");
  assert.equal(rbSM.step(hover8, { ...baseMeta, turn: "ours" }).kind, "committed");
  assert.equal(rbSM.unscoredAddedSlot, 7);
  assert.equal(rbSM.step(real10, afterMeta).kind, "committed");
  assert.equal(rbSM.lastCommitted.reading.board[7], ".");
  assert.equal(rbSM.lastCommitted.reading.board[9], "*");

  // Numeric board slot court-mass Joker guard
  const courtBiasProbs = Object.assign(Array(15).fill(0), { 10: 0.25, 11: 0.25, 12: 0.25, 13: 0.22, 14: 0.03 });
  assert.equal(decodeBoardSlot(courtBiasProbs, 9), null);
  assert.equal(decodeBoardSlot(Object.assign(Array(15).fill(0), { 9: 0.55, 10: 0.25, 13: 0.18, 14: 0.02 }), 9)?.c1, 9);

  // 2-board-Joker conservation guard against demoting unsupported board Joker
  const mk = (vals) => Object.assign(Array(15).fill(0), vals);
  const emptyBoard = Array.from({ length: 13 }, () => mk({ 14: 1 }));
  const board2J = emptyBoard.map((p, i) => {
    if (i === 8) return mk({ 13: 0.96, 14: 0.04 });
    if (i === 9) return mk({ 13: 0.72, 10: 0.13, 11: 0.12, 9: 0.01, 14: 0.02 });
    return p;
  });
  const hand3J = [
    mk({ 13: 0.85, 10: 0.10, 14: 0.05 }),
    mk({ 13: 0.84, 11: 0.12, 14: 0.04 }),
    mk({ 13: 0.73, 12: 0.24, 14: 0.03 }), // weak false Joker in hand with real K=0.24 runner-up
    mk({ 1: 0.96, 14: 0.04 }),
    mk({ 2: 0.96, 14: 0.04 }),
    mk({ 3: 0.96, 14: 0.04 }),
    mk({ 4: 0.96, 14: 0.04 }),
    mk({ 5: 0.96, 14: 0.04 }),
  ];
  const decoded2J = constrainedDecode21(hand3J, board2J);
  assert.equal(decoded2J.board[8], "*");
  assert.equal(decoded2J.board[9], "*");
  assert.equal(decoded2J.theirs[2], "K");
}
console.log("[PASS] conservation elimination, same-match hand continuity, and rule-prior score recovery");
