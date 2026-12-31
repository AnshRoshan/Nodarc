import assert from "node:assert/strict";
import test from "node:test";
import { shouldCloseSwitcherOnBlur as close, shouldRestoreSwitcherFocus as restore } from "../src/switcherFocusBoundary.ts";

test("reverse Tab out of switcher content closes when focus naturally lands on the trigger", () => {
  assert.equal(close(true,"content","trigger",true),true);
  assert.equal(close(true,"content","content",true),false);
  // Existing Chakra outside-blur dismissal owns this path.
  assert.equal(close(true,"content","outside",true),false);
});

test("leaving an open trigger closes without interrupting focus entering its content", () => {
  assert.equal(close(true,"trigger","outside",false),true);
  assert.equal(close(true,"trigger","outside",true),true);
  assert.equal(close(true,"trigger","content",false),false);
  assert.equal(close(true,"trigger","trigger",false),false);
});

test("pointer returning to the trigger must not preempt the native click toggle", () => {
  assert.equal(close(true,"content","trigger",false),false);
  for (const from of ["trigger","content"])
    for (const to of ["trigger","content","outside"])
      for (const reverse of [false,true])
        assert.equal(close(false,from,to,reverse),false);
});

test("explicit close restores only currently owned focus, never an outside focus transition", () => {
  assert.equal(restore(true,false,"content",true),true);
  assert.equal(restore(true,false,"none",true),true);
  assert.equal(restore(true,false,"trigger",true),false);
  assert.equal(restore(true,false,"outside",true),false);
  for (const active of ["trigger","content","outside","none"]) {
    assert.equal(restore(true,true,active,true),false);
    assert.equal(restore(false,false,active,true),false);
    assert.equal(restore(true,false,active,false),false);
  }
});
