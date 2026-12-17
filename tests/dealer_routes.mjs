import fs from "node:fs/promises";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { decodeRouteShard, DealerRouteTracker, replayDealerRoute } from "../extension/src/dealer_routes.js";
import { PortauPosition } from "../extension/src/search_engine.js";
import { setupDealerRoutePanel } from "../extension/src/dealer_route_panel.js";

const cv = s => [...s].map(c => c==="0" ? 13 : parseInt(c,16)-1);
const load = async s => decodeRouteShard(gunzipSync(await fs.readFile(new URL(`../extension/assets/dealer_routes/${s+1}.bin.gz`,import.meta.url))),s);
const build = (s,a,b,turn) => new PortauPosition({board:Array.from({length:13},(_,i)=>i===s?i:-1),hands:[a,b].map(cv),scores:[0,0],turn});
let win=0, tie=0, loss=0, scenarios=0, samples=[];
for(let s=0;s<13;s++){
 const table=await load(s);
 for(const [key,entries] of table){
  const hands=key.split(":");
  for(const row of entries){
   assert.deepEqual(Object.keys(row).sort(),["a","routes"]);
   const a=row.a,b=a===hands[0]?hands[1]:hands[0];
   for(const [index, bytes] of row.routes.entries()){
    const [x,y]=index>>1?[b,a]:[a,b];
    const p=build(s,x,y,index&1);
    const replay=replayDealerRoute(p,bytes);
    const [ours,theirs]=replay.scores;
    if (ours>theirs) win++;
    else {
      if(ours===theirs)tie++;else loss++;
      samples.push({s,p,bytes,ours,theirs});
    }
    scenarios++;
   }
  }
 }
}
assert.deepEqual([win,tie,loss,scenarios],[151850,1,1,151852]);
assert.deepEqual(samples.map(e=>[e.ours,e.theirs]).sort(),[[19,19],[20,21]]);
for(const {p,bytes} of samples){
 assert.throws(()=>replayDealerRoute(p,bytes.subarray(0,-1)),/Truncated/);
 const lab=new DealerRouteTracker();assert.ok(await lab.start(p,load));
 let recommended=0;
 replayDealerRoute(p,bytes,(_,next)=>{
  lab.observe(next);
  const rec=lab.recommendation();
  if(rec){recommended++;assert.ok(!rec.scores || rec.scores[0]<=rec.scores[1]);}
 });
 assert.ok(recommended);
 const incorrect=p.clone();incorrect.scores[0]=42;
 const probe=new DealerRouteTracker();await probe.start(p,load);probe.observe(incorrect);
 assert.equal(probe.status,"conflict");assert.equal(probe.recommendation(),null);
}
const nodes=Object.fromEntries(["panel","start","stop","title","hint","status"].map(x=>["dealer-route-"+x,{addEventListener(_,cb){this.handler=cb}}]));
const panel=setupDealerRoutePanel({getNode:k=>nodes[k],getLang:()=>"zh-CN",getFrame:()=>samples[0].p,load});
panel.setEnabled(false);assert.equal(nodes["dealer-route-panel"].hidden,true);
panel.setEnabled(true);await nodes["dealer-route-start"].handler();
assert.notEqual(nodes["dealer-route-status"].textContent,"未匹配到该开局。");
console.log({win,tie,loss,scenarios,validFallbacks:true,seedField:false});
