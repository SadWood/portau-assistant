import fs from "node:fs/promises";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { decodeRouteShard, DealerRouteTracker } from "../extension/src/dealer_routes.js";
import { OpeningLab, advance, bookDealer, legalMoves, replayBookSolution, takeFrame } from "../extension/src/opening_lab.js";
import { solveMidgameWin } from "../extension/src/opening_replan.js";
import { PortauPosition, actionEquals } from "../extension/src/search_engine.js";
import { setupDealerRoutePanel } from "../extension/src/dealer_route_panel.js";

const legacyRoot=process.argv[2];
const legacy=legacyRoot && await import(pathToFileURL(resolve(legacyRoot,"extension/src/dealer_routes.js")));
const cv = s => [...s].map(c => c==="0" ? 13 : parseInt(c,16)-1);
const load = async s => decodeRouteShard(gunzipSync(await fs.readFile(new URL(`../extension/assets/dealer_routes/${s+1}.bin.gz`,import.meta.url))),s);
const build = (s,a,b,turn) => new PortauPosition({board:Array.from({length:13},(_,i)=>i===s?i:-1),hands:[a,b].map(cv),scores:[0,0],turn});
const state = (a,p)=>JSON.stringify([a.kind,a.index,a.slot,a.card,p.board,p.hands,p.scores,p.turn,p.locked,p.tradesLeft]);
let win=0, tie=0, loss=0, scenarios=0, comparedActions=0;
const samples=[];
for(let s=0;s<13;s++){
 const table=await load(s);
 const old=legacy && legacy.decodeRouteShard(gunzipSync(await fs.readFile(resolve(legacyRoot,`extension/assets/dealer_routes/${s+1}.bin.gz`))),s);
 if(old) assert.deepEqual(Object.keys(table).sort(),[...old.keys()].sort());
 for(const [key,entries] of Object.entries(table)){
  const previous=old?.get(key);
  if(previous)assert.equal(entries.length,previous.length);
  for(const [r,[id,seed,,tail,[a,b],solutions]] of entries.entries()){
   const prior=previous?.[r];
   if(prior){assert.equal(a,prior.a);assert.equal(solutions.length,prior.routes.length);}
   assert.ok(Number.isInteger(seed));
   for(const [index, sol] of solutions.entries()){
    const [x,y]=index>>1?[b,a]:[a,b];
    const p=build(s,x,y,index&1);
    const reference=[];
    if(prior)legacy.replayDealerRoute(p,prior.routes[index],(action,next)=>reference.push(state(action,next)));
    let step=0;
    const {end,reshuffles}=replayBookSolution(p,cv(tail),sol,seed,prior?(action,next)=>{
      assert.equal(state(action,next.p),reference[step++],`shard ${s+1}, opening ${id}, direction ${index}, step ${step}`);
    }:null);
    if(prior){assert.equal(step,reference.length);comparedActions+=step;}
    assert.ok(end.p.finished);
    const [ours,theirs]=end.p.scores;
    if (ours>theirs) win++;
    else if (ours===theirs)tie++;else loss++;
    if ([16770,35750,31047].includes(id) && (ours<=theirs || (ours===13&&theirs===11&&reshuffles.length)))
      samples.push({s,p,seed,tail,sol,ours,theirs,reshuffled:reshuffles.length>0});
    scenarios++;
   }
  }
 }
}
assert.deepEqual([win,tie,loss,scenarios],[151850,1,1,151852]);
assert.deepEqual(samples.map(e=>[e.ours,e.theirs]).sort(),[[13,11],[19,19],[20,21]]);
if (legacy) assert.equal(comparedActions,2308016);
for(const {p,seed,tail,sol,reshuffled,ours,theirs} of samples){
 const lab=new DealerRouteTracker(); assert.ok(await lab.start(p,load));
 let recommended=0;
 const route=[];
 replayBookSolution(p,cv(tail),sol,seed,(_,next)=>{
  route.push(next.p);
  lab.observe(next.p);
  const rec=lab.recommendation();
  if(rec && (!reshuffled || next.round)){
   recommended++;
   assert.deepEqual(Object.keys(rec).sort(),["action","confirmed","outcome","scores"],"no RNG state in the UI API");
   assert.equal(rec.outcome,ours > theirs ? "win" : ours === theirs ? "tie" : "loss");
  }
 });
 assert.ok(recommended);
 const incorrect=p.clone();incorrect.scores[0]=42;
 const bridge=new DealerRouteTracker();
 await bridge.start(p,load);
 bridge.observe(incorrect);
 bridge.observe(route[1]);
 assert.equal(bridge.status,"tracking","two exact legal actions recover a short OCR gap from the certified anchor");
 const probe=new DealerRouteTracker();await probe.start(p,load);probe.observe(incorrect);
 assert.equal(probe.status,"held");assert.equal(probe.recommendation(),null);
 probe.observe(incorrect);
 assert.equal(probe.status,"held","a repeated bad OCR reading cannot progress recovery");
 probe.observe(p);
 assert.equal(probe.status,"tracking","the certified opening recovers without a new book lookup");
 probe.observe(incorrect);
 for (let i=41;i>=39;i--) { const wrong=p.clone(); wrong.scores[0]=i; probe.observe(wrong); }
 assert.equal(probe.status,"conflict");
 probe.observe(p);
 assert.equal(probe.recommendation(),null,"a persistent divergent route does not quietly restart");
}
const { readFileSync } = await import("node:fs");
const appHtml = readFileSync(new URL("../extension/app.html", import.meta.url), "utf8");
assert.equal(appHtml.includes("dealer-route-title"), false, "compact topbar omits legacy title");
assert.equal(appHtml.includes("dealer-route-hint"), false, "compact topbar omits hint paragraph");
const nodes=Object.fromEntries(["panel","start","stop","status"].map(x=>["dealer-route-"+x,{addEventListener(_,cb){this.handler=cb}}]));
const sample=samples[0], panel=setupDealerRoutePanel({getNode:k=>nodes[k],getLang:()=>"zh-CN",getFrame:()=>sample.p,load});
panel.setEnabled(false);assert.equal(nodes["dealer-route-panel"].hidden,true);
panel.setEnabled(true);await nodes["dealer-route-start"].handler();
assert.notEqual(nodes["dealer-route-status"].textContent,"通用估算");
assert.notEqual(nodes["dealer-route-status"].title,"未在牌谱中找到该开局，已改用通用估算。");
assert.doesNotMatch(nodes["dealer-route-status"].textContent+nodes["dealer-route-status"].title,/种子|seed/i);
// Exercise the panel through accepted readings, including cancellation while loading.
const node = key => nodes["dealer-route-" + key];
const status = () => node("status").textContent;
const detail = () => node("status").title;
const rank = r => r < 0 ? "." : r === 13 ? "Joker" : "A23456789TJQK"[r];
const toRank = r => r === 9 ? "10" : rank(r);
const read = {board:sample.p.board.map(toRank), ours:sample.p.hands[0].map(toRank),
  theirs:sample.p.hands[1].map(toRank)};
const meta = {inGame:true,ourScore:0,theirScore:0,turn:sample.p.turn ? "theirs" : "ours"};
const auto = {auto:true}, waiting = "进入 0:0 开局后会自动匹配庄家牌谱。";
const fakePanel = setupDealerRoutePanel({getNode:k=>nodes[k],getLang:()=>"zh-CN",
  getFrame:()=>sample.p,load});
assert.equal(status(),"等待开局");
assert.equal(detail(),waiting);
assert.equal(node("start").hidden,false);
assert.equal(node("start").disabled,false);
assert.equal(node("stop").hidden,true);
assert.equal(node("start").textContent, sample.p.turn === 0 ? "确认（我先）" : "确认（庄先）");
await fakePanel.observe(read,{...meta,turn:"unknown"},auto);
await fakePanel.observe(read,{...meta,ourScore:1},auto);
await fakePanel.observe({...read,theirs:read.theirs.map((v,i)=>i?v:"?")},meta,auto);
await fakePanel.observe(read,meta); // Manual edits may update a route but never auto-start it.
assert.equal(detail(),waiting);
fakePanel.setEnabled(false);
await fakePanel.observe(read,meta,auto);
assert.equal(detail(),waiting);
fakePanel.setEnabled(true);
fakePanel.reset();
const pending = fakePanel.observe(read,meta,auto);
assert.equal(status(),"核对开局…");
assert.equal(detail(),"正在核对开局牌面…");
node("stop").handler();
await pending;
assert.equal(status(),"等待开局");
assert.equal(detail(),waiting,"stop cancels any in-flight match");
await fakePanel.observe(read,meta,auto);
assert.equal(detail(),waiting,"the same game must not restart after stop");
await node("start").handler();
assert.notEqual(detail(),waiting,"manual override still starts the route");
fakePanel.reset();
await fakePanel.observe(read,meta,auto);
assert.notEqual(detail(),waiting,"a new match can auto-start");
assert.notEqual(detail(),"未在牌谱中找到该开局，已改用通用估算。");
assert.equal(node("start").hidden,true);
assert.equal(node("stop").hidden,false);
assert.doesNotMatch(status()+detail(),/种子|seed/i);
const afterStart = status(), afterDetail = detail();
await fakePanel.observe(read,meta,auto);
assert.equal(status(),afterStart,"identical accepted frames keep the active route");
assert.equal(detail(),afterDetail);
fakePanel.hold();
assert.equal(status(),"核对牌面…");
assert.equal(fakePanel.current(),null,"pending OCR immediately hides a previously aligned route");
await fakePanel.observe(read,{...meta,turn:"unknown"},auto);
assert.equal(fakePanel.current(),null,"unknown turn cannot restore guidance");
await fakePanel.observe(read,meta,auto);
assert.equal(status(),afterStart,"confirmed original opening restores guidance");
assert.equal(detail(),afterDetail);
node("stop").handler();
assert.equal(status(),"路线已停");
assert.equal(fakePanel.current(),null,"stopping tracking hides guidance while keeping passive route");
assert.equal(node("start").hidden,false);
assert.equal(node("start").disabled,false);
assert.equal(node("start").textContent,"恢复");
node("start").handler();
assert.equal(status(),afterStart,"resume restores route guidance without re-reading shards");
assert.equal(detail(),afterDetail);

let misses=0;
const midgame = sample.p.clone(); midgame.scores[0] = 1;
const notFound = setupDealerRoutePanel({getNode:k=>nodes[k],getLang:()=>"zh-CN",
  getFrame:()=>midgame,load:async()=>{misses++;return {};}});
assert.equal(node("start").disabled,true,"confirm is disabled without a 0:0 opening");
await notFound.observe(read,{...meta,ourScore:1},auto);
await node("start").handler();
assert.equal(misses,0,"a track first joined midgame cannot start from a later opening-looking frame");
const freshNotFound = setupDealerRoutePanel({getNode:k=>nodes[k],getLang:()=>"zh-CN",
  getFrame:()=>sample.p,load:async()=>{misses++;return {};}});
await freshNotFound.observe(read,meta,auto);
assert.equal(status(),"通用估算");
assert.equal(detail(),"未在牌谱中找到该开局，已改用通用估算。");
assert.equal(freshNotFound.current(),null);
assert.equal(freshNotFound.loading(),false);
await freshNotFound.observe(read,meta,auto);
assert.equal(misses,1,"unmatched opening does not re-read the book on every frame");

// Midgame live replanning when dealer deviates from the static route while deck remains tracked.
{
  const shard7 = await load(6);
  const fixtures = [
    {
      name: "two-candidate-proactive-trade",
      steps: [
        { turn: "theirs", ourScore: 0, theirScore: 0, board: [".",".",".",".",".",".","7",".",".",".",".",".","."], ours: ["9","6","6","5"], theirs: ["9","5","K","6"] },
        { turn: "ours", ourScore: 0, theirScore: 2, board: [".",".",".",".",".",".","7",".","9",".",".",".","."], ours: ["9","6","6","5"], theirs: ["5","K","6","Q"] },
        { turn: "theirs", ourScore: 2, theirScore: 2, board: [".",".",".",".",".","6","7",".","9",".",".",".","."], ours: ["9","6","5","2"], theirs: ["5","K","6","Q"] },
        { turn: "ours", ourScore: 2, theirScore: 4, board: [".",".",".",".","5","6","7",".","9",".",".",".","."], ours: ["9","6","5","2"], theirs: ["K","6","Q","K"] },
        { turn: "theirs", ourScore: 4, theirScore: 4, board: [".","2",".",".","5","6","7",".","9",".",".",".","."], ours: ["9","6","5","7"], theirs: ["K","6","Q","K"] },
        { turn: "theirs", ourScore: 4, theirScore: 3, board: [".","2",".",".","5","6","7",".","9",".",".",".","."], ours: ["9","6","5","7"], theirs: ["K","Q","K","A"] },
        { turn: "ours", ourScore: 4, theirScore: 5, board: [".","2",".",".","5","6","7",".","9",".",".",".","K"], ours: ["9","6","5","7"], theirs: ["Q","K","A","10"] },
        { turn: "theirs", ourScore: 4, theirScore: 5, board: [".","2",".",".","5","6","7",".","9",".",".",".","K"], ours: ["Joker","Joker","Q","A"], theirs: ["Q","K","A","10"] },
        { turn: "ours", ourScore: 4, theirScore: 9, board: [".","2",".",".","5","6","7",".","9",".",".","Q","K"], ours: ["Joker","Joker","Q","A"], theirs: ["K","A","10","J"] },
        { turn: "theirs", ourScore: 11, theirScore: 9, board: [".","2",".",".","5","6","7","*","9",".",".","Q","K"], ours: ["Joker","Q","A","8"], theirs: ["K","A","10","J"] },
        { turn: "ours", ourScore: 11, theirScore: 13, board: [".","2",".",".","5","6","7","*","9","10",".","Q","K"], ours: ["Joker","Q","A","8"], theirs: ["K","A","J","2"] },
        { turn: "theirs", ourScore: 18, theirScore: 13, board: [".","2",".",".","5","6","7","*","9","10","*","Q","K"], ours: ["Q","A","8","10"], theirs: ["K","A","J","2"] },
        { turn: "ours", ourScore: 18, theirScore: 15, board: ["A","2",".",".","5","6","7","*","9","10","*","Q","K"], ours: ["Q","A","8","10"], theirs: ["K","J","2","8"] },
        { turn: "theirs", ourScore: 18, theirScore: 15, board: ["A","2",".",".","5","6","7","8","9","10","*","Q","K"], ours: ["Q","A","10","Joker"], theirs: ["K","J","2","8"] },
        { turn: "theirs", ourScore: 18, theirScore: 14, board: ["A","2",".",".","5","6","7","8","9","10","*","Q","K"], ours: ["Q","A","10","Joker"], theirs: ["J","2","8","Q"] },
        { turn: "theirs", ourScore: 18, theirScore: 13, board: ["A","2",".",".","5","6","7","8","9","10","*","Q","K"], ours: ["Q","A","10","Joker"], theirs: ["J","8","Q","Joker"] },
        { turn: "ours", ourScore: 18, theirScore: 17, board: ["A","2","*",".","5","6","7","8","9","10","*","Q","K"], ours: ["Q","A","10","Joker"], theirs: ["J","8","Q","2"] },
      ],
    },
    {
      name: "single-candidate-double-trade",
      steps: [
        { turn: "theirs", ourScore: 0, theirScore: 0, board: [".",".",".",".",".",".","7",".",".",".",".",".","."], ours: ["A","6","3","5"], theirs: ["Joker","3","10","Joker"] },
        { turn: "ours", ourScore: 0, theirScore: 2, board: ["*",".",".",".",".",".","7",".",".",".",".",".","."], ours: ["A","6","3","5"], theirs: ["3","10","Joker","3"] },
        { turn: "theirs", ourScore: 4, theirScore: 2, board: ["*",".","3",".",".",".","7",".",".",".",".",".","."], ours: ["A","6","5","Joker"], theirs: ["3","10","Joker","3"] },
        { turn: "ours", ourScore: 4, theirScore: 9, board: ["*","*","3",".",".",".","7",".",".",".",".",".","."], ours: ["A","6","5","Joker"], theirs: ["3","10","3","4"] },
        { turn: "theirs", ourScore: 11, theirScore: 9, board: ["*","*","3",".","5",".","7",".",".",".",".",".","."], ours: ["A","6","Joker","5"], theirs: ["3","10","3","4"] },
        { turn: "ours", ourScore: 11, theirScore: 16, board: ["*","*","3","4","5",".","7",".",".",".",".",".","."], ours: ["A","6","Joker","5"], theirs: ["3","10","3","7"] },
        { turn: "theirs", ourScore: 18, theirScore: 16, board: ["*","*","3","4","5","6","7",".",".",".",".",".","."], ours: ["A","Joker","5","K"], theirs: ["3","10","3","7"] },
        { turn: "theirs", ourScore: 18, theirScore: 15, board: ["*","*","3","4","5","6","7",".",".",".",".",".","."], ours: ["A","Joker","5","K"], theirs: ["10","3","7","J"] },
        { turn: "theirs", ourScore: 18, theirScore: 14, board: ["*","*","3","4","5","6","7",".",".",".",".",".","."], ours: ["A","Joker","5","K"], theirs: ["10","7","J","Joker"] },
        { turn: "ours", ourScore: 18, theirScore: 16, board: ["*","*","3","4","5","6","7",".",".","10",".",".","."], ours: ["A","Joker","5","K"], theirs: ["7","J","Joker","10"] },
        { turn: "theirs", ourScore: 20, theirScore: 16, board: ["*","*","3","4","5","6","7",".",".","10",".",".","K"], ours: ["A","Joker","5","K"], theirs: ["7","J","Joker","10"] },
        { turn: "ours", ourScore: 20, theirScore: 20, board: ["*","*","3","4","5","6","7",".",".","10","J",".","K"], ours: ["A","Joker","5","K"], theirs: ["7","Joker","10","J"] },
        { turn: "ours", ourScore: 19, theirScore: 20, board: ["*","*","3","4","5","6","7",".",".","10","J",".","K"], ours: ["A","Joker","K","9"], theirs: ["7","Joker","10","J"] },
        { turn: "theirs", ourScore: 23, theirScore: 20, board: ["*","*","3","4","5","6","7",".","9","10","J",".","K"], ours: ["A","Joker","K","A"], theirs: ["7","Joker","10","J"] },
        { turn: "ours", ourScore: 23, theirScore: 27, board: ["*","*","3","4","5","6","7","*","9","10","J",".","K"], ours: ["A","Joker","K","A"], theirs: ["7","10","J","K"] },
      ],
    },
  ];

  for (const fx of fixtures) {
    const tracker = new DealerRouteTracker();
    const lab = new OpeningLab();
    for (let i = 0; i < fx.steps.length; i++) {
      const s = fx.steps[i];
      const p = takeFrame(s, [s.ourScore, s.theirScore], s.turn);
      if (i === 0) {
        assert.ok(await tracker.start(p, async () => shard7));
        assert.ok(await lab.start(p, async () => shard7));
      } else {
        tracker.observe(p);
        lab.observe(p);
      }
      assert.equal(tracker.status, "tracking", `${fx.name} step ${i}: tracking`);
      if (s.turn === "ours") {
        const rec = tracker.recommendation();
        assert.ok(rec?.action, `${fx.name} step ${i}: recommendation available`);
        assert.deepEqual(Object.keys(rec).sort(), ["action", "confirmed", "outcome", "scores"]);
        assert.equal(rec.outcome, "win");
        assert.ok(rec.scores && rec.scores[0] > rec.scores[1]);
        assert.ok(legalMoves(p).some(m => actionEquals(m, rec.action)));
      }
    }
    let g = { ...lab.candidates[0].g };
    for (let ply = 0; !g.p.finished && ply < 40; ply++) {
      const a = g.p.turn === 1 ? bookDealer(g.p) : lab.recommendation("win")?.action;
      assert.ok(a);
      g = advance(g, a, g.deck);
      lab.observe(g.p);
    }
    assert.equal(g.p.finished, true);
    assert.ok(g.p.scores[0] > g.p.scores[1]);
  }

  // Consensus search & conflict refusal across multiple candidates.
  const pConsensus = new PortauPosition({
    board: [-1, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, -1],
    hands: [[0, 12, 1, 2], [3, 4, 5, 7]],
    scores: [18, 19],
    turn: 0,
  });
  const deckNeeds12 = [1, 12, 1, 1, 1, 1, 1];
  const deckPrefers0 = [1, 1, 1, 1, 1, 1, 1];
  const deckNeeds0 = [1, 0, 1, 1, 1, 1, 1];
  assert.equal(solveMidgameWin({ p: pConsensus, i: 0, deck: deckNeeds12, discards: [], xrng: 1, round: 0 }).actions[0].slot, 12);
  assert.equal(solveMidgameWin({ p: pConsensus, i: 0, deck: deckPrefers0, discards: [], xrng: 1, round: 0 }).actions[0].slot, 0);

  const consensusLab = new OpeningLab();
  consensusLab.status = "tracking";
  consensusLab.observation = pConsensus;
  consensusLab.confirmed = true;
  consensusLab.candidates = [
    { id: 1, seed: 1, weight: 10, deck: deckPrefers0, winner: new Map(), g: { p: pConsensus, i: 0, deck: deckPrefers0, discards: [], xrng: 1, round: 0 } },
    { id: 2, seed: 2, weight: 10, deck: deckNeeds12, winner: new Map(), g: { p: pConsensus, i: 0, deck: deckNeeds12, discards: [], xrng: 1, round: 0 } },
  ];
  assert.equal(consensusLab.replanWin(), true);
  assert.equal(consensusLab.recommendation("win")?.action?.slot, 12);

  const conflictLab = new OpeningLab();
  conflictLab.status = "tracking";
  conflictLab.observation = pConsensus;
  conflictLab.confirmed = true;
  conflictLab.candidates = [
    { id: 1, seed: 1, weight: 10, deck: deckNeeds12, winner: new Map(), g: { p: pConsensus, i: 0, deck: deckNeeds12, discards: [], xrng: 1, round: 0 } },
    { id: 2, seed: 2, weight: 10, deck: deckNeeds0, winner: new Map(), g: { p: pConsensus, i: 0, deck: deckNeeds0, discards: [], xrng: 1, round: 0 } },
  ];
  assert.equal(conflictLab.replanWin(), false);
  assert.equal(conflictLab.recommendation("win"), null);

  // Unwinnable midgame state returns false and emits nothing.
  const lostPos = new PortauPosition({
    board: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, -1],
    hands: [[12, 0, 1, 2], [3, 4, 5, 6]],
    scores: [5, 25],
    turn: 0,
  });
  const lostLab = new OpeningLab();
  lostLab.status = "tracking";
  lostLab.observation = lostPos;
  lostLab.candidates = [{ id: 1, seed: 1, weight: 1, deck: [0, 1, 2], winner: new Map(), g: { p: lostPos, i: 0, deck: [0, 1, 2], discards: [], xrng: 1, round: 0 } }];
  assert.equal(lostLab.replanWin(), false);
  assert.equal(lostLab.recommendation("win"), null);

  // Cross-reshuffle midgame replan.
  const washPos = new PortauPosition({
    board: [-1, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, -1],
    hands: [[1, 2, 3, 4], [5, 6, 7, 8]],
    scores: [18, 17],
    turn: 0,
  });
  const washDeck = [9];
  const washLab = new OpeningLab();
  washLab.status = "tracking";
  washLab.observation = washPos;
  washLab.confirmed = true;
  washLab.candidates = [{ id: 99, seed: 99, weight: 1, deck: washDeck, winner: new Map(), g: { p: washPos, i: 0, deck: washDeck, discards: [0, 12, 10, 11], xrng: 123456789, round: 0 } }];
  assert.equal(washLab.replanWin(), true);
  let wg = washLab.candidates[0].g;
  for (let ply = 0; !wg.p.finished && ply < 30; ply++) {
    const a = wg.p.turn === 1 ? bookDealer(wg.p) : washLab.recommendation("win")?.action;
    assert.ok(a);
    wg = advance(wg, a, wg.deck);
    washLab.observe(wg.p);
  }
  assert.equal(wg.p.finished, true);
  assert.ok(wg.p.scores[0] > wg.p.scores[1]);

  // Panel integration shows live replanned recommendation without exposing any RNG/seed details.
  const steps = fixtures[1].steps;
  const routePanel = setupDealerRoutePanel({
    getNode: k => nodes[k],
    getLang: () => "zh-CN",
    getFrame: () => ({ board: steps[0].board, ours: steps[0].ours, theirs: steps[0].theirs }),
    load: async () => shard7,
  });
  await routePanel.observe({ board: steps[0].board, ours: steps[0].ours, theirs: steps[0].theirs }, { inGame: true, ourScore: 0, theirScore: 0, turn: "theirs" }, { auto: true });
  for (let i = 1; i <= 9; i++) {
    const s = steps[i];
    await routePanel.observe({ board: s.board, ours: s.ours, theirs: s.theirs }, { inGame: true, ourScore: s.ourScore, theirScore: s.theirScore, turn: s.turn });
  }
  assert.ok(routePanel.current()?.action, "dealer_route_panel surfaces replanned move");
  assert.doesNotMatch(status()+detail(), /种子|seed/i);
}
console.log({win,tie,loss,scenarios,comparedActions,seedShown:false});
