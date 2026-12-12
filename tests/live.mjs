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
