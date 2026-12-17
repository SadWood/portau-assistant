// Exercise the actual app's advice arbiter without a capture device.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { routeFrame } from "../extension/src/dealer_routes.js";
import { PortauPosition } from "../extension/src/search_engine.js";
import { voiceText } from "../extension/src/i18n.js";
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
console.log("[PASS] dealer fallback guards, book priority, uncertain OCR and late worker replies");
