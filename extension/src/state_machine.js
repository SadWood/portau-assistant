import { RANKS, cardPatchL1Diff } from "./geometry.js";
import { CONTRACT_LANG, msg, resolve, slotName, t } from "./i18n.js";

export function slotPoints(board, index) {
  let left = index - 1;
  while (left >= 0 && (board[left] === "." || board[left] === "?")) {
    if (board[left] === "?") return null;
    left--;
  }
  let right = index + 1;
  while (right < 13 && (board[right] === "." || board[right] === "?")) {
    if (board[right] === "?") return null;
    right++;
  }
  if (left < 0 || right >= 13) return 2;
  return (index - left === right - index) ? 7 : 4;
}

export function canScoreReading(reading) {
  return reading
    && reading.board.length === 13
    && reading.ours.length === 4
    && !reading.ours.includes("?")
    && !reading.board.includes("?")
    && reading.board.some((c) => c !== ".");
}

/**
 * Returns null when the reading is a legal 56-card layout, otherwise a message spec ({key, params})
 * that the UI renders in the player's language (see i18n.resolve).
 */
export function validateConservationIssue(reading) {
  if (!reading || reading.board.length !== 13 || reading.ours.length !== 4 || reading.theirs.length !== 4) {
    return msg("cons.count");
  }
  if (reading.board.includes("?") || reading.ours.includes("?") || reading.theirs.includes("?")) {
    return msg("cons.unknown");
  }
  if (!reading.board.some((c) => c !== ".")) {
    return msg("cons.emptyBoard");
  }

  const rankCounts = new Map();
  let jokerCount = 0;

  for (let i = 0; i < 13; i++) {
    const cell = reading.board[i];
    if (cell === ".") continue;
    if (cell === "*") {
      jokerCount++;
    } else if (cell === RANKS[i]) {
      rankCounts.set(cell, (rankCounts.get(cell) ?? 0) + 1);
    } else {
      return msg("cons.illegalRank", { rank: RANKS[i], cell });
    }
  }

  for (const card of [...reading.ours, ...reading.theirs]) {
    if (card === "Joker") {
      jokerCount++;
    } else if (RANKS.includes(card)) {
      rankCounts.set(card, (rankCounts.get(card) ?? 0) + 1);
    } else {
      return msg("cons.illegalHand", { card });
    }
  }

  for (const [rank, count] of rankCounts.entries()) {
    if (count > 4) return msg("cons.rankMax", { rank, count });
  }
  if (jokerCount > 4) {
    return msg("cons.jokerMax", { count: jokerCount });
  }
  return null;
}

/** Text form of validateConservationIssue(); defaults to CONTRACT_LANG so callers/tests get stable strings. */
export function validateConservation(reading, lang = CONTRACT_LANG) {
  const issue = validateConservationIssue(reading);
  return issue ? resolve(issue, lang) : null;
}

export function matchesAdvice(advice, reading, meta) {
  if (meta.turn === "theirs") return false;
  if (meta.ourScore !== null && meta.ourScore !== advice.ourScore) return false;
  if (meta.theirScore !== null && meta.theirScore !== advice.theirScore) return false;
  return ["board", "ours", "theirs"].every((zone) =>
    reading[zone].every((card, i) => card === "?" || card === advice[zone][i]));
}

// Negative evidence can invalidate a move before the whole position is
// readable. Never treat "?" alone as proof that a card was played.
export function shouldRetireAdvice(advice, reading, meta, locks) {
  const action = advice.topOption?.action;
  const target = reading.board[action?.slot];
  if (action?.kind === "play" && target !== "?" && target !== ".") return true;
  if (action?.kind === "reclaim" && target !== "?" && target !== "*") return true;
  if (meta.settlement || [...locks].some((i) => !advice.lockedSlots.has(i))) return true;
  return !matchesAdvice(advice, reading, meta);
}

// Slot order matches the classifier batch, not the visual order of the board.
function classifierSlots(reading) {
  return [...reading.theirs, ...reading.ours, ...reading.board];
}

export function slotsToRecheck(frames, previous) {
  const rows = frames.map(classifierSlots);
  const base = previous ? classifierSlots(previous) : rows[0];
  return base.flatMap((card, i) => rows.some((row) => row[i] === "?" || row[i] !== card) ? [i] : []);
}

export function needsMoreMeta(metas) {
  return ["ourScore", "theirScore", "turn"].some((key) =>
    new Set(metas.map((m) => m[key]).filter((v) => v != null && v !== "unknown")).size > 1);
}

// A changed slot needs two independent model runs. A cached probability
// carried into another frame is not a second observation of that change.
export function canConfirmPair(samples, previous, locked) {
  if (!previous || samples.length !== 2 || previous.ourScore == null || previous.theirScore == null ||
      previous.turn === "unknown") return false;
  const frames = samples.map((s) => s.det.reading);
  if (hasKnownConflict(frames) || needsMoreMeta(samples.map((s) => s.meta))) return false;
  for (const { det, meta } of samples) {
    if (!meta.inGame || meta.settlement || meta.turn === "unknown" ||
        meta.ourScore == null || meta.theirScore == null ||
        meta.ourScore < previous.ourScore || meta.theirScore < previous.theirScore ||
        !(meta.minDigitConfidence >= 0.90 && det.minAcceptedConfidence >= 0.90) || validateConservationIssue(det.reading) ||
        det.visualLockedSlots.size !== locked.size ||
        [...locked].some((slot) => !det.visualLockedSlots.has(slot))) return false;
  }
  const { ourScore, theirScore, turn } = samples[0].meta;
  if (!frames[0].board.includes(".") || (locked.size && turn !== "ours")) return false;
  const changed = frames[0].board.flatMap((v, i) => v === previous.reading.board[i] ? [] : [i]);
  if (!changed.length) {
    return ourScore === previous.ourScore && theirScore === previous.theirScore;
  }
  if (changed.length) {
    // Avoid confirming the animation between placing a card and scoring it.
    if (locked.size || changed.length !== 1) return false;
    const points = slotPoints(previous.reading.board, changed[0]);
    const ours = ourScore - previous.ourScore;
    const theirs = theirScore - previous.theirScore;
    if (!((ours === points && !theirs) || (!ours && theirs === points))) return false;
  }
  const before = classifierSlots(previous.reading);
  const after = classifierSlots(frames[0]);
  return slotsToRecheck(frames, previous.reading).every((i) =>
    (i < 8 ? before[i] !== "Joker" && after[i] !== "Joker" : before[i] === "." && after[i] !== "*") &&
    samples.every((s) => s.det.inferred[i]));
}

export function hasKnownConflict(frames) {
  if (!frames.length) return false;
  const flat = frames.map((r) => [...r.board, ...r.ours, ...r.theirs]);
  const n = flat[0].length;
  for (let i = 0; i < n; i++) {
    const known = new Set();
    for (const row of flat) {
      if (row[i] !== "?") known.add(row[i]);
    }
    if (known.size > 1) return true;
  }
  return false;
}

export function describeWaitSlots(frames, lang = CONTRACT_LANG) {
  if (!frames.length) return { conflicts: [], unknowns: [], summary: "" };
  const flat = frames.map((r) => [...r.board, ...r.ours, ...r.theirs]);
  const fused = fuseReadings(frames);
  const fusedFlat = [...fused.board, ...fused.ours, ...fused.theirs];
  const conflicts = [];
  const unknowns = [];

  for (let i = 0; i < 21; i++) {
    const known = [];
    for (const row of flat) {
      if (row[i] !== "?" && !known.includes(row[i])) known.push(row[i]);
    }
    if (known.length > 1) {
      conflicts.push(`${slotName(i, lang)}(${known.join("/")})`);
    } else if (fusedFlat[i] === "?") {
      unknowns.push(slotName(i, lang));
    }
  }

  const primary = conflicts.length > 0 ? conflicts : unknowns;
  const sep = t("list.sep", {}, lang);
  const summary = primary.length > 3
    ? t("list.more", { list: primary.slice(0, 3).join(sep), n: primary.length }, lang)
    : primary.join(sep);
  return { conflicts, unknowns, summary };
}

export function fuseReadings(frames) {
  const flat = frames.map((r) => [...r.board, ...r.ours, ...r.theirs]);
  const out = [];
  const n = flat[0].length;
  for (let i = 0; i < n; i++) {
    const vals = flat.map((r) => r[i]);
    const known = vals.filter((v) => v !== "?");
    if (known.length === 0 || new Set(known).size !== 1) {
      out.push("?");
      continue;
    }
    const tally = new Map();
    for (const v of known) tally.set(v, (tally.get(v) ?? 0) + 1);
    const maxCount = Math.max(...tally.values());
    if (maxCount >= Math.floor(frames.length / 2) + 1) {
      out.push(known[0]);
    } else {
      out.push("?");
    }
  }
  return {
    board: out.slice(0, 13),
    ours: out.slice(13, 17),
    theirs: out.slice(17, 21),
  };
}

export function fuseVisualLockedSlots(frames) {
  if (!frames.length) return new Set();
  if (frames.length === 1) return new Set(frames[0]);
  const nonEmpty = frames.filter((s) => s.size > 0);
  if (nonEmpty.length < 2) return new Set();
  const sig0 = [...nonEmpty[0]].sort().join(",");
  for (let i = 1; i < nonEmpty.length; i++) {
    if ([...nonEmpty[i]].sort().join(",") !== sig0) return new Set();
  }
  return new Set(nonEmpty[0]);
}

export function fuseMetaReadings(metas) {
  if (!metas.length) {
    return { inGame: false, ourScore: null, theirScore: null, turn: "unknown", settlement: null };
  }
  const inGameCount = metas.filter((m) => m.inGame).length;
  const inGame = inGameCount >= Math.floor(metas.length / 2) + 1;
  const minReq = metas.length >= 2 ? 2 : 1;

  const stableInt = (vals) => {
    const known = vals.filter((v) => v !== null && v !== undefined);
    if (known.length < minReq) return null;
    const first = known[0];
    return known.every((v) => v === first) ? first : null;
  };

  const stableTurn = (vals) => {
    const known = vals.filter((t) => t && t !== "unknown");
    if (known.length < minReq) return "unknown";
    const first = known[0];
    return known.every((t) => t === first) ? first : "unknown";
  };

  const stableSettlement = (vals) => {
    const known = vals.filter((s) => s !== null && s !== undefined);
    if (!known.length) return null;
    if (vals.length === 1) return known[0];
    if (known.length < 2) return null;
    const first = known[0];
    const consistent = known.every(
      (s) => s.outcome === first.outcome && s.ourScore === first.ourScore && s.theirScore === first.theirScore
    );
    if (!consistent) return null;
    for (let i = known.length - 1; i >= 0; i--) {
      if (known[i].opponentName) return known[i];
    }
    return first;
  };

  return {
    inGame,
    ourScore: stableInt(metas.map((m) => m.ourScore)),
    theirScore: stableInt(metas.map((m) => m.theirScore)),
    turn: stableTurn(metas.map((m) => m.turn)),
    settlement: inGame ? null : stableSettlement(metas.map((m) => m.settlement ?? null)),
    hasTradeBtn: metas.filter((m) => m.hasTradeBtn === true).length >= minReq,
    hasSingleTradeZone: !(metas.filter((m) => m.hasSingleTradeZone === false).length >= minReq),
  };
}

export function followDecision(frames, previous) {
  if (frames.length < 3 || hasKnownConflict(frames)) return "wait";
  const read = fuseReadings(frames);
  if (!canScoreReading(read) || read.theirs.includes("?")) return "wait";
  if (
    previous &&
    previous.ours.every((v, i) => v === read.ours[i]) &&
    previous.theirs.every((v, i) => v === read.theirs[i]) &&
    previous.board.every((v, i) => v === read.board[i])
  ) {
    return "unchanged";
  }
  return "update";
}

export function recoverSameMatchBoardRanks(reading, boardEmptyProbs, boardJokerProbs, prevSnapshot, meta) {
  if (
    !prevSnapshot?.reading?.board ||
    prevSnapshot.reading.board.length !== 13 ||
    !meta?.inGame ||
    !reading?.board ||
    reading.board.length !== 13 ||
    !reading.board.includes("?")
  ) {
    return reading;
  }

  const scoresReset =
    meta.ourScore === 0 &&
    meta.theirScore === 0 &&
    ((prevSnapshot.ourScore ?? 0) > 0 || (prevSnapshot.theirScore ?? 0) > 0);
  if (scoresReset) return reading;

  const scoresShrankSharply =
    (prevSnapshot.ourScore != null && meta.ourScore != null && prevSnapshot.ourScore - meta.ourScore >= 5) ||
    (prevSnapshot.theirScore != null && meta.theirScore != null && prevSnapshot.theirScore - meta.theirScore >= 5);
  if (scoresShrankSharply) return reading;

  for (let s = 0; s < 13; s++) {
    if (prevSnapshot.reading.board[s] !== ".") {
      if (reading.board[s] === "." || (boardEmptyProbs?.[s] ?? 1) >= 0.35) {
        return reading;
      }
    }
  }

  const prevFilled = prevSnapshot.reading.board.filter((c) => c !== ".").length;
  const currKnownFilled = reading.board.filter((c) => c !== "." && c !== "?").length;
  if (currKnownFilled < Math.max(1, prevFilled - 2)) {
    return reading;
  }

  const counts = new Map();
  for (const c of [...reading.board, ...(reading.ours ?? []), ...(reading.theirs ?? [])]) {
    if (c !== "." && c !== "?" && c !== "*" && c !== "Joker") {
      counts.set(c, (counts.get(c) ?? 0) + 1);
    }
  }

  let changed = false;
  const nextBoard = reading.board.slice();
  for (let s = 0; s < 13; s++) {
    if (nextBoard[s] !== "?") continue;
    const rank = RANKS[s];
    if (
      prevSnapshot.reading.board[s] === rank &&
      (boardEmptyProbs?.[s] ?? 1) < 0.30 &&
      (boardJokerProbs?.[s] ?? 1) < 0.40 &&
      (counts.get(rank) ?? 0) < 4
    ) {
      nextBoard[s] = rank;
      counts.set(rank, (counts.get(rank) ?? 0) + 1);
      changed = true;
    }
  }

  return changed ? { ...reading, board: nextBoard } : reading;
}

export function recoverSameMatchHandRanks(
  reading,
  ourProbs,
  currPatches,
  prevSnapshot,
  meta,
  theirProbs = null,
  currTheirPatches = null
) {
  if (
    !prevSnapshot?.reading ||
    !meta?.inGame ||
    !reading?.ours ||
    !reading?.theirs ||
    reading.ours.length !== 4 ||
    reading.theirs.length !== 4 ||
    (!reading.ours.includes("?") && !reading.theirs.includes("?"))
  ) {
    return reading;
  }

  const scoresReset =
    meta.ourScore === 0 &&
    meta.theirScore === 0 &&
    ((prevSnapshot.ourScore ?? 0) > 0 || (prevSnapshot.theirScore ?? 0) > 0);
  if (scoresReset) return reading;

  const scoresShrankSharply =
    (prevSnapshot.ourScore != null && meta.ourScore != null && prevSnapshot.ourScore - meta.ourScore >= 5) ||
    (prevSnapshot.theirScore != null && meta.theirScore != null && prevSnapshot.theirScore - meta.theirScore >= 5);
  if (scoresShrankSharply) return reading;

  for (let s = 0; s < 13; s++) {
    const curr = reading.board?.[s];
    const prev = prevSnapshot.reading.board?.[s];
    if (curr && curr !== "?" && curr !== prev) return reading;
  }

  const counts = new Map();
  for (const c of [...(reading.board ?? []), ...reading.ours, ...reading.theirs]) {
    if (c !== "." && c !== "?" && c !== "*" && c !== "Joker") {
      counts.set(c, (counts.get(c) ?? 0) + 1);
    }
  }
  let jokerCount = [...(reading.board ?? []), ...reading.ours, ...reading.theirs]
    .filter((c) => c === "*" || c === "Joker").length;

  const tryRecoverSide = (currHand, prevHand, probs, patches, prevPatches) => {
    let sideChanged = false;
    const nextHand = currHand.slice();
    for (let i = 0; i < 4; i++) {
      if (nextHand[i] !== "?") continue;
      const prevRank = prevHand?.[i];
      if (!prevRank || prevRank === "?") continue;
      if (prevRank === "Joker" ? jokerCount >= 4 : (counts.get(prevRank) ?? 0) >= 4) continue;

      const patchMatch =
        prevPatches?.[i]?.length > 0 &&
        patches?.[i]?.length === prevPatches[i].length &&
        cardPatchL1Diff(prevPatches[i], patches[i]) < 0.035;

      let probMatch = false;
      const p = probs?.[i];
      if (p && p.length >= 15 && p[14] < 0.35) {
        const cls = prevRank === "Joker" ? 13 : RANKS.indexOf(prevRank);
        if (cls >= 0) {
          let maxOther = 0;
          for (let c = 0; c < 14; c++) {
            if (c !== cls && p[c] > maxOther) maxOther = p[c];
          }
          if (p[cls] >= 0.45 && p[cls] - maxOther >= 0.15) probMatch = true;
        }
      }

      if (patchMatch || probMatch) {
        nextHand[i] = prevRank;
        if (prevRank === "Joker") jokerCount++;
        else counts.set(prevRank, (counts.get(prevRank) ?? 0) + 1);
        sideChanged = true;
      }
    }
    return sideChanged ? nextHand : currHand;
  };

  let nextOurs = reading.ours;
  const ourScoreUnchanged = meta.ourScore == null || prevSnapshot.ourScore == null || meta.ourScore === prevSnapshot.ourScore;
  const ourTurnTradeAll = prevSnapshot.turn === "ours" && meta.turn === "theirs";
  if (reading.ours.includes("?") && prevSnapshot.reading.ours?.length === 4 && ourScoreUnchanged && !ourTurnTradeAll) {
    nextOurs = tryRecoverSide(reading.ours, prevSnapshot.reading.ours, ourProbs, currPatches, prevSnapshot.ourPatches);
  }

  let nextTheirs = reading.theirs;
  const theirScoreUnchanged = meta.theirScore == null || prevSnapshot.theirScore == null || meta.theirScore === prevSnapshot.theirScore;
  const theirTurnTradeAll = prevSnapshot.turn === "theirs" && meta.turn === "ours";
  if (reading.theirs.includes("?") && prevSnapshot.reading.theirs?.length === 4 && theirScoreUnchanged && !theirTurnTradeAll) {
    nextTheirs = tryRecoverSide(reading.theirs, prevSnapshot.reading.theirs, theirProbs, currTheirPatches, prevSnapshot.theirPatches);
  }

  if (nextOurs === reading.ours && nextTheirs === reading.theirs) return reading;
  return { ...reading, ours: nextOurs, theirs: nextTheirs };
}

export function resolveMetaScoresWithPrior(meta, rawMetas, reading, prevSnapshot) {
  if (!meta?.inGame || !prevSnapshot?.reading?.board || !reading?.board) return meta;
  if (meta.ourScore !== null && meta.theirScore !== null) return meta;

  const addedSlots = [];
  for (let s = 0; s < 13; s++) {
    const oldCell = prevSnapshot.reading.board[s];
    const newCell = reading.board[s];
    if (newCell === "?" || oldCell === newCell) continue;
    if (oldCell === ".") addedSlots.push(s);
    else if (!(oldCell === "*" && newCell === RANKS[s])) return meta;
  }

  let ourAllowed = null;
  let theirAllowed = null;
  if (addedSlots.length === 0) {
    theirAllowed = new Set([0]);
    ourAllowed = (meta.turn === "ours" || prevSnapshot.turn === "ours") ? new Set([0, -1]) : new Set([0]);
  } else if (addedSlots.length === 1) {
    const pts = slotPoints(prevSnapshot.reading.board, addedSlots[0]);
    if (pts === null) return meta;
    ourAllowed = new Set([0, pts]);
    theirAllowed = new Set([0, pts]);
  } else {
    return meta;
  }

  const pickSingleValid = (key, prevScore, allowed) => {
    if (prevScore === null || prevScore === undefined) return null;
    const vals = new Set();
    for (const m of rawMetas) {
      const v = m?.[key];
      if (v !== null && v !== undefined) vals.add(v);
    }
    if (vals.size !== 1) return null;
    const [val] = vals;
    return allowed.has(val - prevScore) ? val : null;
  };

  let ourScore = meta.ourScore;
  let theirScore = meta.theirScore;
  if (ourScore === null) ourScore = pickSingleValid("ourScore", prevSnapshot.ourScore, ourAllowed);
  if (theirScore === null) theirScore = pickSingleValid("theirScore", prevSnapshot.theirScore, theirAllowed);
  return (ourScore === meta.ourScore && theirScore === meta.theirScore)
    ? meta
    : { ...meta, ourScore, theirScore };
}

/** `reason` stays plain text in CONTRACT_LANG for logs/tests; `reasonSpec` is what the UI renders. */
function ignored(reasonSpec) {
  return { kind: "ignored", reason: resolve(reasonSpec, CONTRACT_LANG), reasonSpec };
}

export const JOKER_CONFIRM_FRAMES = 5;

export class MatchStateMachine {
  constructor() {
    this.resetMatch();
  }

  resetMatch() {
    this.lastCommitted = null;
    this.manualRanks = new Set();
    this.lockedSlots = new Set();
    this.oursTradesThisTurn = 0;
    this.oursTradesThisMatch = 0;
    this.midTurnLockUncertain = false;
    this.unscoredAddedSlot = null;
    this.lastWarning = null;
    this.lastWarningSpec = null;
  }

  // A correction replaces a mistaken observation within the same turn.
  // Automatic transitions must still reject rollbacks from this new baseline.
  correct(reading, meta, slots, editedSlot = null) {
    const issue = validateConservationIssue(reading);
    if (issue) throw new Error(resolve(issue));
    if (editedSlot !== null) this.manualRanks.add(editedSlot);
    for (const i of this.manualRanks) {
      if (reading.board[i] !== RANKS[i]) this.manualRanks.delete(i);
    }
    this.lockedSlots = new Set(slots);
    this.oursTradesThisTurn = slots.size;
    this.midTurnLockUncertain = false;
    this.unscoredAddedSlot = null;
    const prev = this.lastCommitted;
    const sameHand = prev && reading.ours.every((card, i) => card === prev.reading.ours[i]);
    const sameTheirs = prev && reading.theirs.every((card, i) => card === prev.reading.theirs[i]);
    this.lastCommitted = {
      reading,
      ...meta,
      ourPatches: sameHand ? prev.ourPatches : [],
      theirPatches: sameTheirs ? (prev.theirPatches ?? []) : [],
    };
    this.lastWarning = null;
    this.lastWarningSpec = null;
  }

  // A corrected observation is not a legal move. Require fresh model runs
  // for exactly one disputed slot. Other moves still need normal validation.
  jokerCandidate(reading, frames) {
    const prior = this.lastCommitted?.reading.board;
    if (!prior || !frames.length) return null;
    const conflicts = prior.flatMap((v, i) =>
      v === RANKS[i] && reading.board[i] === "*" ? [i] : []);
    if (!conflicts.length || conflicts.some((s) => this.manualRanks.has(s))) return null;
    const ok = conflicts.every((slot) =>
      frames.every((f) => f.inferred?.[8 + slot] && f.reading.board[slot] === "*" &&
        f.boardProbs?.[slot]?.[13] >= 0.78)
    );
    return ok ? conflicts : null;
  }

  step(reading, meta, ourPatches = [], visualLockedSlots = new Set(), frames = [], theirPatches = null) {
    if (!meta.inGame) {
      return ignored(msg("sm.notInGame"));
    }
    const consIssue = validateConservationIssue(reading);
    if (consIssue) {
      return ignored(msg("sm.consFailed", { err: consIssue }));
    }

    const currBoardFilled = reading.board.filter((c) => c !== ".").length;
    let prev = this.lastCommitted;
    let isNewMatch = prev === null;

    if (prev) {
      const prevBoardFilled = prev.reading.board.filter((c) => c !== ".").length;
      const boardShrankSharply = prevBoardFilled - currBoardFilled >= 3;
      const scoresReset =
        meta.ourScore === 0 &&
        meta.theirScore === 0 &&
        ((prev.ourScore ?? 0) > 0 || (prev.theirScore ?? 0) > 0);
      const scoresShrankSharply =
        (prev.ourScore !== null && meta.ourScore !== null && prev.ourScore - meta.ourScore >= 5) ||
        (prev.theirScore !== null && meta.theirScore !== null && prev.theirScore - meta.theirScore >= 5);
      const bothZeroOpening =
        currBoardFilled === 1 &&
        prevBoardFilled === 1 &&
        prev.ourScore === 0 &&
        prev.theirScore === 0 &&
        meta.ourScore === 0 &&
        meta.theirScore === 0;
      const openingReplaced =
        bothZeroOpening &&
        (reading.board.some((c, i) => c !== prev.reading.board[i]) ||
          (reading.ours.some((c, i) => c !== prev.reading.ours[i]) &&
            reading.theirs.some((c, i) => c !== prev.reading.theirs[i])));
      if ((currBoardFilled <= 2 && prevBoardFilled >= 4) || boardShrankSharply || scoresReset || scoresShrankSharply || openingReplaced) {
        this.resetMatch();
        prev = null;
        isNewMatch = true;
      }
    }

    let warning = null;
    let warningSpec = null;
    let correctedJokerSlot = null;
    let addedSlots = [];
    if (prev) {
      let prior = prev.reading;
      if (frames.length === JOKER_CONFIRM_FRAMES) {
        const jSlots = this.jokerCandidate(reading, frames);
        if (jSlots && jSlots.length > 0) {
          let nextBoard = prior.board.slice();
          for (const s of jSlots) nextBoard[s] = "*";
          const candPrior = { ...prior, board: nextBoard };
          const issue = validateConservationIssue(candPrior);
          if (issue) return ignored(msg("sm.consFailed", { err: issue }));
          prior = candPrior;
          correctedJokerSlot = jSlots[0];
        }
      }
      if (this.unscoredAddedSlot !== null) {
        const u = this.unscoredAddedSlot;
        if (prior.board[u] !== "." && reading.board[u] === "." &&
            reading.board.some((c, idx) => idx !== u && prior.board[idx] === "." && c !== ".")) {
          prior = { ...prior, board: prior.board.with(u, ".") };
        }
      }
      let reclaimedCount = 0;
      for (let i = 0; i < 13; i++) {
        const oldCell = prior.board[i];
        const newCell = reading.board[i];
        if (oldCell === newCell) continue;
        if (oldCell === ".") {
          addedSlots.push(i);
        } else if (oldCell === "*" && newCell === RANKS[i]) {
          // legal Joker reclaim
          reclaimedCount++;
        } else {
          return ignored(msg("sm.illegalRollback", { rank: RANKS[i], old: oldCell, new: newCell }));
        }
      }
      if (
        addedSlots.length === 1 &&
        reclaimedCount === 0 &&
        reading.board.includes(".") &&
        prev.ourScore !== null &&
        meta.ourScore !== null &&
        prev.theirScore !== null &&
        meta.theirScore !== null &&
        meta.ourScore === prev.ourScore &&
        meta.theirScore === prev.theirScore &&
        prev.turn !== "unknown" &&
        meta.turn === prev.turn
      ) {
        return ignored(msg("sm.unscoredHover", { rank: RANKS[addedSlots[0]] }));
      }

      const boardChanged = reading.board.some((v, i) => v !== prior.board[i]);
      const turnChangedToOurs = prev.turn !== "ours" && meta.turn === "ours";
      const turnLeftOurs = meta.turn !== "ours";

      if (boardChanged || turnChangedToOurs || turnLeftOurs) {
        this.lockedSlots = new Set();
        this.oursTradesThisTurn = 0;
        this.midTurnLockUncertain = false;
      } else if (
        prev.turn === "ours" &&
        meta.turn === "ours" &&
        prev.ourScore !== null &&
        meta.ourScore !== null &&
        meta.ourScore === prev.ourScore - 1 &&
        (prev.theirScore === null || meta.theirScore === null || prev.theirScore === meta.theirScore)
      ) {
        const inferred = this._inferTradeLockedSlots(prev.reading.ours, reading.ours, this.lockedSlots, prev.ourPatches, ourPatches);
        if (inferred) {
          this.lockedSlots = inferred;
          this.oursTradesThisTurn++;
          this.oursTradesThisMatch++;
        }
      }

      if (meta.turn === "ours" && visualLockedSlots.size > 0) {
        for (const s of visualLockedSlots) this.lockedSlots.add(s);
        this.midTurnLockUncertain = false;
      }

      if (
        addedSlots.length === 1 &&
        prev.ourScore !== null &&
        meta.ourScore !== null &&
        prev.theirScore !== null &&
        meta.theirScore !== null
      ) {
        const slot = addedSlots[0];
        const pts = slotPoints(prior.board, slot);
        const dOur = meta.ourScore - prev.ourScore;
        const dTheir = meta.theirScore - prev.theirScore;
        if (pts !== null && dOur !== pts && dTheir !== pts && !(dOur === 0 && dTheir === 0)) {
          warningSpec = msg("sm.scoreMismatch", {
            rank: RANKS[slot],
            pts,
            dOur: dOur >= 0 ? "+" + dOur : dOur,
            dTheir: dTheir >= 0 ? "+" + dTheir : dTheir,
          });
          warning = resolve(warningSpec, CONTRACT_LANG);
        }
      }
    } else if (meta.turn === "ours" && visualLockedSlots.size > 0) {
      for (const s of visualLockedSlots) this.lockedSlots.add(s);
      this.midTurnLockUncertain = false;
    } else if (meta.turn === "ours") {
      if (meta.hasTradeBtn === true && meta.hasSingleTradeZone === false) {
        this.lockedSlots = new Set([0, 1, 2, 3]);
        this.oursTradesThisTurn = 4;
        this.midTurnLockUncertain = false;
      } else if (currBoardFilled >= 2 || (meta.ourScore ?? 0) > 0) {
        this.midTurnLockUncertain = true;
      } else {
        this.midTurnLockUncertain = false;
      }
    } else {
      this.midTurnLockUncertain = false;
    }

    this.unscoredAddedSlot =
      prev &&
      addedSlots.length === 1 &&
      prev.ourScore !== null &&
      meta.ourScore !== null &&
      prev.theirScore !== null &&
      meta.theirScore !== null &&
      meta.ourScore === prev.ourScore &&
      meta.theirScore === prev.theirScore
        ? addedSlots[0]
        : null;
    this.lastWarning = warning;
    this.lastWarningSpec = warningSpec;
    this.lastCommitted = {
      reading,
      ourScore: meta.ourScore,
      theirScore: meta.theirScore,
      turn: meta.turn,
      ourPatches,
      theirPatches: theirPatches ?? frames.at(-1)?.theirPatches ?? [],
    };
    return {
      kind: "committed",
      lockedSlots: new Set(this.lockedSlots),
      warning,
      warningSpec,
      isNewMatch,
      correctedJokerSlot,
      midTurnLockUncertain: this.midTurnLockUncertain,
    };
  }

  _inferTradeLockedSlots(prevHand, currHand, prevLocked, prevPatches, currPatches) {
    if (prevHand.length !== 4 || currHand.length !== 4) return null;
    const diffs = [];
    for (let i = 0; i < 4; i++) if (prevHand[i] !== currHand[i]) diffs.push(i);

    if (diffs.length === 1) {
      const next = new Set(prevLocked);
      next.add(diffs[0]);
      return next;
    }

    if (diffs.length > 0) {
      for (let j = 0; j < 4; j++) {
        const shifted = prevHand.filter((_, idx) => idx !== j);
        if (shifted.every((v, idx) => currHand[idx] === v)) {
          const next = new Set();
          for (const idx of prevLocked) {
            if (idx < j) next.add(idx);
            else if (idx > j) next.add(idx - 1);
          }
          next.add(3);
          return next;
        }
      }
    }

    if (diffs.length === 0 && prevPatches.length === 4 && currPatches.length === 4) {
      let bestIdx = -1, bestDiff = 0.08;
      for (let i = 0; i < 4; i++) {
        const d = cardPatchL1Diff(prevPatches[i], currPatches[i]);
        if (d > bestDiff) { bestDiff = d; bestIdx = i; }
      }
      if (bestIdx >= 0) {
        const next = new Set(prevLocked);
        next.add(bestIdx);
        return next;
      }
    }
    return null;
  }
}
