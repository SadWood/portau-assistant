import { DealerRouteTracker, decodeRouteShard, routeFrame } from "./dealer_routes.js";
import { openingStarter } from "./opening_lab.js";
import { actionText, dealerRouteCopy } from "./i18n.js";

// Literal extension-local URLs keep every shipped network entry auditable.
const bundled = [
  () => fetch("assets/dealer_routes/1.bin.gz"),
  () => fetch("assets/dealer_routes/2.bin.gz"),
  () => fetch("assets/dealer_routes/3.bin.gz"),
  () => fetch("assets/dealer_routes/4.bin.gz"),
  () => fetch("assets/dealer_routes/5.bin.gz"),
  () => fetch("assets/dealer_routes/6.bin.gz"),
  () => fetch("assets/dealer_routes/7.bin.gz"),
  () => fetch("assets/dealer_routes/8.bin.gz"),
  () => fetch("assets/dealer_routes/9.bin.gz"),
  () => fetch("assets/dealer_routes/10.bin.gz"),
  () => fetch("assets/dealer_routes/11.bin.gz"),
  () => fetch("assets/dealer_routes/12.bin.gz"),
  () => fetch("assets/dealer_routes/13.bin.gz"),
];
export async function loadRouteShard(starter) {
  if (!Number.isInteger(starter) || !bundled[starter]) throw new Error("Wrong dealer opening");
  const response = await bundled[starter]();
  if (!response.ok || !response.body) throw new Error("Could not load dealer route");
  const data = await new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
  return decodeRouteShard(data, starter);
}

export function setupDealerRoutePanel({ getNode, getLang, getFrame, load = loadRouteShard }) {
  const tracker = new DealerRouteTracker();
  const details = getNode("dealer-route-panel"), start = getNode("dealer-route-start"), stop = getNode("dealer-route-stop");
  let enabled = true, held = false, buffered = [], autoAttempted = false;
  function paint() {
    const lang = getLang(), t = dealerRouteCopy(lang);
    getNode("dealer-route-title").textContent = t.title;
    getNode("dealer-route-hint").textContent = t.hint;
    start.textContent = t.start; stop.textContent = t.stop;
    start.disabled = !enabled || tracker.status === "loading";
    stop.disabled = tracker.status === "idle";
    const rec = held ? null : tracker.recommendation();
    const text = rec ? (rec.confirmed ? t.confirmed : t.provisional) + actionText(rec.action,lang) +
      (rec.scores ? "\n"+t.result(...rec.scores) : "") : t[held && tracker.status === "tracking" ? "held":tracker.status];
    getNode("dealer-route-status").textContent = text;
  }
  function clearRoute() { tracker.reset(); buffered = []; held = false; paint(); }
  function reset() { autoAttempted = false; clearRoute(); }
  function observe(reading, meta, { auto = false } = {}) {
    if (!enabled) return;
    const p=routeFrame(reading,meta);
    if (!p) return;
    if (auto && !autoAttempted && openingStarter(p) >= 0) return begin(p);
    held = false;
    if (tracker.status === "loading") {
      if (buffered.length >= 16) { clearRoute(); return; }
      buffered.push(p);
    } else tracker.observe(p);
    paint();
  }
  async function begin(p) {
    if (!enabled || tracker.status === "loading") return;
    if (openingStarter(p) >= 0) autoAttempted = true;
    clearRoute();
    const pending=tracker.start(p,load), ticket=tracker.ticket;
    paint();
    try {
      if (await pending && tracker.ticket === ticket) {
        for (const p of buffered) tracker.observe(p);
        buffered=[];
      }
    } catch { if (tracker.ticket === ticket) tracker.status="error"; }
    paint();
  }
  start.addEventListener("click", () => begin(getFrame()));
  stop.addEventListener("click", clearRoute);
  paint();
  return {paint, reset, observe, hold(){held=true;paint();}, setEnabled(value){
    enabled=value; details.hidden=!value; if(value)details.open=true; clearRoute();
  }};
}
