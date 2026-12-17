import fs from "node:fs/promises";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { decodeRouteShard, DealerRouteTracker } from "../extension/src/dealer_routes.js";
import { replayBookSolution } from "../extension/src/opening_lab.js";
import { PortauPosition } from "../extension/src/search_engine.js";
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
const nodes=Object.fromEntries(["panel","start","stop","title","hint","status"].map(x=>["dealer-route-"+x,{addEventListener(_,cb){this.handler=cb}}]));
const sample=samples[0], panel=setupDealerRoutePanel({getNode:k=>nodes[k],getLang:()=>"zh-CN",getFrame:()=>sample.p,load});
panel.setEnabled(false);assert.equal(nodes["dealer-route-panel"].hidden,true);
panel.setEnabled(true);await nodes["dealer-route-start"].handler();
assert.notEqual(nodes["dealer-route-status"].textContent,"未匹配到该开局。");
assert.doesNotMatch(nodes["dealer-route-status"].textContent,/种子|seed/i);
// Exercise the panel through accepted readings, including cancellation while loading.
const node = key => nodes["dealer-route-" + key];
const status = () => node("status").textContent;
const rank = r => r < 0 ? "." : r === 13 ? "Joker" : "A23456789TJQK"[r];
const toRank = r => r === 9 ? "10" : rank(r);
const read = {board:sample.p.board.map(toRank), ours:sample.p.hands[0].map(toRank),
  theirs:sample.p.hands[1].map(toRank)};
const meta = {inGame:true,ourScore:0,theirScore:0,turn:sample.p.turn ? "theirs" : "ours"};
const auto = {auto:true}, waiting = "等待完整开局。";
const fakePanel = setupDealerRoutePanel({getNode:k=>nodes[k],getLang:()=>"zh-CN",
  getFrame:()=>sample.p,load});
assert.equal(status(),waiting);
await fakePanel.observe(read,{...meta,turn:"unknown"},auto);
await fakePanel.observe(read,{...meta,ourScore:1},auto);
await fakePanel.observe({...read,theirs:read.theirs.map((v,i)=>i?v:"?")},meta,auto);
await fakePanel.observe(read,meta); // Manual edits may update a route but never auto-start it.
assert.equal(status(),waiting);
fakePanel.setEnabled(false);
await fakePanel.observe(read,meta,auto);
assert.equal(status(),waiting);
fakePanel.setEnabled(true);
fakePanel.reset();
const pending = fakePanel.observe(read,meta,auto);
assert.equal(status(),"正在读入本地牌谱…");
node("stop").handler();
await pending;
assert.equal(status(),waiting,"stop cancels any in-flight match");
await fakePanel.observe(read,meta,auto);
assert.equal(status(),waiting,"the same game must not restart after stop");
await node("start").handler();
assert.notEqual(status(),waiting,"manual override still starts the route");
fakePanel.reset();
await fakePanel.observe(read,meta,auto);
assert.notEqual(status(),waiting,"a new match can auto-start");
assert.notEqual(status(),"未匹配到该开局。");
assert.doesNotMatch(status(),/种子|seed/i);
const afterStart = status();
await fakePanel.observe(read,meta,auto);
assert.equal(status(),afterStart,"identical accepted frames keep the active route");
fakePanel.hold();
assert.equal(fakePanel.current(),null,"pending OCR immediately hides a previously aligned route");
await fakePanel.observe(read,{...meta,turn:"unknown"},auto);
assert.equal(fakePanel.current(),null,"unknown turn cannot restore guidance");
await fakePanel.observe(read,meta,auto);
assert.equal(status(),afterStart,"confirmed original opening restores guidance");

let misses=0;
const notFound = setupDealerRoutePanel({getNode:k=>nodes[k],getLang:()=>"zh-CN",
  getFrame:()=>sample.p,load:async()=>{misses++;return {};}});
await notFound.observe(read,{...meta,ourScore:1},auto);
await node("start").handler();
assert.equal(misses,0,"a track first joined midgame cannot start from a later opening-looking frame");
notFound.reset();
await notFound.observe(read,meta,auto);
assert.equal(status(),"未匹配到该开局。");
assert.equal(notFound.current(),null);
assert.equal(notFound.loading(),false);
await notFound.observe(read,meta,auto);
assert.equal(misses,1,"unmatched opening does not re-read the book on every frame");
console.log({win,tie,loss,scenarios,comparedActions,seedShown:false});
