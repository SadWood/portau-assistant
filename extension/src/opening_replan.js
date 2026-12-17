import { warframeStep } from "./opening_book_codec.js";

const ALL = 8191;
const JK = 13;
const FACTOR = 256;
const INF = 99999;
const KINDS = ["play", "reclaim", "tradeOne", "tradeAll"];

// Precompute 13-bit board scoring tables matching PortauPosition.pointsAt() and solve.cpp.
const pts = new Uint8Array(8192 * 13);
const nblank = new Uint8Array(8192);
const future = new Uint8Array(8192);
for (let m = ALL - 1; m >= 0; m--) {
  let bc = 0;
  for (let i = 0; i < 13; i++) if (!(m & (1 << i))) bc++;
  nblank[m] = bc;
  let bestF = 0;
  for (let i = 0; i < 13; i++) {
    if (m & (1 << i)) continue;
    let l = i - 1;
    while (l >= 0 && !(m & (1 << l))) l--;
    let r = i + 1;
    while (r < 13 && !(m & (1 << r))) r++;
    const p = l < 0 || r >= 13 ? 2 : i - l === r - i ? 7 : 4;
    pts[m * 13 + i] = p;
    const f = p + future[m | (1 << i)];
    if (f > bestF) bestF = f;
  }
  future[m] = bestF;
}

function reshuffleDiscardsLocal(discards, xrng) {
  if (!discards.length) return { deck: [], xrng };
  const bag = discards.slice();
  const n = bag.length;
  const out = [];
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

function unpackAction(code) {
  const k = (code >> 12) & 3;
  const s = (code >> 8) & 15;
  const idx = (code >> 4) & 15;
  const c = code & 15;
  return {
    kind: KINDS[k],
    slot: s === 15 ? undefined : s,
    index: idx === 15 ? undefined : idx,
    card: k === 1 || c === 15 ? undefined : c,
  };
}

function legalCompact(b, j, hand, sc, lk, tl) {
  const out = [];
  for (let i = 0; i < 4; i++) {
    const c = hand[i];
    if (c === JK) {
      for (let s = 0; s < 13; s++) if (!(b & (1 << s))) out.push((s << 8) | (i << 4) | JK);
    } else if (!(b & (1 << c))) {
      out.push((c << 8) | (i << 4) | c);
    } else if (j & (1 << c)) {
      out.push((1 << 12) | (c << 8) | (i << 4) | c);
    }
  }
  if (!out.length) out.push((3 << 12) | 0xfff);
  if (sc > 0 && tl > 0) {
    for (let i = 0; i < 4; i++) {
      if (!(lk & (1 << i))) out.push((2 << 12) | (15 << 8) | (i << 4) | hand[i]);
    }
  }
  return out;
}

function houseCompact(b, j, hand, sc, lk, tl) {
  let best = -1;
  let bestP = -1;
  for (let i = 0; i < 4; i++) {
    const c = hand[i];
    if (c === JK) {
      for (let s = 0; s < 13; s++) {
        if (b & (1 << s)) continue;
        const p = pts[b * 13 + s];
        if (p > bestP) { bestP = p; best = (s << 8) | (i << 4) | JK; }
      }
    } else if (!(b & (1 << c))) {
      const p = pts[b * 13 + c];
      if (p > bestP) { bestP = p; best = (c << 8) | (i << 4) | c; }
    } else if (j & (1 << c)) {
      if (0 > bestP) { bestP = 0; best = (1 << 12) | (c << 8) | (i << 4) | c; }
    }
  }
  if (best >= 0) return best;
  if (sc > 0 && tl > 0) {
    for (let i = 0; i < 4; i++) {
      if (!(lk & (1 << i))) return (2 << 12) | (15 << 8) | (i << 4) | hand[i];
    }
  }
  return (3 << 12) | 0xfff;
}

function quality(b, h0, h1, sc0, sc1, idx, weights) {
  let q0 = 0;
  let q1 = 0;
  let best0 = 0;
  let best1 = 0;
  let j0c = 0;
  let j1c = 0;
  const base = b * 13;
  for (let k = 0; k < 4; k++) {
    const c0 = h0[k];
    if (c0 === JK) j0c++;
    else {
      const p = pts[base + c0];
      if (p) { q0 += p; if (p > best0) best0 = p; }
    }
    const c1 = h1[k];
    if (c1 === JK) j1c++;
    else {
      const p = pts[base + c1];
      if (p) { q1 += p; if (p > best1) best1 = p; }
    }
  }
  return (
    (sc0 - sc1) * weights[0] +
    (q0 - q1) * weights[1] +
    (j0c - j1c) * weights[2] +
    (best0 - best1) * 2 -
    ((idx / 6) | 0)
  );
}

function runPhase(root, { nodeCap, optCap, maxDepth, allowReshuffle, firstAction, weights }) {
  function step(st, code) {
    const k = (code >> 12) & 3;
    const slot = (code >> 8) & 15;
    const aIdx = (code >> 4) & 15;
    const card = code & 15;
    const t = st.t;
    let { b, j, sc0, sc1, lk, i, round, tl0, tl1, deck, discards, xrng } = st;
    const h0 = t === 0 ? st.h0.slice() : st.h0;
    const h1 = t === 1 ? st.h1.slice() : st.h1;
    const h = t === 0 ? h0 : h1;
    let dCopied = false;
    const pushD = r => {
      if (!allowReshuffle) return;
      if (!dCopied) { discards = discards.slice(); dCopied = true; }
      discards.push(r);
    };
    const draw = () => {
      if (i >= deck.length) {
        if (!allowReshuffle || !discards.length || round >= 2) return -1;
        const nx = reshuffleDiscardsLocal(discards, xrng);
        deck = nx.deck;
        xrng = nx.xrng;
        i = 0;
        discards = [];
        dCopied = true;
        round++;
      }
      return deck[i++];
    };
    if (k === 3) {
      for (let m = 3; m >= 0; m--) pushD(h[m]);
      for (let m = 0; m < 4; m++) {
        const d = draw();
        if (d < 0) return null;
        h[m] = d;
      }
      if (t === 0) tl0 = 4; else tl1 = 4;
      return { b, j, h0, h1, sc0, sc1, t: 1 - t, lk: 0, tl0, tl1, i, round, deck, discards, xrng };
    }
    if (k === 2) {
      pushD(h[aIdx]);
      const d = draw();
      if (d < 0) return null;
      for (let m = aIdx; m < 3; m++) h[m] = h[m + 1];
      h[3] = d;
      if (t === 0) { sc0--; tl0--; } else { sc1--; tl1--; }
      const low = (1 << aIdx) - 1;
      lk = (lk & low) | ((lk >> (aIdx + 1)) << aIdx) | 8;
      return { b, j, h0, h1, sc0, sc1, t, lk, tl0, tl1, i, round, deck, discards, xrng };
    }
    for (let m = aIdx; m < 3; m++) h[m] = h[m + 1];
    if (k === 1) {
      h[3] = JK;
      j &= ~(1 << slot);
    } else {
      const gain = pts[b * 13 + slot];
      if (t === 0) sc0 += gain; else sc1 += gain;
      b |= 1 << slot;
      if (card === JK) j |= 1 << slot;
      if (b !== ALL) {
        const d = draw();
        if (d < 0) return null;
        h[3] = d;
      } else {
        h[3] = 0;
      }
    }
    if (t === 0) tl0 = 4; else tl1 = 4;
    return { b, j, h0, h1, sc0, sc1, t: 1 - t, lk: 0, tl0, tl1, i, round, deck, discards, xrng };
  }

  function stateKey(st) {
    const base = `${st.b}|${st.j}|${st.h0[0]},${st.h0[1]},${st.h0[2]},${st.h0[3]}|${st.h1[0]},${st.h1[1]},${st.h1[2]},${st.h1[3]}|${st.sc0}|${st.sc1}|${st.t}|${st.lk}|${st.round}|${st.i}`;
    if (!allowReshuffle) return base;
    return `${base}|${st.xrng}|${st.discards.join(",")}|${st.round ? st.deck.slice(st.i).join(",") : ""}`;
  }

  let nodes = 0;
  let incumbent = INF;
  let bestWin = null;
  let bestScores = null;
  let cutoffs = 0;
  const seen = new Map();
  const path = [];

  function dfs(st, d, cost) {
    if (st.b === ALL) {
      if (st.sc0 > st.sc1 && cost < incumbent) {
        incumbent = cost;
        bestWin = path.slice();
        bestScores = [st.sc0, st.sc1];
      }
      return;
    }
    const ownFloor = (nblank[st.b] + (st.t === 0 ? 1 : 0)) >> 1;
    if (cost + FACTOR * ownFloor >= incumbent) return;
    if (st.sc0 + future[st.b] === 0) return;
    if (d >= maxDepth || nodes >= nodeCap) { cutoffs++; return; }
    const k = stateKey(st);
    const prev = seen.get(k);
    if (prev !== undefined && prev <= cost) return;
    seen.set(k, cost);
    nodes++;

    let acts = st.t === 1
      ? [houseCompact(st.b, st.j, st.h1, st.sc1, st.lk, st.tl1)]
      : legalCompact(st.b, st.j, st.h0, st.sc0, st.lk, st.tl0);
    if (d === 0 && firstAction) {
      const matchCode = acts.find(code => {
        const u = unpackAction(code);
        return (
          u.kind === firstAction.kind &&
          u.slot === firstAction.slot &&
          u.index === firstAction.index &&
          u.card === firstAction.card
        );
      });
      acts = matchCode !== undefined ? [matchCode] : [];
    }

    const children = [];
    for (let idx = 0; idx < acts.length; idx++) {
      const code = acts[idx];
      const ak = (code >> 12) & 3;
      const c = cost + (st.t === 0 ? FACTOR + (ak === 2 || ak === 3 ? 1 : 0) : 0);
      if (c >= incumbent) continue;
      const nx = step(st, code);
      if (!nx) continue;
      children.push({ code, nx, c, val: quality(nx.b, nx.h0, nx.h1, nx.sc0, nx.sc1, nx.i, weights) });
    }
    children.sort((a, b) => ((a.c >> 8) === (b.c >> 8) ? b.val - a.val : (a.c >> 8) - (b.c >> 8)));
    for (let idx = 0; idx < children.length; idx++) {
      const ch = children[idx];
      if (ch.c >= incumbent) continue;
      path.push(ch.code);
      dfs(ch.nx, d + 1, ch.c);
      path.pop();
      if (bestWin && nodes >= optCap) return;
    }
  }

  dfs(root, 0, 0);
  if (!bestWin) return { win: false, cutoffs, nodes };
  return {
    win: true,
    actions: bestWin.map(unpackAction),
    ops: incumbent >> 8,
    swaps: incumbent & 255,
    scores: bestScores,
    usesReshuffle: allowReshuffle,
    nodes,
  };
}

/**
 * Solve a tracked midgame state for a winning continuation under `bookDealer`.
 * Runs a fast non-reshuffle search first, falling back to an alternate ordering
 * or deterministic Warframe reshuffle search if needed.
 */
export function solveMidgameWin(startG, options = {}) {
  const p0 = startG?.p;
  if (!p0 || p0.finished || p0.turn !== 0 || !startG.deck) return null;

  let b0 = 0;
  let j0 = 0;
  for (let s = 0; s < 13; s++) {
    if (p0.board[s] >= 0) {
      b0 |= 1 << s;
      if (p0.board[s] === JK) j0 |= 1 << s;
    }
  }

  const root = {
    b: b0,
    j: j0,
    h0: p0.hands[0].slice(),
    h1: p0.hands[1].slice(),
    sc0: p0.scores[0],
    sc1: p0.scores[1],
    t: 0,
    lk: p0.locked,
    tl0: p0.tradesLeft[0],
    tl1: p0.tradesLeft[1],
    i: startG.i,
    round: startG.round ?? 0,
    deck: startG.deck,
    discards: startG.discards ?? [],
    xrng: startG.xrng ?? 0,
  };

  const maxDepth = options.maxDepth ?? 80;
  const firstAction = options.firstAction ?? null;
  const hasWash = Array.isArray(startG.discards) && Number.isInteger(startG.xrng);

  if (root.round === 0) {
    const p1 = runPhase(root, {
      nodeCap: options.nodeCap ?? 12000,
      optCap: options.optCap ?? 3000,
      maxDepth,
      allowReshuffle: false,
      firstAction,
      weights: [9, 2, 7],
    });
    if (p1.win) return { ...p1, usesReshuffle: false };

    if (p1.cutoffs > 0) {
      const p1Alt = runPhase(root, {
        nodeCap: options.altNodeCap ?? 6000,
        optCap: options.optCap ?? 2000,
        maxDepth,
        allowReshuffle: false,
        firstAction,
        weights: [3, 6, 14],
      });
      if (p1Alt.win) return { ...p1Alt, usesReshuffle: false };
    }
  }

  if (hasWash) {
    const p2 = runPhase(root, {
      nodeCap: options.washNodeCap ?? 8000,
      optCap: options.optCap ?? 2000,
      maxDepth,
      allowReshuffle: true,
      firstAction,
      weights: [9, 2, 7],
    });
    if (p2.win) return { ...p2, usesReshuffle: true };
  }

  return null;
}
