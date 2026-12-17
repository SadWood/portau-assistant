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
for(const {p,seed,tail,sol,reshuffled} of samples){
 const lab=new DealerRouteTracker(); assert.ok(await lab.start(p,load));
 let recommended=0;
 replayBookSolution(p,cv(tail),sol,seed,(_,next)=>{
  lab.observe(next.p);
  const rec=lab.recommendation();
  if(rec && (!reshuffled || next.round)){
   recommended++;
   assert.deepEqual(Object.keys(rec).sort(),["action","confirmed","scores"],"no RNG state in the UI API");
  }
 });
 assert.ok(recommended);
 const incorrect=p.clone();incorrect.scores[0]=42;
 const probe=new DealerRouteTracker();await probe.start(p,load);probe.observe(incorrect);
 assert.ok(["held","conflict"].includes(probe.status));assert.equal(probe.recommendation(),null);
}
const nodes=Object.fromEntries(["panel","start","stop","title","hint","status"].map(x=>["dealer-route-"+x,{addEventListener(_,cb){this.handler=cb}}]));
const sample=samples[0], panel=setupDealerRoutePanel({getNode:k=>nodes[k],getLang:()=>"zh-CN",getFrame:()=>sample.p,load});
panel.setEnabled(false);assert.equal(nodes["dealer-route-panel"].hidden,true);
panel.setEnabled(true);await nodes["dealer-route-start"].handler();
assert.notEqual(nodes["dealer-route-status"].textContent,"未匹配到该开局。");
assert.doesNotMatch(nodes["dealer-route-status"].textContent,/种子|seed/i);
console.log({win,tie,loss,scenarios,comparedActions,seedShown:false});
