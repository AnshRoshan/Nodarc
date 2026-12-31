import assert from "node:assert/strict";
import test from "node:test";
import { createViewedPreferenceEvents } from "../src/viewedPreferenceEvents.ts";

test("mutation invalidates synchronously and only confirmed settlement re-admits refresh",()=>{
  const events=createViewedPreferenceEvents(new EventTarget()), phases=[];
  const stop=events.subscribe(()=>phases.push("invalidated"),()=>phases.push("confirmed"));
  const uncertain=events.beginMutation();
  assert.equal(events.isPending(),true);
  assert.deepEqual(phases,["invalidated"]);
  events.confirmRead(); // old read cannot confirm while mutation is unresolved
  uncertain(false);
  assert.equal(events.isPending(),false);
  assert.deepEqual(phases,["invalidated"]);
  uncertain(true); // completion is single-use
  assert.deepEqual(phases,["invalidated"]);
  events.confirmRead(); // explicit confirmed reread
  assert.deepEqual(phases,["invalidated","confirmed"]);
  const settled=events.beginMutation();
  settled(true);
  assert.deepEqual(phases,["invalidated","confirmed","invalidated","confirmed"]);
  stop();
  events.beginMutation()(true);
  assert.deepEqual(phases,["invalidated","confirmed","invalidated","confirmed"]);
});

test("overlapping local preference changes cannot re-admit while any mutation remains unresolved",()=>{
  const events=createViewedPreferenceEvents(new EventTarget()), phases=[];
  events.subscribe(()=>phases.push("off"),()=>phases.push("refresh"));
  const a=events.beginMutation(), b=events.beginMutation();
  a(true);
  assert.equal(events.isPending(),true);
  assert.deepEqual(phases,["off","off"]);
  b(false);
  assert.equal(events.isPending(),false);
  assert.deepEqual(phases,["off","off"]);
  const c=events.beginMutation(), d=events.beginMutation();
  c(false);d(true);
  assert.deepEqual(phases,["off","off","off","off","refresh"]);
});