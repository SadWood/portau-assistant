// PTB1: gzip wraps this format on the web. The native packer unwraps gzip at build time.
const MAGIC = [80, 84, 66, 49];
const ranks = Array.from({ length: 56 }, (_, j) => j < 52 ? j % 13 + 1 : 0);
const hex = a => a.map(x => x.toString(16)).join("");
export const warframeStep = x => Math.fround(x * 48271) & 0x7fffffff;

export function initialDeal(seed) {
  const bag = ranks.slice(), d = [];
  let x = seed;
  for (let i = 55; i > 0; i--) {
    x = warframeStep(x);
    const j = x % (i + 1);
    d.push(bag[j]); bag[j] = bag[i];
  }
  d.push(bag[0]);
  const k = d.findIndex((r, i) => i >= 8 && r !== 0);
  const a = [d[0], d[2], d[4], d[6]], b = [d[1], d[3], d[5], d[7]];
  // The research catalog sorts comma-delimited decimal ranks, not hexadecimal ranks.
  const hands = (a.join(",") <= b.join(",") ? [a, b] : [b, a]).map(hex);
  return { starter: d[k] - 1, hands, tail: hex(d.slice(8, k).concat(d.slice(k + 1))) };
}

export function openingActionCode(a) {
  switch (a.kind) {
    case "play": return a.card === 13 ? 4 + a.index * 13 + a.slot : a.index;
    case "reclaim": return 56 + a.index;
    case "tradeOne": return 60 + a.index;
    case "tradeAll": return 64;
    default: throw new Error("Invalid opening action");
  }
}

export function decodeOpeningBook(input, starter) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let pos = 0;
  const bad = () => { throw new Error("Invalid packed opening book"); };
  const read = () => pos < bytes.length ? bytes[pos++] : bad();
  const uint = () => {
    let n = 0;
    for (let shift = 0; shift < 28; shift += 7) {
      const v = read(); n |= (v & 127) << shift;
      if (v < 128) { if (n > 0xffffff) bad(); return n; }
    }
    return bad();
  };
  if (!MAGIC.every(x => read() === x) || read() !== starter) bad();
  const count = uint(), shards = Object.create(null), seen = new Set();
  if (!count || count > 40000) bad();
  for (let i = 0; i < count; i++) {
    const id = uint(), seed = uint(), weight = uint();
    if (id >= 40000 || seed >= 1000000 || !weight || seen.has(id)) bad();
    seen.add(id);
    const deal = initialDeal(seed);
    const { hands, tail } = deal;
    if (deal.starter !== starter) bad();
    const n = hands[0] === hands[1] ? 2 : 4, solutions = [];
    for (let k = 0; k < n; k++) {
      const flags = read();
      if (!flags) { solutions.push(null); continue; }
      if (!(flags & 1) || flags > 15) bad();
      const swaps = uint(), ops = uint(), scores = flags & 8 ? [uint(), uint()] : null;
      if (ops > 1024 || swaps > ops || pos + ops > bytes.length ||
          (scores && (scores[0] > scores[1] || flags & 2))) bad();
      const codes = bytes.subarray(pos, pos + ops);
      pos += ops;
      if (codes.some(x => x > 64)) bad();
      const row = [swaps, ops, Boolean(flags & 2), codes, Boolean(flags & 4)];
      if (scores) row.push(scores);
      solutions.push(row);
    }
    const fingerprint = hands.slice().sort().join(":");
    (shards[fingerprint] ??= []).push([id, seed, weight, tail, hands, solutions]);
  }
  if (pos !== bytes.length) bad();
  return shards;
}

