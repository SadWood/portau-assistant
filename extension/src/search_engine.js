import { RANKS } from "./geometry.js";
import { CONTRACT_LANG, actionText, reasonText, voiceText } from "./i18n.js";

const EMPTY_SLOT = -1;
const JOKER_RANK = 13;

/**
 * `label` is a stable identifier shared with tests/golden-vectors.json and the match recorder
 * (it is compared as a string), so it always renders in CONTRACT_LANG unless a lang is requested.
 * UI code should pass the current language, or call actionText() from i18n.js.
 */
export function formatActionLabel(action, lang = CONTRACT_LANG) {
  return actionText(action, lang);
}

export function actionEquals(a, b) {
  if (!a || !b || a.kind !== b.kind) return false;
  switch (a.kind) {
    case "play": return a.card === b.card && a.slot === b.slot;
    case "reclaim": return a.slot === b.slot;
    case "tradeOne": return a.index === b.index && a.card === b.card;
    case "tradeAll": return true;
  }
}

// Fast SplitMix64 PRNG using BigInt for exact 64-bit seed semantics
const MASK64 = (1n << 64n) - 1n;
class PortauRNG {
  constructor(seed) {
    this.value = BigInt.asUintN(64, BigInt(seed));
  }
  next() {
    this.value = (this.value + 0x9e3779b97f4a7c15n) & MASK64;
    let z = this.value;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK64;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK64;
    return (z ^ (z >> 31n)) & MASK64;
  }
  index(n) {
    return Number(this.next() % BigInt(n));
  }
}

export class PortauPosition {
  constructor({ board, hands, scores, turn = 0, locked = 0, tradesLeft = [4, 4], matchTradeCap = false }) {
    this.board = board;
    this.hands = hands;
    this.scores = scores;
    this.turn = turn;
    this.locked = locked;
    this.tradesLeft = tradesLeft;
    this.matchTradeCap = matchTradeCap;
  }

  get finished() {
    for (let i = 0; i < 13; i++) if (this.board[i] === EMPTY_SLOT) return false;
    return true;
  }

  clone() {
    return new PortauPosition({
      board: this.board.slice(),
      hands: [this.hands[0].slice(), this.hands[1].slice()],
      scores: [this.scores[0], this.scores[1]],
      turn: this.turn,
      locked: this.locked,
      tradesLeft: [this.tradesLeft[0], this.tradesLeft[1]],
      matchTradeCap: this.matchTradeCap,
    });
  }

  static read(reading, ours, theirs, lockedIndices = [], oursTradesLeft = 4, theirsTradesLeft = 4) {
    if (reading.board.length !== 13 || reading.ours.length !== 4 || reading.theirs.length !== 4) return null;
    if (ours < -4 || ours > 84 || theirs < -4 || theirs > 84) return null;
    if (oursTradesLeft < 0 || oursTradesLeft > 4 || theirsTradesLeft < 0 || theirsTradesLeft > 4) return null;

    const board = new Array(13);
    let hasNonEmpty = false;
    for (let i = 0; i < 13; i++) {
      const ch = reading.board[i];
      if (ch === ".") board[i] = EMPTY_SLOT;
      else if (ch === "*") { board[i] = JOKER_RANK; hasNonEmpty = true; }
      else if (ch === RANKS[i]) { board[i] = i; hasNonEmpty = true; }
      else return null;
    }
    if (!hasNonEmpty) return null;

    const parseHand = (syms) => syms.map((s) => (s === "Joker" ? JOKER_RANK : RANKS.indexOf(s)));
    const h0 = parseHand(reading.ours);
    const h1 = parseHand(reading.theirs);
    if (h0.includes(-1) || h1.includes(-1)) return null;

    let locked = 0;
    for (const idx of lockedIndices) {
      if (idx < 0 || idx >= 4) return null;
      locked |= 1 << idx;
    }
    return new PortauPosition({
      board,
      hands: [h0, h1],
      scores: [ours, theirs],
      turn: 0,
      locked,
      tradesLeft: [oursTradesLeft, theirsTradesLeft],
      matchTradeCap: false,
    });
  }

  pointsAt(i) {
    let left = i - 1;
    while (left >= 0 && this.board[left] === EMPTY_SLOT) left--;
    let right = i + 1;
    while (right < 13 && this.board[right] === EMPTY_SLOT) right++;
    if (left < 0 || right >= 13) return 2;
    return (i - left === right - i) ? 7 : 4;
  }

  placements(side) {
    let mask = 0;
    for (const c of this.hands[side]) mask |= 1 << c;
    const hasJoker = (mask & (1 << JOKER_RANK)) !== 0;
    const result = [];
    for (let i = 0; i < 13; i++) {
      const matching = (mask & (1 << i)) !== 0;
      if (this.board[i] === EMPTY_SLOT) {
        if (matching) result.push({ kind: "play", card: i, slot: i });
        if (hasJoker) result.push({ kind: "play", card: JOKER_RANK, slot: i });
      } else if (this.board[i] === JOKER_RANK && matching) {
        result.push({ kind: "reclaim", slot: i });
      }
    }
    return result;
  }

  actions() {
    if (this.finished) return [];
    const placements = this.placements(this.turn);
    const result = [...placements];
    const tradeOnes = [];
    if (this.scores[this.turn] > 0 && this.tradesLeft[this.turn] > 0) {
      let seen = 0;
      const hand = this.hands[this.turn];
      for (let idx = 0; idx < 4; idx++) {
        if ((this.locked & (1 << idx)) !== 0) continue;
        const card = hand[idx];
        if ((seen & (1 << card)) === 0) {
          tradeOnes.push({ kind: "tradeOne", index: idx, card });
          seen |= 1 << card;
        }
      }
    }
    if (placements.length === 0 && !(this.locked !== 0 && tradeOnes.length > 0)) {
      result.push({ kind: "tradeAll" });
    }
    result.push(...tradeOnes);
    return result;
  }

  immediate(action) {
    if (action.kind === "play") return this.pointsAt(action.slot);
    if (action.kind === "tradeOne") return -1;
    return 0;
  }
}

class PortauDeck {
  constructor(pile, rng, discard = []) {
    this.pile = pile;
    this.discard = discard;
    this.rng = rng;
  }

  static create(position, jokers, seed) {
    const copies = new Int32Array(14);
    copies.fill(4, 0, 13);
    copies[13] = jokers;
    for (let i = 0; i < 13; i++) {
      const c = position.board[i];
      if (c >= 0) copies[c]--;
    }
    for (const h of position.hands) {
      for (const c of h) copies[c]--;
    }
    for (let i = 0; i < 14; i++) if (copies[i] < 0) return null;
    const pile = [];
    for (let i = 0; i < 14; i++) {
      for (let n = 0; n < copies[i]; n++) pile.push(i);
    }
    return new PortauDeck(pile, new PortauRNG(seed));
  }

  fork(seed) {
    return new PortauDeck(this.pile.slice(), new PortauRNG(seed), this.discard.slice());
  }

  draw() {
    if (this.pile.length === 0) {
      const tmp = this.pile;
      this.pile = this.discard;
      this.discard = tmp;
    }
    const i = this.rng.index(this.pile.length);
    const val = this.pile[i];
    this.pile[i] = this.pile[this.pile.length - 1];
    this.pile.pop();
    return val;
  }

  recycle(cards) {
    for (const c of cards) this.discard.push(c);
  }
}

function advancePortau(p, deck, action) {
  if (action.kind === "tradeOne") {
    const old = p.hands[p.turn][action.index];
    p.hands[p.turn][action.index] = deck.draw();
    deck.recycle([old]);
    p.scores[p.turn]--;
    p.tradesLeft[p.turn]--;
    p.locked |= 1 << action.index;
    return;
  }
  if (action.kind === "tradeAll") {
    const old = p.hands[p.turn];
    p.hands[p.turn] = [deck.draw(), deck.draw(), deck.draw(), deck.draw()];
    deck.recycle(old);
  } else if (action.kind === "reclaim") {
    const idx = p.hands[p.turn].indexOf(action.slot);
    p.board[action.slot] = action.slot;
    p.hands[p.turn][idx] = JOKER_RANK;
  } else if (action.kind === "play") {
    const idx = p.hands[p.turn].indexOf(action.card);
    p.scores[p.turn] += p.pointsAt(action.slot);
    p.board[action.slot] = action.card;
    if (!p.finished) p.hands[p.turn][idx] = deck.draw();
  }
  if (!p.matchTradeCap) p.tradesLeft[p.turn] = 4;
  p.turn = 1 - p.turn;
  p.locked = 0;
}

function countBlanks(board) {
  let c = 0;
  for (let i = 0; i < 13; i++) if (board[i] === EMPTY_SLOT) c++;
  return c;
}

function bestOpponentReply(p, opp, blanks) {
  let mask = 0;
  for (const c of p.hands[opp]) mask |= 1 << c;
  const hasJoker = (mask & (1 << JOKER_RANK)) !== 0;
  let maxPlayPts = 0, canPlay = false, canReclaim = false, canCloseWin = false, canCloseTie = false;
  const oppScore = p.scores[opp];
  const meScore = p.scores[1 - opp];

  for (let i = 0; i < 13; i++) {
    const cell = p.board[i];
    if (cell === EMPTY_SLOT) {
      if (hasJoker || (mask & (1 << i)) !== 0) {
        canPlay = true;
        const pts = p.pointsAt(i);
        if (pts > maxPlayPts) maxPlayPts = pts;
        if (blanks === 1) {
          const oppAfter = oppScore + pts;
          if (oppAfter > meScore) canCloseWin = true;
          else if (oppAfter === meScore) canCloseTie = true;
        }
      }
    } else if (cell === JOKER_RANK && (mask & (1 << i)) !== 0) {
      canReclaim = true;
    }
  }
  return { maxPlayPts, canPlay, canReclaim, canCloseWin, canCloseTie };
}

function chooseTradeOneAction(p) {
  const me = p.turn;
  if (p.scores[me] <= 0 || p.tradesLeft[me] <= 0) return null;
  const hand = p.hands[me];
  let seen = 0;
  let bestScore = -1e9;
  let bestAction = null;

  for (let index = 0; index < 4; index++) {
    if ((p.locked & (1 << index)) !== 0) continue;
    const card = hand[index];
    if ((seen & (1 << card)) !== 0) continue;
    seen |= 1 << card;

    let dupCount = 0;
    for (let j = 0; j < 4; j++) if (hand[j] === card) dupCount++;

    let score;
    if (card === JOKER_RANK) {
      score = -10000 - index;
    } else {
      const cell = p.board[card];
      if (cell === JOKER_RANK) {
        score = -500 + (dupCount > 1 ? 200 : 0) - index;
      } else if (cell !== EMPTY_SLOT) {
        score = 1000 + (dupCount > 1 ? 200 : 0) - index;
      } else {
        score = (100 - p.pointsAt(card)) + (dupCount > 1 ? 200 : 0) - index;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestAction = { kind: "tradeOne", index, card };
    }
  }
  return bestAction;
}

export function scoreAwareRolloutAction(p) {
  if (p.finished) return null;
  const me = p.turn;
  const opp = 1 - me;
  const margin = p.scores[me] - p.scores[opp];
  const blanks = countBlanks(p.board);
  const placements = p.placements(me);

  if (blanks === 1) {
    let bestWinPlay = null, bestWinAfter = -1e9, bestWinIsJoker = true;
    let tiePlay = null, bestLossPlay = null, bestLossAfter = -1e9;
    let firstReclaim = null, reclaimBlocksOppPlay = false;

    for (const act of placements) {
      if (act.kind === "play") {
        const pts = p.pointsAt(act.slot);
        const afterMargin = margin + pts;
        const isJoker = act.card === JOKER_RANK;
        if (afterMargin > 0) {
          if (afterMargin > bestWinAfter || (afterMargin === bestWinAfter && bestWinIsJoker && !isJoker)) {
            bestWinAfter = afterMargin;
            bestWinPlay = act;
            bestWinIsJoker = isJoker;
          }
        } else if (afterMargin === 0) {
          if (!tiePlay || !isJoker) tiePlay = act;
        } else if (afterMargin > bestLossAfter) {
          bestLossAfter = afterMargin;
          bestLossPlay = act;
        }
      } else if (act.kind === "reclaim") {
        if (!firstReclaim) firstReclaim = act;
        const origCell = p.board[act.slot];
        p.board[act.slot] = act.slot;
        const oppReply = bestOpponentReply(p, opp, 1);
        p.board[act.slot] = origCell;
        if (!oppReply.canPlay) {
          firstReclaim = act;
          reclaimBlocksOppPlay = true;
        }
      }
    }
    if (bestWinPlay) return bestWinPlay;
    if (tiePlay) return (reclaimBlocksOppPlay && firstReclaim) ? firstReclaim : tiePlay;
    if (firstReclaim) return firstReclaim;
    if (bestLossPlay) return bestLossPlay;
  }

  if (placements.length > 0) {
    let oppHandMask = 0;
    for (const c of p.hands[opp]) oppHandMask |= 1 << c;

    let bestPlacement = placements[0];
    let bestScore = -1e9;
    let bestOppCanCloseWin = false;

    for (const act of placements) {
      const pts = p.immediate(act);
      let afterBlanks = blanks;
      let isPlay = false, jokerDelta = 0, exposedJokerReclaim = false, slotIndex = 0;
      let savedCell = 0;

      if (act.kind === "play") {
        savedCell = p.board[act.slot];
        p.board[act.slot] = act.card;
        afterBlanks = blanks - 1;
        isPlay = true;
        slotIndex = act.slot;
        if (act.card === JOKER_RANK) {
          jokerDelta = -1;
          if ((oppHandMask & (1 << act.slot)) !== 0) exposedJokerReclaim = true;
        }
      } else if (act.kind === "reclaim") {
        savedCell = p.board[act.slot];
        p.board[act.slot] = act.slot;
        jokerDelta = 1;
        slotIndex = act.slot;
      }

      p.scores[me] += pts;
      const afterMargin = margin + pts;
      const oppReply = bestOpponentReply(p, opp, afterBlanks);
      p.scores[me] -= pts;
      if (act.kind === "play" || act.kind === "reclaim") p.board[act.slot] = savedCell;

      let score;
      if (afterBlanks === 1) {
        if (oppReply.canCloseWin) {
          score = -100000 + (afterMargin - oppReply.maxPlayPts) * 10 - slotIndex;
        } else if (oppReply.canCloseTie) {
          score = -12000 + (afterMargin - oppReply.maxPlayPts) * 10 - slotIndex;
        } else if (oppReply.canPlay && afterMargin - oppReply.maxPlayPts > 0) {
          score = 60000 + (afterMargin - oppReply.maxPlayPts) * 10 + (jokerDelta >= 0 ? 5 : 0) - slotIndex;
        } else if (!oppReply.canPlay) {
          score = 18000 + afterMargin * 10 + (jokerDelta >= 0 ? 5 : 0) - slotIndex;
        } else {
          score = (afterMargin - oppReply.maxPlayPts) * 10 + (jokerDelta >= 0 ? 4 : 0) - slotIndex;
        }
      } else {
        const oppCost = oppReply.maxPlayPts + (oppReply.canReclaim ? 3 : 0);
        const jokerTerm = jokerDelta > 0 ? 3 : (jokerDelta < 0 ? (pts <= 2 ? -2 : (pts === 4 ? -1 : 0)) : 0);
        let scoreSens = 0;
        if (margin >= 6 && isPlay) scoreSens += 10;
        else if (margin <= -4) {
          if (!isPlay) scoreSens += 10;
          if (pts >= 7) scoreSens += 10;
        }
        score = (pts - oppCost) * 100 + jokerTerm * 40 + (exposedJokerReclaim ? -350 : 0) + scoreSens - slotIndex;
      }

      if (score > bestScore) {
        bestScore = score;
        bestPlacement = act;
        bestOppCanCloseWin = (afterBlanks === 1 && oppReply.canCloseWin);
      }
    }

    if (bestOppCanCloseWin) {
      const trade = chooseTradeOneAction(p);
      if (trade) return trade;
    }
    return bestPlacement;
  }

  const oppReply = bestOpponentReply(p, opp, blanks);
  if (p.scores[me] > 0 && p.tradesLeft[me] > 0) {
    const trade = chooseTradeOneAction(p);
    if (p.locked !== 0 && trade) return trade;
    const shouldBurn =
      (blanks === 1 && (oppReply.canCloseWin || oppReply.canCloseTie || margin <= 0)) ||
      (oppReply.maxPlayPts >= 4 && margin <= oppReply.maxPlayPts + 1) ||
      (margin <= 0 && blanks <= 4);
    if (shouldBurn && trade) return trade;
  }
  return { kind: "tradeAll" };
}

const LOCKED_WIN_SHARE = 0.995;
const ZERO_WIN_SHARE = 0.0005;

function actionClassPriority(action) {
  switch (action.kind) {
    case "play": return 3;
    case "reclaim": return 2;
    case "tradeAll": return 1;
    case "tradeOne": return 0;
  }
}

function finishPortauV2(start, initialDeck, action, yielding = false) {
  const rootSide = start.turn;
  const p = start.clone();
  const deck = initialDeck;
  advancePortau(p, deck, action);
  let plies = 1;
  for (let iter = 0; iter < 180; iter++) {
    if (p.finished) return { margin: p.scores[rootSide] - p.scores[1 - rootSide], plies };
    const next = yielding && p.turn === rootSide ? yieldRolloutAction(p) : scoreAwareRolloutAction(p);
    if (!next) return null;
    advancePortau(p, deck, next);
    plies++;
  }
  return p.finished ? { margin: p.scores[rootSide] - p.scores[1 - rootSide], plies } : null;
}

function isDeadCard(board, card) {
  return card !== JOKER_RANK && board[card] !== EMPTY_SLOT && board[card] !== JOKER_RANK;
}

function unseenDeckCounts(p, jokers = 4) {
  const counts = new Int32Array(14);
  counts.fill(4, 0, 13);
  counts[13] = jokers;
  for (let i = 0; i < 13; i++) {
    if (p.board[i] >= 0) counts[p.board[i]]--;
  }
  for (const h of p.hands) {
    for (const c of h) counts[c]--;
  }
  let total = 0;
  for (let i = 0; i < 14; i++) {
    if (counts[i] < 0) return null;
    total += counts[i];
  }
  return { counts, total };
}

function endgameDrawBuckets(board, counts, total) {
  if (total <= 0) return [];
  const out = [];
  let deadCnt = 0;
  let deadRep = -1;
  const invTotal = 1 / total;
  for (let r = 0; r < 14; r++) {
    const cnt = counts[r];
    if (cnt <= 0) continue;
    if (!isDeadCard(board, r)) {
      out.push({ card: r, prob: cnt * invTotal });
    } else {
      deadCnt += cnt;
      if (deadRep < 0) deadRep = r;
    }
  }
  if (deadCnt > 0) out.push({ card: deadRep, prob: deadCnt * invTotal });
  return out;
}

function firstDeadTrade(p) {
  const me = p.turn;
  if (p.scores[me] <= 0 || p.tradesLeft[me] <= 0) return null;
  let fallback = null;
  for (let i = 0; i < 4; i++) {
    if ((p.locked & (1 << i)) !== 0) continue;
    const c = p.hands[me][i];
    if (!fallback) fallback = { kind: "tradeOne", index: i, card: c };
    if (isDeadCard(p.board, c)) return { kind: "tradeOne", index: i, card: c };
  }
  return fallback;
}

function rolloutEndgameLeaf(p, rootSide, reps = 16) {
  if (p.finished) {
    const m = p.scores[rootSide] - p.scores[1 - rootSide];
    return { win: m > 0 ? 1 : m === 0 ? 0.5 : 0, margin: m, plies: 0 };
  }
  const blanks = countBlanks(p.board);
  const baseSeed = BigInt(p.scores[0] * 997 + p.scores[1] * 31 + blanks * 131 + 7);
  let wSum = 0, mSum = 0, pSum = 0, ok = 0;
  for (let r = 0; r < reps; r++) {
    const seed = baseSeed + BigInt(r) * 0x9e3779b97f4a7c15n;
    const deck = PortauDeck.create(p, 4, seed);
    if (!deck) continue;
    const np = p.clone();
    let st = 0;
    while (!np.finished && st < 80) {
      const next = scoreAwareRolloutAction(np);
      if (!next) break;
      advancePortau(np, deck, next);
      st++;
    }
    if (np.finished) {
      const d = np.scores[rootSide] - np.scores[1 - rootSide];
      wSum += d > 0 ? 1 : d === 0 ? 0.5 : 0;
      mSum += d;
      pSum += st;
      ok++;
    }
  }
  return ok > 0 ? { win: wSum / ok, margin: mSum / ok, plies: pSum / ok } : { win: 0.5, margin: 0, plies: 0 };
}

function canonHandKey(board, hand, locked) {
  const u = [], l = [];
  for (let i = 0; i < 4; i++) {
    const v = isDeadCard(board, hand[i]) ? -2 : hand[i];
    if ((locked & (1 << i)) !== 0) l.push(v); else u.push(v);
  }
  u.sort((a, b) => a - b);
  l.sort((a, b) => a - b);
  return u.join(",") + "/" + l.join(",");
}

function expectimaxValue(p, counts, total, rootSide, depthLeft, tradeBudget, reclaimBudget, memo) {
  if (p.finished) {
    const m = p.scores[rootSide] - p.scores[1 - rootSide];
    return { win: m > 0 ? 1 : m === 0 ? 0.5 : 0, margin: m, plies: 0 };
  }
  if (depthLeft <= 0) return rolloutEndgameLeaf(p, rootSide, 16);
  const side = p.turn;
  const isMax = side === rootSide;
  const key = `${side}|${p.scores[0]},${p.scores[1]}|${p.tradesLeft[side]}|${p.board.join(".")}|${canonHandKey(p.board, p.hands[0], side === 0 ? p.locked : 0)}|${canonHandKey(p.board, p.hands[1], side === 1 ? p.locked : 0)}|${depthLeft}|${tradeBudget}|${reclaimBudget}`;
  const hit = memo.get(key);
  if (hit) return hit;

  const blanks = countBlanks(p.board);
  let acts = [];
  const pls = p.placements(side);
  acts = reclaimBudget > 0 ? pls : pls.filter((a) => a.kind !== "reclaim");
  if (acts.length === 0) {
    const tr = firstDeadTrade(p);
    if (tr && (tradeBudget > 0 || blanks === 1)) acts.push(tr);
    if (p.locked === 0 || !tr) acts.push({ kind: "tradeAll" });
  } else if (tradeBudget > 0 && blanks <= 2) {
    const tr = firstDeadTrade(p);
    if (tr) acts.push(tr);
  }

  let best = null;
  for (const act of acts) {
    const val = evalEndgameAction(p, counts, total, act, rootSide, depthLeft, tradeBudget, reclaimBudget, memo);
    if (!best) { best = val; continue; }
    if (isMax) {
      if (val.win > best.win + 1e-9 || (Math.abs(val.win - best.win) <= 1e-9 && (val.margin > best.margin + 1e-9 || (Math.abs(val.margin - best.margin) <= 1e-9 && val.plies < best.plies)))) {
        best = val;
      }
    } else {
      if (val.win < best.win - 1e-9 || (Math.abs(val.win - best.win) <= 1e-9 && val.margin < best.margin - 1e-9)) {
        best = val;
      }
    }
  }
  const res = best ?? rolloutEndgameLeaf(p, rootSide, 16);
  memo.set(key, res);
  return res;
}

function evalEndgameAction(p, counts, total, act, rootSide, depthLeft, tradeBudget, reclaimBudget, memo) {
  const side = p.turn;
  if (act.kind === "play") {
    const np = p.clone();
    const pts = np.pointsAt(act.slot);
    const idx = np.hands[side].indexOf(act.card);
    np.board[act.slot] = act.card;
    np.scores[side] += pts;
    np.turn = 1 - side;
    np.locked = 0;
    np.tradesLeft = [4, 4];
    if (np.finished) {
      const m = np.scores[rootSide] - np.scores[1 - rootSide];
      return { win: m > 0 ? 1 : m === 0 ? 0.5 : 0, margin: m, plies: 1 };
    }
    const nextB = countBlanks(np.board);
    const nextTB = nextB <= 1 ? 4 : 1;
    const buckets = endgameDrawBuckets(np.board, counts, total);
    if (!buckets.length) return rolloutEndgameLeaf(np, rootSide, 16);
    let wSum = 0, mSum = 0, pSum = 0;
    for (const b of buckets) {
      np.hands[side][idx] = b.card;
      counts[b.card]--;
      const sub = expectimaxValue(np, counts, total - 1, rootSide, depthLeft - 1, nextTB, reclaimBudget, memo);
      counts[b.card]++;
      wSum += b.prob * sub.win;
      mSum += b.prob * sub.margin;
      pSum += b.prob * (sub.plies + 1);
    }
    return { win: wSum, margin: mSum, plies: pSum };
  }
  if (act.kind === "reclaim") {
    const np = p.clone();
    const idx = np.hands[side].indexOf(act.slot);
    np.board[act.slot] = act.slot;
    np.hands[side][idx] = JOKER_RANK;
    np.turn = 1 - side;
    np.locked = 0;
    np.tradesLeft = [4, 4];
    const sub = expectimaxValue(np, counts, total, rootSide, depthLeft - 1, tradeBudget, Math.max(0, reclaimBudget - 1), memo);
    return { win: sub.win, margin: sub.margin, plies: sub.plies + 1 };
  }
  if (act.kind === "tradeOne") {
    const np = p.clone();
    np.scores[side]--;
    np.tradesLeft[side]--;
    np.locked |= 1 << act.index;
    const buckets = endgameDrawBuckets(np.board, counts, total);
    if (!buckets.length) return rolloutEndgameLeaf(np, rootSide, 16);
    let wSum = 0, mSum = 0, pSum = 0;
    for (const b of buckets) {
      np.hands[side][act.index] = b.card;
      counts[b.card]--;
      const sub = expectimaxValue(np, counts, total - 1, rootSide, depthLeft - 1, Math.max(0, tradeBudget - 1), reclaimBudget, memo);
      counts[b.card]++;
      wSum += b.prob * sub.win;
      mSum += b.prob * sub.margin;
      pSum += b.prob * (sub.plies + 1);
    }
    return { win: wSum, margin: mSum, plies: pSum };
  }
  // tradeAll -> 32-rep exact-deck rollout
  let wSum = 0, mSum = 0, pSum = 0, ok = 0;
  const baseSeed = BigInt(p.scores[0] * 7919 + p.scores[1] * 131 + 17);
  for (let rep = 0; rep < 32; rep++) {
    const seed = baseSeed + BigInt(rep) * 0x9e3779b97f4a7c15n;
    const deck = PortauDeck.create(p, 4, seed);
    if (!deck) continue;
    const sp = p.clone();
    advancePortau(sp, deck, act);
    let st = 1;
    while (!sp.finished && st < 80) {
      const next = scoreAwareRolloutAction(sp);
      if (!next) break;
      advancePortau(sp, deck, next);
      st++;
    }
    if (sp.finished) {
      const d = sp.scores[rootSide] - sp.scores[1 - rootSide];
      wSum += d > 0 ? 1 : d === 0 ? 0.5 : 0;
      mSum += d;
      pSum += st;
      ok++;
    }
  }
  return ok > 0 ? { win: wSum / ok, margin: mSum / ok, plies: pSum / ok } : { win: 0.5, margin: 0, plies: 1 };
}

function rankSearchOptions(evaluated) {
  evaluated.sort((lhs, rhs) => {
    const a = lhs.option, b = rhs.option;
    const aLocked = a.meanWinShare >= LOCKED_WIN_SHARE;
    const bLocked = b.meanWinShare >= LOCKED_WIN_SHARE;
    if (aLocked !== bLocked) return aLocked ? -1 : 1;
    if (aLocked && bLocked) {
      const aCls = actionClassPriority(a.action), bCls = actionClassPriority(b.action);
      if (aCls !== bCls) return bCls - aCls;
      const aPliesQ = Math.round(a.meanPlies * 10), bPliesQ = Math.round(b.meanPlies * 10);
      if (aPliesQ !== bPliesQ) return aPliesQ - bPliesQ;
      if (a.immediatePoints !== b.immediatePoints) return b.immediatePoints - a.immediatePoints;
      if (a.meanMargin !== b.meanMargin) return b.meanMargin - a.meanMargin;
      if (a.meanWinShare !== b.meanWinShare) return b.meanWinShare - a.meanWinShare;
      return lhs.index - rhs.index;
    }
    const aZero = a.meanWinShare <= ZERO_WIN_SHARE;
    const bZero = b.meanWinShare <= ZERO_WIN_SHARE;
    if (aZero && bZero) {
      const aCls = actionClassPriority(a.action), bCls = actionClassPriority(b.action);
      if (aCls !== bCls) return bCls - aCls;
      if (a.meanMargin !== b.meanMargin) return b.meanMargin - a.meanMargin;
      if (a.immediatePoints !== b.immediatePoints) return b.immediatePoints - a.immediatePoints;
      return lhs.index - rhs.index;
    }
    if (a.meanWinShare !== b.meanWinShare) return b.meanWinShare - a.meanWinShare;
    if (a.meanMargin !== b.meanMargin) return b.meanMargin - a.meanMargin;
    if (a.immediatePoints !== b.immediatePoints) return b.immediatePoints - a.immediatePoints;
    return lhs.index - rhs.index;
  });

  return evaluated.map((e) => e.option);
}

function searchEndgameExpectimax(start) {
  const dc = unseenDeckCounts(start, 4);
  if (!dc) return [];
  const actions = start.actions();
  if (!actions.length) return [];

  const blanks = countBlanks(start.board);
  const tactDepth = blanks === 1 ? 10 : 7;
  const tactTB = blanks === 1 ? 3 : 1;

  // Share tactical results among root actions with the same draw state.
  const memoT = new Map();
  let deadTradeResult = null;
  const evaluated = [];

  for (let index = 0; index < actions.length; index++) {
    const action = actions[index];
    let resT;
    if (action.kind === "tradeOne" && isDeadCard(start.board, action.card) && deadTradeResult) {
      resT = deadTradeResult;
    } else {
      resT = evalEndgameAction(start, dc.counts.slice(), dc.total, action, start.turn, tactDepth, tactTB, 2, memoT);
      if (action.kind === "tradeOne" && isDeadCard(start.board, action.card)) {
        deadTradeResult = resT;
      }
    }
    const makeStat = (model, ev) => {
      const w = Math.min(1000, Math.max(0, Math.round(ev.win * 1000)));
      return {
        model,
        wins: w,
        ties: 0,
        losses: 1000 - w,
        unresolved: 0,
        resolved: 1000,
        winShare: ev.win,
        meanMargin: ev.margin,
        meanPlies: ev.plies,
      };
    };
    const scenarios = [makeStat("tactical", resT)];
    const meanWinShare = resT.win;
    const meanMargin = resT.margin;
    const meanPlies = resT.plies;
    evaluated.push({
      index,
      option: {
        action,
        label: formatActionLabel(action),
        immediatePoints: start.immediate(action),
        scenarios,
        totalResolved: 1000,
        unresolvedTrials: 0,
        meanWinShare,
        meanMargin,
        meanPlies,
        isExact: true,
      },
    });
  }
  return rankSearchOptions(evaluated);
}

function sampledScenario(model, wins, ties, losses, unresolved, marginSum, pliesSum) {
  const resolved = wins + ties + losses;
  return {
    model, wins, ties, losses, unresolved, resolved,
    winShare: resolved === 0 ? NaN : (wins + ties * 0.5) / resolved,
    meanMargin: resolved === 0 ? 0 : marginSum / resolved,
    meanPlies: resolved === 0 ? 0 : pliesSum / resolved,
  };
}

function sampledOption(start, index, action, scenario) {
  if (scenario.resolved === 0) return null;
  return {
    index,
    option: {
      action,
      label: formatActionLabel(action),
      immediatePoints: start.immediate(action),
      scenarios: [scenario],
      totalResolved: scenario.resolved,
      unresolvedTrials: scenario.unresolved,
      meanWinShare: scenario.winShare,
      meanMargin: scenario.meanMargin,
      meanPlies: scenario.meanPlies,
      isExact: false,
    },
  };
}

function yieldRolloutAction(p) {
  const side = p.turn, placements = p.placements(side), opp = 1 - side;
  let best, bestValue = -Infinity;
  const margin = p.scores[side] - p.scores[opp], n = countBlanks(p.board);
  for (const act of placements) {
    if (act.kind !== "play") continue;
    const points = p.immediate(act);
    if (n === 1 && margin + points < 0) return act;
    const prev = p.board[act.slot];
    p.board[act.slot] = act.card;
    const reply = bestOpponentReply(p, opp, n - 1);
    p.board[act.slot] = prev;
    const value = -points * 3 + reply.maxPlayPts * 2 + (act.card === JOKER_RANK ? 1 : 0);
    if (value > bestValue) { best = act; bestValue = value; }
  }
  // Spending a legal swap can give up a lead. Prefer a clean finish when
  // already behind; never recommend an illegal pass or abandoning the game.
  if (margin >= 0 || (n === 1 && best && margin + p.immediate(best) >= 0)) {
    const trade = p.actions().find(a => a.kind === "tradeOne" &&
      (a.card === JOKER_RANK || p.board[a.card] === EMPTY_SLOT));
    if (trade) return trade;
    if (n === 1) {
      const another = p.actions().find(a => a.kind === "tradeOne");
      if (another) return another;
    }
  }
  return best ?? placements[0] ?? p.actions()[0] ?? { kind: "tradeAll" };
}

export function searchPortauV2(start, trials = 256, seed = 0x504f52544155n, { yielding = false } = {}) {
  if (!start || start.finished) return [];
  const jokers = 4;
  const initialDeck = PortauDeck.create(start, jokers, seed);
  if (!initialDeck) return [];
  const actions = start.actions();
  if (actions.length === 0) return [];
  if (!yielding && countBlanks(start.board) === 1) {
    return searchEndgameExpectimax(start);
  }

  const count = Math.min(Math.max(trials, 16), yielding ? 128 : 512);
  const seedGen = new PortauRNG(seed);
  const trialSeeds = new Array(count);
  for (let i = 0; i < count; i++) trialSeeds[i] = seedGen.next();

  const evaluated = [];
  for (let index = 0; index < actions.length; index++) {
    const action = actions[index];
    let wins = 0, ties = 0, losses = 0, unresolved = 0, marginSum = 0, pliesSum = 0;
    for (const sampleSeed of trialSeeds) {
      const deck = initialDeck.fork(sampleSeed);
      const res = finishPortauV2(start, deck, action, yielding);
      if (!res) { unresolved++; continue; }
      marginSum += res.margin;
      pliesSum += res.plies;
      if (res.margin > 0) wins++;
      else if (res.margin === 0) ties++;
      else losses++;
    }
    const entry = sampledOption(start, index, action, sampledScenario("tactical", wins, ties, losses, unresolved, marginSum, pliesSum));
    if (entry) evaluated.push(entry);
  }

  if (!yielding) return rankSearchOptions(evaluated);
  const blanks = countBlanks(start.board);
  const opp = 1 - start.turn;
  const SAFE_FAIL_RATE = 0.08;
  const paceRank = (k) => (k === "play" ? 0 : k === "tradeAll" ? 1 : k === "reclaim" ? 2 : 3);
  const stallPen = (k) => (k === "play" ? 0 : k === "tradeAll" ? 0.05 : k === "reclaim" ? 0.07 : 0.10);
  const failRate = (opt) => 1 - opt.scenarios[0].losses / Math.max(1, opt.totalResolved + opt.unresolvedTrials);
  const isImmLoss = (opt) =>
    blanks === 1 && opt.action.kind === "play" &&
    start.scores[start.turn] + opt.immediatePoints < start.scores[opp];
  return evaluated.sort((a, b) => {
    const x = a.option, y = b.option;
    const xImm = isImmLoss(x), yImm = isImmLoss(y);
    if (xImm !== yImm) return xImm ? -1 : 1;
    const xf = failRate(x), yf = failRate(y);
    const xSafe = xf <= SAFE_FAIL_RATE, ySafe = yf <= SAFE_FAIL_RATE;
    if (xSafe !== ySafe) return xSafe ? -1 : 1;
    if (xSafe) {
      return (x.meanPlies - y.meanPlies) ||
        (paceRank(x.action.kind) - paceRank(y.action.kind)) ||
        (xf - yf) ||
        (x.meanWinShare - y.meanWinShare) ||
        (a.index - b.index);
    }
    const sx = xf + 0.01 * x.meanPlies + stallPen(x.action.kind);
    const sy = yf + 0.01 * y.meanPlies + stallPen(y.action.kind);
    return (sx - sy) ||
      (x.meanPlies - y.meanPlies) ||
      (x.meanWinShare - y.meanWinShare) ||
      (a.index - b.index);
  }).map(x => x.option);
}

export function searchReadingV2(reading, oursScore, theirsScore, lockedIndices = [], oursTradesLeft = null, theirsTradesLeft = 4, trials = 256, options = {}) {
  const lockedArr = Array.isArray(lockedIndices) ? lockedIndices : [...lockedIndices];
  const left = oursTradesLeft ?? Math.max(0, 4 - lockedArr.length);
  const pos = PortauPosition.read(reading, oursScore, theirsScore, lockedArr, left, theirsTradesLeft);
  if (!pos || pos.finished) return [];
  return searchPortauV2(pos, trials, 0x504f52544155n, options);
}

/** Returns true when the top two search options are close in win share and the top option is not a locked-in play win or zero-win loss. */
export function isCloseTieRecommendation(options) {
  if (!Array.isArray(options) || options.length < 2) return false;
  const top = options[0], second = options[1];
  if (top.action?.kind === "play" && top.meanWinShare >= 0.999) return false;
  if (top.meanWinShare <= ZERO_WIN_SHARE) return false;
  if (!Number.isFinite(top.meanWinShare) || !Number.isFinite(second.meanWinShare)) return false;
  return (top.meanWinShare - second.meanWinShare) < 0.03;
}

/** Returns up to 3 alternative options for UI display, hiding meaningless zero-win trades when the game is lost. */
export function visibleAlternativeOptions(options) {
  if (!Array.isArray(options) || options.length <= 1) return [];
  const top = options[0];
  const rest = options.slice(1).filter((o) => Number.isFinite(o?.meanWinShare));
  if (!(top?.meanWinShare <= ZERO_WIN_SHARE)) {
    return rest.slice(0, 3);
  }
  switch (top.action?.kind) {
    case "play":
    case "reclaim":
      return rest.filter((o) => o.action?.kind === "play" || o.action?.kind === "reclaim").slice(0, 3);
    case "tradeAll":
      return rest.filter((o) => o.action?.kind !== "tradeOne").slice(0, 3);
    case "tradeOne":
      return rest.slice(0, 3);
    default:
      return rest.slice(0, 3);
  }
}

/**
 * Produces the tactical reason and close-tie flag for the top ranked search option.
 * `reasonKey` is the stable identifier (render it with reasonText(); see i18n.js).
 * `reasonTag` is the same reason as plain text in `lang` (default CONTRACT_LANG, used by golden vectors).
 */
export function explainSearchRecommendation(position, options, lang = CONTRACT_LANG) {
  const { reasonKey, isCloseTie } = pickReason(position, options);
  return { reasonKey, reasonTag: reasonText(reasonKey, lang), isCloseTie };
}

function pickReason(position, options) {
  if (!Array.isArray(options) || options.length === 0) {
    return { reasonKey: "", isCloseTie: false };
  }
  const top = options[0];
  const isCloseTie = isCloseTieRecommendation(options);

  if (top.action.kind === "play" && top.meanWinShare >= 0.999) {
    return { reasonKey: "winningFinish", isCloseTie };
  }

  if (top.meanWinShare <= ZERO_WIN_SHARE) {
    switch (top.action.kind) {
      case "play": return { reasonKey: "lostPlay", isCloseTie: false };
      case "reclaim": return { reasonKey: "lostReclaim", isCloseTie: false };
      case "tradeAll": return { reasonKey: "lostTradeAll", isCloseTie: false };
      case "tradeOne": return { reasonKey: "lostTradeOne", isCloseTie: false };
    }
  }

  if (top.isExact) {
    if (top.meanWinShare >= 0.999) return { reasonKey: "exactWin", isCloseTie };
    if (Math.abs(top.meanWinShare - 0.5) < 1e-6) return { reasonKey: "exactTie", isCloseTie };
    if (top.action.kind === "tradeOne") return { reasonKey: "endgameTrade", isCloseTie };
    if (top.action.kind === "reclaim") return { reasonKey: "endgameReclaim", isCloseTie };
    return { reasonKey: "exactBest", isCloseTie };
  }

  const me = position.turn;
  const opp = 1 - me;
  let greedyOpt = null;
  for (let i = 1; i < options.length; i++) {
    const opt = options[i];
    if (opt.action?.kind === "play" && opt.immediatePoints > top.immediatePoints) {
      if (!greedyOpt || opt.immediatePoints > greedyOpt.immediatePoints) {
        greedyOpt = opt;
      }
    }
  }
  if (greedyOpt) {
    const gAction = greedyOpt.action;
    const after = position.clone();
    const gPts = after.pointsAt(gAction.slot);
    after.board[gAction.slot] = gAction.card;
    after.scores[me] += gPts;
    const afterBlanks = countBlanks(after.board);
    const oppReply = bestOpponentReply(after, opp, afterBlanks);
    if (afterBlanks === 1 && oppReply.canCloseWin) {
      return { reasonKey: "guardCloseout", isCloseTie };
    }
    if (gAction.card === JOKER_RANK && after.hands[opp].includes(gAction.slot)) {
      return { reasonKey: "avoidJokerBack", isCloseTie };
    }
    if (oppReply.maxPlayPts >= 7) {
      return { reasonKey: "guardSeven", isCloseTie };
    }
  }

  switch (top.action.kind) {
    case "play": {
      if (top.immediatePoints === 7) {
        return { reasonKey: "grabSeven", isCloseTie };
      }
      const after = position.clone();
      const tPts = after.pointsAt(top.action.slot);
      after.board[top.action.slot] = top.action.card;
      after.scores[me] += tPts;
      const afterBlanks = countBlanks(after.board);
      const oppReply = bestOpponentReply(after, opp, afterBlanks);
      if (!oppReply.canPlay && !oppReply.canReclaim) {
        return { reasonKey: "starveOpp", isCloseTie };
      }
      if (top.action.card === JOKER_RANK) {
        return { reasonKey: "jokerPosition", isCloseTie };
      }
      return { reasonKey: "steadyPoints", isCloseTie };
    }
    case "reclaim":
      return { reasonKey: "freeReclaim", isCloseTie };
    case "tradeOne":
      if (position.placements(me).length === 0) {
        return { reasonKey: "tradeDud", isCloseTie };
      }
      return { reasonKey: "tradeWeak", isCloseTie };
    case "tradeAll":
      return { reasonKey: "tradeAllStuck", isCloseTie };
  }
}

/** Formats a concise offline voice prompt for an action, preferring unlocked matching hand slots. */
export function shortVoicePrompt(action, oursHand, lockedSlots = new Set(), lang = CONTRACT_LANG) {
  return voiceText(action, oursHand, lockedSlots, lang);
}
