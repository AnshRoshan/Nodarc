import assert from "node:assert/strict";
import test from "node:test";
import { bindMessageMenuTabDismiss } from "../src/messageMenuTabDismiss.ts";

function keyboard(key, modifiers = {}) {
  return Object.assign(new Event("keydown", { cancelable: true, bubbles: true }), {
    key, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, isComposing: false,
    ...modifiers,
  });
}

class Target extends EventTarget {
  added = [];
  removed = [];
  addEventListener(type, listener, options) {
    this.added.push({ type, listener, options });
    super.addEventListener(type, listener, options);
  }
  removeEventListener(type, listener, options) {
    this.removed.push({ type, listener, options });
    super.removeEventListener(type, listener, options);
  }
}

for (const shiftKey of [false, true]) {
  test(`${shiftKey ? "Shift+Tab" : "Tab"} dismisses only this open menu once in capture`, () => {
    const menu = new Target(), other = new Target();
    let closes = 0, otherCloses = 0;
    const dispose = bindMessageMenuTabDismiss(menu, () => closes++);
    const disposeOther = bindMessageMenuTabDismiss(other, () => otherCloses++);
    assert.deepEqual(menu.added.map(x => [x.type,x.options.capture]), [["keydown",true]]);
    const event = keyboard("Tab", { shiftKey });
    assert.equal(menu.dispatchEvent(event), false);
    assert.equal(event.defaultPrevented, true);
    assert.equal(event.cancelBubble, true);
    assert.equal(closes, 1);
    assert.equal(otherCloses, 0);
    assert.deepEqual(menu.removed, menu.added);
    const repeated = keyboard("Tab");
    assert.equal(menu.dispatchEvent(repeated), true);
    assert.equal(closes, 1);
    dispose();
    assert.equal(menu.removed.length, 1);
    disposeOther();
  });
}

test("ordinary navigation, composing and modified browser Tab remain untouched", () => {
  const menu = new Target();
  let closes = 0;
  const dispose = bindMessageMenuTabDismiss(menu, () => closes++);
  for (const event of [keyboard("Escape"), keyboard("ArrowDown"), keyboard("Enter"),
    keyboard("Tab",{isComposing:true}), keyboard("Tab",{ctrlKey:true}),
    keyboard("Tab",{altKey:true}), keyboard("Tab",{metaKey:true})]) {
    assert.equal(menu.dispatchEvent(event), true);
    assert.equal(event.defaultPrevented, false);
    assert.equal(event.cancelBubble, false);
  }
  assert.equal(closes, 0);
  dispose();
  dispose();
  assert.deepEqual(menu.removed, menu.added);
  assert.equal(menu.dispatchEvent(keyboard("Tab")), true);
  assert.equal(closes, 0);
});

test("cleanup on close/unmount fences a stale listener and a new open is independent", () => {
  const menu = new Target();
  let previous = 0, current = 0;
  const dispose = bindMessageMenuTabDismiss(menu, () => previous++);
  const stale = menu.added[0].listener;
  dispose();
  const disposeCurrent = bindMessageMenuTabDismiss(menu, () => current++);
  stale(keyboard("Tab"));
  assert.equal(previous, 0);
  assert.equal(current, 0);
  assert.equal(menu.dispatchEvent(keyboard("Tab")), false);
  assert.equal(current, 1);
  disposeCurrent();
});
