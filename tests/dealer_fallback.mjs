// Exercise the actual app's advice arbiter without a capture device.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { routeFrame } from "../extension/src/dealer_routes.js";
import { PortauPosition } from "../extension/src/search_engine.js";
import { voiceText } from "../extension/src/i18n.js";
import { RANKS } from "../extension/src/geometry.js";
import { fuseDetailedReadings } from "../extension/src/recognizer.js";
import { MatchRecorder } from "../extension/src/recorder.js";
import {
  MatchStateMachine,
  JOKER_CONFIRM_FRAMES,
  matchesAdvice,
  shouldRetireAdvice,
  canScoreReading,
  validateConservationIssue,
  hasKnownConflict,
  canConfirmPair,
  needsMoreMeta,
  slotsToRecheck,
  describeWaitSlots,
  fuseVisualLockedSlots,
  fuseMetaReadings,
  recoverSameMatchBoardRanks,
  recoverSameMatchHandRanks,
  resolveMetaScoresWithPrior,
} from "../extension/src/state_machine.js";
const app = readFileSync(new URL("../extension/app.js", import.meta.url), "utf8");
const i = app.indexOf("async function evaluateAndRender(");
const j = app.indexOf("async function pollOnce(", i);
assert.ok(i >= 0 && j > i);
const reading = {board:["A", ...Array(12).fill(".")], ours:["2","4","6","8"], theirs:["3","5","7","9"]};
const meta = {inGame:true,turn:"ours",ourScore:0,theirScore:0};
const calls = [], renders = [], spoken = [];
let rec = null, loading = false;
const context = vm.createContext({
  routeFrame, PortauPosition, strategyMode:"houseBook", certifiedDealerFrame:false, isPaused:false,
  acceptedRead:reading, acceptedMeta:meta, latchedAdvice:null, pendingAdvice:null,
  dealerRoutes:{current:()=>rec,loading:()=>loading},
  search:{run(...args) { return new Promise(resolve => calls.push({args,resolve})); }},
  cancelSearch(){context.pendingAdvice=null;}, renderVisualBoard:r=>renders.push(r),
  msg:k=>k, setStatus(){}, explainSearchRecommendation:()=>({}), voiceText:()=>"book prompt",
  getLang:()=>"en", visibleAlternativeOptions:()=>[], maybeSpeakPrompt:(...args)=>spoken.push(args), window:{},
});
vm.runInContext(app.slice(i,j),context);
const run = (change={}) => context.evaluateAndRender({reading,ours:0,theirs:0,locked:[],...change});
const option = {action:{kind:"play",slot:1,card:1},meanWinShare:.5};
await run();
assert.equal(calls.length,0,"unconfirmed OCR must not get a general tip");
context.certifiedDealerFrame=true;
rec={action:option.action};
await run();
assert.equal(calls.length,0,"when a valid book action exists, it takes priority");
assert.equal(renders.at(-1).topOption?.action, option.action, "book action is visible in the main HUD");
assert.equal(renders.at(-1).bookAdvice,true,"book never displays fake win odds");
assert.equal(spoken.at(-1)?.[0],"book prompt");
await run();
assert.equal(spoken.at(-1)?.[1],spoken.at(-2)?.[1],"unchanged frames dedupe with the same speech key");
const voiceCount = spoken.length;
await run({warning:"uncertain score"});
assert.equal(renders.at(-1).topOption,undefined);
assert.equal(spoken.length,voiceCount);
assert.equal(voiceText({kind:"play",card:13,slot:5,index:2}, ["Joker","2","Joker","3"]), "第3张鬼牌放6");
for (const [scores,outcome] of [[[21,20],"win"], [[19,19],"tie"], [[20,21],"loss"]]) {
  rec = {action:option.action,scores};
  await run();
  assert.equal(renders.at(-1).bookOutcome,outcome);
}
rec=null;loading=true;
await run();
assert.equal(calls.length,0,"no misleading fallback while an in-flight book lookup is still viable");
loading=false;
await run({warning:"uncertain score"});
assert.equal(calls.length,0);
const pending=run();
assert.equal(calls.length,1);
assert.equal(calls[0].args.at(-1),false,"dealer fallback uses the ordinary tactical search, never the yield strategy");
context.certifiedDealerFrame=false;
calls[0].resolve([option]);await pending;
assert.equal(renders.at(-1).topOption,undefined,"late worker result cannot appear on an uncertain frame");
context.certifiedDealerFrame=true;
const fallback=run();
calls[1].resolve([option]);await fallback;
assert.equal(context.strategyMode,"houseBook","fallback keeps the user's mode");
assert.equal(renders.at(-1).dealerFallback,true,"fallback is labeled separately");
assert.equal(renders.at(-1).topOption,option);
const interrupted=run();
rec={action:option.action}; await run();
calls[2].resolve([option]);await interrupted;
assert.equal(renders.at(-1).bookAdvice,true,"a late fallback cannot cover newly available book advice");
context.acceptedMeta={...meta,turn:"unknown"};
await run();
assert.equal(calls.length,3);

// Yield mode also calls maybeSpeakPrompt so TTS plays when enabled.
context.acceptedMeta={...meta,turn:"ours"};
context.strategyMode="yield";
rec=null;
const beforeYieldVoice=spoken.length;
const yieldPending=run();
calls[3].resolve([option]);await yieldPending;
assert.equal(renders.at(-1).yieldToPlayer,true);
assert.equal(spoken.length,beforeYieldVoice+1,"yield mode speaks recommended move when TTS is enabled");

// Real app.js pollOnce regression in houseBook mode:
// 1) Book advice survives single-frame '?' and sustains 3-frame hover latch.
// 2) Fallback advice (pending or latched) survives single-frame '?'; sustained occlusion withdraws it,
//    then re-confirming the exact same position reuses cachedTurnAdvice with zero new search.run.
// 3) Real contradicting frame immediately withdraws latched advice on the first frame.
{
  const sliceBetween = (start, end) => app.slice(app.indexOf(start), app.indexOf(end));
  const pollCode = [
    sliceBetween("function holdDealerFrame()", "function refreshDealerAdvice()"),
    sliceBetween("function cancelSearch()", "let mediaStream = null;"),
    sliceBetween("function withdrawAdvice()", "function updateDiagnostics()"),
    sliceBetween("function sameReading(", "function maybeSpeakPrompt("),
    sliceBetween("function sameLockedSet(", "function settlementTitle("),
    sliceBetween("async function pollOnce()", "function stopCapture()"),
  ].join("\n");

  const pollTasks = [];
  const pollBoards = [];
  const pollStatuses = [];
  let routeRec = { action: { kind: "reclaim", slot: 7 }, scores: [21, 14] };
  let nextSample = null;
  let holds = 0;
  const sm = new MatchStateMachine();
  const rec = new MatchRecorder();
  const baseBoard = ["A", ".", ".", "4", ".", ".", "7", "*", "9", "10", ".", ".", "*"];
  const baseOurs = ["5", "8", "3", "J"];
  const baseTheirs = ["Q", "9", "8", "K"];
  const baseReading = { board: baseBoard, ours: baseOurs, theirs: baseTheirs };
  const baseMeta = { inGame: true, ourScore: 8, theirScore: 15, turn: "ours", settlement: null, minDigitConfidence: 0.96 };
  const dummyPatches = Array.from({ length: 4 }, (_, i) => new Float32Array(64 * 80 * 3).fill(0.1 * (i + 1)));
  const toProbs = (lbl, boardIdx = null) => {
    const p = new Float32Array(15).fill(0.002);
    if (lbl === "?") { p[14] = 0.05; return p; }
    if (lbl === ".") { p[14] = 0.96; return p; }
    if (lbl === "*" || lbl === "Joker") { p[13] = 0.96; return p; }
    const idx = boardIdx !== null ? boardIdx : RANKS.indexOf(lbl);
    if (idx >= 0) p[idx] = 0.96;
    return p;
  };
  const makeSample = (r, m = baseMeta) => ({
    det: {
      reading: r,
      ourPatches: dummyPatches,
      ourProbs: r.ours.map((c) => toProbs(c)),
      theirProbs: r.theirs.map((c) => toProbs(c)),
      boardProbs: r.board.map((c, i) => toProbs(c, i)),
      visualLockedSlots: new Set(),
      inferred: Array(21).fill(true),
      minAcceptedConfidence: 0.95,
    },
    meta: { ...m },
  });

  const pollCtx = vm.createContext({
    $: (id) => (id === "chk-autorecord" ? { checked: false } : null),
    RANKS,
    PortauPosition,
    routeFrame,
    strategyMode: "houseBook",
    certifiedDealerFrame: false,
    dealerRoutes: {
      observe() {},
      hold() { holds++; },
      reset() {},
      current: () => routeRec,
      loading: () => false,
    },
    stateMachine: sm,
    recorder: rec,
    search: {
      cancel() {},
      run: (...args) => new Promise((resolve) => pollTasks.push({ resolve, args })),
    },
    fuseDetailedReadings,
    MatchStateMachine,
    JOKER_CONFIRM_FRAMES,
    matchesAdvice,
    shouldRetireAdvice,
    canScoreReading,
    validateConservationIssue,
    hasKnownConflict,
    canConfirmPair,
    needsMoreMeta,
    slotsToRecheck,
    describeWaitSlots,
    fuseVisualLockedSlots,
    fuseMetaReadings,
    recoverSameMatchBoardRanks,
    recoverSameMatchHandRanks,
    resolveMetaScoresWithPrior,
    tr: (k) => k,
    msg: (k, p) => (p?.err ? `${k}:${p.err}` : k),
    resolve: (k) => (typeof k === "string" ? k : k?.key ?? ""),
    actionText: () => "reclaim-8",
    voiceText: () => "reclaim-8",
    reasonText: () => "",
    getLang: () => "en",
    explainSearchRecommendation: () => ({ reasonKey: "", isCloseTie: false }),
    visibleAlternativeOptions: () => [],
    maybeSpeakPrompt() {},
    setStatus: (s) => pollStatuses.push(s),
    renderVisualBoard: (f) => pollBoards.push(f),
    syncManualPickers() {},
    getActiveLockedSet: () => new Set(),
    flushInterruptedMatch: async () => {},
    persistMatchReport: async () => ({ stem: "test" }),
    showUnavailable(err) { throw new Error(`pollOnce unexpected error: ${JSON.stringify(err)}`); },
    mediaStream: {},
    source: {
      seq: 0,
      consumed: 0,
      lastResult: 100,
      take: () => nextSample,
      recognize: async (s) => s,
      recordCost() {},
    },
    isPaused: false,
    isPolling: false,
    editingScoreSide: null,
    activePickerTarget: null,
    revision: 0,
    samples: [],
    resetCache: false,
    recheck: [],
    nextRecheck: null,
    lastConfirmed: null,
    consecutiveOutOfGame: 0,
    automaticInvalid: false,
    acceptedRead: null,
    acceptedMeta: null,
    lastReading: null,
    manualOverrideActive: false,
    manualGuardRawSig: null,
    lastRawCameraSig: null,
    latchedAdvice: null,
    cachedTurnAdvice: null,
    pendingAdvice: null,
    lastHandledSettlementSig: null,
    lastSettlementBanner: null,
    lastSpokenSig: null,
    console,
    window: {},
    performance,
  });
  vm.runInContext(pollCode, pollCtx);

  // 1) Book advice: 3 frames confirm book tip; single-frame hand '?' and 3-frame hover '?' do not withdraw.
  for (let k = 0; k < 3; k++) {
    nextSample = makeSample(baseReading);
    await pollCtx.pollOnce();
  }
  assert.equal(pollTasks.length, 0, "book route serves advice without running fallback search");
  assert.equal(pollCtx.latchedAdvice?.bookAdvice, true, "book advice latches");
  const holdsBeforeBookQ = holds;
  nextSample = makeSample({ ...baseReading, ours: ["5", "8", "3", "?"] });
  await pollCtx.pollOnce();
  assert.equal(pollCtx.latchedAdvice?.bookAdvice, true, "single-frame hand '?' keeps book advice");
  assert.equal(holds, holdsBeforeBookQ, "single-frame hand '?' does not call holdDealerFrame");
  for (let k = 0; k < 2; k++) {
    nextSample = makeSample(baseReading);
    await pollCtx.pollOnce();
  }
  for (let k = 0; k < 3; k++) {
    nextSample = makeSample({ ...baseReading, theirs: ["?", "9", "8", "K"] });
    await pollCtx.pollOnce();
  }
  assert.equal(pollCtx.latchedAdvice?.bookAdvice, true, "houseBook sustains 1200ms hover latch across brief unknown");
  assert.equal(pollStatuses.at(-1), "status.latched");

  // 2) Fallback advice: reset turn state without active book route, then verify pending + latched + cachedTurnAdvice reuse.
  routeRec = null;
  pollCtx.holdDealerFrame();
  pollCtx.latchedAdvice = null;
  pollCtx.cachedTurnAdvice = null;
  pollCtx.acceptedRead = null;
  pollCtx.acceptedMeta = null;
  pollCtx.samples = [];
  sm.resetMatch();

  for (let k = 0; k < 3; k++) {
    nextSample = makeSample(baseReading);
    await pollCtx.pollOnce();
  }
  assert.equal(pollTasks.length, 1, "dealer fallback launches 1 search when no book route is active");
  assert.ok(pollCtx.pendingAdvice, "fallback search is pending");

  const holdsBeforePendingQ = holds;
  nextSample = makeSample({ ...baseReading, ours: ["5", "8", "3", "?"] });
  await pollCtx.pollOnce();
  assert.ok(pollCtx.pendingAdvice, "single-frame hand '?' must not cancel in-flight fallback search");
  assert.equal(holds, holdsBeforePendingQ, "single-frame hand '?' must not withdraw during pending search");

  const reclaimOpt = [{ action: { kind: "reclaim", slot: 7 }, immediatePoints: 0, meanWinShare: 1 }];
  pollTasks.shift().resolve(reclaimOpt);
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(pollCtx.latchedAdvice?.topOption, "fallback advice latches after search finishes");

  nextSample = makeSample({ ...baseReading, ours: ["5", "8", "3", "?"] });
  await pollCtx.pollOnce();
  assert.ok(pollCtx.latchedAdvice?.topOption, "single-frame hand '?' must not clear latched fallback advice");

  for (let k = 0; k < 2; k++) {
    nextSample = makeSample(baseReading);
    await pollCtx.pollOnce();
  }
  assert.equal(pollTasks.length, 0, "recovering from single-frame '?' does not re-run search");

  // Sustained occlusion past hover expiry withdraws advice into cachedTurnAdvice.
  pollCtx.latchedAdvice.heldUntil = 0;
  for (let k = 0; k < 3; k++) {
    nextSample = makeSample({ ...baseReading, theirs: ["?", "9", "8", "K"] });
    await pollCtx.pollOnce();
  }
  assert.equal(pollCtx.latchedAdvice, null, "sustained occlusion withdraws latchedAdvice after hold expires");

  // Re-confirming identical position reuses cachedTurnAdvice immediately without searching again.
  for (let k = 0; k < 3; k++) {
    nextSample = makeSample(baseReading);
    await pollCtx.pollOnce();
  }
  assert.equal(pollTasks.length, 0, "re-confirming identical dealer position reuses cachedTurnAdvice without re-searching");
  assert.equal(pollCtx.latchedAdvice?.topOption?.action?.slot, 7, "reused advice restores topOption");
  assert.equal(pollBoards.at(-1)?.topOption?.action?.slot, 7, "reused advice renders immediately");

  // 3) Real contradicting move withdraws immediately on 1st frame.
  nextSample = makeSample({ ...baseReading, board: baseBoard.with(7, "8"), ours: ["5", "3", "J", "Joker"], theirs: baseTheirs }, { ...baseMeta, turn: "theirs" });
  await pollCtx.pollOnce();
  assert.equal(pollCtx.latchedAdvice, null, "real contradicting move must withdraw latchedAdvice immediately");
}

console.log("[PASS] dealer fallback guards, book priority, uncertain OCR and late worker replies");
