import test from "node:test";
import assert from "node:assert/strict";
import { DialogAction, dialogEnterAction } from "../src/dialogAction.ts";

test("dialog ignores reentrant and rapid submissions, and resets for a later opening", () => {
  const visit = new DialogAction(), events = [];
  const submit = () => {
    events.push("action");
    visit.finish(() => events.push("duplicate"), () => events.push("extra close"));
    return Promise.resolve();
  };
  const close = () => events.push("close");
  visit.finish(submit, close); assert.deepEqual(events, []);
  visit.reset(true);
  visit.finish(submit, close); visit.finish(submit, close); visit.finish(undefined, close);
  assert.deepEqual(events, ["action","close"]);
  visit.reset(false); visit.finish(submit,close); assert.deepEqual(events,["action","close"]);
  visit.reset(true); visit.finish(submit,close);
  assert.deepEqual(events,["action","close","action","close"]);
});

test("cancellation consumes only the current opening without calling the action", () => {
  const visit = new DialogAction(), events=[];
  const close=()=>events.push("close"), submit=()=>events.push("action");
  visit.reset(true); visit.finish(undefined,close); visit.finish(submit,close);
  assert.deepEqual(events,["close"]);
  visit.reset(false); visit.reset(true); visit.finish(submit,close);
  assert.deepEqual(events,["close","action","close"]);
});

test("synchronous callback errors preserve the previous open-dialog contract", () => {
  const visit = new DialogAction(), events=[];
  visit.reset(true);
  assert.throws(()=>visit.finish(()=>{throw Error("validation")},()=>events.push("close")),/validation/);
  assert.deepEqual(events,[]);
  visit.finish(()=>events.push("action"),()=>events.push("close"));
  assert.deepEqual(events,["action","close"]);
});

test("only an ordinary fresh Enter can submit a dialog prompt", () => {
  const enter={key:"Enter",isComposing:false,keyCode:13,repeat:false};
  assert.equal(dialogEnterAction(enter),"submit");
  assert.equal(dialogEnterAction({...enter,repeat:true}),"consume");
  assert.equal(dialogEnterAction({...enter,isComposing:true}),"ignore");
  assert.equal(dialogEnterAction({...enter,keyCode:229}),"ignore");
  assert.equal(dialogEnterAction({...enter,key:"Escape"}),"ignore");
});
