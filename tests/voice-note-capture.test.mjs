import test from "node:test";
import assert from "node:assert/strict";
import { bindVoiceNoteExit, createVoiceNoteCapture, VOICE_MAX_BYTES, VOICE_MAX_MS } from "../src/voiceNoteCapture.ts";

function fixture(options={}) {
  let grant, tick, clock=0, live=true, stopped=0, prompts=0, starts=0;
  const track = new EventTarget();
  Object.assign(track,{readyState:"live", stop(){this.readyState="ended";stopped++;}});
  const stream={getTracks:()=>[track],getAudioTracks:()=>[track]};
  const rec={mimeType:options.type??"audio/webm;codecs=opus",state:"inactive",start(ms){assert.equal(ms,1000);this.state="recording";starts++;},stop(){this.state="inactive";}};
  const received=[],discarded=[],times=[];
  const cap=createVoiceNoteCapture({current:()=>live,acquire:()=>{prompts++;return new Promise(r=>grant=r)},
    recorder:()=>rec, now:()=>clock, tick(fn){tick=fn;return ()=>{tick=null}},
    recording:v=>times.push(v), finished:(b,e)=>received.push({b,e}), discarded:r=>discarded.push(r)});
  return {cap,rec,track,received,discarded,times,grant:()=>grant(stream),setLive:v=>live=v,setTime:v=>clock=v,tick:()=>tick?.(),
    stats:()=>({stopped,prompts,starts,timer:!!tick}), async activate(){const w=cap.start();grant(stream);await w;},
    data:(value)=>rec.ondataavailable?.({data:value}),finishEvent:()=>rec.onstop?.()};
}

test("nothing acquires on mount; one explicit start, finish and non-empty supported blob delivers once",async()=>{
  const f=fixture();assert.equal(f.stats().prompts,0);const one=f.cap.start();await f.cap.start();assert.equal(f.stats().prompts,1);
  f.grant();await one;f.data(new Blob(["a"]));f.setTime(1850);f.tick();assert.deepEqual(f.times,[0,1]);
  f.cap.finish();f.data(new Blob(["b"]));assert.equal(f.received.length,0);f.finishEvent();f.finishEvent();f.cap.finish();
  assert.equal(f.received.length,1);assert.equal(f.received[0].e,"webm");assert.equal(await f.received[0].b.text(),"ab");
  assert.deepEqual(f.stats(),{stopped:1,prompts:1,starts:1,timer:false});
});
test("pending permission after discard or unmount is released, including return to the same scope",async()=>{
  const f=fixture();const work=f.cap.start();f.setLive(false);f.cap.discard();f.setLive(true);f.grant();await work;
  assert.deepEqual(f.stats(),{stopped:1,prompts:1,starts:0,timer:false});assert.deepEqual(f.received,[]);
});
test("platform stop, lost track, error, scope loss or explicit discard never stages captured data",async()=>{
  for(const mode of ["stop","ended","error","scope","discard","cancel-after-finish"]){
    const f=fixture();await f.activate();f.data(new Blob(["private"]));
    if(mode==="stop")f.finishEvent();
    if(mode==="ended")f.track.dispatchEvent(new Event("ended"));
    if(mode==="error")f.rec.onerror();
    if(mode==="scope"){f.setLive(false);f.cap.finish()}
    if(mode==="discard")f.cap.discard();
    if(mode==="cancel-after-finish"){f.cap.finish();f.cap.discard()}
    f.finishEvent();assert.equal(f.received.length,0,mode);assert.equal(f.stats().stopped,1,mode);assert.equal(f.stats().timer,false,mode);
  }
});
test("time limit discards even if background timers were delayed",async()=>{
  for(const entry of ["tick","finish","data","final-event"]){
    const f=fixture();await f.activate();f.data(new Blob(["small"]));if(entry==="final-event")f.cap.finish();
    f.setTime(VOICE_MAX_MS);if(entry==="tick")f.tick();if(entry==="finish")f.cap.finish();
    if(entry==="data")f.data(new Blob(["small"]));if(entry==="final-event")f.finishEvent();
    assert.deepEqual(f.discarded,["limit"],entry);assert.deepEqual(f.received,[],entry);
  }
});
test("rejects byte overflow including a final chunk; never constructs an oversize retained blob",async()=>{
  const f=fixture();await f.activate();f.data({size:VOICE_MAX_BYTES});f.cap.finish();f.data({size:1});f.finishEvent();
  assert.deepEqual(f.discarded,["limit"]);assert.deepEqual(f.received,[]);assert.equal(f.stats().stopped,1);
});
test("preserves viewer-playable audio format; refuses empty/unsupported recordings",async()=>{
  for(const [type,ext] of [["audio/ogg;codecs=opus","ogg"],["audio/mp4","m4a"],["video/webm",null],["audio/webm",null]]){
    const f=fixture({type});await f.activate();if(type!=="audio/webm")f.data(new Blob(["voice"]));f.cap.finish();f.finishEvent();
    assert.equal(f.received[0]?.e??null,ext);assert.equal(f.stats().stopped,1);
  }
});

test("Finish releases the capture tracks before asynchronous final recorder events",async()=>{
  const f=fixture();await f.activate();f.data(new Blob(["first"]));
  f.cap.finish();
  assert.equal(f.track.readyState,"ended");assert.equal(f.stats().stopped,1);
  assert.deepEqual(f.received,[]); // stop() schedules final data and stop, not a synchronous upload
  f.cap.finish();f.data(new Blob(["-last"]));f.finishEvent();
  assert.equal(f.received.length,1);assert.equal(await f.received[0].b.text(),"first-last");
  assert.equal(f.stats().stopped,1);assert.equal(f.stats().timer,false);
});
test("scope loss or discard after Finish suppresses even a late final chunk and stop",async()=>{
  for(const change of ["discard","scope"]){
    const f=fixture();await f.activate();f.data(new Blob(["local"]));f.cap.finish();
    assert.equal(f.track.readyState,"ended");
    if(change==="discard")f.cap.discard();else f.setLive(false);
    f.data(new Blob(["final"]));f.finishEvent();
    assert.deepEqual(f.received,[]);assert.equal(f.discarded.length,1);
    assert.equal(f.stats().stopped,1);assert.equal(f.stats().timer,false);
  }
});
test("Finish does not stage a previously ended audio track without an ended event",async()=>{
  const f=fixture();await f.activate();f.data(new Blob(["local"]));
  f.track.readyState="ended";f.cap.finish();f.finishEvent();
  assert.deepEqual(f.received,[]);assert.deepEqual(f.discarded,["interrupted"]);
});

test("pagehide while still visible discards the gesture in every capture phase, without resuming on pageshow", async () => {
  for (const phase of ["asking", "recording", "finishing"]) {
    const doc = Object.assign(new EventTarget(), {hidden:false}), page = new EventTarget(), f = fixture();
    const unbind = bindVoiceNoteExit(doc, page, () => f.cap.discard());
    const pending = phase === "asking" ? f.cap.start() : null;
    if (!pending) { await f.activate(); f.data(new Blob(["fixture"])); }
    if (phase === "finishing") f.cap.finish();
    page.dispatchEvent(new Event("pagehide"));
    page.dispatchEvent(new Event("pageshow"));
    if (pending) { f.grant(); await pending; }
    f.data(new Blob(["late"])); f.finishEvent();
    assert.deepEqual(f.discarded, ["cancelled"], phase);
    assert.deepEqual(f.received, [], phase);
    assert.equal(f.stats().starts, pending ? 0 : 1);
    assert.equal(f.stats().stopped, 1);
    assert.equal(f.stats().timer, false);
    unbind();
  }
});

test("voice exit binding survives restoration for fresh gestures and detaches both listeners", () => {
  const doc = Object.assign(new EventTarget(), {hidden:false}), page = new EventTarget();
  let exits = 0;
  const unbind = bindVoiceNoteExit(doc, page, () => ++exits);
  doc.dispatchEvent(new Event("visibilitychange")); assert.equal(exits, 0);
  doc.hidden = true; doc.dispatchEvent(new Event("visibilitychange")); assert.equal(exits, 1);
  doc.hidden = false; page.dispatchEvent(new Event("pageshow")); assert.equal(exits, 1);
  page.dispatchEvent(new Event("pagehide")); assert.equal(exits, 2);
  unbind();
  doc.hidden = true; doc.dispatchEvent(new Event("visibilitychange")); page.dispatchEvent(new Event("pagehide"));
  assert.equal(exits, 2);
});
