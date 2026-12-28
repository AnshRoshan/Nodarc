import assert from "node:assert/strict";
import test from "node:test";
import { readBoardSceneShape } from "../src/boardSceneShape.ts";

test("missing fields on a new or sparse scene retain their defaults", () => {
  for (const value of ["", "  ", {}, '{"type":"excalidraw","version":2}', {elements:[]}])
    assert.deepEqual(readBoardSceneShape(value),{elements:[],appState:{},files:{}});
});

test("valid current and legacy-wrapped fields are not normalized away", () => {
  const scene = {elements:[{id:"shape"}],appState:{viewBackgroundColor:"#e7f5ff"},files:{sample:{id:"sample"}}};
  let encoded = scene;
  for (let i=0;i<4;i++) {
    assert.deepEqual(readBoardSceneShape(encoded),scene);
    encoded = JSON.stringify(encoded);
  }
  assert.throws(()=>readBoardSceneShape(encoded));
});

test("malformed explicit containers are rejected rather than silently emptied", () => {
  for (const scene of [null,[],{elements:{}},{elements:null},{elements:"[]"},
    {appState:[]},{appState:null},{files:[]},{files:false},{files:"{}"}]) {
    assert.throws(()=>readBoardSceneShape(scene),/invalid board scene/i);
    assert.throws(()=>readBoardSceneShape(JSON.stringify(scene)),/invalid board scene/i);
  }
});
