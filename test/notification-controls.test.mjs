import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Readable} from "node:stream";
import {cityButtons,enabledFor,createNotificationHandler} from "../src/notification-controls.mjs";
test("Authenticated group/channel controls persist and reject non-admin callbacks",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"wolt-notify-"));const secret="test",statePath=join(dir,"state");
 let handler=createNotificationHandler({secret,statePath});
 async function call(path,body,headers={}){
  const req=Readable.from([Buffer.from(JSON.stringify(body))]);req.headers=headers;req.method="POST";
  let status,data;const res={writeHead(n){status=n;},end(v){data=JSON.parse(v);}};
  assert.equal(await handler(req,res,path),true);return {status,data};
 }
 const buttons=cityButtons({id:"deu/frankfurt"},"-100123",secret).inline_keyboard[0];
 const update=(b,from=123,messageId=42)=>({callback_query:{id:"q",data:b.callback_data,from:{id:from},message:{message_id:messageId,chat:{id:-100123,type:"channel"}}}});
 const tg={"x-telegram-bot-api-secret-token":secret},auth={authorization:"Bearer "+secret};
 const prefs=()=>call("/api/telegram/preferences",{chat:"@example_channel"},auth);
 try{
  assert.ok(buttons.every(b=>Buffer.byteLength(b.callback_data)<=64));
  assert.equal((await call("/api/telegram/webhook",update(buttons[0]))).status,403);
  assert.equal((await call("/api/telegram/configure",{ref:"@example_channel",chatId:"-100123",admins:["123"]},auth)).status,200);
  assert.equal((await prefs()).data.controlChatId,"-100123");
  const denied=await call("/api/telegram/webhook",update(buttons[0],456),tg);
  assert.equal(denied.data.method,"answerCallbackQuery");
  assert.deepEqual((await prefs()).data.preferences,{});
  const result=await call("/api/telegram/webhook",update(buttons[0]),tg);
  assert.deepEqual(result.data,{method:"editMessageReplyMarkup",chat_id:-100123,message_id:42,reply_markup:{inline_keyboard:[]}});
  handler=createNotificationHandler({secret,statePath});
  const p=(await prefs()).data.preferences;
  assert.equal(enabledFor("deu/frankfurt",true,p),false);
  assert.equal(enabledFor("ltu/vilnius",true,p),true);
  assert.deepEqual((await call("/api/telegram/preferences",{chat:"456"},auth)).data.preferences,{});
  const replay=await call("/api/telegram/webhook",update(buttons[1]),tg);
  assert.deepEqual(replay.data,result.data);
  assert.equal(enabledFor("deu/frankfurt",true,(await prefs()).data.preferences),false);
  const next=await call("/api/telegram/webhook",update(buttons[1],123,43),tg);
  assert.equal(next.data.method,"editMessageReplyMarkup");
  assert.equal(next.data.message_id,43);
  assert.equal(enabledFor("deu/frankfurt",false,(await prefs()).data.preferences),true);
 }finally{await rm(dir,{recursive:true,force:true});}
});
