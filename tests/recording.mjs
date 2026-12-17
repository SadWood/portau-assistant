// Exercise the real polling boundary with fused observations and in-memory
// browser storage. No camera, DOM, clock sleeps or personal match files.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { routeFrame } from "../extension/src/dealer_routes.js";
import { MatchRecorder } from "../extension/src/recorder.js";

const app = readFileSync(new URL("../extension/app.js", import.meta.url), "utf8");
function section(start, end, from = 0) {
  const i = app.indexOf(start, from), j = app.indexOf(end, i + 1);
  assert.ok(i >= 0 && j > i);
  return app.slice(i, j);
}
const pollStart = app.indexOf("async function pollOnce");
const handlers = section("let reportWrites", "async function renderRecordsList") +
  "\nasync function observe(meta) {" +
  section("    if (!meta.inGame) {", "    consecutiveOutOfGame = 0;\n    lastHandledSettlementSig",
          pollStart) + "}" +
  "\nasync function commit(reading, meta, outcome) {" +
  section("    if (recorder.startsTrajectory(", "    if (meta.turn === \"theirs\")", pollStart) + "}";
const board = ["A","2","3","4","5","6","7","8","9","10","J","Q","K"];
function fixture(n = 4) {
  const recorder = new MatchRecorder(), list = [], disk = new Map();
  const add = i => recorder.recordStep({
    reading: { ours: ["K","2","4","5"], theirs: ["8","J","Q","A"], board: board.map((v,j) => j < i + 9 ? v : ".") },
    meta: { ourScore: 10 + i, theirScore: 8, turn: "ours" }, lockedSlots: [], minConfidence: 0.97,
  });
  for (let i = 0; i < n; i++) add(i);
  const context = vm.createContext({
    recorder, MatchRecorder, routeFrame, certifiedDealerFrame: false, holdDealerFrame() {}, dealerRoutes: { observe() {}, reset() {} }, getLang: () => "en", loadSavedMatches: async () => list.slice(),
    storeSavedMatches: async a => list.splice(0, list.length, ...a),
    syncReportToBoundDir: async b => disk.set(b.stem, b.report), renderRecordsList() {},
    stateMachine: { lastCommitted: { reading: { board } }, resetMatch() { this.lastCommitted = null; } },
    acceptedMeta: { inGame: true, ourScore: 13, theirScore: 8 }, lastHandledSettlementSig: null,
    lastSettlementBanner: null, lastReading: null, consecutiveOutOfGame: 0, reading: { board: Array(13).fill("?") },
    stamp: 1, revision: 1, $: () => ({ checked: true }), cancelSearch() {}, msg() {}, setStatus() {},
    settlementTitle() {}, renderVisualBoard() {}, syncManualPickers() {}, latestConf: 0.97, manualOverrideActive: false,
  });
  vm.runInContext(handlers, context);
  return { recorder, list, disk, context, add };
}
const win = { settlement: { outcome: "win", ourScore: 14, theirScore: 8 } };
const committed = { isNewMatch: false, lockedSlots: [] };
const scores = { ourScore: 18, theirScore: 17, turn: "theirs" };
{
  const { context, recorder, list } = fixture();
  const full = { ...recorder.steps.at(-1), board };
  await context.commit(full, scores, committed);
  await context.commit(full, { ...scores, theirScore: 19 }, committed);
  assert.deepEqual(list.map(i => [i.ourScore, i.theirScore, i.outcome]), [[18, 19, "loss"]]);
  await context.observe({ settlement: { outcome: "loss", ourScore: 18, theirScore: 19 } });
  await context.observe({ settlement: { outcome: "loss", theirScore: 9 } });
  assert.equal(list[0].theirScore, 19, "a partial result must not overwrite a confirmed pair");
}
{
  const { context, list } = fixture(5);
  await context.observe({ settlement: { outcome: "loss" } });
  assert.deepEqual([list[0].ourScore, list[0].theirScore], [null, null], "the last full board contradicts the result");
}
{
  const { recorder, context, list } = fixture(3);
  const id = recorder.matchID;
  const corrected = { ...recorder.steps.at(-1), board: board.map((c, i) => i < 10 ? c : ".") };
  await context.commit(corrected, scores, committed);
  assert.equal(recorder.matchID, id, "a manual correction accepted by the state machine is not a new game");
  assert.equal(list.length, 0);
}
{
  const { recorder, context } = fixture(3);
  const id = recorder.matchID;
  const errors = [];
  context.msg = key => key;
  context.setStatus = key => errors.push(key);
  context.storeSavedMatches = async () => { throw new Error("quota"); };
  const deal = { ...recorder.steps.at(-1), board: Array(13).fill(".") };
  await context.commit(deal, { ...scores, ourScore: 0, theirScore: 0 }, { ...committed, isNewMatch: true });
  assert.notEqual(recorder.matchID, id, "a failed save of the old game must not block a new deal");
  assert.equal(recorder.steps.length, 1);
  await vm.runInContext("reportWrites", context);
  assert.deepEqual(errors, ["status.saveFail"]);
  assert.equal(recorder.hasAutoSavedCurrentMatch, false);
}
{
  const { recorder, context } = fixture(0);
  const deal = { board: Array(13).fill("."), ours: ["2", "3", "4", "5"], theirs: ["A", "K", "J", "7"] };
  const start = { ...committed, isNewMatch: true };
  await context.commit(deal, { ...scores, ourScore: 0, theirScore: 0 }, start);
  const first = recorder.matchID;
  await context.observe(win);
  assert.equal(recorder.startsTrajectory(deal, true), false, "ignore the last frame of a settled game");
  const next = { ...deal, ours: ["5", "3", "A", "K"] };
  await context.commit(next, { ...scores, ourScore: 0, theirScore: 0 }, start);
  assert.notEqual(recorder.matchID, first, "a settled opening deal must not swallow the next one");
}
{
  const { recorder, list, disk, context } = fixture();
  const id = recorder.matchID;
  await context.observe({});
  await context.observe({});
  assert.equal(list[0].outcome, "unfinished");
  assert.equal(disk.size, 0);
  assert.ok(context.stateMachine.lastCommitted);
  await context.observe({ settlement: { outcome: "win" } });
  assert.equal(list[0].ourScore, null);
  assert.equal(list[0].opponentName, null);
  await context.observe(win);
  await context.observe(win);
  assert.deepEqual(list.map(x => [x.steps, x.outcome, x.ourScore]), [[4, "win", 14]]);
  assert.equal(disk.size, 1);
  assert.equal([...disk.values()][0].matchID, id);
  assert.equal(JSON.parse(list[0].jsonText).matchID, id);
  const manual = await context.persistMatchReport("manual");
  assert.equal(manual.report.finalOurScore, 14);
  assert.equal(manual.report.outcome, "win");
  assert.equal(list.length, 2, "a manual copy must not replace the automatic save");
}
{
  const { context, list, disk } = fixture(0);
  await context.observe(win);
  assert.equal(list.length + disk.size, 0);
}
{
  const { context, list, disk } = fixture(5);
  await context.persistMatchReport("auto_board_full");
  await context.observe({ settlement: { outcome: "win" } });
  await context.observe({ settlement: { outcome: "win", ourScore: 17, theirScore: 8 } });
  assert.deepEqual(list.map(i => [i.steps, i.ourScore, i.theirScore]), [[5, 17, 8]]);
  assert.deepEqual([...disk.values()].map(r => r.finalOurScore), [17]);
}
{
  const { context, recorder, list, disk } = fixture();
  const now = new Date();
  const auto = recorder.buildReport({ trigger: "auto_settlement", settlement: win.settlement, now });
  const manual = recorder.buildReport({ trigger: "manual", settlement: win.settlement, now });
  await context.writeReport(auto, "auto_settlement", false);
  await context.writeReport(manual, "manual", false);
  assert.equal(list.length, 2);
  assert.equal(disk.size, 2, "saving a manual copy in the same second must not overwrite the automatic export");
}
{
  const { add, context, list, disk } = fixture();
  await context.observe({});
  await context.observe({});
  add(4);
  await context.persistMatchReport("auto_board_full");
  await context.observe({ settlement: { ...win.settlement, opponentName: "house" } });
  assert.deepEqual(list.map(i => [i.steps, i.opponentName]), [[5, "house"]]);
  assert.equal(disk.size, 1);
}
{
  const { context, list, disk } = fixture();
  await context.observe({});
  await context.observe({});
  await context.flushInterruptedMatch();
  assert.equal(list.length, 1);
  assert.equal([...disk.values()][0].outcome, "unfinished");
}
{
  const { context, recorder, list } = fixture();
  const store = context.storeSavedMatches;
  context.storeSavedMatches = async () => { throw new Error("quota"); };
  await assert.rejects(context.observe(win), /quota/);
  assert.equal(recorder.hasAutoSavedCurrentMatch, false);
  assert.equal(context.lastHandledSettlementSig, null);
  context.storeSavedMatches = store;
  await context.observe(win);
  assert.equal(list[0].outcome, "win");
}
{
  const { recorder, context, list, disk } = fixture();
  const id = recorder.matchID;
  assert.equal(recorder.startsTrajectory({board}, true), false);
  assert.equal(recorder.startsTrajectory({board: ["A", ...Array(12).fill(".")]}, true), true);
  const old = context.flushInterruptedMatch();
  recorder.startNewMatch();
  await old;
  assert.equal(list.length, 1);
  assert.equal([...disk.values()][0].matchID, id);
  assert.equal(recorder.hasAutoSavedCurrentMatch, false);
}
console.log("Recording lifecycle passed");
