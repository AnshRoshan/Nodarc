import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { setImmediate as turn } from "node:timers/promises";
import test from "node:test";
import { compileFunction } from "node:vm";

// Exercise the same socket callbacks as the mounted board. Use the project's
// compiler and inject only the envelope transport so decode timing is deterministic.
const ts = createRequire(import.meta.url)("typescript");
const { outputText } = ts.transpileModule(
  readFileSync(new URL("../src/boardCollab.ts", import.meta.url), "utf8"),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } },
);
const loadBoard = compileFunction(outputText, ["exports", "require"]);

function fixture(t, onScene) {
  const sockets = [], decoded = [], people = [], scenes = [];
  const delayed = Promise.withResolvers();
  let reconnect, resets = 0;
  class Socket {
    static OPEN = 1;
    readyState = 0;
    constructor() { sockets.push(this); }
    async open() { this.readyState = 1; await this.onopen(); }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose();
    }
    emit(data) { this.onmessage({ data: JSON.stringify(data) }); }
    send() {}
  }
  const originals = ["WebSocket", "window"].map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: Socket });
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    setInterval(fn) { reconnect = fn; return 1; },
    clearInterval() {}, clearTimeout() {},
  } });
  const mod = {};
  loadBoard(mod, name => {
    assert.equal(name, "./crypto");
    return {
      getSession: async () => ({ epk: "fixture", key: {} }),
      resetSession: () => { resets++; },
      wsSeal: async () => ({}),
      wsOpen: async (_, frame) => {
        decoded.push(frame);
        if (frame.wait) return delayed.promise;
        if (frame.invalid) throw new Error("invalid fixture frame");
        return JSON.stringify(frame);
      },
    };
  });
  const board = new mod.default({
    uri: "ws://fixture.invalid/board",
    onCollaborators(map) { people.push([...map.values()].map(u => u.username)); },
    onScene: onScene || ((scene) => { scenes.push(scene); }),
  });
  t.after(() => { board.dispose(); for (const [key, desc] of originals) {
    if (desc) Object.defineProperty(globalThis, key, desc);
    else delete globalThis[key];
  } });
  return { board, sockets, scenes, people, decoded, delayed, resets: () => resets,
    async replace() { sockets[0].close(); reconnect(); await sockets[1].open(); return sockets[1]; },
  };
}
const scene = name => ({ Scene: { id: 17, scene: name } });

for (const result of ["success", "failure"]) {
  test(`late old decode (${result}) cannot affect or delay the replacement board`, async t => {
    const f = fixture(t);
    const old = f.sockets[0];
    await old.open();
    old.emit({ wait: true });
    old.emit(scene("discard queued old scene"));
    const next = await f.replace();
    old.emit(scene("ignore old socket"));
    next.emit({ User: { id: 17, info: { name: "new participant", hue: 10 } } });
    next.emit(scene("first")); next.emit(scene("second"));
    await turn();
    assert.deepEqual(f.people.at(-1), ["new participant"]);
    assert.deepEqual(f.scenes, ["first", "second"]);
    if (result === "success") f.delayed.resolve(JSON.stringify(scene("late scene")));
    else f.delayed.reject(new Error("late old failure"));
    await turn();
    assert.equal(f.resets(), 1);
    assert.equal(next.readyState, 1);
    assert.equal(f.decoded.length, 4);
    assert.deepEqual(f.scenes, ["first", "second"]);
  });
}
test("an in-progress scene reconciliation loses its connection before commit", async t => {
  const release = Promise.withResolvers(), started = Promise.withResolvers(), applied = [];
  const f = fixture(t, async (name, isCurrent) => {
    if (name === "pending") { started.resolve(); await release.promise; }
    if (isCurrent()) applied.push(name);
  });
  await f.sockets[0].open();
  f.sockets[0].emit(scene("pending"));
  await started.promise;
  const next = await f.replace();
  next.emit(scene("current"));
  await turn();
  assert.deepEqual(applied, ["current"]);
  release.resolve(); await turn();
  assert.deepEqual(applied, ["current"]);
});
test("a current bad frame still closes the affected socket", async t => {
  const f = fixture(t);
  await f.sockets[0].open();
  f.sockets[0].emit({ invalid: true }); await turn();
  assert.equal(f.sockets[0].readyState, 3);
  assert.equal(f.resets(), 1);
});
test("dispose ignores a pending decode and late frames", async t => {
  const f = fixture(t);
  await f.sockets[0].open(); f.sockets[0].emit({ wait: true });
  f.board.dispose(); f.sockets[0].emit(scene("late"));
  f.delayed.resolve(JSON.stringify(scene("pending"))); await turn();
  assert.deepEqual(f.scenes, []);
  assert.equal(f.decoded.length, 1);
});
