// Run with node tests/vision.mjs (requires ffmpeg to decode the README JPEGs).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadFloat16Model } from "../extension/src/cnn.js";
import { createRecognizer, drawSourceRGBA } from "../extension/src/vision.js";
import { detectViewport, sideViewport } from "../extension/src/geometry.js";
import { MatchStateMachine, slotsToRecheck } from "../extension/src/state_machine.js";
import { recognizeCards, recognizeMeta, recognizeSettlement, fuseDetailedReadings, decodeScoreRegion } from "../extension/src/recognizer.js";

function model(name) {
  const base = new URL("../extension/assets/", import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL(name + "_model.json", base)));
  const bytes = readFileSync(new URL(name + "_model.bin", base));
  return loadFloat16Model(manifest, Uint8Array.from(bytes).buffer);
}

const cards = model("card"), digits = model("digit"), ui = model("ui");
const demos = [];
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
  // Both README captures have lost the bottom 25 px of a 1600 x 900 game.
  demos.push({ rgba: Buffer.concat([buf, Buffer.alloc(1600 * 25 * 4, 32)]), w: 1600, h: 900, reading, meta });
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

function scale(src, w, h) {
  if (src.w === w && src.h === h) return src;
  const rgba = execFileSync("ffmpeg", ["-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgba",
    "-s", src.w + "x" + src.h, "-i", "pipe:0", "-frames:v", "1", "-vf", "scale=" + w + ":" + h + ":flags=bilinear",
    "-pix_fmt", "rgba", "-f", "rawvideo", "-"], { input: src.rgba, maxBuffer: w * h * 4 + 1024 });
  assert.equal(rgba.length, w * h * 4);
  return { rgba, w, h };
}

// Compose independent screen layouts from public pixels. Move both portraits,
// their scores and status labels, and the bottom-right control together.
function compose(src, w, h, layout, edge = false, background = 32) {
  const out = { w, h, rgba: Buffer.alloc(w * h * 4, background) };
  const table = layout === "stretch" ? scale(src, w, h)
    : layout === "height" ? scale(src, Math.round(h * 16 / 9), h)
    : scale(src, w, Math.round(w * 9 / 16));
  const dx = Math.round((w - table.w) / 2), dy = Math.round((h - table.h) / 2);
  const copy = (x0, y0, x1, y1, x, y, erase = false) => {
    const left = Math.max(x0, -x), right = Math.min(x1, w - x);
    for (let r = y0; r < y1; r++) {
      const start = ((r + y) * w + left + x) * 4;
      const offset = (r * table.w + left) * 4;
      const length = (right - left) * 4;
      if (erase) out.rgba.fill(background, start, start + length);
      else table.rgba.copy(out.rgba, start, offset, offset + length);
    }
  };
  copy(0, 0, table.w, table.h, dx, dy);
  if (edge) {
    // The bottom-right control can overlap the lower border by a few pixels.
    for (const [l, t, r, b] of [[0, 85, 250, 315], [0, 585, 250, 840], [1160, 585, 1600, 855]]) {
      const rect = [l, t, r, b].map(v => Math.round(v * table.w / 1600));
      copy(...rect, dx, dy, true);
      copy(...rect, l ? w - table.w : 0, t > 450 ? h - table.h : 0);
    }
  }
  return out;
}

const recognize = createRecognizer({ cards, digits, ui });
function checkGame(input, expected, name) {
  const { det, meta: { minDigitConfidence, ...meta } } = recognize(input);
  assert.deepEqual(det.reading, expected.reading, name + " cards");
  assert.deepEqual(meta, expected.meta, name);
  assert.ok(minDigitConfidence >= 0.55, name + " confidence");
}

// Use the actual frame sizing and recognizer. FFmpeg supplies the 2D canvas
// resampling in Node, where neither VideoFrame nor OffscreenCanvas exists.
globalThis.OffscreenCanvas = class {
  getContext(type) {
    assert.equal(type, "2d");
    return {
      canvas: this,
      drawImage(source, x, y, w, h) {
        assert.deepEqual([x, y, w, h], [0, 0, this.canvas.width, this.canvas.height]);
        this.data = scale(source, w, h).rgba;
      },
      getImageData() { return { data: this.data }; },
    };
  }
};
try {
  for (const [w, h, layout, edge, sw, sh, demo, background] of [
    [1920, 1200, "width", true, 1920, 1200, 0],
    [1920, 1200, "width", true, 1920, 1200, 0, 15],
    [2560, 1600, "height", true, 2048, 1280, 1],
    [2560, 1080, "height", true, 2560, 1080, 0],
    [3440, 1440, "height", false, 2752, 1152, 1],
    [1920, 1200, "stretch", false, 1920, 1200, 1],
    [3440, 1440, "stretch", false, 2752, 1152, 0],
    [2560, 1600, "width", false, 2048, 1280, 0, 0],
    [2560, 1080, "height", false, 2560, 1080, 1, 0],
  ]) {
    const name = `${w}x${h} ${layout} ${edge ? "edge HUD" : "inline HUD"}${background === 15 ? " on dark bars" : ""}`;
    const src = demos[demo];
    const input = compose(src, w, h, layout, edge, background);
    checkGame(input, src, name);
    const frame = drawSourceRGBA({ ...input, ...(demo ? { videoWidth: w, videoHeight: h } : { displayWidth: w, displayHeight: h }) });
    assert.deepEqual([frame.w, frame.h], [sw, sh], name);
    if (sw !== w || sh !== h) checkGame(frame, src, name + " sampled");
    console.log("[PASS]", name, "->", sw, sh);
  }
} finally {
  delete globalThis.OffscreenCanvas;
}

// A noisy scanline on the outer edge must not shift the whole table.
for (const [w, h, layout, x, y] of [[2048, 1280, "width", 0, 64], [2752, 1152, "height", 352, 0]]) {
  const input = compose(demos[0], w, h, layout, false, 0);
  for (let i = 0; i < (y ? w : h); i += 32) {
    for (let k = i; k < i + 16; k++) {
      const offset = (y ? k : k * w + w - 1) * 4;
      input.rgba.fill(4, offset, offset + 3);
    }
  }
  const vp = detectViewport(input.rgba, w, h);
  assert.deepEqual([vp.x, vp.y, vp.w, vp.h], [x, y, 2048, 1152]);
  checkGame(input, demos[0], "noisy black bars " + w);
}

// Swap the two status panels so a fixed "ours" answer cannot pass. Wrap
// the game in window chrome with different top and bottom heights.
{
  const src = { ...demos[0], rgba: Buffer.from(demos[0].rgba) };
  for (let y = 90; y < 310; y++) {
    const a = y * 1600 * 4, b = (y + 514) * 1600 * 4;
    demos[0].rgba.copy(src.rgba, b, a, a + 250 * 4);
    demos[0].rgba.copy(src.rgba, a, b, b + 250 * 4);
  }
  const game = compose(src, 1920, 1200, "width", true);
  const rgba = Buffer.concat([Buffer.alloc(1920 * 30 * 4, 232), game.rgba, Buffer.alloc(1920 * 50 * 4, 232)]);
  checkGame({ rgba, w: 1920, h: 1280 }, {
    reading: src.reading, meta: { ...src.meta, ourScore: 4, theirScore: 2, turn: "theirs" },
  }, "title bar + taskbar, opponent playing");
}

// No private result screenshots. Draw a small 平局 banner and use the
// public 4 分 label on both sides. The dark textured background must not
// be trimmed as a black bar, and scores alone must not signal a result.
{
  const tie = [
    "............... ..#############",
    ".#############. ..#...........#",
    ".......#....... ..#...........#",
    "..#....#....#.. ..#############",
    "...#...#...#... ..#............",
    "....#..#..#.... ..#############",
    ".......#....... ..#...........#",
    "############### ..#..#######..#",
    ".......#....... ..#..#.....#..#",
    ".......#....... ..#..#.....#..#",
    ".......#....... .#...#######..#",
    ".......#....... .#...#........#",
    ".......#....... .#............#",
    ".......#....... #..........###.",
  ];
  const w = 1600, h = 900, rgba = Buffer.alloc(w * h * 4, 26);
  for (const x of [610, 950]) for (let y = 0; y < 27; y++) {
    const src = ((108 + y) * w + 116) * 4;
    demos[0].rgba.copy(rgba, ((560 + y) * w + x) * 4, src, src + 46 * 4);
  }
  for (let y = 740; y < h; y++) for (let x = 0; x < w; x += 40) {
    const start = (y * w + x) * 4;
    rgba.fill((x / 40) % 2 ? 3 : 13, start, start + 40 * 4);
  }
  assert.deepEqual(detectViewport(rgba, w, h), { x: 0, y: 0, w, h });
  assert.equal(recognizeSettlement(rgba, w, h, digits, ui), null);
  for (const [r, row] of tie.entries()) for (const [c, pixel] of [...row].entries()) {
    if (pixel !== "#") continue;
    for (let y = 0; y < 3; y++) {
      const start = ((115 + 3 * r + y) * w + 755 + 3 * c) * 4;
      rgba.fill(245, start, start + 12);
    }
  }
  for (const [width, height, layout] of [[1920, 1200, "width"], [2048, 1280, "height"],
    [2560, 1080, "height"], [2752, 1152, "stretch"]]) {
    const frame = compose({ rgba, w, h }, width, height, layout);
    const { meta } = recognize(frame);
    assert.equal(meta.inGame, false);
    assert.deepEqual(meta.settlement, {
      outcome: "tie", ourScore: 4, theirScore: 4, opponentName: null, bannerOutcome: "tie",
    }, `settlement ${width}x${height} ${layout}`);
  }
}
console.log("[PASS] window chrome, opponent turn, dim results, two equal scores and no false settlement");

// A muted window title bar shifts the rank crop if it is mistaken for game
// pixels. Both public captures contain J and K in different opponent slots.
for (const [i, src] of demos.entries()) {
  const game = scale(src, 1280, 720);
  const barHeight = 25;
  const title = Buffer.alloc(game.w * barHeight * 4, 166);
  // A few irregular title/text pixels must not change the band measurement.
  for (let y = 8; y < 16; y++) title.fill(90, (y * game.w + 440) * 4, (y * game.w + 478) * 4);
  const rgba = Buffer.concat([title, game.rgba]);
  const viewport = detectViewport(rgba, game.w, game.h + barHeight);
  assert.deepEqual([viewport.x, viewport.y, viewport.w, viewport.h], [0, barHeight, game.w, game.h]);
  checkGame({ rgba, w: game.w, h: game.h + barHeight }, src, "dim gray title bar " + i);
}
{
  const w = 1280, h = 720;
  const rgba = Buffer.alloc(w * h * 4, 166);
  assert.deepEqual(detectViewport(rgba, w, h), { x: 0, y: 0, w, h }, "uniform gray is not title chrome");
}
console.log("[PASS] dim title chrome with J/K and no trim on a uniform frame");

// Real score glyphs, moved independently of the rest of the HUD to model a
// misplaced crop on a letterboxed capture. Test both sides and a blank HUD.
for (const [demo, ry, delta, score] of [[0, 168, -20, 4], [1, 822, 19, 8]]) {
  const src = demos[demo];
  const { rgba, w, h } = compose(src, 2048, 1280, "width", false, 0);
  const vp = detectViewport(rgba, w, h);
  assert.deepEqual([vp.x, vp.y, vp.w, vp.h], [0, 64, 2048, 1152]);
  const box = sideViewport(vp, "left", ry > 616);
  const x = box.x + 105, y = box.y + ry - 40;
  const shift = Buffer.from(rgba), blank = Buffer.from(rgba);
  for (let j = -24; j < 56 + 24; j++) {
    const i = ((y + j) * w + x) * 4;
    blank.fill(28, i, i + 155 * 4);
    if (j >= -5 && j < 56 + 5) shift.fill(28, i, i + 155 * 4);
  }
  for (let j = 0; j < 56; j++) {
    const i = ((y + j) * w + x) * 4;
    rgba.copy(shift, i + delta * w * 4, i, i + 155 * 4);
  }
  const tag = "shifted letterboxed score " + score;
  checkGame({ rgba: shift, w, h }, src, tag);
  assert.equal(decodeScoreRegion(blank, w, h, vp, ry, digits).score, null, "blank score must stay unknown");
  console.log("[PASS]", tag);
}

// Move the two complete score/portrait panels by different amounts. Use only
// the repository's public demo, and keep the table and cards untouched.
for (const [dxTop, dyTop, dxBottom, dyBottom] of [[26, -46, -25, 48], [44, -44, 64, 49]]) {
  const src = demos[0];
  const { rgba, w, h } = compose(src, 2048, 1280, "width", false, 0);
  const vp = detectViewport(rgba, w, h);
  const moved = Buffer.from(rgba);
  for (const [t, b, dx, dy] of [[165, 437, dxTop, dyTop], [817, 1085, dxBottom, dyBottom]]) {
    const x = 65, width = 240;
    for (let y = t; y < b; y++) moved.fill(28, 4 * (y * w + x), 4 * (y * w + x + width));
    for (let y = t; y < b; y++) {
      rgba.copy(moved, 4 * ((y + dy) * w + x + dx), 4 * (y * w + x), 4 * (y * w + x + width));
    }
  }
  assert.deepEqual([822, 168].map(y => decodeScoreRegion(moved, w, h, vp, y, digits, false).score), [null, null]);
  const { det, meta } = recognize({ rgba: moved, w, h, reset: true });
  assert.deepEqual(det.reading, src.reading);
  assert.deepEqual([meta.ourScore, meta.theirScore], [2, 4]);

  // Cover the score only, leaving the portrait available as an anchor.
  for (const [ry, dx, dy, expected] of [
    [168, dxTop, dyTop, [2, null]], [822, dxBottom, dyBottom, [null, 4]],
  ]) {
    const masked = Buffer.from(moved);
    const y0 = vp.y + ry - 40 + dy;
    for (let y = y0; y < y0 + 56; y++) {
      masked.fill(28, 4 * (y * w + 105 + dx), 4 * (y * w + 260 + dx));
    }
    const result = recognize({ rgba: masked, w, h, reset: true });
    assert.deepEqual(result.det.reading, src.reading);
    assert.deepEqual([result.meta.ourScore, result.meta.theirScore], expected);
  }
}
console.log("[PASS] independent portrait shifts, covered scores, unchanged table and hands");
