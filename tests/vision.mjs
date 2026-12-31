// Run with node tests/vision.mjs (requires ffmpeg to decode the README JPEGs).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { drawScoreText } from "./score-text.mjs";
import { loadFloat16Model } from "../extension/src/cnn.js";
import { createRecognizer, drawSourceRGBA } from "../extension/src/vision.js";
import { detectViewport, sideViewport, locateScorePortrait, cropScoreGray, extractScoreDigitSegments, ourHandQuads, extractQuadBilinear, PATCH_FLOATS } from "../extension/src/geometry.js";
import { MatchStateMachine, slotsToRecheck } from "../extension/src/state_machine.js";
import { recognizeCards, recognizeMeta, recognizeSettlement, fuseDetailedReadings, decodeScoreRegion, readScoreAtPortrait } from "../extension/src/recognizer.js";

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
  const { minDigitConfidence, hasTradeBtn, hasSingleTradeZone, ...meta } = recognizeMeta(buf, 1600, 875, reading, digits, viewport, ui);
  assert.deepEqual(reading, { board: [...board], ours, theirs });
  assert.ok(minDigitConfidence >= 0.55 && minDigitConfidence <= 1);
  assert.equal(typeof hasTradeBtn, "boolean");
  assert.equal(typeof hasSingleTradeZone, "boolean");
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
  const { det, meta: { minDigitConfidence, hasTradeBtn, hasSingleTradeZone, ...meta } } = recognize(input);
  assert.deepEqual(det.reading, expected.reading, name + " cards");
  assert.deepEqual(meta, expected.meta, name);
  assert.ok(minDigitConfidence >= 0.55, name + " confidence");
  assert.equal(typeof hasTradeBtn, "boolean", name + " hasTradeBtn");
  assert.equal(typeof hasSingleTradeZone, "boolean", name + " hasSingleTradeZone");
}

// Synthetic English labels over a public frame. Keep the original 17 vs
// unedited lower score, then exercise both HUD rows at the same scales.
// Use node tests/vision.mjs --score-sweep to cross every pair with all
// five small widths and report all misses and wrong scores together.
{
  const src = demos[0];
  const base = scale(src, 2048, 1152);
  const background = Buffer.from([28, 28, 32, 255]);
  const drawRow = (game, y, score) => {
    for (let r = y - 22; r < y + 34; r++) {
      game.rgba.fill(background, (r * game.w + 105) * 4, (r * game.w + 260) * 4);
    }
    drawScoreText(game.rgba, game.w, 116, y, score + " POINTS");
  };
  const small = [656, 800, 816, 1016, 1048];
  const sweep = process.argv.includes("--score-sweep");
  const failures = [];
  for (const [theirScore, ourScore, widths] of [
    [17, null, small],
    [10, 21, small],
    // Cross the 23/24 px enlargement and 32/33 px fallback boundaries.
    [11, 22, [840, 880, 1184, 1200]],
    [23, 34, [1024, 1048]],
    [45, 56, [800, 1048]],
    [67, 78, [1024, 1048]],
    [84, 19, [1024, 1048]],
    [17, 18, [1016, 1048]],
  ]) {
    const game = { ...base, rgba: Buffer.from(base.rgba) };
    drawRow(game, 150, theirScore);
    if (ourScore !== null) drawRow(game, 804, ourScore);
    const meta = { ...src.meta, theirScore, ourScore: ourScore ?? src.meta.ourScore };
    for (const w of sweep ? new Set([...widths, ...small]) : widths) {
      const h = Math.round(w * 9 / 16);
      const name = `English scores (theirs/ours) ${theirScore}/${meta.ourScore} at ${w}x${h}`;
      const input = { ...scale(game, w, h), reset: true };
      try {
        checkGame(input, { reading: src.reading, meta }, name);
      } catch (err) {
        if (!sweep || !(err instanceof assert.AssertionError)) throw err;
        failures.push(err);
      }
    }
  }
  if (failures.length) throw new AggregateError(failures, `${failures.length} English score frames failed`);
  console.log("[PASS] synthetic English scores on scaled game frames");
}

// A partially covered digit can still have a perfectly legible suffix.
for (const [demo, w, h, x0, y0, x1, y1] of [
  [0, 880, 495, 45, 336, 112, 346],
  [0, 880, 495, 45, 337, 112, 347],
  [1, 700, 630, 36, 503, 57, 524],
  [1, 700, 630, 36, 505, 57, 526],
]) {
  const src = demos[demo];
  const game = compose(src, w, h, "width", true);
  for (let y = y0; y < y1; y++) game.rgba.fill(28, (y * w + x0) * 4, (y * w + x1) * 4);
  const { det, meta } = recognize({ ...game, reset: true });
  assert.deepEqual(det.reading, src.reading);
  assert.deepEqual([meta.ourScore, meta.theirScore], [null, src.meta.theirScore], `partial score at ${w}x${h}`);
}

// All thresholds can agree on the same clipped crop. The portrait still
// anchors the complete digit when a dim score moves two pixels down.
{
  const game = scale(demos[0], 840, 473);
  const { rgba, w } = game;
  for (let y = 351; y >= 307; y--) {
    for (let p = y * w * 4; p < (y * w + 114) * 4; p += 4) {
      for (let c = 0; c < 3; c++) rgba[p + 8 * w + c] = Math.round(rgba[p + c] * 0.45);
    }
  }
  checkGame({ ...game, reset: true }, demos[0], "dim shifted score");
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
    [1920, 1009, "height", true, 1920, 1009, 0],
    [1044, 939, "width", true, 1044, 939, 0],
    [864, 777, "width", true, 864, 777, 1],
    [768, 691, "width", true, 768, 691, 1],
    [704, 634, "width", true, 704, 634, 1],
    [700, 630, "width", true, 700, 630, 1],
    [680, 612, "width", true, 680, 612, 1],
    [656, 590, "width", true, 656, 590, 0],
    [1600, 1200, "width", true, 1600, 1200, 0],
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

// A small score hidden by an overlay must stay unknown even when the
// other score, both portraits and the table are still visible.
for (const [top, bottom, expected] of [[53, 78, [8, null]], [620, 646, [null, 5]]]) {
  const { rgba, w, h } = compose(demos[1], 864, 777, "width", true);
  for (let y = top; y < bottom; y++) rgba.fill(28, (y * w + 44) * 4, (y * w + 110) * 4);
  const meta = recognizeMeta(rgba, w, h, demos[1].reading, digits, detectViewport(rgba, w, h), ui);
  assert.deepEqual([meta.ourScore, meta.theirScore], expected, "covered score in small window");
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

// Dark/colored title bars, standalone taskbars, and combined window chrome.
{
  const bar = (w, h, rgb) => {
    const b = Buffer.alloc(w * h * 4, rgb);
    for (let i = 3; i < b.length; i += 4) b[i] = 255;
    return b;
  };
  for (const [w, h, topH, botH, rgbTop, rgbBot] of [
    [1280, 720, 32, 0, 32, 0],
    [1280, 720, 32, 0, 48, 0],
    [1920, 1080, 32, 0, 32, 0],
    [1920, 1080, 48, 0, 32, 0],
    [1920, 1080, 32, 0, 100, 0],
    [1920, 1080, 0, 48, 0, 32],
    [1920, 1080, 0, 48, 0, 235],
    [1920, 1080, 32, 48, 32, 28],
  ]) {
    const g = scale(demos[1], w, h);
    const parts = [];
    if (topH) parts.push(bar(w, topH, rgbTop));
    parts.push(g.rgba);
    if (botH) parts.push(bar(w, botH, rgbBot));
    checkGame({ rgba: Buffer.concat(parts), w, h: h + topH + botH }, demos[1],
      `chrome ${w}x${h} top=${topH}(${rgbTop}) bot=${botH}(${rgbBot})`);
  }
}

// Small uncompensated table shift snapped by refineTableViewport.
for (const [dx, dy] of [[0, 14], [14, 0], [0, -12]]) {
  const g = scale(demos[1], 1920, 1080);
  const shifted = Buffer.alloc(g.w * g.h * 4, 24);
  for (let y = 0; y < g.h; y++) {
    const sy = y - dy;
    if (sy < 0 || sy >= g.h) continue;
    for (let x = 0; x < g.w; x++) {
      const sx = x - dx;
      if (sx < 0 || sx >= g.w) continue;
      const dst = (y * g.w + x) * 4, src = (sy * g.w + sx) * 4;
      shifted[dst] = g.rgba[src]; shifted[dst + 1] = g.rgba[src + 1]; shifted[dst + 2] = g.rgba[src + 2]; shifted[dst + 3] = 255;
    }
  }
  checkGame({ rgba: shifted, w: g.w, h: g.h, reset: true }, demos[1], `uncompensated shift (${dx},${dy})`);
}

// Portrait score reading on full-panel bottom (2 分) and top (4 分), plus dimmed captures.
{
  const g0 = scale(demos[0], 1920, 1080);
  const vp0 = detectViewport(g0.rgba, g0.w, g0.h);
  assert.equal(readScoreAtPortrait(g0.rgba, g0.w, g0.h, vp0, 168, digits)?.score, 4);
  assert.equal(readScoreAtPortrait(g0.rgba, g0.w, g0.h, vp0, 822, digits)?.score, 2);

  const dimmed = Buffer.alloc(g0.rgba.length);
  for (let i = 0; i < dimmed.length; i += 4) {
    dimmed[i] = Math.round(g0.rgba[i] * 0.75);
    dimmed[i + 1] = Math.round(g0.rgba[i + 1] * 0.75);
    dimmed[i + 2] = Math.round(g0.rgba[i + 2] * 0.75);
    dimmed[i + 3] = 255;
  }
  assert.ok(locateScorePortrait(dimmed, g0.w, g0.h, vp0, false), "dimmed top portrait");
  assert.ok(locateScorePortrait(dimmed, g0.w, g0.h, vp0, true), "dimmed bottom portrait");
  checkGame({ rgba: dimmed, w: g0.w, h: g0.h, reset: true }, demos[0], "dimmed 0.75x 1080p");
}

// Ultrawide inset & scaled HUD (21:9 and 32:9, including 3840x1080 drawSourceRGBA sizing).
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
  const composeInsetHud = (src, w, h, hudOffsetX, hudScale) => {
    const out = { w, h, rgba: Buffer.alloc(w * h * 4, 24) };
    const tableW = Math.round(h * 16 / 9);
    const table = scale(src, tableW, h);
    const dx = Math.round((w - tableW) / 2);
    for (let y = 0; y < h; y++) table.rgba.copy(out.rgba, (y * w + dx) * 4, y * tableW * 4, (y + 1) * tableW * 4);
    const hudSrcW = Math.round(260 * tableW / 1600);
    for (const [y0r, y1r] of [[85, 320], [580, 845]]) {
      const y0 = Math.round(y0r * h / 900), y1 = Math.round(y1r * h / 900);
      for (let y = y0; y < y1; y++) out.rgba.fill(24, (y * w + dx) * 4, (y * w + dx + hudSrcW) * 4);
      const patchH = y1 - y0;
      const patch = Buffer.alloc(hudSrcW * patchH * 4);
      for (let y = 0; y < patchH; y++) table.rgba.copy(patch, y * hudSrcW * 4, (y0 + y) * tableW * 4, ((y0 + y) * tableW + hudSrcW) * 4);
      const sw = Math.round(hudSrcW * hudScale), sh = Math.round(patchH * hudScale);
      const scaled = scale({ rgba: patch, w: hudSrcW, h: patchH }, sw, sh);
      const dstY = y0r < 450 ? Math.round(y0 * hudScale) : Math.round(h - (h - y0) * hudScale);
      for (let y = 0; y < sh; y++) {
        const ty = dstY + y;
        if (ty >= 0 && ty < h) scaled.rgba.copy(out.rgba, (ty * w + hudOffsetX) * 4, y * sw * 4, (y + 1) * sw * 4);
      }
    }
    return out;
  };
  for (const [w, h, hudX, hudScale, sw, sh] of [
    [3440, 1440, 200, 0.85, 2752, 1152],
    [5120, 1440, 600, 0.85, 3840, 1080],
  ]) {
    const full = composeInsetHud(demos[0], w, h, hudX, hudScale);
    const sampled = drawSourceRGBA({ ...full, displayWidth: w, displayHeight: h });
    assert.deepEqual([sampled.w, sampled.h], [sw, sh]);
    checkGame({ ...sampled, reset: true }, demos[0], `ultrawide inset HUD ${w}x${h}`);
  }
} finally {
  delete globalThis.OffscreenCanvas;
}

// Touching two-digit score cluster & narrow 1-px stroke digit at 720p.
{
  const g720 = scale(demos[0], 1280, 720);
  const touched = Buffer.from(g720.rgba);
  // Copy the real "4" glyph (x=96..104) immediately left of itself so both "4"s touch into one cluster.
  for (let y = 85; y < 112; y++) {
    for (let x = 96; x <= 104; x++) {
      const src = (y * 1280 + x) * 4;
      const dst = (y * 1280 + (x - 8)) * 4;
      if (g720.rgba[src] > 100) {
        touched[dst] = g720.rgba[src];
        touched[dst + 1] = g720.rgba[src + 1];
        touched[dst + 2] = g720.rgba[src + 2];
      }
    }
  }
  const res44 = decodeScoreRegion(touched, 1280, 720, { x: 0, y: 0, w: 1280, h: 720 }, 168, digits, false);
  assert.equal(res44.score, 44, "touching two-digit score should split and decode");

  // Single 1-px wide vertical stroke ("1") in extractScoreDigitSegments
  const W = 97, H = 35;
  const luma = new Float32Array(W * H);
  for (let y = 10; y < 22; y++) luma[y * W + 35] = 0.95;
  const seg1 = extractScoreDigitSegments({ luma, width: W, height: H }, 0.60, 0.50);
  assert.equal(seg1.digitSegments.length, 1, "1-px tall digit stroke should be retained");
}

// Hover-lifted our hand card (~18 ref-px up) and dim+shifted hand card rescue.
{
  const g = scale(demos[0], 1920, 1080);
  const vp = detectViewport(g.rgba, g.w, g.h);
  const q0 = ourHandQuads(0)[0]; // "10"
  const x0 = Math.round(q0[0] * g.w / 2048) - 8;
  const x1 = Math.round(q0[2] * g.w / 2048) + 8;
  const y0 = Math.round((q0[1] - 40) * g.h / 1152);
  const y1 = Math.round((q0[5] - 40) * g.h / 1152);
  const lift = Math.round(18 * g.h / 1152);
  const hovered = Buffer.from(g.rgba);
  for (let y = y0; y < y1; y++) hovered.fill(24, (y * g.w + x0) * 4, (y * g.w + x1) * 4);
  for (let y = y0; y < y1; y++) {
    g.rgba.copy(hovered, ((y - lift) * g.w + x0) * 4, (y * g.w + x0) * 4, (y * g.w + x1) * 4);
  }
  checkGame({ rgba: hovered, w: g.w, h: g.h, reset: true }, demos[0], "hover-lifted hand card");

  const dimHover = Buffer.alloc(hovered.length);
  for (let i = 0; i < dimHover.length; i += 4) {
    dimHover[i] = Math.round(hovered[i] * 0.55);
    dimHover[i + 1] = Math.round(hovered[i + 1] * 0.55);
    dimHover[i + 2] = Math.round(hovered[i + 2] * 0.55);
    dimHover[i + 3] = 255;
  }
  const detDimHover = recognizeCards(dimHover, g.w, g.h, cards);
  assert.deepEqual(detDimHover.reading, demos[0].reading, "dimmed + hover-lifted hand card");
}

// Blank/lobby frame skips portrait search quickly.
{
  const blank = Buffer.alloc(2048 * 1152 * 4, 40);
  const emptyReading = { board: Array(13).fill("?"), ours: Array(4).fill("?"), theirs: Array(4).fill("?") };
  const t0 = performance.now();
  const metaBlank = recognizeMeta(blank, 2048, 1152, emptyReading, digits, { x: 0, y: 0, w: 2048, h: 1152 }, ui);
  const dt = performance.now() - t0;
  assert.equal(metaBlank.inGame, false);
  assert.equal(metaBlank.ourScore, null);
  assert.ok(dt < 30, `blank recognizeMeta should stay fast without portrait search (got ${dt.toFixed(1)} ms)`);
}

// 4:3 bordered window (31px light title bar + 1px gray side/bottom border) and desktop floating window
{
  const game43 = compose(demos[0], 1600, 1200, "width", true);
  const W = 1602, H = 1232, rgba43 = Buffer.alloc(W * H * 4, 255);
  for (let y = 0; y < 31; y++) rgba43.fill(232, y * W * 4, (y + 1) * W * 4);
  for (let y = 0; y < 1200; y++) {
    const rowOff = (y + 31) * W * 4;
    rgba43.fill(130, rowOff, rowOff + 4);
    game43.rgba.copy(rgba43, rowOff + 4, y * 1600 * 4, (y + 1) * 1600 * 4);
    rgba43.fill(130, rowOff + 1601 * 4, rowOff + 1602 * 4);
  }
  rgba43.fill(130, (H - 1) * W * 4, H * W * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) rgba43[(y * W + x) * 4 + 3] = 255;
  checkGame({ rgba: rgba43, w: W, h: H, reset: true }, demos[0], "4:3 bordered window 1602x1232");
}

// A tall floating window keeps its scores at the window edges while the
// cards stay centered. The title and surrounding desktop are outside the HUD.
for (const [deskW, deskH, wx, wy, winW, winH, barH, shade, demo = 0] of [
  [1920, 1080, 380, 212, 864, 486, 28, 230, 1],
  [1920, 1080, 380, 211, 928, 580, 28, 230, 1],
  [1920, 1080, 380, 210, 1280, 720, 28, 230],
  [1906, 1025, 20, 46, 1044, 939, 30, 230],
  [1062, 987, 9, 9, 1044, 939, 30, 230],
  [1920, 1080, 380, 210, 700, 630, 28, 32],
]) {
  const desktop = Buffer.alloc(deskW * deskH * 4);
  for (let i = 0; i < desktop.length; i += 4) {
    desktop[i] = 22; desktop[i + 1] = 34; desktop[i + 2] = 48; desktop[i + 3] = 255;
  }
  const win = compose(demos[demo], winW, winH, "width", true);
  for (let y = 0; y < barH; y++) {
    for (let x = 0; x < winW; x++) {
      const off = ((wy + y) * deskW + wx + x) * 4;
      desktop[off] = desktop[off + 1] = desktop[off + 2] = shade;
    }
  }
  for (let y = 0; y < winH; y++) {
    win.rgba.copy(desktop, ((wy + barH + y) * deskW + wx) * 4, y * winW * 4, (y + 1) * winW * 4);
  }
  checkGame({ rgba: desktop, w: deskW, h: deskH, reset: true }, demos[demo], `${winW}x${winH} window on ${deskW}x${deskH}`);
}

// Night Shift warm color cast (R*1.12, G*0.92, B*0.58)
{
  const g0 = scale(demos[0], 1920, 1080);
  const warm = Buffer.alloc(g0.rgba.length);
  for (let i = 0; i < warm.length; i += 4) {
    warm[i] = Math.min(255, Math.round(g0.rgba[i] * 1.12));
    warm[i + 1] = Math.min(255, Math.round(g0.rgba[i + 1] * 0.92));
    warm[i + 2] = Math.min(255, Math.round(g0.rgba[i + 2] * 0.58));
    warm[i + 3] = 255;
  }
  const detWarm = recognizeCards(warm, g0.w, g0.h, cards);
  assert.deepEqual(detWarm.reading, demos[0].reading, "night shift warm cast cards");
}
console.log("[PASS] chrome bars, 4:3 bordered + floating window, night-shift, portrait/dimmed/touching scores, ultrawide inset HUD, hover/dim hands");
