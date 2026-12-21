import test from "node:test";
import assert from "node:assert/strict";
import {createMonitorSource, freshMonitorSnapshot, monitorAuthorized, validMonitorSnapshot} from "../src/monitor-source.mjs";
import {fetchCityData} from "../src/wolt-api.mjs";
const city={id:"deu/frankfurt",lat:50,lon:8};
const fresh=()=>({schemaVersion:2,generatedAt:new Date().toISOString(),city,counts:{restaurantsUniqueVenues:1,promotionsUniqueVenues:0},venues:[]});

test("publisher authenticates and uses VPS only; rejects stale, wrong city, malformed or failed results",async()=>{
 const calls=[];let result=fresh();let status=200;
 const source=createMonitorSource({base:"https://monitor.example",secret:"test",fetchImpl:async(url,opts)=>{
  calls.push([String(url),opts]);return new Response(JSON.stringify(result),{status});
 }});
 assert.deepEqual(await source.snapshot(city,{force:true}),result);
 assert.match(calls[0][0],/monitor\/cities\/deu\/frankfurt\/snapshot\?force=1$/);
 assert.equal(calls[0][1].headers.authorization,"Bearer test");
 assert.equal(calls[0][1].redirect,"error");
 result={...fresh(),generatedAt:"2020-01-01"};
 await assert.rejects(source.snapshot(city),/stale/);
 result={...fresh(),city:{id:"ltu/vilnius"}};
 await assert.rejects(source.snapshot(city),/stale/);
 result={...fresh(),schemaVersion:undefined};
 await assert.rejects(source.snapshot(city),/stale/);
 status=503;
 await assert.rejects(source.snapshot(city),/503/);
 assert.equal(calls.length,5);
 assert.throws(()=>createMonitorSource({base:"",secret:""}),/required/);
 assert.equal(monitorAuthorized("Bearer test","test"),true);
 assert.equal(monitorAuthorized("Bearer nope","test"),false);
 assert.equal(monitorAuthorized("Bearer ",""),false);
});

test("scheduled snapshot shares a fresh cache, waits for refresh and never returns stale on failure",async()=>{
 const old={...fresh(),generatedAt:"2020-01-01"};
 const current=fresh();let calls=0;
 const refresh=async()=>{calls++;return current};
 assert.equal((await freshMonitorSnapshot({city,cached:current,refresh})).cacheStatus,"HIT");
 assert.equal(calls,0);
 assert.equal((await freshMonitorSnapshot({city,cached:old,refresh})).snapshot,current);
 assert.equal((await freshMonitorSnapshot({city,cached:current,refresh,force:true})).cacheStatus,"REFRESH");
 assert.equal(calls,2);
 await assert.rejects(freshMonitorSnapshot({city,cached:old,refresh:async()=>{throw Error("upstream offline")}}),/offline/);
 assert.equal(validMonitorSnapshot({...fresh(),counts:{restaurantsUniqueVenues:1,promotionsUniqueVenues:2}},city.id),false);
});

test("strict refresh refuses failed or malformed promotions instead of publishing false ended offers",async()=>{
 for(const response of [new Response("unavailable",{status:503}),new Response("{}")]){
  let count=0;
  await assert.rejects(fetchCityData(city,{strict:true,fetchImpl:async()=>{count++;return response;},proxyDispatcher:null,proxyScrapeEnabled:false}));
  assert.equal(count,1);
 }
});
