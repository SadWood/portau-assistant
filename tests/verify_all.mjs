// Offline regression suite for Portau Assistant. No screenshots, no network, no Python needed.
//   node tests/verify_all.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { PATCH_FLOATS, PATCH_H, PATCH_W, SHARED_HAND_QUADS, cardPatchChanged, detectSingleTradeZone, detectViewport, ourHandQuads } from "../extension/src/geometry.js";
import { loadFloat16Model } from "../extension/src/cnn.js";
import { recognizeCards, recognizeMeta, constrainedDecode21, decodeBoardSlot, decodeScoreRegion, fuseDetailedReadings, hasJackCorner, hasJackCorners } from "../extension/src/recognizer.js";
import {
  MatchStateMachine,
  validateConservation,
  validateConservationIssue,
  fuseReadings,
  hasKnownConflict,
  describeWaitSlots,
  followDecision,
  recoverSameMatchBoardRanks,
} from "../extension/src/state_machine.js";
import {
  searchPortauV2,
  searchReadingV2,
  scoreAwareRolloutAction,
  PortauPosition,
  isCloseTieRecommendation,
  explainSearchRecommendation,
  shortVoicePrompt,
  visibleAlternativeOptions,
  formatActionLabel,
} from "../extension/src/search_engine.js";
import { MatchRecorder } from "../extension/src/recorder.js";
import {
  DICTIONARIES,
  REASON_KEYS,
  CONTRACT_LANG,
  SUPPORTED_LANGS,
  actionText,
  reasonText,
  voiceText,
  normalizeLang,
  msg,
  resolve,
  t,
  applyStatic,
  getLang,
  setLang,
} from "../extension/src/i18n.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const EXT_ROOT = path.join(REPO_ROOT, "extension");
const CJK = /[㐀-鿿]/;

function loadModelPair(relJson, relBin) {
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, relJson), "utf8"));
  const bin = fs.readFileSync(path.join(EXT_ROOT, relBin));
  return loadFloat16Model(manifest, bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength));
}

function loadAssets() {
  return {
    cardModel: loadModelPair("assets/card_model.json", "assets/card_model.bin"),
    digitModel: loadModelPair("assets/digit_model.json", "assets/digit_model.bin"),
    uiModel: loadModelPair("assets/ui_model.json", "assets/ui_model.bin"),
  };
}

function listFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === ".git" || ent.name === "node_modules") continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) listFiles(p, out);
    else out.push(p);
  }
  return out;
}
const rel = (p) => path.relative(REPO_ROOT, p).split(path.sep).join("/");

// ---------------------------------------------------------------------------
// Models load and stay quiet on blank input (no private screenshots are shipped)
// ---------------------------------------------------------------------------
function testModelsAndNegatives({ cardModel, digitModel, uiModel }) {
  const solid = (w, h, val) => {
    const arr = new Uint8Array(w * h * 4);
    for (let i = 0; i < arr.length; i += 4) arr[i] = arr[i + 1] = arr[i + 2] = val, arr[i + 3] = 255;
    return arr;
  };
  const noise = (w, h) => {
    const arr = new Uint8Array(w * h * 4);
    let s = 0x12345678 >>> 0;
    for (let i = 0; i < arr.length; i += 4) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      arr[i] = s & 0xff;
      arr[i + 1] = (s >>> 8) & 0xff;
      arr[i + 2] = (s >>> 16) & 0xff;
      arr[i + 3] = 255;
    }
    return arr;
  };
  const negatives = [
    { name: "black_1280x720", w: 1280, h: 720, rgba: solid(1280, 720, 0) },
    { name: "gray_1920x1080", w: 1920, h: 1080, rgba: solid(1920, 1080, 140) },
    { name: "noise_2048x1192", w: 2048, h: 1192, rgba: noise(2048, 1192) },
  ];
  for (const neg of negatives) {
    const det = recognizeCards(neg.rgba, neg.w, neg.h, cardModel);
    const meta = recognizeMeta(neg.rgba, neg.w, neg.h, det.reading, digitModel, det.viewport, uiModel);
    assert.equal(meta.inGame, false, `${neg.name}: false inGame`);
    assert.equal(meta.settlement, null, `${neg.name}: false settlement`);
  }
  console.log(`[PASS] 3 offline models load; ${negatives.length}/${negatives.length} blank/noise frames produce no false match`);
}

// A wide game centers the cards but keeps the scores beside the left edge.
// Draw two-digit scores with a small test font, using the real digit model.
function testWindowScores({ digitModel }) {
  const glyphs = {
    1: ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
    7: ["11111", "00001", "00010", "00100", "00100", "01000", "01000"],
    8: ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  };
  for (const [extra, border, top, bottom] of [[104, 0, 0, 0], [104, 12, 20, 40], [0, 52, 0, 0]]) {
    const w = 2048 + extra + 2 * border, h = 1152 + top + bottom;
    const rgba = new Uint8Array(w * h * 4).fill(230);
    for (let y = top; y < top + 1152; y++) {
      rgba.fill(0, y * w * 4, (y + 1) * w * 4);
      rgba.fill(35, (y * w + border) * 4, ((y + 1) * w - border) * 4);
    }
    for (const [y, digits] of [[143, "17"], [797, "18"]]) {
      [...digits].forEach((digit, i) => glyphs[digit].forEach((row, r) => {
        for (let c = 0; c < row.length; c++) {
          if (row[c] === "0") continue;
          for (let k = 0; k < 3; k++) {
            const offset = ((top + y + 3 * r + k) * w + border + 145 + 18 * i + 3 * c) * 4;
            rgba.fill(245, offset, offset + 12);
          }
        }
      }));
    }
    const vp = detectViewport(rgba, w, h);
    assert.deepEqual([vp.x, vp.y, vp.w, vp.h], [border + extra / 2, top, 2048, 1152]);
    const meta = recognizeMeta(rgba, w, h, null, digitModel, vp);
    assert.deepEqual([meta.theirScore, meta.ourScore], [17, 18], `game width ${w}, border ${border}`);
    assert.ok(meta.minDigitConfidence > 0.90);
  }

  // English POINT / POINTS suffix scores, k=4 hand shift geometry, and 3D single-trade zone detection
  {
    const enGlyphs = {
      ...glyphs,
      P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
      O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
      I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
      N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
      T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
      S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
    };
    const W = 2048, H = 1152;
    const rgbaEn = new Uint8Array(W * H * 4);
    for (let i = 0; i < rgbaEn.length; i += 4) {
      rgbaEn[i] = 28; rgbaEn[i + 1] = 28; rgbaEn[i + 2] = 32; rgbaEn[i + 3] = 255;
    }
    const drawWord = (xStart, yStart, text) => {
      let cx = xStart;
      for (const ch of text) {
        if (ch === " ") { cx += 10; continue; }
        const g = enGlyphs[ch];
        g.forEach((row, r) => {
          for (let c = 0; c < row.length; c++) {
            if (row[c] === "0") continue;
            for (let dy = 0; dy < 2; dy++) {
              for (let dx = 0; dx < 2; dx++) {
                const off = ((yStart + r * 2 + dy) * W + cx + c * 2 + dx) * 4;
                rgbaEn[off] = rgbaEn[off + 1] = rgbaEn[off + 2] = 245;
              }
            }
          }
        });
        cx += 12;
      }
    };
    drawWord(116, 150, "17 POINTS");
    drawWord(116, 804, "8 POINT");
    const vp = { x: 0, y: 0, w: W, h: H };
    assert.equal(decodeScoreRegion(rgbaEn, W, H, vp, 168, digitModel, false).score, 17, "English POINTS score");
    assert.equal(decodeScoreRegion(rgbaEn, W, H, vp, 822, digitModel, false).score, 8, "English POINT score");

    assert.deepEqual(ourHandQuads(4).map((q) => q[0]), [722, 895, 1068, 1241], "k=4 locked hand geometry");
    assert.equal(detectSingleTradeZone(rgbaEn, W, H, vp), false, "dark table has no single-trade dropzone");
    for (let y = 820; y < 840; y++) {
      for (let x = 1660; x < 1770; x++) {
        const off = (y * W + x) * 4;
        rgbaEn[off] = 150; rgbaEn[off + 1] = 120; rgbaEn[off + 2] = 120;
      }
    }
    assert.equal(detectSingleTradeZone(rgbaEn, W, H, vp), true, "lit dropzone border detected");
  }
  console.log("[PASS] two-digit, English POINT(S) scores, k=4 geometry and single-trade dropzone");
}

// ---------------------------------------------------------------------------
// Strategy regression, golden vectors (41), state machine + recorder
// ---------------------------------------------------------------------------

function testSearchV2Parity() {
  // A one-slot endgame where closing the board either loses or draws.
  const r2 = { board: ["A", "2", "3", "4", "5", "*", "7", "8", "9", "10", "J", ".", "K"], ours: ["6", "Q", "2", "4"], theirs: ["7", "8", "9", "10"] };
  const pos2Loss = PortauPosition.read(r2, 18, 26, [], 4, 4);
  assert.equal(scoreAwareRolloutAction(pos2Loss).kind, "reclaim");
  const opts2Loss = searchPortauV2(pos2Loss, 256);
  assert.equal(opts2Loss[0].isExact, true);
  assert.equal(opts2Loss[0].meanWinShare, 0);
  const losingClose2a = opts2Loss.find(({ action }) => action.kind === "play" && action.card === 11 && action.slot === 11);
  assert.equal(losingClose2a?.isExact, true);
  assert.equal(losingClose2a.meanWinShare, 0);
  const pos2Tie = PortauPosition.read(r2, 18, 25, [], 4, 4);
  const opts2Tie = searchPortauV2(pos2Tie, 256);
  assert.equal(opts2Tie[0].isExact, true);
  assert.equal(opts2Tie[0].label, "出Q → Q 位");
  assert.ok(Math.abs(opts2Tie[0].meanWinShare - 0.5) < 1e-6);

  // Four Jokers are legal across the board and hands. A fifth cannot be dealt.
  const fourJokers = {
    board: ["A", "*", "3", "4", "*", "6", "7", "8", "9", "10", "J", "Q", "."],
    ours: ["2", "Joker", "8", "K"],
    theirs: ["Joker", "4", "Q", "10"],
  };
  assert.ok(searchReadingV2(fourJokers, 11, 14, [], null, 4, 64).length > 0);
  const fiveJokers = { ...fourJokers, board: ["*", ...fourJokers.board.slice(1)] };
  assert.equal(searchReadingV2(fiveJokers, 11, 14, [], null, 4, 64).length, 0);

  // Generic player search still respects trade locks and the full-hand exchange rule.
  const blockedHand = { ...fourJokers, board: ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "."], ours: ["2", "9", "J", "5"] };
  const lockedPosition = PortauPosition.read(blockedHand, 11, 14, [0, 1], 2, 4);
  assert.ok(!lockedPosition.actions().some(a => a.kind === "tradeAll"));
  assert.ok(searchPortauV2(lockedPosition, 16).every(({ action }) => action.kind === "tradeOne" && action.index >= 2));
  const spentTrades = PortauPosition.read(blockedHand, 11, 14, [0, 1, 2, 3], 0, 4);
  assert.deepEqual(spentTrades.actions(), [{ kind: "tradeAll" }]);

  const r8 = { board: [".", ".", "3", ".", ".", "6", ".", ".", ".", "10", ".", "Q", "."], ours: ["A", "4", "8", "Joker"], theirs: ["2", "7", "J", "K"] };
  const t0 = performance.now();
  const opts8 = searchReadingV2(r8, 8, 9, [], null, 4, 256);
  const dt = performance.now() - t0;
  assert.ok(opts8.length >= 12 && dt < 400, `Search latency too slow: ${dt} ms`);

  for (const option of [...opts8, ...opts2Loss]) {
    assert.deepEqual(option.scenarios.map(scenario => scenario.model), ["tactical"]);
    assert.equal(option.meanWinShare, option.scenarios[0].winShare);
  }

  console.log(`[PASS] strategy regression: endgame, Joker limits, trade locks and search weighting (12-action search took ${dt.toFixed(1)} ms)`);
}

function testGoldenVectors() {
  const goldenPath = path.join(__dirname, "golden-vectors.json");
  assert.ok(fs.existsSync(goldenPath), `Missing golden vectors at ${goldenPath}`);
  const golden = JSON.parse(fs.readFileSync(goldenPath, "utf8"));
  assert.equal(golden.schemaVersion, 1);
  assert.equal(golden.strategyCases.length, 24);
  assert.equal(golden.stateMachineCases.length, 9);
  assert.equal(golden.constrainedDecodeCases.length, 8);

  // 1. strategyCases (24/24)
  for (const tc of golden.strategyCases) {
    const pos = PortauPosition.read(
      tc.reading,
      tc.oursScore,
      tc.theirsScore,
      tc.lockedIndices,
      tc.oursTradesLeft,
      tc.theirsTradesLeft
    );
    assert.ok(pos, `${tc.name}: failed to parse PortauPosition`);
    const opts = searchPortauV2(pos, tc.trials);
    assert.ok(opts.length > 0, `${tc.name}: empty options`);
    assert.deepEqual(opts.map((o) => o.label), tc.expectedOrderLabels, `${tc.name}: order labels mismatch`);
    assert.equal(opts[0].label, tc.expectedTopLabel, `${tc.name}: top label mismatch`);
    assert.ok(
      Math.abs(opts[0].meanWinShare - tc.expectedTopWinShare) < 1e-9,
      `${tc.name}: winShare ${opts[0].meanWinShare} !== ${tc.expectedTopWinShare}`
    );
    assert.ok(
      Math.abs(opts[0].meanMargin - tc.expectedTopMargin) < 1e-9,
      `${tc.name}: margin ${opts[0].meanMargin} !== ${tc.expectedTopMargin}`
    );
    assert.equal(opts[0].isExact, tc.expectedIsExact, `${tc.name}: isExact mismatch`);

    const exp = explainSearchRecommendation(pos, opts);
    assert.equal(isCloseTieRecommendation(opts), tc.expectedIsCloseTie, `${tc.name}: isCloseTieRecommendation mismatch`);
    assert.equal(exp.isCloseTie, tc.expectedIsCloseTie, `${tc.name}: explain.isCloseTie mismatch`);
    assert.equal(exp.reasonTag, tc.expectedReasonTag, `${tc.name}: reasonTag mismatch`);

    const voice = shortVoicePrompt(opts[0].action, tc.reading.ours, new Set(tc.lockedIndices));
    assert.equal(voice, tc.expectedVoicePrompt, `${tc.name}: shortVoicePrompt mismatch`);

    const alts = visibleAlternativeOptions(opts);
    if (tc.name === "new_19_zero_win_prefer_play_over_trade") {
      assert.deepEqual(alts.map((o) => o.label), ["用 6 换回鬼牌"], `${tc.name}: visibleAlternativeOptions should hide 0% tradeOne/tradeAll`);
    } else if (tc.name === "new_20_zero_win_no_play_prefer_tradeAll") {
      assert.deepEqual(alts, [], `${tc.name}: visibleAlternativeOptions should hide 0% tradeOne after tradeAll`);
    } else if (tc.name === "new_21_zero_win_locked_must_tradeOne") {
      assert.deepEqual(
        alts.map((o) => o.label),
        ["单换第 3 张（4）", "单换第 4 张（5）"],
        `${tc.name}: visibleAlternativeOptions should keep legal tradeOne alternatives when locked`
      );
    } else if (opts[0].meanWinShare > 0.0005 && opts.length > 3) {
      assert.equal(alts.length, 3, `${tc.name}: non-zero visibleAlternativeOptions length`);
    }
  }

  // 2. stateMachineCases (9/9)
  for (const tc of golden.stateMachineCases) {
    const sm = new MatchStateMachine();
    tc.steps.forEach((step, idx) => {
      const patches = Array.isArray(step.ourPatches)
        ? step.ourPatches.map((val) => new Float32Array(PATCH_FLOATS).fill(val))
        : [];
      const visLocks = new Set(step.visualLockedSlots ?? []);
      const res = sm.step(step.reading, step.meta, patches, visLocks);
      const tag = `${tc.name}[step ${idx}]`;
      assert.equal(res.kind, step.expectedKind, `${tag}: kind mismatch`);
      if (step.expectedKind === "committed") {
        assert.deepEqual(
          [...res.lockedSlots].sort((a, b) => a - b),
          [...step.expectedLockedSlots].sort((a, b) => a - b),
          `${tag}: lockedSlots mismatch`
        );
        assert.equal(res.isNewMatch, step.expectedIsNewMatch, `${tag}: isNewMatch mismatch`);
        assert.equal(Boolean(res.warning), step.expectedHasWarning, `${tag}: hasWarning mismatch`);
      }
    });
  }

  // Ordinary cards take the board slot's rank, even when the model splits two digits.
  const split = Object.assign(Array(15).fill(0), {5: 0.47, 7: 0.48, 13: 0.01, 14: 0.04});
  const mixed = constrainedDecode21([split], Array(13).fill(split));
  assert.deepEqual(mixed.board, ["A","2","3","4","5","6","7","8","9","10","J","Q","K"]);
  assert.equal(mixed.theirs[0], "?", "hands still need the actual rank");
  assert.ok(Math.abs(decodeBoardSlot(split, 5).p1 - 0.95) < 1e-6);

  // Changing the predicted digit alone must not split the last frame off.
  const boardFrame = (rank, normal, joker, empty) => {
    const boardProbs = Array.from({length: 13}, () => Object.assign(Array(15).fill(0), {14: 1}));
    boardProbs[5] = Object.assign(Array(15).fill(0), {[rank]: normal, 13: joker, 14: empty});
    return { boardProbs, reading: constrainedDecode21([], boardProbs) };
  };
  const uncertain = boardFrame(5, 0.70, 0, 0.30);
  const occupied = boardFrame(7, 0.98, 0, 0.02);
  assert.equal(fuseDetailedReadings([uncertain, uncertain, occupied]).board[5], "6");
  for (const other of [boardFrame(5, 0, 1, 0), boardFrame(5, 0, 0, 1)]) {
    assert.equal(fuseDetailedReadings([occupied, other]).board[5], "?", "real state conflict");
  }
  assert.equal(decodeBoardSlot(Array(15).fill(1 / 15), 5), null, "uniform noise has no card evidence");

  // 3. constrainedDecodeCases (8/8)
  for (const tc of golden.constrainedDecodeCases) {
    const got = constrainedDecode21(tc.handProbs, tc.boardProbs);
    assert.deepEqual(got, tc.expectedReading, `${tc.name}: constrainedDecode21 mismatch`);
  }

  // Board K slot (index 12) from a live frame: K 0.65 with Q 0.15 used to stay "?".
  // Q cannot sit on the K slot, so its look-alike mass must count for K.
  const liveKSlot = [0.0119, 0.0169, 0.0139, 0.0182, 0.0144, 0.0177, 0.0142, 0.016, 0.0165, 0.0162, 0.0112, 0.1459, 0.6493, 0.0218, 0.0159];
  assert.equal(decodeBoardSlot(liveKSlot, 12)?.c1, 12, "board K slot with Q look-alike mass should decode as K");
  // Folding must not turn an empty-leaning face slot into a card.
  const emptyLeaningKSlot = [0.003, 0.003, 0.003, 0.003, 0.003, 0.003, 0.003, 0.003, 0.003, 0.003, 0.0, 0.3, 0.25, 0.02, 0.4];
  assert.equal(decodeBoardSlot(emptyLeaningKSlot, 12), null, "empty-leaning K slot should stay unknown");
  // On the 5 slot this same normal card must be a 5.
  assert.equal(decodeBoardSlot(liveKSlot, 4)?.c1, 4, "ordinary cards take the slot rank");
  // Diffuse 13-class noise must not block a clear board Joker on slot 0.
  const diffuseJoker = [...Array(13).fill(0.025), 0.62, 0.055];
  assert.equal(decodeBoardSlot(diffuseJoker, 0)?.c1, 13, "diffuse-noise board Joker should decode as Joker");
  const conflictJoker = [0.20, ...Array(12).fill(0.015), 0.60, 0.02];
  assert.equal(decodeBoardSlot(conflictJoker, 0), null, "Joker with real ordinary rank conflict must stay unknown");
  const emptyLeaningJoker = [...Array(13).fill(0.015), 0.60, 0.205];
  assert.equal(decodeBoardSlot(emptyLeaningJoker, 0), null, "empty-leaning Joker must stay unknown");
  console.log("[PASS] board slots use occupancy and Joker status, hands keep rank identity");

  console.log(
    `[PASS] golden vectors: strategy ${golden.strategyCases.length}/24, stateMachine ${golden.stateMachineCases.length}/9, constrainedDecode ${golden.constrainedDecodeCases.length}/8 (41/41)`
  );
}

function testStateMachineAndRecorder() {
  const sm = new MatchStateMachine();
  const r0 = { board: ["A", ".", ".", "4", ".", ".", "7", ".", ".", ".", "J", "*", "K"], ours: ["2", "Q", "8", "J"], theirs: ["10", "5", "9", "8"] };
  const m0 = { inGame: true, ourScore: 10, theirScore: 8, turn: "ours" };
  const s0 = sm.step(r0, m0);
  assert.equal(s0.kind, "committed");

  const rBad = { ...r0, board: [".", ...r0.board.slice(1)] };
  assert.equal(sm.step(rBad, m0).kind, "ignored");

  const rTrade = { ...r0, ours: ["Q", "8", "J", "5"] };
  const sTrade = sm.step(rTrade, { ...m0, ourScore: 9 });
  assert.equal(sTrade.kind, "committed");
  assert.deepEqual([...sTrade.lockedSlots], [3]);

  const sm2 = new MatchStateMachine();
  const rFull = { board: ["A", "2", "3", "*", "5", "6", "7", "8", "9", "10", "J", "Q", "."], ours: ["9", "A", "5", "10"], theirs: ["3", "2", "Q", "K"] };
  assert.equal(sm2.step(rFull, { inGame: true, ourScore: 26, theirScore: 20, turn: "ours" }).kind, "committed");
  const rNextMatch = { board: [".", "2", ".", "4", ".", ".", "7", ".", ".", ".", ".", ".", "."], ours: ["A", "5", "9", "10"], theirs: ["3", "6", "Q", "K"] };
  const sNextMatch = sm2.step(rNextMatch, { inGame: true, ourScore: 2, theirScore: 4, turn: "ours" });
  assert.equal(sNextMatch.kind, "committed");
  assert.equal(sNextMatch.isNewMatch, true);

  // Opening-to-opening transition at 0-0 with the same single board card (e.g. both deals start with A).
  const smZero = new MatchStateMachine();
  const rOpen0 = { board: ["A", ...Array(12).fill(".")], ours: ["7", "K", "2", "A"], theirs: ["K", "Q", "8", "9"] };
  const rOpen1 = { board: ["A", ...Array(12).fill(".")], ours: ["A", "10", "2", "6"], theirs: ["Q", "2", "Joker", "J"] };
  const mZeroTheirs = { inGame: true, ourScore: 0, theirScore: 0, turn: "theirs" };
  const mZeroOurs = { inGame: true, ourScore: 0, theirScore: 0, turn: "ours" };
  assert.equal(smZero.step(rOpen0, mZeroTheirs).kind, "committed");
  const zeroRec = new MatchRecorder();
  zeroRec.recordStep({ reading: rOpen0, meta: mZeroTheirs, lockedSlots: [], minConfidence: 0.9 });
  // A legal full exchange by theirs alone must NOT reset the match.
  const sOnlyTheirsChanged = smZero.step({ ...rOpen0, theirs: ["Q", "2", "Joker", "J"] }, mZeroOurs);
  assert.equal(sOnlyTheirsChanged.kind, "committed");
  assert.equal(sOnlyTheirsChanged.isNewMatch, false);
  // Both hands changing at 0-0 must reset the match and start a fresh recorder trajectory.
  const smZeroSameOpen = new MatchStateMachine();
  assert.equal(smZeroSameOpen.step(rOpen0, mZeroTheirs).kind, "committed");
  const sBothHandsChanged = smZeroSameOpen.step(rOpen1, mZeroOurs);
  assert.equal(sBothHandsChanged.kind, "committed");
  assert.equal(sBothHandsChanged.isNewMatch, true);
  assert.equal(zeroRec.startsTrajectory(rOpen1, sBothHandsChanged.isNewMatch), true);
  // Different single opening card at 0-0 must also reset the match.
  const smZeroDiffBoard = new MatchStateMachine();
  assert.equal(smZeroDiffBoard.step(rOpen0, mZeroTheirs).kind, "committed");
  const rOpenDiff = { board: [".", ".", ".", ".", "5", ...Array(8).fill(".")], ours: ["7", "K", "2", "A"], theirs: ["K", "Q", "8", "9"] };
  const sDiffBoard = smZeroDiffBoard.step(rOpenDiff, mZeroTheirs);
  assert.equal(sDiffBoard.kind, "committed");
  assert.equal(sDiffBoard.isNewMatch, true);

  const basePatch = new Float32Array(2000).fill(0.5);
  const softDrift = new Float32Array(2000).fill(0.508);
  const localizedDiff = new Float32Array(2000).fill(0.5);
  for (let i = 0; i < 40; i++) localizedDiff[i] = 0.75;
  assert.equal(cardPatchChanged(basePatch, softDrift), false);
  assert.equal(cardPatchChanged(basePatch, localizedDiff), true);

  assert.equal(followDecision([r0, r0, r0], null), "update");
  assert.equal(followDecision([r0, r0, r0], r0), "unchanged");
  assert.equal(hasKnownConflict([r0, r0, { ...r0, ours: ["K", "Q", "8", "J"] }]), true);
  assert.deepEqual(fuseReadings([r0, r0, r0]), r0);

  const rec = new MatchRecorder();
  const idx0 = rec.recordStep({ reading: r0, meta: m0, lockedSlots: [], minConfidence: 0.96 });
  rec.attachAdvice({ searchAction: "单换第 1 张（2）", searchImmediate: -1, searchWinPct: 68 }, idx0);
  rec.recordStep({ reading: rTrade, meta: { ...m0, ourScore: 9 }, lockedSlots: [3], minConfidence: 0.95 });
  rec.recordStep({
    reading: { ...rTrade, board: ["A", "2", ".", "4", ".", ".", "7", ".", ".", ".", "J", "*", "K"], ours: ["Q", "8", "J", "4"] },
    meta: { inGame: true, ourScore: 11, theirScore: 8, turn: "theirs" },
    lockedSlots: [],
    minConfidence: 0.97,
  });
  assert.equal(rec.steps[0].inferredActor, "ours");
  assert.equal(rec.steps[0].inferredNextAction, "单换第 1 张（2）");
  assert.equal(rec.steps[0].followedSearch, true);
  const out = rec.buildReport({ trigger: "manual" });
  assert.ok(out.markdownText.includes("波陶对局复盘") && out.jsonText.includes('"schemaVersion": 2'));

  const conflictInfo = describeWaitSlots([
    { ...r0, ours: ["2", "3", "8", "J"] },
    { ...r0, ours: ["2", "5", "8", "J"], board: [...r0.board.slice(0, 12), "?"] },
    { ...r0, ours: ["2", "5", "8", "J"] },
  ]);
  assert.deepEqual(conflictInfo.conflicts, ["我方第2张(3/5)"]);
  assert.equal(conflictInfo.summary, "我方第2张(3/5)");

  const unknownInfo = describeWaitSlots([
    { ...r0, board: [...r0.board.slice(0, 12), "?"] },
    { ...r0, board: [...r0.board.slice(0, 12), "?"] },
    r0,
  ]);
  assert.deepEqual(unknownInfo.unknowns, ["桌面K"]);
  assert.equal(unknownInfo.summary, "桌面K");

  // recoverSameMatchBoardRanks: same-match continuity & cross-match / conservation guardrails
  const prevSnap = { reading: r0, ourScore: 10, theirScore: 8, turn: "ours" };
  const emptyProbsLow = Array(13).fill(0.05);
  const jokerProbsLow = Array(13).fill(0.05);
  const rOccluded = {
    ...r0,
    board: ["?", ".", ".", "4", ".", ".", "7", ".", ".", ".", "J", "?", "K"],
  };
  const recovered = recoverSameMatchBoardRanks(
    rOccluded,
    emptyProbsLow,
    [...jokerProbsLow.slice(0, 11), 0.80, 0.05],
    prevSnap,
    { inGame: true, ourScore: 10, theirScore: 8 }
  );
  assert.equal(recovered.board[0], "A", "Should recover occluded fixed rank A from same-match snapshot");
  assert.equal(recovered.board[11], "?", "Must not recover Joker slot (*) as a fixed rank");

  // Guardrail 1: score reset 0:0
  assert.deepEqual(
    recoverSameMatchBoardRanks(rOccluded, emptyProbsLow, jokerProbsLow, prevSnap, { inGame: true, ourScore: 0, theirScore: 0 }),
    rOccluded
  );
  // Guardrail 2: score shrank by >= 5
  assert.deepEqual(
    recoverSameMatchBoardRanks(rOccluded, emptyProbsLow, jokerProbsLow, prevSnap, { inGame: true, ourScore: 5, theirScore: 8 }),
    rOccluded
  );
  // Guardrail 3: previously filled board slot became "." or high empty prob >= 0.35
  const rBoardCleared = { ...rOccluded, board: ["?", ".", ".", ".", ...rOccluded.board.slice(4)] };
  assert.deepEqual(
    recoverSameMatchBoardRanks(rBoardCleared, emptyProbsLow, jokerProbsLow, prevSnap, m0),
    rBoardCleared
  );
  const emptyProbsHighOn3 = emptyProbsLow.map((v, i) => (i === 3 ? 0.36 : v));
  assert.deepEqual(
    recoverSameMatchBoardRanks(rOccluded, emptyProbsHighOn3, jokerProbsLow, prevSnap, m0),
    rOccluded
  );
  // Guardrail 4: too few known filled board slots (< max(1, prevFilled - 2))
  const rTooFew = { ...r0, board: ["?", ".", ".", "?", ".", ".", "?", ".", ".", ".", "J", "?", "K"] };
  assert.deepEqual(
    recoverSameMatchBoardRanks(rTooFew, emptyProbsLow, jokerProbsLow, prevSnap, m0),
    rTooFew
  );
  // Guardrail 5: conservation limit (4 Aces already present -> must not recover a 5th A)
  const rFourAces = { ...rOccluded, ours: ["A", "A", "A", "J"], theirs: ["A", "5", "9", "8"] };
  assert.deepEqual(
    recoverSameMatchBoardRanks(rFourAces, emptyProbsLow, jokerProbsLow, prevSnap, m0),
    rFourAces
  );
  // Guardrail 6: occluded slot's own emptyProb >= 0.30 or jokerProb >= 0.40
  const emptyProbsHighOn0 = emptyProbsLow.map((v, i) => (i === 0 ? 0.31 : v));
  assert.deepEqual(
    recoverSameMatchBoardRanks(rOccluded, emptyProbsHighOn0, jokerProbsLow, prevSnap, m0),
    rOccluded
  );
  const jokerProbsHighOn0 = jokerProbsLow.map((v, i) => (i === 0 ? 0.41 : v));
  assert.deepEqual(
    recoverSameMatchBoardRanks(rOccluded, emptyProbsLow, jokerProbsHighOn0, prevSnap, m0),
    rOccluded
  );

  console.log("[PASS] state machine + match recorder");
}

// ---------------------------------------------------------------------------
// i18n: dictionaries, actions, reasons, voice, engine contract, no-hardcoded-text
// ---------------------------------------------------------------------------
const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

function testI18n() {
  const [zh, en] = [DICTIONARIES["zh-CN"], DICTIONARIES.en];
  assert.deepEqual(SUPPORTED_LANGS, ["zh-CN", "en"]);
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort(), "zh-CN and en dictionaries must have identical keys");

  for (const key of Object.keys(zh)) {
    assert.ok(zh[key].trim() && en[key].trim(), `empty translation: ${key}`);
    assert.deepEqual(placeholders(zh[key]), placeholders(en[key]), `placeholder mismatch: ${key}`);
    assert.ok(!/undefined|\[object/.test(zh[key] + en[key]), `bad literal text: ${key}`);
    if (key !== "lang.title" && key !== "voice.lang") {
      assert.ok(!CJK.test(en[key]), `English entry contains Chinese: ${key}`);
    }
    // every key renders with sample params, leaving nothing unresolved
    const params = Object.fromEntries(placeholders(zh[key]).map((p) => [p, "X"]));
    for (const lang of SUPPORTED_LANGS) {
      const out = t(key, params, lang);
      assert.ok(!/\{\w+\}|undefined/.test(out), `unresolved text in ${lang}:${key} -> ${out}`);
    }
  }
  assert.equal(zh["voice.lang"], "zh-CN");
  assert.equal(en["voice.lang"], "en-US");

  // 21 tactical reasons, both languages, distinct per language
  assert.equal(REASON_KEYS.length, 21);
  for (const key of REASON_KEYS) {
    const [a, b] = [reasonText(key, "zh-CN"), reasonText(key, "en")];
    assert.ok(a && b && a !== b && CJK.test(a) && !CJK.test(b), `reason ${key}: ${a} / ${b}`);
  }
  assert.equal(reasonText("", "en"), "");

  // Close-call badge and the four headline actions
  assert.equal(t("hero.tie", {}, "zh-CN"), "两手均可");
  assert.equal(t("hero.tie", {}, "en"), "Close Call");
  for (const [kind, zhTag, enTag] of [["play", "出", "Play"], ["reclaim", "收鬼", "Joker"], ["tradeOne", "单换", "Trade"], ["tradeAll", "全换", "All"]]) {
    assert.equal(t(`tag.${kind}`, {}, "zh-CN"), zhTag);
    assert.equal(t(`tag.${kind}`, {}, "en"), enTag);
    assert.ok(zh[`hero.badge.${kind}`] && en[`hero.badge.${kind}`]);
  }

  // Every engine action renders in both languages without holes
  const cards = [...Array(14).keys()]; // 0..12 ranks, 13 Joker
  const actions = [{ kind: "tradeAll" }];
  for (let slot = 0; slot < 13; slot++) {
    actions.push({ kind: "reclaim", slot });
    for (const card of cards) actions.push({ kind: "play", card, slot });
  }
  for (let index = 0; index < 4; index++) for (const card of cards) actions.push({ kind: "tradeOne", index, card });
  const hand = ["A", "K", "Joker", "7"];
  for (const a of actions) {
    const [label, en_] = [actionText(a, "zh-CN"), actionText(a, "en")];
    assert.ok(label && en_ && !/undefined|\{/.test(label + en_), JSON.stringify(a));
    assert.ok(CJK.test(label) && !CJK.test(en_), JSON.stringify(a));
    assert.equal(formatActionLabel(a), label, "contract label must equal zh-CN display");
    const [vz, ve] = [voiceText(a, hand, new Set(), "zh-CN"), voiceText(a, hand, new Set([0]), "en")];
    assert.ok(vz && ve && !/undefined|\{/.test(vz + ve) && !CJK.test(ve), JSON.stringify(a));
  }
  assert.equal(actionText({ kind: "play", card: 12, slot: 12 }, "en"), "Play K → K slot");
  assert.equal(actionText({ kind: "play", card: 13, slot: 7 }, "en"), "Play Joker → 8 slot");
  assert.equal(voiceText({ kind: "play", card: 0, slot: 0 }, ["A", "2", "3", "4"], new Set(), "en"), "Card 1: Ace to Ace");

  // Engine output is independent of the UI language: explicit lang in, deterministic text out
  setLang("en", { persist: false });
  const r = { board: ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "."], ours: ["2", "K", "5", "J"], theirs: ["A", "6", "8", "Q"] };
  const opts = searchReadingV2(r, 13, 9, [], null, 4, 64);
  assert.equal(opts[0].label, "出K → K 位", "labels are contract strings, never UI-language dependent");
  const pos = PortauPosition.read(r, 13, 9, [], 4, 4);
  const exp = explainSearchRecommendation(pos, opts);
  assert.equal(exp.reasonKey, "winningFinish");
  assert.equal(exp.reasonTag, "收官争胜");
  assert.equal(explainSearchRecommendation(pos, opts, "en").reasonTag, "Go for the win");
  assert.equal(shortVoicePrompt(opts[0].action, r.ours, new Set(), "en"), "Card 2: King to King");
  assert.equal(getLang(), "en");
  setLang("zh-CN", { persist: false });
  assert.equal(t("btn.share"), "选择游戏窗口");
  setLang("en", { persist: false });
  assert.equal(t("btn.share"), "Pick game window");

  // Language detection: zh* -> Simplified Chinese, everything else -> English
  for (const [raw, want] of [["zh-CN", "zh-CN"], ["zh-TW", "zh-CN"], ["zh", "zh-CN"], ["en-US", "en"], ["fr", "en"], ["ja-JP", "en"]]) {
    assert.equal(normalizeLang(raw), want, raw);
  }
  assert.equal(normalizeLang(""), null);

  // Deferred messages resolve recursively and per language
  const spec = msg("status.editConsFailed", { edit: msg("edit.manual"), err: msg("cons.jokerMax", { count: 5 }) });
  assert.equal(resolve(spec, "en"), "Cards edited in the manual panel · Card count check failed: 5 Jokers found (max 4)");
  assert.ok(CJK.test(resolve(spec, "zh-CN")));
  assert.equal(resolve((lang) => lang, "en"), "en");

  // DOM binding: data-i18n / -title / -aria / -placeholder
  const mk = (data) => ({ dataset: data, textContent: "", title: "", attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } });
  const els = {
    text: mk({ i18n: "btn.bindDirBound", i18nParams: JSON.stringify({ name: "Reviews" }) }),
    title: mk({ i18nTitle: "btn.compactTitle" }),
    aria: mk({ i18nAria: "pop.closeAria" }),
    ph: mk({ i18nPlaceholder: "drawer.lockedPlaceholder" }),
  };
  const fakeRoot = {
    querySelectorAll: (sel) => ({
      "[data-i18n]": [els.text],
      "[data-i18n-title]": [els.title],
      "[data-i18n-aria]": [els.aria],
      "[data-i18n-placeholder]": [els.ph],
    })[sel] ?? [],
  };
  applyStatic(fakeRoot, "en");
  assert.equal(els.text.textContent, "Linked: Reviews");
  assert.equal(els.title.title, "Switch between mini capsule and full panel (C)");
  assert.equal(els.aria.attrs["aria-label"], "Close card picker");
  assert.equal(els.ph.attrs.placeholder, "Auto if empty");
  applyStatic(fakeRoot, "zh-CN");
  assert.equal(els.text.textContent, "已绑：Reviews");

  console.log(
    `[PASS] i18n: ${Object.keys(zh).length} keys identical in zh-CN/en, 21/21 reasons, ${actions.length} actions x 2 languages, voice zh-CN/en-US, no "undefined"`
  );
}

function testGoldenLocalization() {
  const golden = JSON.parse(fs.readFileSync(path.join(__dirname, "golden-vectors.json"), "utf8"));
  let checked = 0;
  for (const tc of golden.strategyCases) {
    const pos = PortauPosition.read(tc.reading, tc.oursScore, tc.theirsScore, tc.lockedIndices, tc.oursTradesLeft, tc.theirsTradesLeft);
    const opts = searchPortauV2(pos, tc.trials);
    const top = opts[0];
    const exp = explainSearchRecommendation(pos, opts);
    // contract text (golden) == zh-CN display; the English rendering of the same decision is complete
    assert.equal(actionText(top.action, "zh-CN"), tc.expectedTopLabel, tc.name);
    assert.equal(reasonText(exp.reasonKey, "zh-CN"), tc.expectedReasonTag, tc.name);
    assert.equal(voiceText(top.action, tc.reading.ours, new Set(tc.lockedIndices), "zh-CN"), tc.expectedVoicePrompt, tc.name);
    for (const text of [actionText(top.action, "en"), reasonText(exp.reasonKey, "en"), voiceText(top.action, tc.reading.ours, new Set(tc.lockedIndices), "en")]) {
      assert.ok(text && !CJK.test(text) && !/undefined|\{/.test(text), `${tc.name}: ${text}`);
    }
    checked++;
  }
  console.log(`[PASS] golden strategy cases render in both languages (${checked}/${golden.strategyCases.length}); zh-CN text equals golden strings`);
}

function testLocalizedMessagesAndReports() {
  // State machine messages (all seven card-count failures) are localizable and keep a stable zh-CN default
  const base = { board: ["A", ".", ".", "4", ".", ".", "7", ".", ".", ".", "J", "*", "K"], ours: ["2", "Q", "8", "J"], theirs: ["10", "5", "9", "8"] };
  const bad = [
    ["cons.count", { ...base, ours: ["2", "Q"] }],
    ["cons.unknown", { ...base, ours: ["2", "Q", "8", "?"] }],
    ["cons.emptyBoard", { ...base, board: Array(13).fill(".") }],
    ["cons.illegalRank", { ...base, board: ["2", ...base.board.slice(1)] }],
    ["cons.illegalHand", { ...base, ours: ["2", "Q", "8", "Z"] }],
    ["cons.rankMax", { ...base, ours: ["2", "2", "2", "2"], theirs: ["2", "5", "9", "8"] }],
    ["cons.jokerMax", { ...base, ours: ["Joker", "Joker", "Joker", "Joker"] }],
  ];
  for (const [key, reading] of bad) {
    const issue = validateConservationIssue(reading);
    assert.equal(issue?.key, key, key);
    const [zh, en] = [validateConservation(reading), validateConservation(reading, "en")];
    assert.ok(CJK.test(zh) && !CJK.test(en) && !/undefined|\{/.test(en), `${key}: ${zh} / ${en}`);
  }
  assert.equal(validateConservation(base), null);

  const sm = new MatchStateMachine();
  const ignored = sm.step(base, { inGame: false, ourScore: 1, theirScore: 1, turn: "ours" });
  assert.equal(ignored.kind, "ignored");
  assert.equal(resolve(ignored.reasonSpec, "en"), "Not in a match");
  assert.equal(ignored.reason, "未在对局中");
  sm.step(base, { inGame: true, ourScore: 10, theirScore: 8, turn: "ours" });
  const mismatch = sm.step({ ...base, board: ["A", "2", ...base.board.slice(2)] }, { inGame: true, ourScore: 10, theirScore: 8, turn: "theirs" });
  assert.equal(mismatch.kind, "committed");
  assert.equal(mismatch.warningSpec, null, "no points change and no score change is not a mismatch");
  const sm2 = new MatchStateMachine();
  sm2.step(base, { inGame: true, ourScore: 10, theirScore: 8, turn: "ours" });
  const warn = sm2.step({ ...base, board: ["A", "2", ...base.board.slice(2)] }, { inGame: true, ourScore: 11, theirScore: 8, turn: "theirs" });
  assert.equal(warn.kind, "committed");
  assert.ok(warn.warning && warn.warningSpec?.key === "sm.scoreMismatch");
  assert.ok(!CJK.test(resolve(warn.warningSpec, "en")) && CJK.test(resolve(warn.warningSpec, "zh-CN")));

  // "Waiting for cards" hints
  const frames = [
    { ...base, ours: ["2", "3", "8", "J"] },
    { ...base, ours: ["2", "5", "8", "J"] },
    { ...base, ours: ["2", "5", "8", "J"] },
  ];
  assert.equal(describeWaitSlots(frames).summary, "我方第2张(3/5)");
  assert.equal(describeWaitSlots(frames, "en").summary, "Your card 2(3/5)");
  const many = [{ ...base, board: Array(13).fill("?") }];
  const manyZh = describeWaitSlots(many).summary;
  const manyEn = describeWaitSlots(many, "en").summary;
  assert.ok(manyZh.endsWith("等13处") && /and more \(13 total\)$/.test(manyEn), `${manyZh} / ${manyEn}`);

  // Review export: Markdown localizes, JSON keeps stable fields and adds display text
  const m0 = { inGame: true, ourScore: 10, theirScore: 8, turn: "ours" };
  const rTrade = { ...base, ours: ["Q", "8", "J", "5"] };
  const rec = new MatchRecorder();
  const i0 = rec.recordStep({ reading: base, meta: m0, lockedSlots: [], minConfidence: 0.96, warning: warn.warning, warningSpec: warn.warningSpec });
  rec.attachAdvice({ searchAction: "单换第 1 张（2）", searchActionData: { kind: "tradeOne", index: 0, card: 1 }, searchImmediate: -1, searchWinPct: 68 }, i0);
  rec.recordStep({ reading: rTrade, meta: { ...m0, ourScore: 9 }, lockedSlots: [3], minConfidence: 0.95 });
  rec.recordStep({
    reading: { ...rTrade, ours: ["Q", "8", "J", "4"] },
    meta: { inGame: true, ourScore: 11, theirScore: 8, turn: "theirs" },
    lockedSlots: [],
    minConfidence: 0.97,
  });
  rec.recordAnomaly("conflict", "stable detail", new Date(), msg("anomaly.conflict", { detail: msg("anomaly.conflictDetail", { summary: "K" }) }));
  assert.equal(rec.steps[0].inferredNextAction, "单换第 1 张（2）");
  assert.deepEqual(rec.steps[0].inferredActionData, { kind: "tradeOne", index: 0, card: 1 });
  assert.equal(rec.steps[0].followedSearch, true);

  const zhOut = rec.buildReport({ trigger: "manual", settlement: { outcome: "win", ourScore: 21, theirScore: 14, opponentName: "house" } });
  const enOut = rec.buildReport({ trigger: "auto_settlement", lang: "en", settlement: { outcome: "win", ourScore: 21, theirScore: 14, opponentName: "house" } });
  assert.ok(zhOut.markdownText.includes("波陶对局复盘（胜局）") && zhOut.markdownText.includes("庄家"));
  assert.ok(enOut.markdownText.includes("# Portau Match Review (Win)") && enOut.markdownText.includes("**Opponent**: the House"));
  assert.ok(!CJK.test(enOut.markdownText), `English review contains Chinese:\n${enOut.markdownText.split("\n").filter((l) => CJK.test(l)).join("\n")}`);
  assert.ok(enOut.markdownText.includes("Trade card 1 (2)") && enOut.markdownText.includes("(followed the tip)"));
  assert.ok(zhOut.markdownText.includes("单换第 1 张（2）") && zhOut.markdownText.includes("（采纳主推）"));
  assert.ok(enOut.markdownText.includes("Frames disagree on the cards: K"));
  const parsed = JSON.parse(enOut.jsonText);
  assert.equal(parsed.schemaVersion, 2);
  assert.equal(parsed.lang, "en");
  assert.equal(parsed.opponentName, "house");
  assert.equal(parsed.steps[0].inferredNextAction, "单换第 1 张（2）");
  assert.equal(parsed.steps[0].inferredNextActionText, "Trade card 1 (2)");
  assert.equal(parsed.steps[0].advice.searchActionText, "Trade card 1 (2)");
  assert.equal(parsed.ourTradeCount, 1);
  assert.throws(() => new MatchRecorder().buildReport({ lang: "en" }), /no match data/);
  console.log("[PASS] localized messages: state machine reasons/warnings, wait hints, Markdown + JSON review export (zh-CN / en)");
}

function testNoHardcodedText() {
  // Player-facing Chinese may only live in i18n.js, _locales/ and the language toggle glyph in app.html.
  const offenders = [];
  for (const file of listFiles(EXT_ROOT)) {
    const r = rel(file);
    if (!/\.(js|html|css|json)$/.test(r) || r.endsWith("src/i18n.js") || r.includes("_locales/") || r.includes("assets/")) continue;
    fs.readFileSync(file, "utf8").split("\n").forEach((line, i) => {
      if (CJK.test(line) && !(r.endsWith("app.html") && line.includes('id="btn-lang"'))) offenders.push(`${r}:${i + 1}: ${line.trim().slice(0, 80)}`);
    });
  }
  assert.deepEqual(offenders, [], "hard-coded Chinese outside i18n.js");

  // Keys used by the UI exist in the dictionary
  const en = DICTIONARIES.en;
  const used = new Set();
  const html = fs.readFileSync(path.join(EXT_ROOT, "app.html"), "utf8");
  for (const m of html.matchAll(/data-i18n(?:-title|-aria|-placeholder)?="([\w.]+)"/g)) used.add(m[1]);
  const appJs = fs.readFileSync(path.join(EXT_ROOT, "app.js"), "utf8");
  for (const m of appJs.matchAll(/\b(?:tr|msg|bindText)\(\s*"([\w.]+)"/g)) used.add(m[1]);
  for (const m of appJs.matchAll(/(?:i18nTitle = |label: msg\()"([\w.]+)"/g)) used.add(m[1]);
  for (const m of appJs.matchAll(/\? "([a-z]+\.[A-Za-z.]+)" : "([a-z]+\.[A-Za-z.]+)"/g)) { used.add(m[1]); used.add(m[2]); }
  for (const kind of ["play", "reclaim", "tradeOne", "tradeAll"]) { used.add(`tag.${kind}`); used.add(`hero.badge.${kind}`); }
  for (const o of ["win", "loss", "tie", "unfinished"]) { used.add(`records.${o}`); used.add(`rec.outcome.${o}`); }
  for (const o of ["win", "loss", "tie"]) used.add(`settle.${o}`);
  const missing = [...used].filter((k) => !(k in en));
  assert.deepEqual(missing, [], "i18n keys referenced by the UI but missing from the dictionary");
  assert.ok(used.size > 80, `expected the scan to find the UI keys, found ${used.size}`);
  console.log(`[PASS] no hard-coded Chinese outside i18n.js/_locales; ${used.size} UI i18n keys all defined`);
}

// ---------------------------------------------------------------------------
// Package integrity, offline guarantee, privacy and wording scans
// ---------------------------------------------------------------------------
function testExtensionIntegrity() {
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, "manifest.json"), "utf8"));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.default_locale, "en");
  assert.deepEqual(manifest.permissions, ["storage"], "extension must only ask for storage");
  assert.ok(manifest.background?.service_worker);
  const cmdDescs = Object.values(manifest.commands ?? {}).map((c) => c.description);
  for (const field of [manifest.name, manifest.description, manifest.action?.default_title, ...cmdDescs]) {
    assert.match(field, /^__MSG_\w+__$/, `manifest field must use a locale message: ${field}`);
    for (const dir of ["en", "zh_CN"]) {
      const messages = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, "_locales", dir, "messages.json"), "utf8"));
      const name = field.slice(6, -2);
      assert.ok(messages[name]?.message, `_locales/${dir} missing ${name}`);
      if (name === "extDescription") assert.ok(messages[name].message.length <= 132, "Chrome limits descriptions to 132 characters");
    }
  }
  const en = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, "_locales/en/messages.json"), "utf8"));
  const zh = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, "_locales/zh_CN/messages.json"), "utf8"));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  assert.ok(!CJK.test(JSON.stringify(en)) && CJK.test(JSON.stringify(zh)));

  const requiredFiles = [
    "manifest.json", "_locales/en/messages.json", "_locales/zh_CN/messages.json", manifest.background.service_worker,
    "app.html", "app.css", "app.js",
    "assets/card_model.json", "assets/card_model.bin", "assets/digit_model.json", "assets/digit_model.bin", "assets/ui_model.json", "assets/ui_model.bin",
    "src/frame_source.js", "src/capture-worker.js", "src/vision.js", "src/vision-worker.js", "src/geometry.js", "src/cnn.js", "src/cnn_webgl.js", "src/recognizer.js", "src/state_machine.js", "src/search_engine.js", "src/async_search.js", "src/search-worker.js", "src/recorder.js", "src/i18n.js",
  ].map((f) => path.join("extension", f));
  requiredFiles.push("README.md", "README.zh-CN.md", "LICENSE", ".gitignore", "tests/golden-vectors.json", "tests/verify_all.mjs", "docs/media");
  for (const f of requiredFiles) assert.ok(fs.existsSync(path.join(REPO_ROOT, f)), `Missing file: ${f}`);
  // Images are only allowed as extension icons and README media; every declared icon must exist.
  for (const icon of Object.values({ ...manifest.icons, ...manifest.action.default_icon })) assert.ok(fs.existsSync(path.join(EXT_ROOT, icon)), `Missing icon: ${icon}`);

  // Every model manifest points at a .bin of the declared size
  for (const name of ["card", "digit", "ui"]) {
    const mf = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, `assets/${name}_model.json`), "utf8"));
    assert.ok(Array.isArray(mf.classes) && mf.classes.length > 2, `${name}: classes`);
    assert.ok(fs.statSync(path.join(EXT_ROOT, `assets/${name}_model.bin`)).size > 1000, `${name}: weights`);
  }

  // Syntax-check every script in the repo
  const scripts = listFiles(REPO_ROOT).filter((f) => /\.(m?js)$/.test(f));
  for (const f of scripts) execFileSync(process.execPath, ["--check", f]);

  const html = fs.readFileSync(path.join(EXT_ROOT, "app.html"), "utf8");
  for (const id of ["btn-more", "more-menu", "btn-stop-share", "btn-stage-compact", "btn-bind-dir", "btn-lang", "chk-voice", "chk-autorecord", "hero-cta", "btn-export-all", "dealer-route-detail", "mode-hint", "compact-hand-strip", "hero-reason", "hero-tie", "card-popover"]) {
    assert.ok(html.includes(`id="${id}"`), `app.html missing #${id}`);
  }
  assert.ok(html.includes('<html lang="en">'));
  const appJs = fs.readFileSync(path.join(EXT_ROOT, "app.js"), "utf8");
  for (const sym of ["COMPACT_PIP_INNER_WIDTH", "syncPipWindowSize", "measureStageInnerSize", "copyStylesToPip", "readPipChrome", "recoverSameMatchBoardRanks", "visibleAlternativeOptions", "onLangChange", "applyAllStatic"]) {
    assert.ok(appJs.includes(sym), `app.js missing ${sym}`);
  }
  const css = fs.readFileSync(path.join(EXT_ROOT, "app.css"), "utf8");
  for (const rule of ["body.is-pip.compact-pip", ".board-stage.is-compact", "overflow-y: auto;", ".btn-lang"]) {
    assert.ok(css.includes(rule), `app.css missing ${rule}`);
  }
  console.log(`[PASS] package integrity: ${requiredFiles.length} required paths, ${scripts.length} scripts pass node --check`);
}

function testOfflineAndPrivacy() {
  const files = listFiles(REPO_ROOT);
  const textFiles = files.filter((f) => /\.(m?js|json|html|css|md|txt)$/.test(f) || /(^|\/)(LICENSE|\.gitignore)$/.test(rel(f)));

  // 1. No network access anywhere in the shipped extension.
  const netPatterns = [/\bfetch\(\s*["'`]https?:/, /\bfetch\(\s*["'`]\/\//, /XMLHttpRequest/, /\bWebSocket\b/, /EventSource/, /sendBeacon/, /importScripts\(/, /\bimport\(\s*["']https?:/, /(src|href)=["']https?:/];
  const extFetchTargets = [];
  for (const f of files.filter((x) => rel(x).startsWith("extension/") && /\.(m?js|html|css)$/.test(x))) {
    const text = fs.readFileSync(f, "utf8");
    for (const re of netPatterns) assert.ok(!re.test(text), `${rel(f)} matches network pattern ${re}`);
    assert.ok(!/\burl\(\s*["']?https?:/.test(text), `${rel(f)}: remote CSS url()`);
    for (const m of text.matchAll(/\bfetch\(\s*([^)]*)\)/g)) extFetchTargets.push(m[1].trim());
  }
  assert.ok(extFetchTargets.length > 0 && extFetchTargets.every((a) => /^"assets\/(?:[\w.]+|dealer_routes\/(?:[1-9]|1[0-3])\.bin\.gz)"$/.test(a)), `fetch() may only load bundled assets: ${extFetchTargets}`);
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, "manifest.json"), "utf8"));
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.content_scripts, undefined);
  assert.equal(manifest.externally_connectable, undefined);

  // 2. Private / non-public material must not be in the repository.
  const forbiddenText = [
    /\/(?:Users|home|Applications|Volumes)\/[^/\s]+/i,
    /[a-z]:\\(?:Users|Documents and Settings)\\[^\\\s]+/i,
    /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i,
    /"reg_\d+[a-z]?_\d{6}_step\d+_/i,
  ];
  const hits = [];
  for (const f of textFiles) {
    const text = fs.readFileSync(f, "utf8");
    for (const pattern of forbiddenText) if (pattern.test(text)) hits.push(`${rel(f)} matches ${pattern}`);
  }
  assert.deepEqual(hits, [], "private-data keywords found");
  const forbiddenPaths = [/(^|\/)(?:fixtures|handoff|experiments|export_models)(\/|$)/, /__pycache__/, /\.DS_Store$/, /^(?!extension\/icons\/|docs\/media\/).*\.(png|jpe?g|webp|gif)$/i, /\.swift$/, /\.app(\/|$)/, /\.pyc$/, /README\.orig/];
  const badPaths = files.map(rel).filter((p) => forbiddenPaths.some((re) => re.test(p)));
  assert.deepEqual(badPaths, [], "private or unrelated files present");

  // 3. Player-facing text must not leak developer jargon.
  const jargon = [/FP16/i, /WebGL/i, /RGBA32F/i, /Expectimax/i, /守恒/, /Hover\s*Latch/i, /\bMV3\b/, /512\s*(局|games|rollouts)/i, /蒙特卡洛/, /Monte[- ]?Carlo/i, /4\s*鬼/, /logit|softmax|tensor/i, /simulated games|模拟\s*\{n\}\s*局|\d{3,}\s*局/];
  const playerFacing = [
    "extension/app.html", "extension/_locales/en/messages.json", "extension/_locales/zh_CN/messages.json", "README.md", "README.zh-CN.md",
  ].map((f) => [f, fs.readFileSync(path.join(REPO_ROOT, f), "utf8")]);
  playerFacing.push(["extension/src/i18n.js", fs.readFileSync(path.join(EXT_ROOT, "src/i18n.js"), "utf8")]);
  for (const [name, text] of playerFacing) {
    for (const re of jargon) assert.ok(!re.test(text), `${name}: developer jargon ${re}`);
  }
  console.log(`[PASS] offline + privacy: no network APIs, fetch() only loads bundled assets; ${textFiles.length} text files and ${files.length} paths free of private data; player-facing text has no jargon`);
}

function testJackCorners() {
  function patch(a,b,paperRGB = [0.74, 0.74, 0.74], inkRGB = [0.30, 0.30, 0.30]) {
    const result=new Float32Array(64*80*3);
    for (let c = 0; c < 3; c++) result.fill(paperRGB[c], c * 5120, (c + 1) * 5120);
    for(const [shape,rotate] of [[a,false],[b,true]]) {
      for (const [x,y] of shape) {
        const j=rotate ? (79-y)*64+63-x : y*64+x;
        for(let c=0;c<3;c++)result[c*5120+j]=inkRGB[c];
      }
    }
    return result;
  }
  const jack=[[4,3],[5,3],[6,3],[5,12],[4,13],[5,13]];
  for(let y=4;y<=11;y++)jack.push([5,y],[6,y]);
  const queen=[[5,3],[6,3],[5,11],[6,11],[7,12]];
  for(let y=4;y<=10;y++)queen.push([3,y],[8,y]);
  assert.equal(hasJackCorners(patch(jack,jack)),true);
  assert.equal(hasJackCorners(patch(jack,queen)),false);
  assert.equal(hasJackCorners(patch(queen,queen)),false);
  assert.equal(hasJackCorners(patch(jack,[])),false);
  assert.equal(hasJackCorners(patch([],[])),false);
  assert.equal(hasJackCorners(patch(jack, jack, [0.90, 0.79, 0.70], [0.82, 0.36, 0.32])), true);
  assert.equal(hasJackCorners(patch(queen, queen, [0.90, 0.79, 0.70], [0.82, 0.36, 0.32])), false);

  // Synthetic Stage 0/1/2 + low-confidence Q corroboration tests on recognizeCards.
  {
    const W = 2048, H = 1152;
    const paintHandSlot7 = (shape, paperVal) => {
      const rgba = new Uint8Array(W * H * 4);
      for (let i = 0; i < rgba.length; i += 4) {
        rgba[i] = 60; rgba[i + 1] = 40; rgba[i + 2] = 40; rgba[i + 3] = 255;
      }
      const [l, t, r, tr, bl, bot, br, rb] = SHARED_HAND_QUADS[7];
      const cornerGrid = Array.from({ length: PATCH_H }, () => Array(PATCH_W).fill(paperVal));
      for (let y = 24; y < 56; y++) {
        for (let x = 20; x < 44; x++) cornerGrid[y][x] = Math.round(paperVal * 0.45);
      }
      for (const [shapeDef, rotate] of [[shape, false], [shape, true]]) {
        for (const [sx, sy] of shapeDef) {
          const px = sx + 1;
          const x = rotate ? PATCH_W - 1 - px : px;
          const y = rotate ? PATCH_H - 1 - sy : sy;
          if (x >= 0 && x < PATCH_W && y >= 0 && y < PATCH_H) cornerGrid[y][x] = Math.round(paperVal * 0.40);
        }
      }
      cornerGrid[7][2] = Math.round(paperVal * 0.40);
      for (let row = -8; row < PATCH_H + 8; row++) {
        const v = (row + 0.5) / PATCH_H;
        const xL = l + (bl - l) * v, xR = r + (br - r) * v;
        const yL = t + (bot - t) * v, yR = tr + (rb - tr) * v;
        const rIdx = Math.max(0, Math.min(PATCH_H - 1, row));
        for (let col = -8; col < PATCH_W + 8; col++) {
          const u = (col + 0.5) / PATCH_W;
          const cx = Math.round(xL + (xR - xL) * u);
          const cy = Math.round(yL + (yR - yL) * u - 40);
          const cIdx = Math.max(0, Math.min(PATCH_W - 1, col));
          const val = (row >= 0 && row < PATCH_H && col >= 0 && col < PATCH_W) ? cornerGrid[rIdx][cIdx] : paperVal;
          for (let dy = -2; dy <= 2; dy++) {
            for (let dx = -2; dx <= 2; dx++) {
              const px = cx + dx, py = cy + dy;
              if (px >= 0 && px < W && py >= 0 && py < H) {
                const off = (py * W + px) * 4;
                rgba[off] = rgba[off + 1] = rgba[off + 2] = val;
              }
            }
          }
        }
      }
      return rgba;
    };

    const makeProbs = (map) => {
      const p = new Float32Array(15).fill(0.005);
      for (const [k, v] of Object.entries(map)) p[Number(k)] = v;
      return p;
    };

    const runScenario = (rgba, runner) => {
      const mockModel = { _gpuRunner: { ready: true, run: runner } };
      return recognizeCards(rgba, W, H, mockModel, {});
    };

    const baseFrameProbs = (slot7Probs) => Array.from({ length: 21 }, (_, idx) => {
      if (idx < 4) return makeProbs({ [idx]: 0.94 });
      if (idx < 7) return makeProbs({ [idx]: 0.94 });
      if (idx === 7) return slot7Probs;
      if (idx === 8) return makeProbs({ 0: 0.95 });
      return makeProbs({ 14: 0.95 });
    });

    const jackFrame = paintHandSlot7(jack, 128);
    const queenFrame = paintHandSlot7(queen, 128);

    // Case A: J=0.36/Q=0.47 on base, J=0.63/Q=0.20 after dim compensation, and J=0.79/Q=0.10 on shifted patch
    const resA = runScenario(jackFrame, (batch, n) => {
      if (n === 21) return baseFrameProbs(makeProbs({ 10: 0.36, 11: 0.47 }));
      return Array.from({ length: n }, (_, b) => {
        const sl = batch.subarray(b * PATCH_FLOATS, (b + 1) * PATCH_FLOATS);
        if (hasJackCorners(sl)) return makeProbs({ 10: 0.79, 11: 0.10 });
        return sl[0] > 0.60 ? makeProbs({ 10: 0.63, 11: 0.20 }) : makeProbs({ 10: 0.36, 11: 0.47 });
      });
    });
    assert.equal(resA.reading.ours[3], "J", "Case A: shifted Jack corners + dim compensation rescue J=0.36/Q=0.47");

    // Case B: former dead-zone J=0.64/Q=0.17 with support-only shifts (no single shift >= 0.72)
    const resB = runScenario(jackFrame, (batch, n) => {
      if (n === 21) return baseFrameProbs(makeProbs({ 10: 0.64, 11: 0.17 }));
      return Array.from({ length: n }, (_, b) => {
        const sl = batch.subarray(b * PATCH_FLOATS, (b + 1) * PATCH_FLOATS);
        return hasJackCorners(sl) ? makeProbs({ 10: 0.68, 11: 0.19 }) : makeProbs({ 10: 0.64, 11: 0.17 });
      });
    });
    assert.equal(resB.reading.ours[3], "J", "Case B: dead-zone J=0.64/Q=0.17 resolved via corner + support consensus");
    assert.ok(resB.ourProbs[3][10] >= 0.72, "Case B: resolved J probability must pass decodeHandSlot");

    // Case C: low-confidence Q=0.78 / J=0.12 on true Jack corners gets reconsidered and rescued to J
    const resC = runScenario(jackFrame, (batch, n) => {
      if (n === 21) return baseFrameProbs(makeProbs({ 11: 0.78, 10: 0.12 }));
      return Array.from({ length: n }, (_, b) => {
        const sl = batch.subarray(b * PATCH_FLOATS, (b + 1) * PATCH_FLOATS);
        return hasJackCorners(sl) ? makeProbs({ 10: 0.80, 11: 0.10 }) : makeProbs({ 10: 0.55, 11: 0.30 });
      });
    });
    assert.equal(resC.reading.ours[3], "J", "Case C: low-confidence Q with J runner-up and Jack corners rescues to J");

    // Case D: true Queen corners with identical ambiguous CNN scores must NEVER become J
    const resD = runScenario(queenFrame, (batch, n) => {
      if (n === 21) return baseFrameProbs(makeProbs({ 10: 0.64, 11: 0.17 }));
      return Array.from({ length: n }, () => makeProbs({ 10: 0.64, 11: 0.17 }));
    });
    assert.equal(resD.reading.ours[3], "?", "Case D: Queen corners must never be promoted to J");

    // Case E: TL corner hits at dx=-4 while BR corner hits at dx=+4
    {
      const rgbaSplit = new Uint8Array(W * H * 4);
      for (let i = 0; i < rgbaSplit.length; i += 4) { rgbaSplit[i] = 60; rgbaSplit[i + 1] = 40; rgbaSplit[i + 2] = 40; rgbaSplit[i + 3] = 255; }
      const [l, t, r, tr, bl, bot, br, rb] = SHARED_HAND_QUADS[7];
      const grid = Array.from({ length: PATCH_H }, () => Array(PATCH_W).fill(188));
      for (const [sx, sy] of jack) {
        grid[sy][sx + 4] = 72;
        grid[PATCH_H - 1 - sy][PATCH_W - 1 - (sx - 4)] = 72;
      }
      for (let row = -8; row < PATCH_H + 8; row++) {
        const v = (row + 0.5) / PATCH_H;
        const xL = l + (bl - l) * v, xR = r + (br - r) * v;
        const yL = t + (bot - t) * v, yR = tr + (rb - tr) * v;
        const rIdx = Math.max(0, Math.min(PATCH_H - 1, row));
        for (let col = -8; col < PATCH_W + 8; col++) {
          const u = (col + 0.5) / PATCH_W;
          const cx = Math.round(xL + (xR - xL) * u);
          const cy = Math.round(yL + (yR - yL) * u - 40);
          const cIdx = Math.max(0, Math.min(PATCH_W - 1, col));
          const val = (row >= 0 && row < PATCH_H && col >= 0 && col < PATCH_W) ? grid[rIdx][cIdx] : 188;
          for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
            const px = cx + dx, py = cy + dy;
            if (px >= 0 && px < W && py >= 0 && py < H) {
              const off = (py * W + px) * 4;
              rgbaSplit[off] = rgbaSplit[off + 1] = rgbaSplit[off + 2] = val;
            }
          }
        }
      }
      const resE = runScenario(rgbaSplit, (batch, n) => {
        if (n === 21) return baseFrameProbs(makeProbs({ 10: 0.64, 11: 0.17 }));
        return Array.from({ length: n }, (_, b) => {
          const sl = batch.subarray(b * PATCH_FLOATS, (b + 1) * PATCH_FLOATS);
          return (hasJackCorner(sl, false) || hasJackCorner(sl, true))
            ? makeProbs({ 10: 0.68, 11: 0.19 })
            : makeProbs({ 10: 0.64, 11: 0.17 });
        });
      });
      assert.equal(resE.reading.ours[3], "J", "Case E: independent TL/BR corner hits across shifts rescue J");
    }

    // Case F: Stage 2 our-hand hover lift subgroup ([0,-8], [0,-14], [0,-20]) rescues despite noisy non-lift shifts
    {
      const resF = runScenario(queenFrame, (batch, n) => {
        if (n === 21) return baseFrameProbs(makeProbs({ 13: 0.45, 11: 0.40 }));
        if (n === 4) return Array.from({ length: 4 }, () => makeProbs({ 13: 0.45, 11: 0.40 }));
        return Array.from({ length: n }, (_, b) =>
          (b === 6 || b === 8 || b === 9) ? makeProbs({ 6: 0.90, 5: 0.02 }) : makeProbs({ 13: 0.62, 11: 0.25 })
        );
      });
      assert.equal(resF.reading.ours[3], "7", "Case F: Stage 2 hover-lift subgroup rescues lifted card despite noisy non-lift shifts");
    }
  }
  console.log("[PASS] J requires both corner glyphs; Q and incomplete glyphs rejected");
}

function main() {
  execFileSync(process.execPath, [path.join(__dirname, "async_search.mjs")], { stdio: "inherit" });
  execFileSync(process.execPath, [path.join(__dirname, "dealer_fallback.mjs")], { stdio: "inherit" });
  execFileSync(process.execPath, [path.join(__dirname, "live.mjs")], { stdio: "inherit" });
  const models = loadAssets();
  testModelsAndNegatives(models);
  testJackCorners();
  testWindowScores(models);
  execFileSync(process.execPath, [path.join(__dirname, "recording.mjs")], { stdio: "inherit" });
  testSearchV2Parity();
  testGoldenVectors();
  testStateMachineAndRecorder();
  testI18n();
  testGoldenLocalization();
  testLocalizedMessagesAndReports();
  testNoHardcodedText();
  testExtensionIntegrity();
  testOfflineAndPrivacy();
  console.log("\nAll checks passed.");
}

main();
