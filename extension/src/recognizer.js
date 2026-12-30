import {
  RANKS,
  PATCH_W,
  PATCH_H,
  PATCH_STRIDE,
  PATCH_FLOATS,
  DIGIT_W,
  DIGIT_H,
  TEXT_W,
  TEXT_H,
  THEIR_HAND_QUADS,
  BOARD_QUADS,
  ourHandQuads,
  rightHudViewport,
  detectSingleTradeZone,
  detectGameBounds,
  detectViewport,
  sideViewport,
  portraitViewport,
  locateScorePortrait,
  detectOurHandLockedCount,
  extractQuadBilinear,
  cardPatchL1Diff,
  cardPatchChanged,
  cyanGlowEnergy,
  cropScoreGray,
  enlargeSmallScore,
  resizeDigitBox,
  resizeTextBox,
  cropTextPatch64x24,
  extractScoreDigitSegments,
} from "./geometry.js";
import { runModel } from "./cnn.js";

const CARD_CLASSES = ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "Joker", "."];
const JOKER_CLASS_INDEX = 13;
const EMPTY_CLASS_INDEX = 14;
const UI_CLASSES = ["playing", "waiting", "trade_btn", "win", "loss", "tie", "house", "next_btn", "other"];
const UI_OTHER_INDEX = 8;

// An upright J is a thin, aligned stem with a short top serif and a
// leftward hook. Use both opposite corners, with bottom-right rotated.
// This check is only corroboration for a strong, ambiguous J/Q CNN vote.
export function hasJackCorner(patch, rotate = false) {
  const rgbAt = (x, y) => {
    const at = rotate ? (PATCH_H - 1 - y) * PATCH_W + PATCH_W - 1 - x : y * PATCH_W + x;
    return [patch[at], patch[at + PATCH_STRIDE], patch[at + 2 * PATCH_STRIDE]];
  };
  const rs = [], gs = [], bs = [];
  for (const y of [5, 8, 11]) {
    for (const x of [10, 11, 12]) {
      const [r, g, b] = rgbAt(x, y);
      rs.push(r); gs.push(g); bs.push(b);
    }
  }
  rs.sort((a, b) => a - b);
  gs.sort((a, b) => a - b);
  bs.sort((a, b) => a - b);
  const paperR = rs[4], paperG = gs[4], paperB = bs[4];
  const paper = (paperR + paperG + paperB) / 3;
  if (paper < 0.40) return false;
  const maxR = Math.max(paperR, 0.20), maxG = Math.max(paperG, 0.20), maxB = Math.max(paperB, 0.20);
  const isInk = (x, y) => {
    const [r, g, b] = rgbAt(x, y);
    const lum = (r + g + b) / 3;
    if (lum < paper * 0.63) return true;
    if (lum >= paper * 0.78) return false;
    return Math.min(r / maxR, g / maxG, b / maxB) < 0.62;
  };
  const runs = (y) => {
    const xs = [];
    for (let x = 2; x <= 11; x++) if (isInk(x, y)) xs.push(x);
    return xs;
  };
  const stems = [];
  for (let y = 5; y <= 10; y++) {
    const row = runs(y);
    // Wider or broken ink is not the single straight stem we require.
    if (row.length && (row.length > 3 || row.at(-1) - row[0] > 2)) return false;
    if (row.length) stems.push(row.at(-1));
  }
  if (stems.length < 5 || Math.max(...stems) - Math.min(...stems) > 1) return false;
  const stem = Math.max(...stems);
  const serif = [2, 3, 4].some((y) => {
    const row = runs(y);
    return row.includes(stem) && row.includes(stem - 2);
  });
  const hook = [11, 12, 13, 14, 15].some((y) => {
    const row = runs(y);
    return row.length > 0 && row.at(-1) <= stem - 1 && row[0] <= stem - 2;
  });
  return serif && hook;
}

export function hasJackCorners(patch) {
  return hasJackCorner(patch, false) && hasJackCorner(patch, true);
}

const isJackQueenCandidate = (p) =>
  Boolean(p) && p.length >= 15 && p[EMPTY_CLASS_INDEX] < 0.35 &&
  p[10] + p[11] >= 0.70 && p[10] >= 0.15 &&
  p.every((v, i) => i === 10 || i === 11 || v < Math.min(0.15, p[10]));

function evalHand(probs) {
  if (probs[EMPTY_CLASS_INDEX] >= 0.50) {
    return { label: "?", confidence: probs[EMPTY_CLASS_INDEX], margin: 0, probs };
  }
  let bestIdx = 0, bestVal = -1, secondVal = -1;
  for (let i = 0; i < 14; i++) {
    const v = probs[i];
    if (v > bestVal) {
      secondVal = bestVal;
      bestVal = v;
      bestIdx = i;
    } else if (v > secondVal) {
      secondVal = v;
    }
  }
  const margin = bestVal - Math.max(0, secondVal);
  const label = (bestVal >= 0.72 && margin >= 0.25) ? CARD_CLASSES[bestIdx] : "?";
  return { label, confidence: bestVal, margin, probs };
}

// Keep raw model scores for the hand, cache and diagnostics. On the board
// every ordinary rank is evidence for the same state, even across frames.
function ordinaryMass(p) {
  let sum = 0;
  for (let i = 0; i < JOKER_CLASS_INDEX; i++) sum += p[i];
  return sum;
}

function numericMass(p) {
  let sum = 0;
  for (let i = 0; i < 10; i++) sum += p[i];
  return sum;
}

function maxOrdinaryProb(p) {
  let best = 0;
  for (let i = 0; i < JOKER_CLASS_INDEX; i++) {
    if (p[i] > best) best = p[i];
  }
  return best;
}

function boardCandidates(p, slot) {
  const ordinary = ordinaryMass(p);
  const joker = p[JOKER_CLASS_INDEX], empty = p[EMPTY_CLASS_INDEX];
  let c1 = slot, p1 = ordinary, c2 = JOKER_CLASS_INDEX, p2 = joker;
  if (joker > ordinary) {
    c1 = JOKER_CLASS_INDEX; p1 = joker; c2 = slot; p2 = ordinary;
  }
  if (empty > p1) {
    c2 = c1; p2 = p1; c1 = EMPTY_CLASS_INDEX; p1 = empty;
  } else if (empty > p2) {
    c2 = EMPTY_CLASS_INDEX; p2 = empty;
  }
  return { c1, p1, c2, p2 };
}

function boardAccepted({ c1, p1, p2 }, probs, slot = undefined) {
  // Keep borderline empty/Joker readings only with a clear lead over
  // the runner-up. Wrong ranks no longer drop out of the denominator.
  if (c1 === EMPTY_CLASS_INDEX) {
    return p1 >= 0.68 && p1 - p2 >= 0.35;
  }
  if (c1 === JOKER_CLASS_INDEX) {
    if (p1 >= 0.68 && p1 - p2 >= 0.35) return true;
    const maxOrd = maxOrdinaryProb(probs);
    const empty = probs[EMPTY_CLASS_INDEX];
    return p1 >= 0.58 && maxOrd < 0.12 && empty < 0.15 &&
      p1 - Math.max(maxOrd, empty) >= 0.42;
  }
  // Prevent a landing Joker's figure artwork from masquerading as a numeric
  // board slot via J/Q/K mass when numeric ranks (A..10) have negligible vote.
  if (slot !== undefined && slot < 10 && probs[JOKER_CLASS_INDEX] >= 0.18 && numericMass(probs) < 0.20) {
    return false;
  }
  // A flat 15-way output adds up to 13/15 ordinary even on noise.
  // Require a signal in any rank, without matching it to the slot.
  return p1 >= 0.72 && p1 - p2 >= 0.20 &&
    probs.some((v, i) => i < JOKER_CLASS_INDEX && v >= 0.20);
}

function evalBoard(probs, slot) {
  const d = boardCandidates(probs, slot);
  const label = boardAccepted(d, probs, slot) ? boardLabelForClass(d.c1, slot) : "?";
  return { label, confidence: d.p1, margin: d.p1 - d.p2, probs };
}

function classIndexForReadingLabel(label) {
  if (label === "?") return -1;
  if (label === ".") return EMPTY_CLASS_INDEX;
  if (label === "*" || label === "Joker") return JOKER_CLASS_INDEX;
  return RANKS.indexOf(label);
}

function syncSlotPrediction(pred, decodedLabel, probs, boardSlot = null) {
  if (pred.label === decodedLabel) return pred;
  if (decodedLabel === "?") {
    return { label: "?", confidence: pred.confidence, margin: pred.margin, probs };
  }
  const idx = classIndexForReadingLabel(decodedLabel);
  const conf = idx === boardSlot ? ordinaryMass(probs) : (probs?.[idx] ?? pred.confidence);
  return { label: decodedLabel, confidence: conf, margin: pred.margin, probs };
}

function boardLabelForClass(c1, slot) {
  if (c1 < 0) return "?";
  if (c1 === EMPTY_CLASS_INDEX) return ".";
  if (c1 === JOKER_CLASS_INDEX) return "*";
  return RANKS[slot];
}

export function decodeHandSlot(p) {
  if (!p || p.length < 15) return null;
  if (p[EMPTY_CLASS_INDEX] >= 0.50) return null;
  let c1 = 0, p1 = -1, c2 = 0, p2 = -1;
  for (let c = 0; c < 14; c++) {
    const v = p[c];
    if (v > p1) {
      p2 = p1; c2 = c1;
      p1 = v; c1 = c;
    } else if (v > p2) {
      p2 = v; c2 = c;
    }
  }
  if (p1 >= 0.72 && (p1 - Math.max(0, p2)) >= 0.25) {
    return { c1, p1, c2, p2 };
  }
  return null;
}

export function decodeBoardSlot(probs, slot) {
  if (!probs || probs.length < 15) return null;
  const d = boardCandidates(probs, slot);
  return boardAccepted(d, probs, slot) ? d : null;
}

export function constrainedDecode21(handProbs, boardProbs) {
  const decoded = new Array(21).fill(-1);
  const secondBest = new Array(21).fill(null);
  const counts = new Int32Array(14);

  // 1. Hand slots: 0..3 theirs, 4..7 ours
  for (let i = 0; i < 8; i++) {
    const d = decodeHandSlot(handProbs?.[i]);
    if (d) {
      decoded[i] = d.c1;
      secondBest[i] = { p1: d.p1, c2: d.c2, p2: d.p2 };
      counts[d.c1]++;
    }
  }

  // 2. Board slots: 0..12 (flat indices 8..20), legal set L_s = [s, 13, 14]
  for (let s = 0; s < 13; s++) {
    const d = decodeBoardSlot(boardProbs?.[s], s);
    if (d) {
      const flat = 8 + s;
      decoded[flat] = d.c1;
      secondBest[flat] = { p1: d.p1, c2: d.c2, p2: d.p2 };
      if (d.c1 < 14) counts[d.c1]++;
    }
  }

  // 3. 56-card conservation repair (up to 2 rounds)
  for (let round = 0; round < 2; round++) {
    let swapped = false;
    for (let overC = 0; overC < 14; overC++) {
      if (counts[overC] <= 4) continue;
      let bestSlot = -1;
      let bestC2 = -1;
      let bestGap = Infinity;
      for (let slot = 0; slot < 21; slot++) {
        if (decoded[slot] !== overC) continue;
        const cand = secondBest[slot];
        if (!cand || cand.p2 < 0.20) continue;
        if (cand.c2 < 14 && counts[cand.c2] >= 4) continue;
        if (overC === JOKER_CLASS_INDEX && slot >= 8 && cand.c2 === slot - 8) {
          const bIdx = slot - 8;
          const bp = boardProbs?.[bIdx];
          if (bp && bp[bIdx] < 0.10 && (bIdx >= 10 || numericMass(bp) < 0.20)) continue;
        }
        const gap = cand.p1 - cand.p2;
        if (gap < bestGap) {
          bestGap = gap;
          bestSlot = slot;
          bestC2 = cand.c2;
        }
      }
      if (bestSlot >= 0) {
        decoded[bestSlot] = bestC2;
        counts[overC]--;
        if (bestC2 < 14) counts[bestC2]++;
        secondBest[bestSlot] = null;
        swapped = true;
        break;
      }
    }
    if (!swapped) break;
  }

  // 4. 56-card conservation elimination rescue for unknown hand slots
  if (counts.some((cnt) => cnt >= 4)) {
    for (let i = 0; i < 8; i++) {
      if (decoded[i] !== -1) continue;
      const p = handProbs?.[i];
      if (!p || p.length < 15 || p[EMPTY_CLASS_INDEX] >= 0.50) continue;
      let elimMass = 0;
      let c1 = -1, p1 = -1, p2 = -1;
      for (let c = 0; c < 14; c++) {
        if (counts[c] >= 4) {
          elimMass += p[c];
          continue;
        }
        const v = p[c];
        if (v > p1) { p2 = p1; p1 = v; c1 = c; }
        else if (v > p2) { p2 = v; }
      }
      if (c1 >= 0 && elimMass >= 0.10 && p1 >= 0.58 && (p1 - Math.max(0, p2)) >= 0.25 && (p1 + elimMass) >= 0.72) {
        decoded[i] = c1;
        counts[c1]++;
      }
    }
  }

  const theirs = new Array(4);
  for (let i = 0; i < 4; i++) {
    const c = decoded[i];
    theirs[i] = c < 0 ? "?" : c === JOKER_CLASS_INDEX ? "Joker" : RANKS[c];
  }
  const ours = new Array(4);
  for (let i = 0; i < 4; i++) {
    const c = decoded[4 + i];
    ours[i] = c < 0 ? "?" : c === JOKER_CLASS_INDEX ? "Joker" : RANKS[c];
  }
  const board = new Array(13);
  for (let s = 0; s < 13; s++) {
    const c = decoded[8 + s];
    if (c < 0) board[s] = "?";
    else if (c === EMPTY_CLASS_INDEX) board[s] = ".";
    else if (c === JOKER_CLASS_INDEX) board[s] = "*";
    else board[s] = RANKS[s];
  }
  return { board, ours, theirs };
}

export function fuseDetailedReadings(detailedFrames) {
  if (!detailedFrames || detailedFrames.length === 0) {
    return {
      board: Array(13).fill("?"),
      ours: Array(4).fill("?"),
      theirs: Array(4).fill("?"),
    };
  }
  if (detailedFrames.length === 1) {
    const f = detailedFrames[0];
    if (f.theirProbs?.length === 4 && f.ourProbs?.length === 4 && f.boardProbs?.length === 13) {
      return constrainedDecode21([...f.theirProbs, ...f.ourProbs], f.boardProbs);
    }
    return f.reading;
  }

  const frameLabel = (frame, flatSlot) => {
    if (flatSlot < 4) return frame.reading?.theirs?.[flatSlot] ?? "?";
    if (flatSlot < 8) return frame.reading?.ours?.[flatSlot - 4] ?? "?";
    return frame.reading?.board?.[flatSlot - 8] ?? "?";
  };

  const frameProbs = (frame, flatSlot) => {
    if (flatSlot < 4) return frame.theirProbs?.[flatSlot] ?? frame.theirPredictions?.[flatSlot]?.probs ?? null;
    if (flatSlot < 8) return frame.ourProbs?.[flatSlot - 4] ?? frame.ourPredictions?.[flatSlot - 4]?.probs ?? null;
    return frame.boardProbs?.[flatSlot - 8] ?? frame.boardPredictions?.[flatSlot - 8]?.probs ?? null;
  };

  const slotsJumped = (fA, fB, flatSlot) => {
    const pA = frameProbs(fA, flatSlot);
    const pB = frameProbs(fB, flatSlot);
    if (!pA || !pB || pA.length < 15 || pB.length < 15) return true;
    const board = flatSlot >= 8;
    let maxDiff = board ? Math.abs(ordinaryMass(pA) - ordinaryMass(pB)) : 0;
    for (let c = board ? JOKER_CLASS_INDEX : 0; c < 15; c++) {
      const d = Math.abs(pA[c] - pB[c]);
      if (d > maxDiff) maxDiff = d;
    }
    if (maxDiff >= 0.45) return true;
    if (flatSlot >= 0 && flatSlot < 4) {
      if (
        fA.theirPatches?.length === 4 &&
        fB.theirPatches?.length === 4 &&
        fA.theirPatches[flatSlot]?.length > 0 &&
        fA.theirPatches[flatSlot].length === fB.theirPatches[flatSlot].length &&
        cardPatchL1Diff(fA.theirPatches[flatSlot], fB.theirPatches[flatSlot]) >= 0.08
      ) {
        return true;
      }
    }
    if (flatSlot >= 4 && flatSlot < 8) {
      const idx = flatSlot - 4;
      if (
        fA.ourPatches?.length === 4 &&
        fB.ourPatches?.length === 4 &&
        fA.ourPatches[idx]?.length > 0 &&
        fA.ourPatches[idx].length === fB.ourPatches[idx].length &&
        cardPatchL1Diff(fA.ourPatches[idx], fB.ourPatches[idx]) >= 0.08
      ) {
        return true;
      }
    }
    return false;
  };

  const numClasses = CARD_CLASSES.length;
  const avgProbs = Array.from({ length: 21 }, () => new Float32Array(numClasses));
  const hardConflicts = new Array(21).fill(false);

  for (let slot = 0; slot < 21; slot++) {
    const known = new Set();
    for (const f of detailedFrames) {
      const lbl = frameLabel(f, slot);
      if (lbl !== "?") known.add(lbl);
    }
    if (known.size > 1) {
      hardConflicts[slot] = true;
      continue;
    }

    const runs = [];
    let start = 0;
    for (let k = 1; k < detailedFrames.length; k++) {
      if (slotsJumped(detailedFrames[k - 1], detailedFrames[k], slot)) {
        runs.push([start, k]);
        start = k;
      }
    }
    runs.push([start, detailedFrames.length]);

    let bestRun = runs[0];
    for (const run of runs) {
      if (run[1] - run[0] >= bestRun[1] - bestRun[0]) bestRun = run;
    }

    let selectedIndices;
    if (bestRun[1] - bestRun[0] >= 2) {
      selectedIndices = [];
      for (let k = bestRun[0]; k < bestRun[1]; k++) selectedIndices.push(k);
    } else if (detailedFrames.length >= 3) {
      const lastFrame = detailedFrames[detailedFrames.length - 1];
      const nearLast = [];
      for (let k = 0; k < detailedFrames.length; k++) {
        if (!slotsJumped(detailedFrames[k], lastFrame, slot)) nearLast.push(k);
      }
      selectedIndices = nearLast.length >= 2 ? nearLast : detailedFrames.map((_, k) => k);
    } else {
      selectedIndices = detailedFrames.map((_, k) => k);
    }

    let validCount = 0;
    for (const k of selectedIndices) {
      const p = frameProbs(detailedFrames[k], slot);
      if (!p || p.length < numClasses) continue;
      for (let c = 0; c < numClasses; c++) avgProbs[slot][c] += p[c];
      validCount++;
    }
    if (validCount > 0) {
      const inv = 1 / validCount;
      for (let c = 0; c < numClasses; c++) avgProbs[slot][c] *= inv;
    }
  }

  const fused = constrainedDecode21(avgProbs.slice(0, 8), avgProbs.slice(8, 21));
  for (let i = 0; i < 4; i++) if (hardConflicts[i]) fused.theirs[i] = "?";
  for (let i = 0; i < 4; i++) if (hardConflicts[4 + i]) fused.ours[i] = "?";
  for (let i = 0; i < 13; i++) if (hardConflicts[8 + i]) fused.board[i] = "?";
  return fused;
}

function makeDimCompensatedPatch(patch) {
  if (!patch || patch.length !== PATCH_FLOATS) return null;
  const p02 = [0, 0, 0];
  const p10 = [0, 0, 0];
  const p85 = [0, 0, 0];
  const idx02 = Math.floor(PATCH_STRIDE * 0.02);
  const idx10 = Math.floor(PATCH_STRIDE * 0.10);
  const idx85 = Math.floor(PATCH_STRIDE * 0.85);
  for (let c = 0; c < 3; c++) {
    const start = c * PATCH_STRIDE;
    const ch = Float32Array.from(patch.subarray(start, start + PATCH_STRIDE)).sort();
    p02[c] = ch[idx02];
    p10[c] = ch[idx10];
    p85[c] = ch[idx85];
  }
  const maxSpan = Math.max(p85[0] - p10[0], p85[1] - p10[1], p85[2] - p10[2]);
  const maxFullSpan = Math.max(p85[0] - p02[0], p85[1] - p02[1], p85[2] - p02[2]);
  const maxP85 = Math.max(p85[0], p85[1], p85[2]);
  const minP85 = Math.min(p85[0], p85[1], p85[2]);
  const minP02 = Math.min(p02[0], p02[1], p02[2]);
  const haze = minP02 > 0.22 && maxFullSpan >= 0.08 &&
    [0, 1, 2].some((c) => p02[c] / Math.max(p85[c], 0.12) > 0.45);
  const colorCast = (maxP85 - minP85) >= 0.18 && maxP85 >= 0.35;
  // Thin-stroke shadowed cards (e.g. "4") can have p85 - p10 around 0.048
  if (maxSpan < 0.04 || maxP85 < 0.12 || (minP85 >= 0.65 && !haze && !colorCast)) return null;

  const targetWhite = (colorCast && minP85 >= 0.55) ? 0.82 : 0.78;
  const minGain = colorCast ? 0.78 : 1.0;
  const out = new Float32Array(PATCH_FLOATS);
  for (let c = 0; c < 3; c++) {
    const floor = (haze && p85[c] - p02[c] >= 0.08)
      ? Math.min(p02[c] * 0.75, Math.max(0, p85[c] - 0.15))
      : 0;
    const gain = Math.min(3.2, Math.max(minGain, targetWhite / Math.max(p85[c] - floor, 0.12)));
    const start = c * PATCH_STRIDE;
    const end = start + PATCH_STRIDE;
    for (let k = start; k < end; k++) {
      const v = (patch[k] - floor) * gain;
      out[k] = v <= 0 ? 0 : (v < 1.0 ? v : 1.0);
    }
  }
  return out;
}

function packBatch(patches) {
  const buf = new Float32Array(patches.length * PATCH_FLOATS);
  for (let i = 0; i < patches.length; i++) {
    buf.set(patches[i], i * PATCH_FLOATS);
  }
  return buf;
}

export function recognizeCards(rgba, w, h, cardModel, cache = null, recheck = [], confirmSettlement = null) {
  const vp = detectViewport(rgba, w, h);
  let chosenK = detectOurHandLockedCount(rgba, w, h, vp);
  let chosenOurQuads = ourHandQuads(chosenK);
  let chosenOurPatches = chosenOurQuads.map((q) => extractQuadBilinear(rgba, w, h, vp, q));

  const theirQuads = THEIR_HAND_QUADS;
  const theirPatches = theirQuads.map((q) => extractQuadBilinear(rgba, w, h, vp, q));
  const boardQuads = BOARD_QUADS;
  const boardPatches = boardQuads.map((q) => extractQuadBilinear(rgba, w, h, vp, q));

  const allPatches = [...theirPatches, ...chosenOurPatches, ...boardPatches];
  let allProbs;

  // Live-polling patch cache: detect both global L1 shift and localized rank stroke diffs,
  // and invalidate an entire hand row if any slot in that hand row changed.
  if (cache && cache.patches && cache.probs && cache.patches.length === 21 && cache.chosenK === chosenK) {
    const dirtyFlags = new Array(21);
    for (let i = 0; i < 21; i++) {
      dirtyFlags[i] = !cache.probs[i] || cardPatchChanged(allPatches[i], cache.patches[i]);
    }
    for (const i of recheck) dirtyFlags[i] = true;
    if (dirtyFlags[0] || dirtyFlags[1] || dirtyFlags[2] || dirtyFlags[3]) {
      for (let i = 0; i < 4; i++) dirtyFlags[i] = true;
    }
    if (dirtyFlags[4] || dirtyFlags[5] || dirtyFlags[6] || dirtyFlags[7]) {
      for (let i = 4; i < 8; i++) dirtyFlags[i] = true;
    }
    const dirtyIdx = [];
    const dirtyPatches = [];
    for (let i = 0; i < 21; i++) {
      if (dirtyFlags[i]) {
        dirtyIdx.push(i);
        dirtyPatches.push(allPatches[i]);
      }
    }
    allProbs = cache.probs.slice();
    if (dirtyPatches.length > 0) {
      const updated = runModel(cardModel, packBatch(dirtyPatches), dirtyPatches.length, 3);
      for (let d = 0; d < dirtyIdx.length; d++) {
        allProbs[dirtyIdx[d]] = updated[d];
      }
    }
  } else {
    allProbs = runModel(cardModel, packBatch(allPatches), 21, 3);
  }

  const handPreds = Array.from({ length: 8 }, (_, i) => evalHand(allProbs[i]));
  const boardPreds = Array.from({ length: 13 }, (_, i) => evalBoard(allProbs[8 + i], i));
  const boardKnown = boardPreds.filter((p) => p.label !== "?").length;
  const preUnknownTotal = handPreds.filter((p) => p.label === "?").length + (13 - boardKnown);

  // A results screen can look like an empty board. Confirm it before spending
  // the live frame's lifetime searching for hands that are no longer there.
  const settled = handPreds.every(p => p.label === "?") && confirmSettlement?.(vp);

  // Fallback layout search across candidate k in {0,1,2,3,4}
  const initialOurPreds = handPreds.slice(4, 8);
  const ourHandUpdated = [4, 5, 6, 7].some((i) => allProbs[i] !== cache?.probs?.[i]);
  const needsLayoutFallback = !settled && ourHandUpdated && (boardKnown >= 8 || preUnknownTotal <= 14) && initialOurPreds.some((p) => p.label === "?" || p.confidence < 0.85);
  if (needsLayoutFallback) {
    const otherKs = [0, 1, 2, 3, 4].filter((k) => k !== chosenK);
    const candByK = {};
    const batchPatches = [];
    for (const k of otherKs) {
      const qs = ourHandQuads(k);
      const ps = qs.map((q) => extractQuadBilinear(rgba, w, h, vp, q));
      candByK[k] = { qs, ps };
      batchPatches.push(...ps);
    }
    const candProbs = runModel(cardModel, packBatch(batchPatches), batchPatches.length, 3);

    const layoutScore = (preds, bonus) => {
      const validCount = preds.filter((p) => p.label !== "?").length;
      const confSum = preds.reduce((acc, p) => acc + (p.label === "?" ? 0 : p.confidence), 0) + bonus;
      return { validCount, confSum };
    };

    let bestK = chosenK;
    let bestScore = layoutScore(initialOurPreds, 0.02);
    let bestPreds = initialOurPreds;
    let cursor = 0;
    for (const k of otherKs) {
      const preds = Array.from({ length: 4 }, (_, idx) => evalHand(candProbs[cursor + idx]));
      cursor += 4;
      const sc = layoutScore(preds, 0);
      if (sc.validCount > bestScore.validCount || (sc.validCount === bestScore.validCount && sc.confSum > bestScore.confSum)) {
        bestK = k;
        bestScore = sc;
        bestPreds = preds;
      }
    }
    if (bestK !== chosenK) {
      chosenK = bestK;
      chosenOurQuads = candByK[bestK].qs;
      chosenOurPatches = candByK[bestK].ps;
      for (let idx = 0; idx < 4; idx++) {
        handPreds[4 + idx] = bestPreds[idx];
        allProbs[4 + idx] = bestPreds[idx].probs;
      }
    }
  }

  const activePatches = [...theirPatches, ...chosenOurPatches, ...boardPatches];
  const activeHandQuads = [...theirQuads, ...chosenOurQuads];

  if (!settled) {
    for (let i = 0; i < 8; i++) {
      if (allProbs[i] === cache?.probs?.[i]) continue;
      const p = allProbs[i];
      if (handPreds[i].label === "Q" && p[11] < 0.94 && p[10] >= 0.05 && p[10] + p[11] >= 0.75) {
        const q = activeHandQuads[i];
        const testPatches = [
          activePatches[i],
          extractQuadBilinear(rgba, w, h, vp, q, -4, 0),
          extractQuadBilinear(rgba, w, h, vp, q, 4, 0),
          extractQuadBilinear(rgba, w, h, vp, q, 0, -4),
          extractQuadBilinear(rgba, w, h, vp, q, 0, 4),
        ].map((tp) => makeDimCompensatedPatch(tp) ?? tp);
        const hasTL = testPatches.some((tp) => hasJackCorner(tp, false));
        const hasBR = testPatches.some((tp) => hasJackCorner(tp, true));
        if (hasTL && hasBR) {
          const neutral = Float32Array.from(p);
          const tot = neutral[10] + neutral[11];
          neutral[10] = tot * 0.5;
          neutral[11] = tot * 0.5;
          allProbs[i] = neutral;
          handPreds[i] = evalHand(neutral);
        }
      }
    }
  }

  const collectUnknownIndices = (r) => {
    const uHand = [];
    for (let i = 0; i < 4; i++) if (r.theirs[i] === "?") uHand.push(i);
    for (let i = 0; i < 4; i++) if (r.ours[i] === "?") uHand.push(4 + i);
    const uBoard = [];
    for (let i = 0; i < 13; i++) if (r.board[i] === "?") uBoard.push(i);
    return { uHand, uBoard, total: uHand.length + uBoard.length };
  };

  let reading = constrainedDecode21(allProbs.slice(0, 8), allProbs.slice(8, 21));
  let { uHand: unknownHandIndices, uBoard: unknownBoardIndices, total: unknownTotal } = collectUnknownIndices(reading);

  if (!settled && unknownTotal > 0) {
    // Stage 0: On-demand dim-card white-point exposure compensation
    const dimSlotSet = new Set();
    const dimHandPatch = new Map();
    const dimHandProbs = new Map();
    const dimSlots = [];
    const dimPatches = [];
    for (const i of unknownHandIndices) {
      const dp = makeDimCompensatedPatch(activePatches[i]);
      if (dp) {
        dimSlotSet.add(i);
        dimHandPatch.set(i, dp);
        dimSlots.push(i);
        dimPatches.push(dp);
      }
    }
    for (const i of unknownBoardIndices) {
      const dp = makeDimCompensatedPatch(activePatches[8 + i]);
      if (dp) { dimSlotSet.add(8 + i); dimSlots.push(8 + i); dimPatches.push(dp); }
    }
    if (dimPatches.length > 0) {
      const dimProbs = runModel(cardModel, packBatch(dimPatches), dimPatches.length, 3);
      let dimRescued = false;
      for (let d = 0; d < dimSlots.length; d++) {
        const slot = dimSlots[d];
        const newProbs = dimProbs[d];
        if (slot < 8) {
          dimHandProbs.set(slot, newProbs);
          const decodedHand = decodeHandSlot(newProbs);
          if (decodedHand) {
            handPreds[slot] = {
              label: CARD_CLASSES[decodedHand.c1],
              confidence: decodedHand.p1,
              margin: decodedHand.p1 - Math.max(0, decodedHand.p2),
              probs: newProbs,
            };
            allProbs[slot] = newProbs;
            dimRescued = true;
          }
        } else {
          const bIdx = slot - 8;
          const decodedBoard = decodeBoardSlot(newProbs, bIdx);
          if (decodedBoard) {
            boardPreds[bIdx] = {
              label: boardLabelForClass(decodedBoard.c1, bIdx),
              confidence: decodedBoard.p1,
              margin: decodedBoard.p1 - Math.max(0, decodedBoard.p2),
              probs: newProbs,
            };
            allProbs[slot] = newProbs;
            dimRescued = true;
          }
        }
      }
      if (dimRescued) {
        reading = constrainedDecode21(allProbs.slice(0, 8), allProbs.slice(8, 21));
        ({ uHand: unknownHandIndices, uBoard: unknownBoardIndices } = collectUnknownIndices(reading));
      }
    }

    // Stage 1 & 2: Two-stage micro-shift rescue with pooled consensus for remaining unknown slots
    const remAfterDim = unknownHandIndices.length + unknownBoardIndices.length;
    if (remAfterDim > 0 && remAfterDim <= 8) {
      const sampleMicroShifts = (shiftsForHand, shiftsForBoard, hIndices, bIndices) => {
        const rescuePatches = [];
        const hCounts = [];
        const bCounts = [];
        const handJCMap = new Map();
        for (const i of hIndices) {
          const shifts = shiftsForHand(i);
          const isDim = dimSlotSet.has(i);
          hCounts.push(shifts.length);
          let tl = false, br = false;
          for (const [dx, dy] of shifts) {
            const p = extractQuadBilinear(rgba, w, h, vp, activeHandQuads[i], dx, dy);
            const eff = isDim ? (makeDimCompensatedPatch(p) ?? p) : p;
            if (hasJackCorner(eff, false)) tl = true;
            if (hasJackCorner(eff, true)) br = true;
            rescuePatches.push(eff);
          }
          handJCMap.set(i, { tl, br });
        }
        for (const i of bIndices) {
          const shifts = shiftsForBoard(i);
          const isDim = dimSlotSet.has(8 + i);
          bCounts.push(shifts.length);
          for (const [dx, dy] of shifts) {
            const p = extractQuadBilinear(rgba, w, h, vp, boardQuads[i], dx, dy);
            rescuePatches.push(isDim ? (makeDimCompensatedPatch(p) ?? p) : p);
          }
        }
        const handMap = new Map();
        const boardMap = new Map();
        if (!rescuePatches.length) return { handMap, boardMap, handJCMap };
        const rescueProbs = runModel(cardModel, packBatch(rescuePatches), rescuePatches.length, 3);
        let cursor = 0;
        for (let hi = 0; hi < hIndices.length; hi++) {
          const list = [];
          for (let s = 0; s < hCounts[hi]; s++) list.push(rescueProbs[cursor++]);
          handMap.set(hIndices[hi], list);
        }
        for (let bi = 0; bi < bIndices.length; bi++) {
          const list = [];
          for (let s = 0; s < bCounts[bi]; s++) list.push(rescueProbs[cursor++]);
          boardMap.set(bIndices[bi], list);
        }
        return { handMap, boardMap, handJCMap };
      };

      const meanProbs = (probsList) => {
        const out = new Float32Array(CARD_CLASSES.length);
        if (!probsList.length) return out;
        for (const p of probsList) {
          for (let c = 0; c < out.length; c++) out[c] += p[c];
        }
        const inv = 1 / probsList.length;
        for (let c = 0; c < out.length; c++) out[c] *= inv;
        return out;
      };

      // Stage 1: 4 orthogonal micro-shifts
      const stage1Shifts = [[-4, 0], [4, 0], [0, -4], [0, 4]];
      const stage1 = sampleMicroShifts(() => stage1Shifts, () => stage1Shifts, unknownHandIndices, unknownBoardIndices);
      const remHands = [];
      const remBoard = [];

      for (const h of unknownHandIndices) {
        const probsList = stage1.handMap.get(h) ?? [];
        const passed = probsList.map((p) => evalHand(p)).filter((pred) => pred.label !== "?");
        if (passed.length >= 2 && new Set(passed.map((a) => a.label)).size === 1) {
          const best = passed.reduce((a, b) => (a.confidence >= b.confidence ? a : b));
          handPreds[h] = best;
          allProbs[h] = best.probs;
        } else {
          remHands.push(h);
        }
      }

      for (const s of unknownBoardIndices) {
        const probsList = stage1.boardMap.get(s) ?? [];
        const passed = [];
        for (const p of probsList) {
          const d = decodeBoardSlot(p, s);
          if (d) passed.push({ probs: p, d });
        }
        if (passed.length >= 2 && new Set(passed.map((a) => a.d.c1)).size === 1) {
          const best = passed.reduce((a, b) => (a.d.p1 >= b.d.p1 ? a : b));
          boardPreds[s] = {
            label: boardLabelForClass(best.d.c1, s),
            confidence: best.d.p1,
            margin: best.d.p1 - Math.max(0, best.d.p2),
            probs: best.probs,
          };
          allProbs[8 + s] = best.probs;
        } else {
          remBoard.push(s);
        }
      }

      // Stage 2: diagonal, horizontal, vertical and hover-lift shifts pooled with Stage 1
      const remAfterStage1 = remHands.length + remBoard.length;
      if (remAfterStage1 > 0 && remAfterStage1 <= 4) {
        const stage2BoardShifts = [[-4, -4], [4, 4], [-4, 4], [4, -4], [-7, 0], [7, 0], [0, -7], [0, 7]];
        const stage2EdgeBoardShifts = [...stage2BoardShifts, [-12, 0], [12, 0]];
        const stage2TheirShifts = [[-4, -4], [4, 4], [-4, 4], [4, -4], [-7, 0], [7, 0], [0, -8], [0, 8]];
        const stage2OurShifts = [[-4, -4], [4, 4], [-4, 4], [4, -4], [-7, 0], [7, 0], [0, -8], [0, 8], [0, -14], [0, -20]];
        const stage2 = sampleMicroShifts(
          (i) => (i >= 4 ? stage2OurShifts : stage2TheirShifts),
          (s) => (s <= 3 || s >= 9 ? stage2EdgeBoardShifts : stage2BoardShifts),
          remHands,
          remBoard
        );

        for (const h of remHands) {
          const all10 = [...(stage1.handMap.get(h) ?? []), ...(stage2.handMap.get(h) ?? [])];
          const fullPass = [];
          const support = [];
          for (const p of all10) {
            const pred = evalHand(p);
            if (pred.label !== "?") {
              fullPass.push({ probs: p, cls: classIndexForReadingLabel(pred.label), pred, score: pred.confidence });
            }
            if (p[EMPTY_CLASS_INDEX] < 0.50) {
              let c1 = 0, p1 = -1, p2 = -1;
              for (let c = 0; c < 14; c++) {
                const v = p[c];
                if (v > p1) { p2 = p1; p1 = v; c1 = c; }
                else if (v > p2) { p2 = v; }
              }
              if (p1 >= 0.58 && (p1 - p2) >= 0.22) {
                support.push({ probs: p, cls: c1, score: p1 });
              }
            }
          }
          const clsSet = new Set([...fullPass.map((x) => x.cls), ...support.map((x) => x.cls)]);
          const basePatch = dimHandPatch.get(h) ?? activePatches[h];
          const baseProbs = dimHandProbs.get(h) ?? allProbs[h];
          const jc1 = stage1.handJCMap.get(h);
          const jc2 = stage2.handJCMap.get(h);
          const hasTL = hasJackCorner(basePatch, false) || jc1?.tl || jc2?.tl;
          const hasBR = hasJackCorner(basePatch, true) || jc1?.br || jc2?.br;
          if (clsSet.size === 1 && (fullPass.length >= 2 || (fullPass.length >= 1 && support.length >= 3))) {
            const best = fullPass.reduce((a, b) => (a.score >= b.score ? a : b));
            handPreds[h] = best.pred;
            allProbs[h] = best.probs;
          } else if (
            hasTL && hasBR &&
            isJackQueenCandidate(baseProbs) &&
            [...clsSet].every((c) => c === 10 || c === 11)
          ) {
            const jackFull = fullPass.filter((x) => x.cls === 10).sort((a, b) => b.score - a.score);
            const jackSup = support.filter((x) => x.cls === 10).sort((a, b) => b.score - a.score);
            if (jackFull.length >= 1) {
              handPreds[h] = jackFull[0].pred;
              allProbs[h] = jackFull[0].probs;
            } else if (jackSup.length >= 2) {
              const merged = Float32Array.from(jackSup[0].probs);
              merged[10] += merged[11];
              merged[11] = 0;
              handPreds[h] = evalHand(merged);
              allProbs[h] = merged;
            }
          } else if (h >= 4) {
            const s2 = stage2.handMap.get(h) ?? [];
            const hoverProbs = [s2[6], s2[8], s2[9]].filter(Boolean);
            if (hoverProbs.length >= 2) {
              const hoverFull = [];
              const hoverSupport = [];
              for (const p of hoverProbs) {
                const pred = evalHand(p);
                if (pred.label !== "?") {
                  hoverFull.push({ probs: p, cls: classIndexForReadingLabel(pred.label), pred, score: pred.confidence });
                }
                if (p[EMPTY_CLASS_INDEX] < 0.50) {
                  let c1 = 0, p1 = -1, p2 = -1;
                  for (let c = 0; c < 14; c++) {
                    const v = p[c];
                    if (v > p1) { p2 = p1; p1 = v; c1 = c; }
                    else if (v > p2) { p2 = v; }
                  }
                  if (p1 >= 0.58 && (p1 - p2) >= 0.22) {
                    hoverSupport.push({ probs: p, cls: c1, score: p1 });
                  }
                }
              }
              const hoverClsSet = new Set([...hoverFull.map((x) => x.cls), ...hoverSupport.map((x) => x.cls)]);
              if (hoverClsSet.size === 1 && hoverFull.length >= 2) {
                const best = hoverFull.reduce((a, b) => (a.score >= b.score ? a : b));
                handPreds[h] = best.pred;
                allProbs[h] = best.probs;
              }
            }
          }
        }

        for (const s of remBoard) {
          const all10 = [...(stage1.boardMap.get(s) ?? []), ...(stage2.boardMap.get(s) ?? [])];
          const fullPass = [];
          const support = [];
          for (const p of all10) {
            const d = decodeBoardSlot(p, s);
            if (d) {
              fullPass.push({ probs: p, cls: d.c1, score: d.p1, d });
            }
            const { c1, p1, p2 } = boardCandidates(p, s);
            const jokerDiffuseSupport = c1 === JOKER_CLASS_INDEX &&
              p1 >= 0.52 && maxOrdinaryProb(p) < 0.12 && p[EMPTY_CLASS_INDEX] < 0.15 &&
              p1 - Math.max(maxOrdinaryProb(p), p[EMPTY_CLASS_INDEX]) >= 0.32;
            if ((p1 >= 0.52 && p1 - p2 >= 0.20) || jokerDiffuseSupport) {
              support.push({ probs: p, cls: c1, score: p1 });
            }
          }
          const clsSet = new Set([...fullPass.map((x) => x.cls), ...support.map((x) => x.cls)]);
          if (clsSet.size === 1) {
            let avgTop3 = null;
            let avgTop3Dec = null;
            if (support.length >= 5) {
              const top3 = [...support].sort((a, b) => b.score - a.score).slice(0, 3);
              avgTop3 = meanProbs(top3.map((x) => x.probs));
              avgTop3Dec = decodeBoardSlot(avgTop3, s);
            }
            const passesThreshold =
              fullPass.length >= 2 ||
              (fullPass.length >= 1 && support.length >= 3) ||
              (support.length >= 5 && avgTop3Dec != null);

            if (passesThreshold) {
              const pool = support.length >= 2 ? support : (fullPass.length > 0 ? fullPass : support);
              const top2 = [...pool].sort((a, b) => b.score - a.score).slice(0, 2);
              const avgTop2 = meanProbs(top2.map((x) => x.probs));
              const avgTop2Dec = decodeBoardSlot(avgTop2, s);
              let chosenProbs;
              let chosenDec;
              if (avgTop2Dec) {
                chosenProbs = avgTop2;
                chosenDec = avgTop2Dec;
              } else if (fullPass.length > 0) {
                const bestFull = fullPass.reduce((a, b) => (a.score >= b.score ? a : b));
                chosenProbs = bestFull.probs;
                chosenDec = bestFull.d;
              } else {
                chosenProbs = avgTop3;
                chosenDec = avgTop3Dec;
              }
              allProbs[8 + s] = chosenProbs;
              boardPreds[s] = {
                label: boardLabelForClass(chosenDec.c1, s),
                confidence: chosenDec.p1,
                margin: chosenDec.p1 - Math.max(0, chosenDec.p2),
                probs: chosenProbs,
              };
            }
          }
        }
      }

      reading = constrainedDecode21(allProbs.slice(0, 8), allProbs.slice(8, 21));
    }
  }

  // A very dark card may be confidently classified as empty and therefore
  // never reach the unknown-slot rescues above. A broad, neutral center is
  // independent evidence of a card surface; the CNN still has to agree on
  // occupancy at two exposures. Never overwrite a known occupied slot.
  const darkBoardCandidates = [];
  const darkBoardMean = new Map();
  const darkBoardReady = !settled && [...reading.ours, ...reading.theirs].filter(x => x !== "?").length >= 6;
  if (darkBoardReady) {
    for (let i = 0; i < 13; i++) {
      if (reading.board[i] !== ".") continue;
      if (cache?.darkBoardReady && allProbs[8 + i] === cache.probs?.[8 + i]) continue;
      const patch = boardPatches[i];
      let neutral = 0, sampled = 0, meanSum = 0;
      for (let row = 8; row < PATCH_H - 8; row += 2) {
        for (let col = 9; col < PATCH_W - 9; col += 2) {
          const at = row * PATCH_W + col;
          const r = patch[at], g = patch[at + PATCH_STRIDE], b = patch[at + 2 * PATCH_STRIDE];
          const mean = (r + g + b) / 3;
          sampled++;
          meanSum += mean;
          const spread = Math.max(r, g, b) - Math.min(r, g, b);
          const warmCard = r >= g && g >= b - 0.02 && spread <= mean * 0.40;
          if (mean >= 0.17 && mean <= 0.49 && (spread <= 0.09 || warmCard)) neutral++;
        }
      }
      if (neutral / sampled >= 0.65) {
        darkBoardCandidates.push(i);
        darkBoardMean.set(i, meanSum / Math.max(1, sampled));
      }
    }
  }
  let rescuedDarkBoard = false;
  // Keep added GPU batches below the 21-patch live recognition batch.
  for (let cursor = 0; cursor < darkBoardCandidates.length; cursor += 10) {
    const batch = darkBoardCandidates.slice(cursor, cursor + 10);
    const patches = batch.flatMap(i => {
      const avgM = darkBoardMean.get(i) ?? 0.36;
      const g1 = Math.max(1.6, Math.min(2.6, 0.58 / Math.max(avgM, 0.18)));
      return [g1, g1 * 1.25].map(gain => boardPatches[i].map(x => Math.min(1, gain * x)));
    });
    const pp = runModel(cardModel, packBatch(patches), patches.length, 3);
    for (let j = 0; j < batch.length; j++) {
      const i = batch[j], a = evalBoard(pp[2 * j], i), b = evalBoard(pp[2 * j + 1], i);
      if (a.label === b.label && a.label !== "." && a.label !== "?" &&
          a.confidence >= 0.85 && b.confidence >= 0.85 && a.margin >= 0.5 && b.margin >= 0.5) {
        const best = a.confidence >= b.confidence ? a : b;
        boardPreds[i] = best;
        allProbs[8 + i] = best.probs;
        rescuedDarkBoard = true;
      }
    }
  }
  if (rescuedDarkBoard) reading = constrainedDecode21(allProbs.slice(0, 8), allProbs.slice(8, 21));
  if (cache) cache.darkBoardReady = darkBoardReady;

  // Compare gradual motion against the pixels actually classified, not
  // against an ever-moving reference from the immediately preceding frame.
  const inferred = allProbs.map((p, i) => p !== cache?.probs?.[i]);
  if (cache) {
    cache.chosenK = chosenK;
    cache.patches = activePatches.map((p, i) => inferred[i] ? p : cache.patches[i]);
    cache.probs = allProbs;
  }

  const theirProbs = allProbs.slice(0, 4);
  const ourProbs = allProbs.slice(4, 8);
  const boardProbs = allProbs.slice(8, 21);

  const theirsPreds = Array.from({ length: 4 }, (_, i) => syncSlotPrediction(handPreds[i], reading.theirs[i], theirProbs[i]));
  const oursPreds = Array.from({ length: 4 }, (_, i) => syncSlotPrediction(handPreds[4 + i], reading.ours[i], ourProbs[i]));
  const syncedBoardPreds = Array.from({ length: 13 }, (_, i) => syncSlotPrediction(boardPreds[i], reading.board[i], boardProbs[i], i));

  const visualLockedSlots = new Set();
  if (chosenK >= 1 && chosenK <= 3) {
    for (let i = 4 - chosenK; i < 4; i++) visualLockedSlots.add(i);
  }
  const acceptedConfs = [...theirsPreds, ...oursPreds, ...syncedBoardPreds]
    .filter((p) => p.label !== "?")
    .map((p) => p.confidence);
  const minAcceptedConfidence = acceptedConfs.length > 0 ? Math.min(...acceptedConfs) : 0;

  return {
    reading,
    ourPredictions: oursPreds,
    theirPredictions: theirsPreds,
    boardPredictions: syncedBoardPreds,
    ourPatches: chosenOurPatches,
    theirPatches,
    theirProbs,
    ourProbs,
    boardProbs,
    visualLockedSlots,
    inferred,
    minAcceptedConfidence,
    viewport: vp,
  };
}

function matchWordScoreSuffix(segs, probs, topPred) {
  const n = segs.length;
  if (n < 4 || n > 9) return null;
  for (const k of [2, 1]) {
    const m = n - k;
    if (m < 3 || m > 7) continue;
    const s0 = segs[0];
    const h0 = Math.max(8, (s0.yb ?? s0.sy1) - (s0.ya ?? s0.sy0));
    const midY0 = ((s0.ya ?? s0.sy0) + (s0.yb ?? s0.sy1)) * 0.5;
    let dGap = 0;
    if (k === 2) {
      const s1 = segs[1];
      dGap = s1.a - s0.b;
      if (dGap < 0 || dGap > Math.max(4, Math.ceil(h0 * 0.34))) continue;
      const midY1 = ((s1.ya ?? s1.sy0) + (s1.yb ?? s1.sy1)) * 0.5;
      if (Math.abs(midY1 - midY0) > h0 * 0.5) continue;
    }
    const wordGap = segs[k].a - segs[k - 1].b;
    if (wordGap < Math.max(4, Math.floor(h0 * 0.34))) continue;
    if (k === 2 && (wordGap < dGap + 3 || wordGap < dGap * 1.75)) continue;

    let maxSufGap = 0;
    let badRow = false;
    let nonDigitCount = 0;
    for (let j = k; j < n; j++) {
      const sj = segs[j];
      const midYj = ((sj.ya ?? sj.sy0) + (sj.yb ?? sj.sy1)) * 0.5;
      if (Math.abs(midYj - midY0) > h0 * 0.45) { badRow = true; break; }
      if (j > k) maxSufGap = Math.max(maxSufGap, sj.a - segs[j - 1].b);
      const pr = topPred(probs[j]);
      if (pr.bestIdx === 10 || pr.maxDigit < 0.72) nonDigitCount++;
    }
    if (badRow) continue;
    if (maxSufGap > Math.max(5, Math.ceil(h0 * 0.36))) continue;
    if (wordGap < maxSufGap + 2) continue;
    const sufWidth = segs[n - 1].b - segs[k].a;
    if (sufWidth < h0 * 2.2) continue;
    if (nonDigitCount < (m === 3 ? 1 : 2)) continue;

    let digitsOk = true;
    for (let j = 0; j < k; j++) {
      const pr = topPred(probs[j]);
      const wideCluster = k === 1 && (segs[0].b - segs[0].a) >= h0 * 0.95;
      if (!(pr.bestIdx < 10 && pr.bestVal >= 0.60) && !wideCluster) {
        digitsOk = false;
        break;
      }
    }
    if (digitsOk) return k;
  }
  return null;
}

function decodeScoreCrop(pixels, digitModel, relThresh, minAbsThresh, strict = false, portraitCrop = false) {
  const stride = DIGIT_W * DIGIT_H;

  const topPred = (p) => {
    let bestIdx = 0, bestVal = -1, runnerUp = 0, maxDigit = 0;
    for (let c = 0; c < 11; c++) {
      if (p[c] > bestVal) {
        runnerUp = Math.max(0, bestVal);
        bestVal = p[c];
        bestIdx = c;
      } else if (p[c] > runnerUp) {
        runnerUp = p[c];
      }
      if (c < 10 && p[c] > maxDigit) maxDigit = p[c];
    }
    return { bestIdx, bestVal, runnerUp, maxDigit };
  };

  const segRes = extractScoreDigitSegments(pixels, relThresh, minAbsThresh);
  const allCandidates = segRes.allCandidates ?? segRes.digitSegments ?? [];
  let hasFen = Boolean(segRes.hasFen);
  if (allCandidates.length === 0) return { score: null, hasFen };

  const batch = new Float32Array(allCandidates.length * stride);
  for (let i = 0; i < allCandidates.length; i++) {
    batch.set(allCandidates[i].patch, i * stride);
  }
  const probs = runModel(digitModel, batch, allCandidates.length, 1);

  let endIdx = allCandidates.length;
  const wordSuffixK = matchWordScoreSuffix(allCandidates, probs, topPred);
  if (wordSuffixK !== null) {
    // At small scales a high threshold can erase the units digit. A space
    // wider than a whole glyph before POINT(S) needs a second look.
    const [first, next] = allCandidates;
    if (wordSuffixK === 1 && next.a - first.b > 1.25 * (first.yb - first.ya)) {
      return { score: null, hasFen: true };
    }
    hasFen = true;
    endIdx = wordSuffixK;
  } else {
    const lastCand = allCandidates[endIdx - 1];
    const lastP = probs[endIdx - 1];
    const { bestIdx: lastBestIdx, maxDigit: lastMaxDigit } = topPred(lastP);

    if (strict) {
      // A broken suffix can resemble another 1. A real two-digit number
      // has a smaller gap between its digits than before the suffix.
      if (endIdx === 3 && lastCand.a - allCandidates[1].b < (allCandidates[1].a - allCandidates[0].b) / 2) {
        return { score: null, hasFen: false };
      }
      const strictFen =
        (lastBestIdx === 10 && lastP[10] >= 0.62) ||
        (allCandidates.length >= 2 && lastCand.wFrac >= 0.115 && lastCand.x1Frac >= 0.46 && lastMaxDigit < 0.65 && lastP[10] >= 0.45);
      if (!strictFen) return { score: null, hasFen: false };
      hasFen = true;
      endIdx--;
    } else if (
      (lastBestIdx === 10 && lastP[10] >= 0.45) ||
      (allCandidates.length >= 2 && lastCand.wFrac >= 0.115 && lastCand.x1Frac >= 0.46 && lastMaxDigit < 0.75)
    ) {
      hasFen = true;
      endIdx--;
    }

    while (!strict && endIdx > 1) {
      const tailCand = allCandidates[endIdx - 1];
      const tailP = probs[endIdx - 1];
      const { bestIdx: tailBestIdx } = topPred(tailP);
      if (tailCand.wFrac >= 0.115 && tailCand.x1Frac >= 0.46 && tailBestIdx === 10 && tailP[10] >= 0.45) {
        hasFen = true;
        endIdx--;
      } else {
        break;
      }
    }
  }

  const trySplitDigitFen = () => {
    if (allCandidates.length !== 1 || allCandidates[0].clipped ||
        allCandidates[0].wFrac < 0.17 || allCandidates[0].x1Frac < 0.46 || !pixels.luma || !pixels.width) {
      return null;
    }
    const cand = allCandidates[0];
    const bw = cand.b - cand.a;
    const loCol = cand.a + Math.max(2, Math.floor(bw * 0.22));
    const hiCol = Math.min(cand.b - 3, cand.a + Math.ceil(bw * 0.55));
    if (bw < 7 || loCol > hiCol) return null;
    let splitX = -1, minColSum = Infinity;
    for (let x = loCol; x <= hiCol; x++) {
      let sum = 0;
      for (let y = cand.ya; y < cand.yb; y++) sum += pixels.luma[y * pixels.width + x];
      if (sum < minColSum) { minColSum = sum; splitX = x; }
    }
    if (splitX - cand.a < 2 || cand.b - splitX < 3) return null;
    const splitBatch = new Float32Array(2 * stride);
    splitBatch.set(resizeDigitBox(pixels.luma, pixels.width, Math.max(0, cand.a - 1), splitX, cand.ya, cand.yb), 0);
    splitBatch.set(resizeDigitBox(pixels.luma, pixels.width, splitX, Math.min(pixels.width, cand.b + 1), cand.ya, cand.yb), stride);
    const splitProbs = runModel(digitModel, splitBatch, 2, 1);
    const pL = topPred(splitProbs[0]);
    const pR = topPred(splitProbs[1]);
    if (pR.bestIdx === 10 && splitProbs[1][10] >= 0.62 &&
        pL.bestIdx < 10 && pL.bestVal >= 0.75 && pL.bestVal - pL.runnerUp >= 0.30) {
      return { score: pL.bestIdx, hasFen: true, confidence: pL.bestVal };
    }
    return null;
  };

  if (endIdx < 1 || endIdx > 2) {
    if (endIdx === 0) {
      const splitRes = trySplitDigitFen();
      if (splitRes) return splitRes;
    }
    return { score: null, hasFen };
  }

  for (let i = 0; i < endIdx; i++) {
    if (allCandidates[i].clipped) return { score: null, hasFen: false };
  }

  const acceptDigit = (pred) => {
    if (pred.bestIdx >= 10) return false;
    if (!strict && !hasFen) return pred.bestVal >= 0.80 && pred.bestVal - pred.runnerUp >= 0.35;
    // The word matcher has already verified both digits and the gap to the
    // suffix. Strict reads are also corroborated across separate crops.
    if (strict && wordSuffixK === 2) return pred.bestVal >= 0.60 && pred.bestVal - pred.runnerUp >= 0.30;
    if (!portraitCrop) return pred.bestVal >= 0.72 && pred.bestVal - pred.runnerUp >= 0.30;
    return pred.bestVal >= 0.55 && pred.bestVal - pred.runnerUp >= 0.25;
  };

  let digits = "";
  let confidence = 1;
  let failed = false;
  for (let i = 0; i < endIdx; i++) {
    const pred = topPred(probs[i]);
    // A missing middle or a thin remnant beside the suffix can still score
    // highly as a different digit, even when anchored at the portrait.
    const digit = allCandidates[i];
    const digitHeight = digit.yb - digit.ya;
    const sliver = endIdx === 1 && pred.bestIdx === 1 && (digit.b - digit.a) * 4 <= digitHeight;
    if (strict && (sliver || digit.maxRowGap * 4 >= digitHeight)) {
      return { score: null, hasFen };
    }
    if (acceptDigit(pred)) {
      digits += String(pred.bestIdx);
      confidence = Math.min(confidence, pred.bestVal);
    } else {
      failed = true;
      break;
    }
  }

  // Try valley-splitting a touching two-digit cluster before the score suffix.
  if (failed && endIdx === 1 && hasFen && allCandidates[0].wFrac >= 0.125 && allCandidates[0].a != null) {
    const cand = allCandidates[0];
    const bw = cand.b - cand.a;
    // A tighter score crop increases wFrac. A single 0 must not split into 11.
    if (bw >= Math.max(5, 0.34 * pixels.height) && pixels.luma && pixels.width) {
      const loCol = cand.a + Math.max(2, Math.floor(bw * 0.30));
      const hiCol = Math.min(cand.b - 2, cand.a + Math.ceil(bw * 0.70));
      let splitX = -1, minColSum = Infinity;
      for (let x = loCol; x <= hiCol; x++) {
        let sum = 0;
        for (let y = cand.ya; y < cand.yb; y++) sum += pixels.luma[y * pixels.width + x];
        if (sum < minColSum) { minColSum = sum; splitX = x; }
      }
      if (splitX - cand.a >= 2 && cand.b - splitX >= 2) {
        const splitBatch = new Float32Array(2 * stride);
        splitBatch.set(resizeDigitBox(pixels.luma, pixels.width, Math.max(0, cand.a - 1), splitX, cand.ya, cand.yb), 0);
        splitBatch.set(resizeDigitBox(pixels.luma, pixels.width, splitX, Math.min(pixels.width, cand.b + 1), cand.ya, cand.yb), stride);
        const splitProbs = runModel(digitModel, splitBatch, 2, 1);
        const p0 = topPred(splitProbs[0]);
        const p1 = topPred(splitProbs[1]);
        if (p0.bestIdx < 10 && p1.bestIdx < 10 && p0.bestVal >= 0.70 && p1.bestVal >= 0.70 &&
            (!portraitCrop || (p0.bestVal - p0.runnerUp >= 0.25 && p1.bestVal - p1.runnerUp >= 0.25))) {
          digits = `${p0.bestIdx}${p1.bestIdx}`;
          confidence = Math.min(p0.bestVal, p1.bestVal);
          failed = false;
        }
      }
    }
  }

  if (failed) {
    const splitRes = trySplitDigitFen();
    if (splitRes) return splitRes;
    return { score: null, hasFen };
  }

  const val = parseInt(digits, 10);
  return { score: (Number.isInteger(val) && val >= 0 && val <= 84) ? val : null, hasFen, confidence };
}

function addScoreVote(votes, result) {
  if (result.score === null) return;
  const entry = votes.get(result.score) ?? { count: 0, sumConf: 0, best: result };
  entry.count++;
  entry.sumConf += result.confidence ?? 0;
  if (result.confidence > entry.best.confidence) entry.best = result;
  votes.set(result.score, entry);
}

function pickConsensusScore(votes) {
  if (!votes.size) return null;
  const entries = [...votes.values()].sort((a, b) => (b.count - a.count) || (b.sumConf - a.sumConf));
  const top = entries[0];
  if (top.count < 2) return null;
  if (entries.length === 1 || (top.count >= entries[1].count * 2 && top.best.confidence >= 0.80)) {
    return top.best;
  }
  return null;
}

export function decodeScoreRegion(rgba, w, h, vp, ry, digitModel, usePortrait = true, cachedPortrait = null) {
  const hud = sideViewport(vp, "left", ry > 616);
  const cropAt = (offset) => cropScoreGray(rgba, w, h, hud, 105, ry + offset, 155, 56);
  const crop = cropAt(0);
  const primary = decodeScoreCrop(crop, digitModel, 0.60, 0.36);
  if (primary.score !== null) return primary;
  const retry = decodeScoreCrop(crop, digitModel, 0.48, 0.28);
  if (retry.score !== null) return {
    ...retry, hasFen: primary.hasFen || retry.hasFen,
  };
  const dimRetry = decodeScoreCrop(crop, digitModel, 0.52, 0.20);
  if (dimRetry.score !== null) return {
    ...dimRetry, hasFen: primary.hasFen || retry.hasFen || dimRetry.hasFen,
  };

  // A clipped HUD on some aspect ratios can move the score vertically.
  // Accept a dominant high-confidence value seen across distinct crops.
  const votes = new Map();
  for (const offset of [3, -3, 6, -6, 9, -9, 12, -12, 18, -18, 24, -24]) {
    addScoreVote(votes, decodeScoreCrop(cropAt(offset), digitModel, 0.60, 0.36, true));
  }
  const consensus = pickConsensusScore(votes);
  if (consensus) return consensus;

  if (usePortrait) {
    const fallback = readScoreFallback(rgba, w, h, vp, ry, digitModel, cachedPortrait);
    if (fallback) return fallback;
  }
  return {
    score: retry.score,
    confidence: retry.confidence,
    hasFen: primary.hasFen || retry.hasFen,
  };
}

// Multiple thresholds or scales around the same center get one vote.
// Discard an alignment entirely when it produces conflicting scores.
function readScoreAtAlignment(variants, read) {
  let best = null;
  for (const variant of variants) {
    const result = read(variant);
    if (result.score === null) continue;
    if (best && result.score !== best.score) return null;
    if (!best || result.confidence > best.confidence) best = result;
  }
  return best;
}

// Also used by the desktop reader for tiny scores and text recognition misses.
export function readScoreFallback(rgba, w, h, vp, ry, digitModel, cachedPortrait = null) {
  const hud = sideViewport(vp, "left", ry > 616);
  const height = Math.round(56 * hud.h / 1152);
  if (height >= 14 && height <= 32) {
    // Keep the tens digit of English labels and trim only the right glow.
    const readAt = (offset, span = 56) => {
      const crop = cropScoreGray(rgba, w, h, hud, 105, ry + offset, 129, span, true);
      const enlarged = enlargeSmallScore(crop);
      return readScoreAtAlignment([0.60, 0.56, 0.52, 0.48, 0.44, 0.40, 0.36],
        threshold => decodeScoreCrop(enlarged, digitModel, threshold, 0.28, true));
    };
    const shift = Math.max(3, 1152 / hud.h);
    const base = readAt(0), shifted = readAt(shift);
    // Verify a lone result in a taller crop. In the 3x range include one
    // extra bottom row so rounding the segmentation band doesn't lose it.
    const first = base ?? shifted;
    if (first) {
      const second = base && shifted ? shifted : readAt(-shift, 56 + (height < 24 ? 3 : 2) * shift);
      if (second?.score === first.score) {
        return first.confidence >= second.confidence ? first : second;
      }
    }
  }
  return readScoreAtPortrait(rgba, w, h, vp, ry, digitModel, cachedPortrait);
}

function tryReadAtLocatedPortrait(rgba, w, h, portrait, digitModel) {
  const passes = [
    [true, 0.60, 0.36],
    [true, 0.48, 0.28],
    [false, 0.60, 0.32],
  ];
  for (const [neutral, relThresh, minAbsThresh] of passes) {
    const detected = new Map();
    // A scaled HUD can put the score above the usual band. Probe far
    // enough to confirm that row at two different vertical positions.
    for (const shift of [-0.08, 0, 0.08, 0.14, 0.20]) {
      const result = readScoreAtAlignment([0.86, 1, 1.12], size => {
        const sy = size * portrait.ry / 70, sx = size * portrait.rx / 70;
        const cx = portrait.x + portrait.rx * 0.07;
        const cy = portrait.y - portrait.ry * (1.47 + shift);
        const view = { x: cx - 182.5 * sx, y: cy - 154 * sy, w: 2048 * sx, h: 1152 * sy };
        const crop = cropScoreGray(rgba, w, h, view, 105, 168, 155, 56, neutral);
        return decodeScoreCrop(crop, digitModel, relThresh, minAbsThresh, true, true);
      });
      if (result) addScoreVote(detected, result);
    }
    const consensus = pickConsensusScore(detected);
    if (consensus) return { ...consensus, portrait };
  }
  return null;
}

export function readScoreAtPortrait(rgba, w, h, vp, ry, digitModel, cachedPortrait = null) {
  if (cachedPortrait) {
    const hit = tryReadAtLocatedPortrait(rgba, w, h, cachedPortrait, digitModel);
    if (hit) return hit;
  }
  const portrait = locateScorePortrait(rgba, w, h, vp, ry > 616);
  if (!portrait) return null;
  return tryReadAtLocatedPortrait(rgba, w, h, portrait, digitModel);
}


function classifyUIProbs(p, minConf = 0.70, minMargin = 0.25) {
  let c1 = 0, p1 = -1, c2 = 0, p2 = -1;
  for (let c = 0; c < UI_CLASSES.length; c++) {
    const v = p[c];
    if (v > p1) {
      p2 = p1; c2 = c1;
      p1 = v; c1 = c;
    } else if (v > p2) {
      p2 = v; c2 = c;
    }
  }
  if (c1 === UI_OTHER_INDEX || p1 < minConf || (p1 - Math.max(0, p2)) < minMargin) {
    return null;
  }
  return { label: UI_CLASSES[c1], confidence: p1 };
}

function extractBandTextBoxes(luma, W, H, yStart, yEnd, maxVGap = Math.max(2, Math.round(H * 0.008))) {
  const y0B = Math.max(0, yStart);
  const y1B = Math.min(H, yEnd);
  const bandH = y1B - y0B;
  if (bandH < 8 || W < 20) return [];

  let bandMax = 0;
  const samples = [];
  for (let y = y0B; y < y1B; y++) {
    const rowOff = y * W;
    for (let x = 0; x < W; x++) {
      const v = luma[rowOff + x];
      if (v > bandMax) bandMax = v;
      if ((y & 1) === 0 && (x & 1) === 0) samples.push(v);
    }
  }
  if (!samples.length) return [];
  samples.sort((a, b) => a - b);
  const bandP25 = samples[Math.floor(samples.length * 0.25)];
  if (bandMax < 0.45 || bandMax - bandP25 < 0.18) return [];
  const thresh = Math.max(0.45, bandP25 + (bandMax - bandP25) * 0.55);

  let activeTotal = 0;
  const activeRows = new Uint8Array(bandH);
  for (let ry = 0; ry < bandH; ry++) {
    const rowOff = (y0B + ry) * W;
    let cnt = 0;
    for (let x = 0; x < W; x++) {
      if (luma[rowOff + x] > thresh) cnt++;
    }
    activeTotal += cnt;
    if (cnt >= 2 && cnt < Math.floor(W * 0.85)) activeRows[ry] = 1;
  }
  if (activeTotal / (W * bandH) > 0.35) return [];

  const minH = Math.max(6, Math.round(H * 0.015));
  const rowBands = [];
  let inBand = false, ra = 0, gap = 0;
  for (let ry = 0; ry < bandH; ry++) {
    if (activeRows[ry]) {
      if (!inBand) { ra = ry; inBand = true; }
      gap = 0;
    } else if (inBand) {
      gap++;
      if (gap > maxVGap) {
        const rb = ry - gap + 1;
        if (rb - ra >= minH) rowBands.push([ra, rb]);
        inBand = false;
      }
    }
  }
  if (inBand && bandH - ra >= minH) rowBands.push([ra, bandH]);

  const boxes = [];
  const colHas = new Uint8Array(W);
  for (const [r0, r1] of rowBands) {
    const lineH = r1 - r0;
    colHas.fill(0);
    for (let x = 0; x < W; x++) {
      for (let ry = r0; ry < r1; ry++) {
        if (luma[(y0B + ry) * W + x] > thresh) { colHas[x] = 1; break; }
      }
    }
    const maxHGap = Math.max(4, Math.round(lineH * 1.0));
    let inCol = false, ca = 0, cgap = 0;
    const spans = [];
    for (let x = 0; x < W; x++) {
      if (colHas[x]) {
        if (!inCol) { ca = x; inCol = true; }
        cgap = 0;
      } else if (inCol) {
        cgap++;
        if (cgap > maxHGap) {
          const cb = x - cgap + 1;
          if (cb - ca >= 8) spans.push([ca, cb]);
          inCol = false;
        }
      }
    }
    if (inCol && W - ca >= 8) spans.push([ca, W]);

    for (const [c0, c1] of spans) {
      let firstY = -1, lastY = -1;
      for (let ry = r0; ry < r1; ry++) {
        const rowOff = (y0B + ry) * W;
        for (let x = c0; x < c1; x++) {
          if (luma[rowOff + x] > thresh) {
            if (firstY < 0) firstY = ry;
            lastY = ry;
            break;
          }
        }
      }
      if (firstY < 0) continue;
      const xa = Math.max(0, c0 - 2);
      const xb = Math.min(W, c1 + 2);
      const ya = Math.max(y0B, y0B + firstY - 2);
      const yb = Math.min(y1B, y0B + lastY + 3);
      const bw = xb - xa;
      const bh = yb - ya;
      if (bw < 8 || bh < 6) continue;
      if (bw > W * 0.80 && bh > bandH * 0.60) continue;
      boxes.push({
        xa, xb, ya, yb,
        cx: (xa + xb) / (2 * W),
        cy: (ya + yb) / (2 * H),
      });
    }
  }
  return boxes;
}

function decodeSettlementScoreBox(luma, W, box, digitModel) {
  const { xa, xb, ya, yb } = box;
  const bw = xb - xa;
  const bh = yb - ya;
  if (bh < 6 || bw < 10) return null;

  let mx = 0;
  const vals = [];
  for (let y = ya; y < yb; y++) {
    const rowOff = y * W;
    for (let x = xa; x < xb; x++) {
      const v = luma[rowOff + x];
      if (v > mx) mx = v;
      vals.push(v);
    }
  }
  vals.sort((a, b) => a - b);
  const bg = vals[Math.floor(vals.length * 0.25)];
  if (mx < 0.45 || mx - bg < 0.18) return null;
  const thresh = Math.max(0.45, bg + (mx - bg) * 0.50);

  const colHas = new Uint8Array(bw);
  for (let x = 0; x < bw; x++) {
    for (let y = ya; y < yb; y++) {
      if (luma[y * W + (xa + x)] > thresh) { colHas[x] = 1; break; }
    }
  }

  const segs = [];
  let inSeg = false, s0 = 0;
  for (let x = 0; x < bw; x++) {
    if (colHas[x] && !inSeg) { s0 = x; inSeg = true; }
    else if (!colHas[x] && inSeg) {
      if (x - s0 >= 1) segs.push([s0, x]);
      inSeg = false;
    }
  }
  if (inSeg && bw - s0 >= 1) segs.push([s0, bw]);
  if (segs.length < 2) return null;

  const patches = [];
  const aspects = [];
  const segBounds = [];
  const minThinBH = Math.max(6, Math.floor(bh * 0.55));
  for (const [a, b] of segs) {
    let firstY = -1, lastY = -1;
    for (let y = ya; y < yb; y++) {
      const rowOff = y * W;
      for (let x = a; x < b; x++) {
        if (luma[rowOff + (xa + x)] > thresh) {
          if (firstY < 0) firstY = y;
          lastY = y;
          break;
        }
      }
    }
    if (firstY < 0) continue;
    const sy0 = Math.max(ya, firstY - 1);
    const sy1 = Math.min(yb, lastY + 2);
    const sx0 = Math.max(xa, xa + a - 1);
    const sx1 = Math.min(xb, xa + b + 1);
    const segH = sy1 - sy0;
    if (segH < 5) continue;
    if (b - a === 1 && segH < minThinBH) continue;
    patches.push(resizeDigitBox(luma, W, sx0, sx1, sy0, sy1));
    aspects.push((b - a) / Math.max(1, segH));
    segBounds.push({ a, b, sy0, sy1 });
  }
  if (patches.length < 2) return null;

  const stride = DIGIT_W * DIGIT_H;
  const batch = new Float32Array(patches.length * stride);
  for (let i = 0; i < patches.length; i++) batch.set(patches[i], i * stride);
  const probs = runModel(digitModel, batch, patches.length, 1);

  const topPredBox = (p) => {
    let bestIdx = 0, bestVal = -1, maxDigit = 0;
    for (let c = 0; c < 11; c++) {
      if (p[c] > bestVal) { bestVal = p[c]; bestIdx = c; }
      if (c < 10 && p[c] > maxDigit) maxDigit = p[c];
    }
    return { bestIdx, bestVal, maxDigit };
  };

  let segCount = probs.length - 1;
  const wordSuffixK = matchWordScoreSuffix(segBounds, probs, topPredBox);
  if (wordSuffixK !== null) {
    segCount = wordSuffixK;
  } else {
    const lastP = probs[probs.length - 1];
    let lastIdx = 0, lastVal = -1, maxLastDigit = 0;
    for (let c = 0; c < 11; c++) {
      if (lastP[c] > lastVal) { lastVal = lastP[c]; lastIdx = c; }
      if (c < 10 && lastP[c] > maxLastDigit) maxLastDigit = lastP[c];
    }
    const hasFen = (lastIdx === 10 && lastP[10] >= 0.50) || (aspects[aspects.length - 1] >= 0.72 && maxLastDigit < 0.75);
    if (!hasFen) return null;
  }

  let digits = "";
  for (let i = 0; i < segCount; i++) {
    const p = probs[i];
    let bestIdx = 0, bestVal = -1;
    for (let c = 0; c < 11; c++) {
      if (p[c] > bestVal) { bestVal = p[c]; bestIdx = c; }
    }
    if (bestIdx < 10 && bestVal >= 0.55) {
      digits += String(bestIdx);
    } else if (segCount === 1 && i === 0) {
      const b0 = segBounds[0];
      const segW = b0.b - b0.a;
      if (segW >= Math.max(6, Math.floor(bh * 0.65))) {
        const loCol = xa + b0.a + Math.max(2, Math.floor(segW * 0.30));
        const hiCol = xa + Math.min(b0.b - 2, b0.a + Math.ceil(segW * 0.70));
        let splitX = -1, minColSum = Infinity;
        for (let x = loCol; x <= hiCol; x++) {
          let sum = 0;
          for (let y = b0.sy0; y < b0.sy1; y++) sum += luma[y * W + x];
          if (sum < minColSum) { minColSum = sum; splitX = x; }
        }
        if (splitX - (xa + b0.a) >= 2 && (xa + b0.b) - splitX >= 2) {
          const splitBatch = new Float32Array(2 * stride);
          splitBatch.set(resizeDigitBox(luma, W, Math.max(xa, xa + b0.a - 1), splitX, b0.sy0, b0.sy1), 0);
          splitBatch.set(resizeDigitBox(luma, W, splitX, Math.min(xb, xa + b0.b + 1), b0.sy0, b0.sy1), stride);
          const splitProbs = runModel(digitModel, splitBatch, 2, 1);
          const bestOf = (sp) => {
            let idx = 0, val = -1;
            for (let c = 0; c < 11; c++) if (sp[c] > val) { val = sp[c]; idx = c; }
            return { idx, val };
          };
          const d0 = bestOf(splitProbs[0]);
          const d1 = bestOf(splitProbs[1]);
          if (d0.idx < 10 && d1.idx < 10 && d0.val >= 0.70 && d1.val >= 0.70) {
            digits = `${d0.idx}${d1.idx}`;
            break;
          }
        }
      }
      return null;
    } else {
      return null;
    }
  }
  if (!digits) return null;
  const val = parseInt(digits, 10);
  return (Number.isInteger(val) && val >= 0 && val <= 84) ? val : null;
}

export function recognizeSettlement(rgba, w, h, digitModel, uiModel, viewport = null) {
  if (!uiModel || !digitModel) return null;
  const vp = viewport ?? detectViewport(rgba, w, h);
  // The hands disappear under the result overlay. A centered title is a
  // reason to retry the full game area, but require both scores on that path.
  return readSettlement(rgba, w, h, digitModel, uiModel, vp, () => {
    const bounds = detectGameBounds(rgba, w, h);
    if (bounds.w <= vp.w * 1.03 && bounds.h <= vp.h * 1.03) return null;
    const retry = readSettlement(rgba, w, h, digitModel, uiModel, bounds);
    return retry?.ourScore != null && retry.theirScore != null ? retry : null;
  });
}

function readSettlement(rgba, w, h, digitModel, uiModel, vp, retry = null) {
  const { luma, width: W, height: H } = cropScoreGray(rgba, w, h, vp, 520, 120, 1000, 880);
  if (W < 40 || H < 40) return null;

  const bannerBoxes = extractBandTextBoxes(luma, W, H, 0, Math.floor(H * 0.32));
  // Side ornaments distort the large title when resized as plain text.
  // Require the next-game button and two aligned scores in this layout.
  const decorated = bannerBoxes.some(b => b.cy < 0.25 && Math.abs(b.cx - 0.5) < 0.1 &&
    b.xb - b.xa > W * 0.32 && b.yb - b.ya > H * 0.075);
  // Descenders in player names may end just two pixels above the score.
  const midBoxes = decorated
    ? extractBandTextBoxes(luma, W, H, Math.floor(H * 0.68), Math.floor(H * 0.85), 0)
    : extractBandTextBoxes(luma, W, H, Math.floor(H * 0.48), Math.floor(H * 0.85));
  const btnBoxes = extractBandTextBoxes(luma, W, H, Math.floor(H * 0.76), H);

  const uiCands = [];
  for (const b of bannerBoxes) {
    if (!decorated && b.cy < 0.30) uiCands.push({ role: "banner", box: b });
  }
  for (const b of btnBoxes) {
    if (b.cy <= 0.78 || (decorated && Math.abs(b.cx - 0.5) > 0.1)) continue;
    if (decorated && b.xb - b.xa > W * 0.32 && b.yb - b.ya > H * 0.05) {
      // On scaled captures the bright frame overwhelms the centered label.
      const dx = Math.round((b.xb - b.xa) * 0.27);
      const dxWide = Math.round((b.xb - b.xa) * 0.13);
      const dy = Math.round((b.yb - b.ya) * 0.27);
      uiCands.push({ role: "btn", box: { xa: b.xa + dx, xb: b.xb - dx, ya: b.ya + dy, yb: b.yb - dy } });
      uiCands.push({ role: "btn", box: { xa: b.xa + dxWide, xb: b.xb - dxWide, ya: b.ya + dy, yb: b.yb - dy } });
    } else {
      uiCands.push({ role: "btn", box: b });
    }
  }

  let ourScore = null;
  let ourScoreCy = null;
  let theirScore = null;
  let theirScoreCy = null;
  for (const b of midBoxes) {
    if (b.cx < 0.48 && ourScore === null) {
      const sc = decodeSettlementScoreBox(luma, W, b, digitModel);
      if (sc !== null) {
        ourScore = sc;
        ourScoreCy = b.cy;
      }
    } else if (b.cx > 0.52) {
      const sc = decodeSettlementScoreBox(luma, W, b, digitModel);
      if (sc !== null && theirScore === null) {
        theirScore = sc;
        theirScoreCy = b.cy;
      } else if (sc === null && b.cy <= 0.78) {
        uiCands.push({ role: "right_name", box: b });
      }
    }
  }

  if (decorated && (ourScore === null || theirScore === null || Math.abs(ourScoreCy - theirScoreCy) > 0.02)) {
    return retry?.() ?? null;
  }

  let bannerOutcome = null;
  let bannerBestP = -1;
  let hasNextBtn = false;
  let opponentName = null;
  let houseBestDist = Infinity;

  if (uiCands.length > 0) {
    const stride = TEXT_W * TEXT_H;
    const batch = new Float32Array(uiCands.length * stride);
    for (let i = 0; i < uiCands.length; i++) {
      const { xa, xb, ya, yb } = uiCands[i].box;
      batch.set(resizeTextBox(luma, W, xa, xb, ya, yb), i * stride);
    }
    const probs = runModel(uiModel, batch, uiCands.length, 1);
    for (let i = 0; i < uiCands.length; i++) {
      const pred = classifyUIProbs(probs[i], 0.70, 0.25);
      if (!pred) continue;
      const { role, box } = uiCands[i];
      if (role === "banner" && (pred.label === "win" || pred.label === "loss" || pred.label === "tie") && pred.confidence > bannerBestP) {
        bannerOutcome = pred.label;
        bannerBestP = pred.confidence;
      } else if (role === "btn" && pred.label === "next_btn") {
        hasNextBtn = true;
      } else if (role === "right_name" && pred.label === "house") {
        const dist = theirScoreCy !== null ? Math.abs(box.cy - theirScoreCy) : box.cy;
        if (theirScoreCy === null || (box.cy < theirScoreCy && dist < houseBestDist)) {
          opponentName = "house"; // canonical id; the UI renders it via i18n (opp.house)
          houseBestDist = dist;
        }
      }
    }
  }

  if (!hasNextBtn && !(bannerOutcome !== null && ourScore !== null && theirScore !== null)) {
    // On a stretched screen one ornament can split from the title. Its
    // remaining box still crosses the center even if its midpoint moves.
    const centered = bannerBoxes.some(b => b.cy < 0.30 &&
      (Math.abs(b.cx - 0.5) < 0.1 || (b.xa <= W / 2 && b.xb >= W / 2)));
    return centered && retry ? retry() : null;
  }

  let outcome;
  if (ourScore !== null && theirScore !== null) {
    const scoreOutcome = ourScore > theirScore ? "win" : ourScore < theirScore ? "loss" : "tie";
    if (bannerOutcome !== null && bannerOutcome !== scoreOutcome) return null;
    outcome = scoreOutcome;
  } else if (bannerOutcome !== null) {
    outcome = bannerOutcome;
  } else {
    return null;
  }

  return {
    outcome,
    ourScore,
    theirScore,
    opponentName,
    bannerOutcome,
  };
}

export function recognizeMeta(rgba, w, h, reading, digitModel, viewport = null, uiModel = null, checkedSettlement, hudCache = null) {
  const vp = viewport ?? detectViewport(rgba, w, h);
  const boardKnown = reading?.board?.filter((x) => x !== "?").length ?? 0;
  const handsKnown = [...(reading?.ours ?? []), ...(reading?.theirs ?? [])].filter((x) => x !== "?").length;
  const usePortrait = reading == null || boardKnown >= 4 || handsKnown >= 2;

  const vpKey = `${w}x${h}:${Math.round(vp.x)},${Math.round(vp.y)},${Math.round(vp.w)},${Math.round(vp.h)}`;
  if (hudCache && hudCache.vpKey !== vpKey) {
    hudCache.vpKey = vpKey;
    hudCache.theirPortrait = null;
    hudCache.ourPortrait = null;
  }

  const theirRes = decodeScoreRegion(rgba, w, h, vp, 168, digitModel, usePortrait, hudCache?.theirPortrait ?? null);
  const ourRes = decodeScoreRegion(rgba, w, h, vp, 822, digitModel, usePortrait, hudCache?.ourPortrait ?? null);

  if (hudCache) {
    if (theirRes.portrait) hudCache.theirPortrait = theirRes.portrait;
    if (ourRes.portrait) hudCache.ourPortrait = ourRes.portrait;
  }

  const left = theirRes.portrait ? portraitViewport(theirRes.portrait, false) : sideViewport(vp, "left");
  const lowerLeft = ourRes.portrait ? portraitViewport(ourRes.portrait, true) : sideViewport(vp, "left", true);
  const rightHud = rightHudViewport(vp, ourRes.portrait ?? theirRes.portrait);
  const ourGlow = cyanGlowEnergy(rgba, w, h, lowerLeft, 44, 915, 36, 65)
    + cyanGlowEnergy(rgba, w, h, lowerLeft, 246, 915, 36, 65);
  const oppGlow = cyanGlowEnergy(rgba, w, h, left, 44, 260, 36, 65)
    + cyanGlowEnergy(rgba, w, h, left, 246, 260, 36, 65);

  let glowTurn = "unknown";
  if (ourGlow > oppGlow + 0.015 && ourGlow > 0.025) {
    glowTurn = "ours";
  } else if (oppGlow > ourGlow + 0.015 && oppGlow > 0.025) {
    glowTurn = "theirs";
  }

  let bottomTurn = "unknown";
  let topImpliesOurs = "unknown";
  let hasTradeBtn = false;

  if (uiModel) {
    const stride = TEXT_W * TEXT_H;
    const batch = new Float32Array(3 * stride);
    batch.set(cropTextPatch64x24(rgba, w, h, left, 95, 376, 175, 58), 0);
    batch.set(cropTextPatch64x24(rgba, w, h, lowerLeft, 95, 1030, 175, 58), stride);
    batch.set(cropTextPatch64x24(rgba, w, h, rightHud, 1550, 1015, 390, 60), 2 * stride);
    const uiProbs = runModel(uiModel, batch, 3, 1);

    const oppPred = classifyUIProbs(uiProbs[0], 0.65, 0.25);
    const ourPred = classifyUIProbs(uiProbs[1], 0.65, 0.25);
    const btnPred = classifyUIProbs(uiProbs[2], 0.65, 0.25);

    if (oppPred?.label === "waiting") topImpliesOurs = "ours";
    else if (oppPred?.label === "playing") topImpliesOurs = "theirs";

    if (ourPred?.label === "playing") bottomTurn = "ours";
    else if (ourPred?.label === "waiting") bottomTurn = "theirs";

    hasTradeBtn = btnPred?.label === "trade_btn";
  }

  const hasSingleTradeZone = detectSingleTradeZone(rgba, w, h, vp);
  const hasScoreSignals = theirRes.hasFen || ourRes.hasFen || theirRes.score !== null || ourRes.score !== null;
  const hasUIText = bottomTurn !== "unknown" || topImpliesOurs !== "unknown" || hasTradeBtn || theirRes.hasFen || ourRes.hasFen;

  let turn = "unknown";
  if (uiModel) {
    if (bottomTurn !== "unknown" && topImpliesOurs !== "unknown") {
      turn = bottomTurn === topImpliesOurs ? bottomTurn : "unknown";
    } else if (bottomTurn !== "unknown") {
      turn = (glowTurn === "unknown" || glowTurn === bottomTurn) ? bottomTurn : "unknown";
    } else if (topImpliesOurs !== "unknown") {
      turn = (glowTurn === "unknown" || glowTurn === topImpliesOurs) ? topImpliesOurs : "unknown";
    } else if (hasScoreSignals || hasTradeBtn) {
      turn = glowTurn;
    }
  } else {
    turn = glowTurn;
  }

  const hasUISignals = uiModel ? (hasUIText || hasScoreSignals) : (hasScoreSignals || turn !== "unknown");
  const inGame = hasUISignals && boardKnown >= 10 && handsKnown >= 6;
  const occupiedBoard = reading?.board?.filter((x) => x !== "?" && x !== ".").length ?? 0;
  if (!inGame && occupiedBoard < 1 && handsKnown < 2) {
    turn = "unknown";
  }
  let settlement = null;
  if (!inGame && uiModel) {
    // A null result from the early check also belongs to this frame.
    settlement = checkedSettlement === undefined
      ? recognizeSettlement(rgba, w, h, digitModel, uiModel, vp)
      : checkedSettlement;
  }

  return {
    inGame,
    minDigitConfidence: Math.min(ourRes.confidence ?? 0, theirRes.confidence ?? 0),
    ourScore: ourRes.score,
    theirScore: theirRes.score,
    turn,
    settlement,
    hasTradeBtn,
    hasSingleTradeZone,
  };
}
