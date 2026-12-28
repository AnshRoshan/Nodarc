import assert from "node:assert/strict";
import test from "node:test";
import { createReactionMutationGuard } from "../src/reactionMutationGuard.ts";

test("a lost receipt or failed post-write read fences the affected reaction until a fresh review", () => {
  const gate = createReactionMutationGuard();
  const first = gate.begin(5);
  assert.ok(first);
  assert.deepEqual(gate.snapshot()[5], { pending: true, review: false, revision: 0 });
  assert.equal(gate.begin(5), null);
  assert.deepEqual(gate.review(), []);
  gate.finish(first, false);
  assert.deepEqual(gate.snapshot()[5], { pending: false, review: true, revision: 0 });
  assert.equal(gate.begin(5), null);

  const review = gate.review();
  assert.equal(review.length, 1);
  assert.deepEqual(gate.snapshot()[5], { pending: true, review: true, revision: 0 });
  assert.deepEqual(gate.review(), []);
  assert.equal(gate.begin(5), null);
  gate.finishReview(review, false);
  assert.equal(gate.begin(5), null);
  const nextReview = gate.review();
  gate.finishReview(review, true); // late result from a prior attempt
  assert.equal(gate.begin(5), null);
  gate.finishReview(nextReview, true);
  assert.deepEqual(gate.snapshot()[5], { pending: false, review: false, revision: 1 });
  const next = gate.begin(5);
  assert.ok(next);
  gate.finish(first, true); // prior toggle cannot unlock a later toggle
  assert.equal(gate.begin(5), null);
  gate.finish(next, true);
  assert.deepEqual(gate.snapshot()[5], { pending: false, review: false, revision: 2 });
});

test("another message stays usable and a review cannot clear its later uncertainty", () => {
  const gate = createReactionMutationGuard();
  const first = gate.begin(5), second = gate.begin(6);
  gate.finish(first, false);
  const review = gate.review();
  gate.finish(second, false);
  gate.finishReview(review, true);
  assert.ok(gate.begin(5));
  assert.equal(gate.begin(6), null);
  const newReview = gate.review();
  assert.equal(newReview.length, 1);
  assert.equal(newReview[0].messageId, 6);
  gate.finishReview(newReview, true);
  assert.ok(gate.begin(6));
});

test("a different conversation visit and invalid ids never share a pending toggle", () => {
  const old = createReactionMutationGuard(), next = createReactionMutationGuard();
  const first = old.begin(5);
  const current = next.begin(5);
  old.finish(first, false);
  next.finish(first, true);
  assert.equal(next.begin(5), null);
  next.finish(current, true);
  assert.ok(next.begin(5));
  for (const id of [0, -1, 1.5, NaN, Infinity]) assert.equal(next.begin(id), null);
});
