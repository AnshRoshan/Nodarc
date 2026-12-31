import test from "node:test";
import assert from "node:assert/strict";
import {OwnerRestoreSelection} from "../src/ownerRestoreSelection.ts";

const scope=()=>Object.freeze({ownerEmail:"synthetic-owner"});
const file=()=>new File([new Uint8Array([1,2,3])],"fictional.zip");

test("a review only consumes the exact locally selected file once, after an explicit picker",()=>{
  const fence=new OwnerRestoreSelection(), a=scope(), selected=file(), equivalent=file();
  fence.enter(a);
  assert.equal(fence.select(a,selected),null);
  assert.equal(fence.beginPicker(a),true);
  const review=fence.select(a,selected);
  assert.equal(review.file,selected);
  assert.equal(fence.beginPicker(a),false);
  assert.equal(fence.select(a,equivalent),null);
  assert.equal(fence.consume({scope:a,file:equivalent}),null);
  assert.equal(fence.consume({...review}),null);
  assert.equal(fence.consume(review),selected);
  assert.equal(fence.consume(review),null);
});
test("cancel and A to B to A current scope changes cannot revive a captured review or picker",()=>{
  const fence=new OwnerRestoreSelection(),a=scope(),b=scope(),newA=scope(),selected=file();
  fence.enter(a);assert.equal(fence.beginPicker(a),true);
  fence.enter(b);fence.enter(newA);
  assert.equal(fence.select(a,selected),null);
  assert.equal(fence.select(newA,selected),null);
  assert.equal(fence.beginPicker(newA),true);
  const review=fence.select(newA,selected);
  fence.enter(null);fence.enter(scope());
  assert.equal(fence.consume(review),null);
  assert.equal(fence.cancel(review),false);
  const fresh=scope();fence.enter(fresh);fence.beginPicker(fresh);
  const freshReview=fence.select(fresh,selected);
  assert.equal(fence.cancel(freshReview),true);
  assert.equal(fence.consume(freshReview),null);
  assert.equal(fence.beginPicker(fresh),true);
});
