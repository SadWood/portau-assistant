import { PortauPosition } from "./search_engine.js";
import { openingActionCode, warframeStep } from "./opening_book_codec.js";
import { solveMidgameWin } from "./opening_replan.js";
export { warframeStep };

const kinds = ["play", "reclaim", "tradeOne", "tradeAll"];
const hex = str => Array.from(str, c => parseInt(c, 16));
const internal = r => r === 0 ? 13 : r - 1;
const external = r => r === 13 ? 0 : r + 1;
const equal = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const sameCards = (a, b) => equal(a.board, b.board) && equal(a.hands[0], b.hands[0]) && equal(a.hands[1], b.hands[1]);
const sameView = (a, b) => sameCards(a, b) && equal(a.scores, b.scores) && a.turn === b.turn;
const view = p => ({ board: p.board.slice(), hands: p.hands.map(h => h.slice()), scores: p.scores.slice(), turn: p.turn });
const key = p => JSON.stringify(view(p));
const packHand = h => h.map(r => external(r).toString(16)).join("");
const choice = a => JSON.stringify([a.kind, a.slot, a.index, a.card]);
const decode = row => (row.match(/.{4}/g) ?? []).map(s => {
  const [k, slot, index, card] = hex(s);
  return { kind: kinds[k], slot: slot === 15 ? undefined : slot,
    index: index === 15 ? undefined : index, card: card === 15 ? undefined : card };
});

export function takeFrame(reading, scores, turn) {
  if (!reading || !["ours", "theirs"].includes(turn) || !scores.every(Number.isInteger)) return null;
  const p = PortauPosition.read(reading, ...scores);
  if (!p) return null;
  p.turn = turn === "ours" ? 0 : 1;
  return p;
}

// Only a full, scored opening with a known first turn can enter the book.
export function openingStarter(p) {
  if (!p || ![0, 1].includes(p.turn) || p.scores.some(x => x !== 0)) return -1;
  const starter = p.board.findIndex(r => r >= 0);
  return starter >= 0 && p.board[starter] === starter &&
    p.board.filter(r => r >= 0).length === 1 ? starter : -1;
}

export function legalMoves(p) {
  if (p.finished) return [];
  const hand = p.hands[p.turn], results = [];
  for (const a of p.placements(p.turn)) {
    const rank = a.kind === "reclaim" ? a.slot : a.card;
    hand.forEach((r, index) => { if (r === rank) results.push({ ...a, index }); });
  }
  if (!results.length) results.push({ kind: "tradeAll" });
  if (p.scores[p.turn] > 0 && p.tradesLeft[p.turn] > 0) {
    hand.forEach((card, index) => {
      if (!(p.locked & (1 << index))) results.push({ kind: "tradeOne", card, index });
    });
  }
  return results;
}

// Frozen dealer model used to produce the book. The live observer accepts other legal dealer moves.
export function bookDealer(p) {
  const hand = p.hands[p.turn];
  let best, max = -1, first = hand.length;
  for (const a of p.placements(p.turn)) {
    const score = p.immediate(a);
    const index = hand.indexOf(a.kind === "reclaim" ? a.slot : a.card);
    if (score > max || (score === max && index < first)) {
      best = { ...a, index }; max = score; first = index;
    }
  }
  return best ?? legalMoves(p).find(a => a.kind === "tradeOne") ?? { kind: "tradeAll" };
}

export function seedRngAfterDeal(seed) {
  let x = seed;
  for (let i = 0; i < 55; i++) x = warframeStep(x);
  return x;
}
export function reshuffleDiscards(discards, xrng) {
  if (!discards.length) return { deck: [], xrng };
  const bag = discards.slice(), n = bag.length, out = [];
  let x = xrng;
  for (let i = 0; i < n - 1; i++) {
    x = warframeStep(x);
    const j = x % (n - i);
    out.push(bag[j]);
    bag[j] = bag[n - 1 - i];
  }
  out.push(bag[0]);
  return { deck: out, xrng: x };
}

export function advance(g, a, deck, unknownDraws = []) {
  const p = g.p.clone(), t = p.turn, h = p.hands[t];
  const hasReshuffleState = Array.isArray(g.discards) && Number.isInteger(g.xrng);
  let activeDeck = g.deck ?? deck;
  let discards = hasReshuffleState ? g.discards.slice() : null;
  let xrng = g.xrng ?? null, round = g.round ?? 0;
  let i = g.i, reshuffled = null;
  const remain = activeDeck.length - g.i;
  const drawn = [];
  const draw = () => {
    if (i >= activeDeck.length) {
      if (!unknownDraws.length && hasReshuffleState && discards.length > 0 && i === activeDeck.length) {
        const next = reshuffleDiscards(discards, xrng);
        activeDeck = next.deck;
        xrng = next.xrng;
        i = 0;
        discards = [];
        round++;
        reshuffled = {
          round,
          poolSize: activeDeck.length,
          oldStock: remain,
          expectedOldDraws: drawn.slice(),
          observedNewDraws: [],
        };
      } else {
        const r = unknownDraws[i - activeDeck.length];
        i++;
        drawn.push(r);
        return r;
      }
    }
    const r = activeDeck[i++];
    drawn.push(r);
    if (reshuffled) reshuffled.observedNewDraws.push(r);
    return r;
  };
  if (a.kind === "tradeOne") {
    if (discards) discards.push(h[a.index]);
    h.splice(a.index, 1); h.push(draw());
    p.scores[t]--; p.tradesLeft[t]--;
    const low = (1 << a.index) - 1;
    p.locked = (p.locked & low) | ((p.locked >> (a.index + 1)) << a.index) | 8;
  } else {
    if (a.kind === "tradeAll") {
      if (discards) for (let k = h.length - 1; k >= 0; k--) discards.push(h[k]);
      p.hands[t] = [draw(), draw(), draw(), draw()];
    } else {
      h.splice(a.index, 1);
      if (a.kind === "reclaim") { p.board[a.slot] = a.slot; h.push(13); }
      else { p.scores[t] += p.pointsAt(a.slot); p.board[a.slot] = a.card; if (!p.finished) h.push(draw()); }
    }
    p.tradesLeft[t] = 4;
    p.turn = 1 - t; p.locked = 0;
  }
  const out = { p, i, drawn, crosses: Boolean(reshuffled) || i > activeDeck.length };
  if (hasReshuffleState) {
    out.deck = activeDeck;
    out.discards = discards;
    out.xrng = xrng;
    out.round = round;
    out.reshuffled = reshuffled;
  }
  return out;
}

const legacyRouteKey = g => key(g.p) + "|" + g.i + "|" + g.p.locked;
const exactRouteKey = g => JSON.stringify([
  key(g.p), g.p.locked, g.p.tradesLeft, g.round ?? 0, g.i, g.xrng,
  g.deck?.slice(g.i), g.discards,
]);

export function replay(start, deck, actions, { allowBoundary = false, allowReshuffle = false, seed = null, cursor = 0 } = {}) {
  if (!Number.isInteger(cursor) || cursor < 0 || cursor > deck.length) throw new Error("Invalid stock cursor");
  if (allowReshuffle && !Number.isInteger(seed)) throw new Error("Missing seed for reshuffle replay");
  let g = allowReshuffle
    ? { p: start, i: cursor, deck, discards: [], xrng: seedRngAfterDeal(seed), round: 0 }
    : { p: start, i: cursor };
  const rows = new Map();
  const reshuffles = [];
  for (const [index, a] of actions.entries()) {
    if (!legalMoves(g.p).some(b => choice(a) === choice(b))) throw new Error("Illegal book move");
    if (g.p.turn === 1 && choice(a) !== choice(bookDealer(g.p))) throw new Error("Book dealer diverged");
    const curDeck = g.deck ?? deck;
    const next = advance(g, a, curDeck);
    if (next.reshuffled) {
      if (!allowReshuffle) throw new Error("Book exceeded original stock");
      reshuffles.push(next.reshuffled);
    } else if (next.crosses && (!allowBoundary || index !== actions.length - 1)) {
      throw new Error("Book exceeded original stock");
    }
    const rowKey = allowReshuffle ? exactRouteKey(g) : legacyRouteKey(g);
    rows.set(rowKey, a);
    g = next;
  }
  return allowReshuffle ? { rows, end: g, reshuffles } : { rows, end: g };
}

// Reconstruct exactly the same witness with the frozen dealer policy; do not
// substitute this policy for observed opponent moves in the live tracker.
export function replayBookSolution(start, deck, solution, seed, onAction = null) {
  const [swaps, ops, , payload, allowReshuffle = false] = solution;
  if (typeof payload === "string") return replay(start, deck, decode(payload), { allowReshuffle, seed });
  if (!(payload instanceof Uint8Array) || payload.length !== ops) throw new Error("Invalid packed route");
  let g = allowReshuffle
    ? { p: start, i: 0, deck, discards: [], xrng: seedRngAfterDeal(seed), round: 0 }
    : { p: start, i: 0 };
  let own = 0, traded = 0;
  const rows = new Map(), reshuffles = [];
  for (let step = 0; !g.p.finished; step++) {
    if (step >= 2048) throw new Error("Packed route did not finish");
    let a;
    if (g.p.turn === 1) a = bookDealer(g.p);
    else {
      if (own >= payload.length) throw new Error("Packed route ended early");
      const code = payload[own++];
      a = legalMoves(g.p).find(move => openingActionCode(move) === code);
      if (!a) throw new Error("Illegal packed book move");
      if (a.kind === "tradeOne" || a.kind === "tradeAll") traded++;
    }
    rows.set(allowReshuffle ? exactRouteKey(g) : legacyRouteKey(g), a);
    const next = advance(g, a, g.deck ?? deck);
    if (next.reshuffled) reshuffles.push(next.reshuffled);
    else if (next.crosses) throw new Error("Book exceeded original stock");
    if (onAction) onAction(a, next);
    g = next;
  }
  if (own !== ops || traded !== swaps) throw new Error("Packed route counts differ");
  return { rows, end: g, reshuffles };
}

function verifyAndBuildRoute(startG, actions) {
  let g = startG;
  const rows = new Map();
  for (const a of actions) {
    if (!legalMoves(g.p).some(b => choice(a) === choice(b))) return null;
    if (g.p.turn === 1 && choice(a) !== choice(bookDealer(g.p))) return null;
    rows.set(exactRouteKey(g), a);
    const next = advance(g, a, g.deck);
    if (next.crosses && !next.reshuffled) return null;
    g = next;
  }
  if (!g.p.finished || g.p.scores[0] <= g.p.scores[1]) return null;
  return { rows, end: g, usesReshuffle: true };
}

export class OpeningLab {
  session = 0;
  candidates = [];
  observation = null;
  opening = null;
  lastBoundary = null;
  observedMore = null;
  confirmed = false;
  status = "idle";
  recovery = null;
  observationRevision = 0;
  autoReplan = true;
  lastReplanKey = null;

  reset() {
    this.session++;
    this.candidates = []; this.observation = null; this.opening = null; this.lastBoundary = null;
    this.observedMore = null; this.confirmed = false; this.status = "idle";
    this.recovery = null; this.lastReplanKey = null; this.observationRevision++;
  }

  async start(p, load) {
    this.reset();
    const starter = openingStarter(p);
    if (starter < 0) {
      this.status = "need-opening"; return false;
    }
    this.status = "loading";
    const ticket = this.session, shard = await load(starter);
    if (this.session !== ticket) return false;
    const ours = packHand(p.hands[0]), theirs = packHand(p.hands[1]);
    this.candidates = (shard[[ours, theirs].sort().join(":")] ?? []).map(([id, seed, weight, tail, hands, solutions]) => {
      const swap = hands[0] === ours ? 0 : 1;
      const deck = hex(tail).map(internal);
      const solution = solutions[2 * swap + p.turn];
      const usesReshuffle = solution?.[4] === true;
      const proof = solution ? replayBookSolution(p, deck, solution, seed) : null;
      const fallbackScores = solution?.[5];
      if (proof) {
        const scores = proof.end.p.scores;
        if (!proof.end.p.finished ||
            (fallbackScores ? !equal(scores, fallbackScores) || scores[0] > scores[1] : scores[0] <= scores[1])) {
          throw new Error("Book result did not match its recorded outcome");
        }
      }
      return { id, seed, weight, deck, winner: proof?.rows, usesReshuffle, fallbackScores, routeScores: proof?.end.p.scores, cost: solution?.slice(0, 3),
        g: { p, i: 0, deck, discards: [], xrng: seedRngAfterDeal(seed), round: 0 } };
    });
    this.observation = p;
    this.opening = view(p);
    this.status = this.candidates.length ? "tracking" : "no-match";
    return this.candidates.length > 0;
  }

  // Follow known stock and deterministic Warframe reshuffles; on mismatch or gap,
  // keep the certified anchor until a bounded legal progression can be verified.
  findMatches(sources, p, maxDepth, { budget = 6000 } = {}) {
    const unique = new Map();
    const visited = new Set();
    let exhausted = false;
    const follow = (c, g, depth, skipped) => {
      const state = JSON.stringify([c.id, exactRouteKey(g), depth]);
      if (visited.has(state)) return;
      visited.add(state);
      const curDeck = g.deck ?? c.deck;
      const blanks = g.p.board.filter(r => r < 0).length;
      for (const a of legalMoves(g.p)) {
        if (exhausted || --budget < 0 || unique.size > 64) { exhausted = true; return; }
        const remain = curDeck.length - g.i;
        const need = a.kind === "tradeAll" ? 4 : (a.kind === "tradeOne" || (a.kind === "play" && blanks > 1)) ? 1 : 0;
        if (need > remain) {
          const qReal = Array.isArray(g.discards) && Number.isInteger(g.xrng) ? advance(g, a, curDeck) : null;
          if (qReal?.reshuffled && sameView(qReal.p, p)) {
            const reshuffleMark = {
              action: a, actor: g.p.turn, oldStock: remain, poolSize: qReal.reshuffled.poolSize,
              round: qReal.reshuffled.round, expectedOldDraws: qReal.reshuffled.expectedOldDraws,
              observedNewDraws: qReal.reshuffled.observedNewDraws, before: view(g.p), after: view(p), skipped,
            };
            const id = JSON.stringify([c.id, exactRouteKey(qReal), null, reshuffleMark]);
            unique.set(id, { ...c, deck: qReal.deck, g: qReal, mark: null, reshuffleMark });
            continue;
          }
          if (depth > 1 && qReal?.reshuffled && !qReal.p.finished &&
              qReal.p.board.every((r, k) => r < 0 || p.board[k] >= 0)) {
            const newSlots = p.board.filter((r, k) => r >= 0 && qReal.p.board[k] < 0).length;
            if (newSlots < depth) follow({ ...c, deck: qReal.deck }, qReal, depth - 1, skipped + 1);
          }
          const suffix = p.hands[g.p.turn];
          const n = a.kind === "tradeAll" ? 4 : 1;
          const q = advance(g, a, curDeck, suffix.slice(4 - n + Math.min(remain, n)));
          if (sameView(q.p, p)) {
            const mark = {
              action: a, actor: g.p.turn, oldStock: remain,
              expectedOldDraws: q.drawn.slice(0, remain), observedNewDraws: q.drawn.slice(remain),
              before: view(g.p), after: view(p), skipped,
            };
            const id = JSON.stringify([c.id, exactRouteKey(q), mark]);
            unique.set(id, { ...c, g: q, mark, reshuffleMark: null });
          }
          continue;
        }
        const q = advance(g, a, curDeck);
        if (sameView(q.p, p)) {
          const id = JSON.stringify([c.id, exactRouteKey(q), null]);
          unique.set(id, { ...c, deck: q.deck ?? curDeck, g: q, mark: null, reshuffleMark: null });
        } else if (depth > 1 && !q.p.finished &&
                   q.p.board.every((r, k) => r < 0 || p.board[k] >= 0)) {
          const newSlots = p.board.filter((r, k) => r >= 0 && q.p.board[k] < 0).length;
          if (newSlots < depth) follow(c, q, depth - 1, skipped + 1);
        }
      }
    };
    for (const c of sources) follow(c, c.g, maxDepth, 0);
    return exhausted || unique.size > 64 ? null : [...unique.values()];
  }

  accept(p, candidates, recovered = false) {
    this.observation = p;
    this.candidates = candidates;
    this.observationRevision++;
    this.recovery = null;
    const crossed = candidates.filter(c => c.mark);
    if (crossed.length) {
      const certain = !recovered && crossed.length === candidates.length && crossed.every(c => !c.mark.skipped &&
        JSON.stringify(c.mark) === JSON.stringify(crossed[0].mark));
      this.lastBoundary = { timestamp: new Date().toISOString(), source: "visible-frames",
        opening: this.opening, status: certain ? "model-boundary" : "needs-review", alternatives: [...new Map(crossed.map(c =>
          [JSON.stringify(c.mark), c.mark])).values()].slice(0, 12), candidates: candidates.length };
      this.status = "boundary";
      this.observedMore = [];
      return this.lastBoundary;
    }
    this.status = "tracking";
    this.confirmed = this.candidates.every(c => (c.g.round ?? 0) > 0 || c.g.i >= 2);
    const reshuffled = candidates.filter(c => c.reshuffleMark);
    if (reshuffled.length) {
      const certain = !recovered && reshuffled.length === candidates.length && reshuffled.every(c => !c.reshuffleMark.skipped &&
        JSON.stringify(c.reshuffleMark) === JSON.stringify(reshuffled[0].reshuffleMark));
      if (certain) {
        this.lastBoundary = { timestamp: new Date().toISOString(), source: "visible-frames",
          opening: this.opening, status: "reshuffle-verified",
          alternatives: [reshuffled[0].reshuffleMark], candidates: candidates.length };
        this.observedMore = [];
        return this.lastBoundary;
      }
    }
    if (this.lastBoundary?.status === "reshuffle-verified" && this.observedMore && this.observedMore.length < 12) {
      this.observedMore.push(view(p));
    }
    if (this.autoReplan && p.turn === 0 && !p.finished &&
        this.candidates.length >= 1 && this.candidates.length <= 4 && !this.recommendation("win")) {
      this.replanWin();
    }
    return null;
  }

  replanWin(options = {}) {
    if (this.status !== "tracking" || this.observation?.turn !== 0 || this.observation.finished) return false;
    if (this.candidates.length < 1 || this.candidates.length > 4) return false;
    if (this.recommendation("win")) return true;
    const replanKey = JSON.stringify(this.candidates.map(c => [c.id, exactRouteKey(c.g)]));
    if (this.lastReplanKey === replanKey) return false;
    this.lastReplanKey = replanKey;

    const existingAction = c => c.usesReshuffle ? c.winner?.get(exactRouteKey(c.g))
      : c.g.round ? undefined : c.winner?.get(legacyRouteKey(c.g));

    const planned = new Array(this.candidates.length).fill(null);
    const firstActions = new Array(this.candidates.length).fill(null);
    for (let i = 0; i < this.candidates.length; i++) {
      const c = this.candidates[i];
      const existing = existingAction(c);
      if (existing) {
        firstActions[i] = existing;
        continue;
      }
      const sol = solveMidgameWin(c.g, options);
      const built = sol ? verifyAndBuildRoute(c.g, sol.actions) : null;
      if (!built) return false;
      planned[i] = built;
      firstActions[i] = sol.actions[0];
    }

    const install = (routes, actions) => {
      for (let i = 0; i < this.candidates.length; i++) {
        if (!routes[i]) continue;
        const c = this.candidates[i];
        c.winner = routes[i].rows;
        c.usesReshuffle = true;
        c.cost = null;
        c.fallbackScores = undefined;
        c.routeScores = routes[i].end.p.scores;
        c.replanned = true;
      }
      return actions.length > 0;
    };

    if (firstActions.every(a => choice(a) === choice(firstActions[0]))) {
      return install(planned, firstActions);
    }

    // Candidates disagreed on the first move; try finding a shared winning first action.
    const rankedChoices = new Map();
    for (let i = 0; i < this.candidates.length; i++) {
      const a = firstActions[i];
      const k = choice(a);
      const entry = rankedChoices.get(k) ?? { action: a, weight: 0 };
      entry.weight += this.candidates[i].weight ?? 1;
      rankedChoices.set(k, entry);
    }
    const candidatesOrdered = [...rankedChoices.values()].sort((a, b) => b.weight - a.weight);

    for (const { action } of candidatesOrdered) {
      const k = choice(action);
      const sharedRoutes = new Array(this.candidates.length).fill(null);
      let allMatched = true;
      for (let i = 0; i < this.candidates.length; i++) {
        if (choice(firstActions[i]) === k) {
          sharedRoutes[i] = planned[i];
          continue;
        }
        const c = this.candidates[i];
        const sol = solveMidgameWin(c.g, { ...options, optCap: options.optCap ?? 1500, firstAction: action });
        const built = sol ? verifyAndBuildRoute(c.g, sol.actions) : null;
        if (!built) { allMatched = false; break; }
        sharedRoutes[i] = built;
      }
      if (allMatched) return install(sharedRoutes, [action]);
    }

    return false;
  }

  observe(p) {
    if (!p) return null;
    if (this.status === "boundary") {
      if (this.observedMore.length < 12 && !sameView(p, this.observedMore.at(-1) ?? this.observation)) {
        this.observedMore.push(view(p));
      }
      return null;
    }
    if (this.status === "recovering") {
      if (sameView(p, this.recovery.last)) return null; // frozen/repeated OCR is not a new observation
      if (sameView(p, this.observation)) {
        // OCR corrected itself without a game action.
        this.status = "tracking"; this.recovery = null; this.observationRevision++; return null;
      }
      const matches = this.findMatches(this.candidates, p, 3);
      if (matches?.length && matches.every(c => !c.mark)) return this.accept(p, matches, true);
      this.recovery.last = p;
      if (--this.recovery.left <= 0) { this.status = "conflict"; this.recovery = null; }
      return null;
    }
    if (this.status !== "tracking" || sameView(p, this.observation)) return null;
    // Keep legal direct and one hidden action paths, even if a direct match exists.
    const matches = this.findMatches(this.candidates, p, 2);
    if (matches?.length && matches.every(c => !c.mark)) return this.accept(p, matches);

    // Keep the certified anchor. Neither an OCR mismatch nor a guessed draw
    // can become a starting point for a later recovery.
    this.observationRevision++;
    this.status = "recovering";
    this.recovery = { last: p, left: 3 };
    return null;
  }

  recommendation(mode) {
    if (this.status !== "tracking" || this.observation.turn !== 0) return null;
    // Opponent/frames must agree with the exact route, and every surviving candidate must agree.
    const items = this.candidates.map(c => {
      const washRoute = mode !== "drain" && c.usesReshuffle;
      const map = mode === "drain" ? c.drain : c.winner;
      const action = washRoute ? map?.get(exactRouteKey(c.g))
        : c.g.round ? undefined : map?.get(legacyRouteKey(c.g));
      return { a: action, cost: c.cost, fallbackScores: mode === "drain" ? undefined : c.fallbackScores };
    });
    if (!items.length || !items[0].a || !items.every(x => x.a && choice(x.a) === choice(items[0].a))) return null;
    const fallbackScores = items[0].fallbackScores;
    if (!items.every(item => equal(item.fallbackScores ?? [], fallbackScores ?? []))) return null;
    return { action: items[0].a, costs: items.map(x => x.cost), observed: this.confirmed,
      replanned: this.candidates.some(c => c.replanned),
      ...(fallbackScores ? { fallbackScores } : {}) };
  }
}
