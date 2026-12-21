import test from "node:test";
import assert from "node:assert/strict";
import {createUpstreamGuard,isWoltUpstream} from "../src/upstream-guard.mjs";
import {fetchJson} from "../src/wolt-api.mjs";

test("global admission spaces concurrent requests and observes Retry-After across cities",async()=>{
 let time=1000;
 const guard=createUpstreamGuard({now:()=>time,sleep:async ms=>{time+=ms;}});
 const starts=[];
 await Promise.all([1,2,3].map(()=>guard.run(async()=>{starts.push(time);})));
 assert.deepEqual(starts,[1000,2000,3000]);
 let calls=0;
 const opts={upstreamGuard:guard,fetchImpl:async()=>{calls++;return new Response("rate limit",{status:429,headers:{"retry-after":"120"}});},proxyDispatcher:{},maxAttempts:7,proxyScrapeEnabled:false};
 await assert.rejects(fetchJson("https://consumer-api.wolt.com/a",opts),/429/);
 assert.equal(guard.status().cooldownRemainingMs,120000);
 await assert.rejects(fetchJson("https://restaurant-api.wolt.com/b",opts),/cooldown/);
 assert.equal(calls,1);
 time+=120000;
 assert.equal(await guard.run(async()=>42),42);
});

test("403 is not retried or routed via another proxy; cooldown applies across hosts",async()=>{
 let now=1000,calls=0;
 const guard=createUpstreamGuard({now:()=>now,sleep:async ms=>{now+=ms;}});
 const opts={upstreamGuard:guard,fetchImpl:async()=>{calls++;return new Response("Forbidden",{status:403});},proxyDispatcher:{},maxAttempts:3};
 await assert.rejects(fetchJson("https://consumer-api.wolt.com/a",opts),/403/);
 assert.equal(guard.status().cooldownRemainingMs,900000);
 await assert.rejects(fetchJson("https://wolt.com/b",opts),/cooldown/);
 assert.equal(calls,1);
 assert.equal(isWoltUpstream("https://wolt.com.evil.example/a"),false);
});

test("HTTP-date Retry-After is respected",async()=>{
 const now=Date.parse("2026-01-01T00:00:00Z");
 const guard=createUpstreamGuard({now:()=>now});
 await assert.rejects(guard.run(async()=>{throw Object.assign(Error("limited"),{statusCode:429,retryAfter:new Date(now+180000).toUTCString()});}),/limited/);
 assert.equal(guard.status().cooldownRemainingMs,180000);
});
