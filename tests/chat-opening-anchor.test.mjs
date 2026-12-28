import assert from "node:assert/strict";
import test from "node:test";
import { openingReadBoundary, firstNewLoadedMessage } from "../src/chatOpeningAnchor.ts";

const summary=(last_id,unread)=>({last_id,unread});
const row=(id,email="peer@example.invalid")=>({id,email});
const me="owner@example.invalid";

test("only a known finite pre-existing marker with a positive newer accepted summary is admitted", () => {
  assert.deepEqual(openingReadBoundary(10,summary(20,3)),{readThrough:10,latest:20});
  assert.deepEqual(openingReadBoundary(0,summary(1,1)),{readThrough:0,latest:1});
  for(const [marker,value] of [
    [undefined,summary(20,3)],[NaN,summary(20,3)],[-1,summary(20,3)],
    [1.5,summary(20,3)],[20,summary(20,3)],[21,summary(20,3)],
    [10,summary(20,0)],[10,summary(20,-1)],[10,summary(20,0.5)],
    [10,summary(Infinity,3)],[10,null]
  ])assert.equal(openingReadBoundary(marker,value),null);
});

test("capture the first other-sender row above that exact marker, not own messages", () => {
  const boundary=openingReadBoundary(10,summary(15,3));
  const rows=[row(8),row(10),row(11,me),row(12),row(13,me),row(14),row(15),row(16)];
  assert.equal(firstNewLoadedMessage(boundary,rows,me),12);
  assert.equal(firstNewLoadedMessage(boundary,[row(10),row(11,me),row(15,me)],me),null);
});

test("an unseen/deleted/rotated overview tail, unknown marker or no qualifying loaded row hides the anchor", () => {
  const boundary=openingReadBoundary(10,summary(15,3));
  for(const rows of [[row(11),row(14)], [row(16),row(17)], [], [row(15,me),row(16)]])
    assert.equal(firstNewLoadedMessage(boundary,rows,me),null);
  assert.equal(firstNewLoadedMessage(null,[row(11),row(15)],me),null);
});

test("the result is explicitly only within the loaded recent window and at or before the accepted overview tail", () => {
  const boundary=openingReadBoundary(10,summary(1000,100));
  assert.equal(firstNewLoadedMessage(boundary,[row(701),row(702),row(1000),row(1001)],me),701);
  assert.equal(firstNewLoadedMessage(boundary,[row(701,me),row(1000,me),row(1001)],me),null);
});
