import test from "node:test";
import assert from "node:assert/strict";
import { measureMessageMenuRoom } from "../src/messageMenuBoundary.ts";

test("compact controls retain full touch/desktop sizing inside ordinary chat panes",()=>{
  assert.deepEqual(measureMessageMenuRoom(320,140,true),{width:272,height:132,usable:true});
  assert.deepEqual(measureMessageMenuRoom(390,700,true),{width:272,height:352,usable:true});
  assert.deepEqual(measureMessageMenuRoom(1280,700,false),{width:216,height:276,usable:true});
  assert.deepEqual(measureMessageMenuRoom(320,70,false),{width:216,height:62,usable:true});
});

test("small timelines use only their real remaining space and refuse unusable action targets",()=>{
  assert.deepEqual(measureMessageMenuRoom(320,60,true),{width:272,height:52,usable:true});
  assert.deepEqual(measureMessageMenuRoom(320,59,true),{width:272,height:51,usable:false});
  assert.deepEqual(measureMessageMenuRoom(279,400,true),{width:271,height:352,usable:false});
  assert.deepEqual(measureMessageMenuRoom(320,49,false),{width:216,height:41,usable:false});
  assert.deepEqual(measureMessageMenuRoom(223,400,false),{width:215,height:276,usable:false});
  assert.deepEqual(measureMessageMenuRoom(NaN,Infinity,false),{width:0,height:0,usable:false});
});
