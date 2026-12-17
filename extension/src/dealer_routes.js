import { OpeningLab, takeFrame } from "./opening_lab.js";
export { decodeOpeningBook as decodeRouteShard } from "./opening_book_codec.js";

export function routeFrame(reading, meta) {
  return meta ? takeFrame(reading, [meta.ourScore, meta.theirScore], meta.turn) : null;
}

// Expose only the observed status, suggested action and verified end result.
// Internal representatives and RNG states do not leave the tracker.
export class DealerRouteTracker {
  #lab = new OpeningLab();
  get ticket() { return this.#lab.session; }
  get status() {
    const status = this.#lab.status;
    return ({ "need-opening":"need", "no-match":"nomatch", "recovering":"held",
      "boundary":"conflict" })[status] ?? status;
  }
  set status(value) { this.#lab.status = value; }
  reset() { this.#lab.reset(); }
  start(p, load) { return this.#lab.start(p, load); }
  observe(p) { this.#lab.observe(p); }
  recommendation() {
    const rec = this.#lab.recommendation("win");
    if (!rec) return null;
    const a = this.#lab.candidates[0]?.routeScores;
    const scores = a && this.#lab.candidates.every(c => c.routeScores?.join() === a.join()) ? a.slice() : null;
    const outcome = rec.fallbackScores ? (rec.fallbackScores[0] === rec.fallbackScores[1] ? "tie" : "loss") : "win";
    return { action: rec.action, scores, confirmed: rec.observed, outcome };
  }
}
