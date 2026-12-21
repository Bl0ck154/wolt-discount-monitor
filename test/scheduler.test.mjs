import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp, mkdir, writeFile, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
test("external dispatch uses hosted workflow, selects cities, and deduplicates slots",async()=>{
 const root=await mkdtemp(join(tmpdir(),"wolt-scheduler-"));
 try{
  const bin=join(root,"bin"),state=join(root,"state"),log=join(root,"calls");
  await mkdir(bin);
  await writeFile(join(bin,"gh"),'#!/bin/sh\nif [ "$1" = run ]; then echo 0; exit; fi\nprintf "%s\\n" "$*" >> "$CALL_LOG"\n',{mode:0o755});
  const script=fileURLToPath(new URL("../scripts/dispatch-check.sh",import.meta.url));
  const env={...process.env,PATH:bin+":"+process.env.PATH,STATE_DIRECTORY:state,CALL_LOG:log};
  const run=mode=>spawnSync("bash",[script,mode],{env,encoding:"utf8"});
  for(const mode of ["expanded","expanded","regular","regular"]){const r=run(mode);assert.equal(r.status,0,r.stderr);}
  const lines=(await readFile(log,"utf8")).trim().split("\n");
  assert.equal(lines.length,2);
  assert.match(lines[0],/cities=ltu\/vilnius,deu\/frankfurt,deu\/berlin,pol\/warsaw,cze\/prague/);
  assert.match(lines[1],/cities=ltu\/vilnius,deu\/frankfurt -f parallel_scan=true -f force_refresh=false/);
  assert.ok(lines.every(x=>x.startsWith("workflow run check-discounts.yml")));
  assert.equal(run("invalid").status,2);
 }finally{await rm(root,{recursive:true,force:true});}
});
