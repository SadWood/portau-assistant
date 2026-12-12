// Run with node tests/vision.mjs (requires ffmpeg to decode the README JPEGs).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadFloat16Model } from "../extension/src/cnn.js";
import { MatchStateMachine, slotsToRecheck } from "../extension/src/state_machine.js";
import { recognizeCards, recognizeMeta, fuseDetailedReadings } from "../extension/src/recognizer.js";

function model(name) {
  const base = new URL("../extension/assets/", import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL(name + "_model.json", base)));
  const bytes = readFileSync(new URL(name + "_model.bin", base));
  return loadFloat16Model(manifest, Uint8Array.from(bytes).buffer);
}

const cards = model("card"), digits = model("digit"), ui = model("ui");
for (const [name, board, ours, theirs, ourScore, theirScore] of [
  ["full-panel", ".....**.9....", ["10", "Joker", "Q", "Joker"], ["A", "K", "J", "8"], 2, 4],
  ["mini-capsule", "A....***9....", ["10", "Joker", "7", "6"], ["K", "J", "5", "4"], 8, 5],
]) {
  const file = fileURLToPath(new URL("../docs/media/" + name + ".jpg", import.meta.url));
  const buf = execFileSync("ffmpeg", ["-loglevel", "error", "-i", file, "-pix_fmt", "rgba", "-f", "rawvideo", "-"],
    { maxBuffer: 8 * 1024 * 1024 });
  assert.equal(buf.length, 1600 * 875 * 4);
  const cache = {};
  const { reading, viewport, inferred } = recognizeCards(buf, 1600, 875, cards, cache);
  assert.ok(inferred.every(Boolean));
  const cached = recognizeCards(buf, 1600, 875, cards, cache);
  assert.ok(!cached.inferred.some(Boolean));
  const repeated = recognizeCards(buf, 1600, 875, cards, cache, [5, 10]);
  assert.deepEqual(repeated.inferred.flatMap((fresh, i) => fresh ? [i] : []), [4, 5, 6, 7, 10]);
  assert.deepEqual(repeated.reading, reading);
  const { minDigitConfidence, ...meta } = recognizeMeta(buf, 1600, 875, reading, digits, viewport, ui);
  assert.deepEqual(reading, { board: [...board], ours, theirs });
  assert.ok(minDigitConfidence >= 0.55 && minDigitConfidence <= 1);
  assert.deepEqual(meta, { inGame: true, ourScore, theirScore, turn: "ours", settlement: null });
  // Both demo images have a Joker in slot 6. Inject only the old mistake,
  // then use five fresh model runs on the real board patches to correct it.
  const sm = new MatchStateMachine();
  const old = { ...reading, board: reading.board.with(5, "6") };
  sm.step(old, meta);
  const verify = slotsToRecheck([reading], old);
  assert.deepEqual(verify, [13]);
  const batch = Array.from({ length: 5 }, () => recognizeCards(buf, 1600, 875, cards, cache, verify));
  const fused = fuseDetailedReadings(batch);
  assert.equal(sm.step(fused, meta, [], new Set(), batch).correctedJokerSlot, 5);
  assert.deepEqual(sm.lastCommitted.reading, reading);
  console.log("[PASS]", name, viewport, "and Joker correction");
}
