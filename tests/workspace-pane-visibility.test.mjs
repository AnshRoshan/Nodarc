import assert from "node:assert/strict";
import test from "node:test";
import { workspacePaneVisibility } from "../src/workspacePaneVisibility.ts";

test("compact starts in the list, never leaving both panes active", () => {
  for (const collapsed of [false,true]) {
    assert.deepEqual(workspacePaneVisibility(true,"list",false,collapsed),{detailVisible:false,listVisible:true});
    assert.deepEqual(workspacePaneVisibility(true,"detail",false,collapsed),{detailVisible:true,listVisible:false});
    assert.deepEqual(workspacePaneVisibility(true,"list",true,collapsed),{detailVisible:true,listVisible:false});
  }
});

test("desktop regains its independent sidebar preference after compact navigation", () => {
  for (const pane of ["list","detail"]) for (const settings of [false,true]) {
    assert.deepEqual(workspacePaneVisibility(false,pane,settings,false),{detailVisible:true,listVisible:true});
    assert.deepEqual(workspacePaneVisibility(false,pane,settings,true),{detailVisible:true,listVisible:false});
  }
});
