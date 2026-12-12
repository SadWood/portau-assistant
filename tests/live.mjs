import assert from "node:assert/strict";
import { FrameSource } from "../extension/src/frame_source.js";
import { detectViewport } from "../extension/src/geometry.js";
import * as state from "../extension/src/state_machine.js";

// Without evidence of a cropped card row, preserve the centered 16:9 fit.
for (const [w, h, x, y] of [[1600, 900, 0, 0], [1640, 900, 20, 0], [1600, 1000, 0, 50]]) {
  assert.deepEqual(detectViewport(new Uint8Array(w * h * 4).fill(95), w, h), { x, y, w: 1600, h: 900 });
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
assert.ok(pair(sample(reading, { ourScore: 4 }), sample(reading, { ourScore: 4 })));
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
