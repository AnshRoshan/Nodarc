import test from "node:test";
import assert from "node:assert/strict";
import { EMPTY_MATCH_FILTERS, fetchedSenderLabels, filterFetchedMatches, searchTimestamp } from "../src/chatSearchFilters.ts";

const hit = (id, author, created_at) => ({ id, author, created_at, edited_at:null, excerpt:"fixture", excerpt_before:false, excerpt_after:false });
const local = (y,m,d,h=0,min=0,s=0) => new Date(y,m-1,d,h,min,s).getTime()/1000;
const ids = (hits, filters) => filterFetchedMatches(hits,{...EMPTY_MATCH_FILTERS,...filters}).results.map(h => h.id);

test("groups exact display labels only, includes former/member labels and preserves candidate order", () => {
  const rows=[hit(9,"Alex",1),hit(8,"alex",2),hit(7,"Alex",3),hit(6,"Former member",4),hit(5,"",5),hit(4,"Member",6)];
  assert.deepEqual(new Set(fetchedSenderLabels(rows)),new Set(["Alex","alex","Former member","Member"]));
  assert.deepEqual(ids(rows,{sender:"Alex"}),[9,7]);
  assert.deepEqual(ids(rows,{sender:"alex"}),[8]);
  assert.deepEqual(ids(rows,{sender:"Member"}),[5,4]);
  assert.deepEqual(ids(rows,{sender:"Former member"}),[6]);
  assert.deepEqual(ids(rows,{sender:"unseen"}),[]);
  assert.deepEqual(ids(rows,{}),[9,8,7,6,5,4]);
  assert.equal(rows.length,6);
});

test("local day filtering includes both endpoints across a DST boundary without touching invalid dates", () => {
  process.env.TZ="America/New_York";
  const rows=[hit(5,"Alex",local(2024,3,11)),hit(4,"Alex",local(2024,3,10,23,59,59)),
    hit(3,"Bob",local(2024,3,10)),hit(2,"Alex",local(2024,3,9,23,59,59)),
    hit(1,"Alex",Number.MAX_SAFE_INTEGER)];
  assert.equal(local(2024,3,11)-local(2024,3,10),23*3600);
  assert.deepEqual(ids(rows,{from:"2024-03-10",through:"2024-03-10"}),[4,3]);
  assert.deepEqual(ids(rows,{sender:"Alex",through:"2024-03-10"}),[4,2]);
  assert.deepEqual(ids(rows,{from:"2024-03-10"}),[5,4,3]);
  assert.deepEqual(ids(rows,{}),[5,4,3,2,1]);
  assert.equal(searchTimestamp(Number.MAX_SAFE_INTEGER),null);
  assert.equal(searchTimestamp(-1),null);
  assert.equal(searchTimestamp(rows[2].created_at).iso,"2024-03-10T05:00:00.000Z");
});

test("invalid and reversed dates are explicit, valid leap dates are accepted", () => {
  for (const date of ["2025-02-29","2024-02-30","2024-00-03","2024-03-0","0000-01-01"]) {
    const result=filterFetchedMatches([hit(1,"Alex",0)],{...EMPTY_MATCH_FILTERS,from:date});
    assert.match(result.error,/valid calendar dates/);
    assert.deepEqual(result.results,[]);
  }
  assert.match(filterFetchedMatches([],{...EMPTY_MATCH_FILTERS,from:"2024-03-01",through:"2024-02-29"}).error,/start date/);
  assert.equal(filterFetchedMatches([],{...EMPTY_MATCH_FILTERS,from:"2024-02-29",through:"2024-02-29"}).error,null);
});
