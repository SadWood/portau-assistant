import { PortauPosition } from "./search_engine.js";

const MAGIC = [80, 84, 82, 50];
const ext = a => a === 13 ? 0 : a + 1;
const rank = a => a === 0 ? 13 : a - 1;
const handKey = h => h.map(x => ext(x).toString(16)).join("");
const stateKey = p => JSON.stringify([p.board, p.hands, p.scores, p.turn]);
const actionKey = a => JSON.stringify([a.kind, a.slot, a.index, a.card]);

// Distributed routes contain only actions and observations in replay order.
export function routeActionCode(a) {
  if (a.kind === "play") return a.card === 13 ? 4 + a.index * 13 + a.slot : a.index;
  if (a.kind === "reclaim") return 56 + a.index;
  if (a.kind === "tradeOne") return 60 + a.index;
  if (a.kind === "tradeAll") return 64;
  throw new Error("Invalid dealer route action");
}

export function routeFrame(reading, meta) {
  if (!reading || !meta || !["ours","theirs"].includes(meta.turn) ||
      ![meta.ourScore, meta.theirScore].every(Number.isInteger)) return null;
  const p = PortauPosition.read(reading, meta.ourScore, meta.theirScore);
  if (p) p.turn = meta.turn === "ours" ? 0 : 1;
  return p;
}

export function decodeRouteShard(input, starter) {
  const b = new Uint8Array(input);
  let i = 0;
  const bad = () => { throw new Error("Invalid dealer route shard"); };
  const byte = () => i < b.length ? b[i++] : bad();
  const uint = () => {
    let n = 0;
    for (let shift = 0; shift < 21; shift += 7) {
      const x = byte(); n |= (x & 127) << shift;
      if (x < 128) return n;
    }
    return bad();
  };
  if (!MAGIC.every(x => x === byte()) || byte() !== starter) bad();
  const count = uint(), index = new Map();
  if (!count || count > 40000) bad();
  const hand = () => ((byte() << 8) | byte()).toString(16).padStart(4,"0");
  for (let r = 0; r < count; r++) {
    const a = hand(), c = hand(), k = a < c ? a+":"+c : c+":"+a;
    if (/[ef]/.test(k)) bad();
    const routes = [];
    for (let m = 0, max = a === c ? 2 : 4; m < max; m++) {
      const len = uint();
      if (!len || len > 4096 || i + len > b.length) bad();
      routes.push(b.subarray(i, i + len)); i += len;
    }
    if (!index.has(k)) index.set(k, []);
    index.get(k).push({ a, routes });
  }
  if (i !== b.length) bad();
  return index;
}

// This is replay of the stored actions and draws, not an opponent simulator.
export function replayDealerRoute(start, bytes, onStep = null) {
  let p = start.clone(), i = 0, received = 0;
  const trace = [];
  const byte = () => {
    if(i >= bytes.length) throw new Error("Truncated route");
    return bytes[i++];
  };
  const ours = byte(), theirs = byte();
  while (!p.finished) {
    const code = byte(), side = p.turn, h = p.hands[side];
    let a, count = 0;
    if (code < 56) {
      const index = code < 4 ? code : Math.floor((code-4)/13);
      a = { kind:"play", index, slot: code < 4 ? h[index] : (code-4)%13, card:h[index] };
      if (a.slot < 0 || a.slot > 12 || p.board[a.slot] >= 0 || (code >= 4 && a.card !== 13) ||
          (code < 4 && a.card === 13)) throw new Error("Illegal route placement");
      count = p.board.filter(v => v < 0).length > 1 ? 1 : 0;
    } else if (code < 60) {
      const index = code-56;
      a = { kind:"reclaim", index, slot:h[index] };
      if (a.slot === 13 || p.board[a.slot] !== 13) throw new Error("Illegal route reclaim");
    } else if (code < 64) {
      const index = code-60;
      a = { kind:"tradeOne", index, card:h[index] };
      if (p.scores[side] <= 0 || !p.tradesLeft[side] || p.locked & (1<<index)) throw new Error("Illegal route exchange");
      count = 1;
    } else if (code === 64) {
      if (p.placements(side).length) throw new Error("Illegal route redraw");
      a = { kind:"tradeAll" }; count = 4;
    } else throw new Error("Invalid route action");
    trace.push({ key:stateKey(p), action:side === 0 ? a : null, received });
    const d = [];
    for (let j = 0; j < count; j++) {
      const r = byte();
      if (r > 12 && r !== 13) throw new Error("Invalid route draw");
      d.push(r);
    }
    received += count;
    if (a.kind === "tradeAll") p.hands[side] = d;
    else {
      h.splice(a.index,1);
      if (a.kind === "reclaim") { p.board[a.slot] = a.slot; h.push(13); }
      else if (a.kind === "play") { p.scores[side] += p.pointsAt(a.slot); p.board[a.slot] = a.card; h.push(...d); }
      else { h.push(...d); p.scores[side]--; p.tradesLeft[side]--;
        const low = (1<<a.index)-1;
        p.locked = (p.locked & low) | ((p.locked >> (a.index+1)) << a.index) | 8;
      }
    }
    if (a.kind !== "tradeOne") { p.tradesLeft[side] = 4; p.turn ^= 1; p.locked = 0; }
    if (onStep) onStep(a, p);
  }
  if (i !== bytes.length || p.scores[0] !== ours || p.scores[1] !== theirs) throw new Error("Route outcome differs");
  trace.push({ key:stateKey(p), action:null, received });
  return { trace, scores:[ours,theirs] };
}
export class DealerRouteTracker {
  ticket = 0;
  status = "idle";
  candidates = [];
  reset() { this.ticket++; this.status = "idle"; this.candidates = []; this.last = null; }
  async start(p, load) {
    this.reset();
    const starter = p?.board.findIndex((v,k) => v === k) ?? -1;
    if (starter < 0 || p.scores.some(x=>x!==0) || p.board.filter(x=>x>=0).length!==1) {
      this.status = "need"; return false;
    }
    const ticket = this.ticket;
    const [a,b] = p.hands.map(handKey);
    this.status = "loading";
    const table = await load(starter);
    if (ticket !== this.ticket) return false;
    const k = [a,b].sort().join(":");
    this.candidates = (table.get(k) ?? []).map(row => ({ ...replayDealerRoute(p,row.routes[2 * Number(a !== row.a) + p.turn]), cursor:0 }));
    this.last = stateKey(p);
    this.status = this.candidates.length ? "tracking" : "nomatch";
    return this.status === "tracking";
  }
  observe(p) {
    if (!p || this.status !== "tracking") return;
    const s = stateKey(p);
    if (this.last === s) return;
    const found = [];
    for (const c of this.candidates) {
      for (let i=c.cursor+1; i<Math.min(c.cursor+4,c.trace.length); i++)
        if (c.trace[i].key === s) found.push({...c, cursor:i});
    }
    if (!found.length || found.length > 128) { this.status = "conflict"; this.candidates=[]; return; }
    this.candidates=found; this.last=s;
  }
  recommendation() {
    if (this.status !== "tracking" || !this.candidates.length) return null;
    const first = this.candidates[0], action = first.trace[first.cursor].action;
    if (!action || !this.candidates.every(c=>actionKey(c.trace[c.cursor].action ?? {})===actionKey(action))) return null;
    const scores = this.candidates.every(c=>c.scores.join()===first.scores.join()) ? first.scores : null;
    return { action, scores, confirmed:this.candidates.every(c=>c.trace[c.cursor].received>=2) };
  }
}
