import assert from "node:assert/strict";
import test from "node:test";
import { groupPollResults } from "../src/groupPollResults.ts";

const opt = (position, label, votes) => ({position, label, votes});

test("zero votes result in no percentages, bars, or leader", () => {
  const result = groupPollResults("Pick a day", [opt(1, "Monday", 0), opt(2, "Tuesday", 0)]);
  assert.equal(result.totalLabel, "No votes yet");
  assert.deepEqual(result.rows.map(r => [r.share, r.shareLabel, r.lead]), [[0, null, null], [0, null, null]]);
  assert.equal(result.copyText, "Poll: Pick a day\nNo votes yet\n- Monday: 0 votes\n- Tuesday: 0 votes");
});

test("exact counts, independent rounded shares and a present lead", () => {
  const result = groupPollResults("Pick a day", [opt(1,"Monday", 2), opt(2,"Tuesday",1),opt(3,"Wednesday",0)]);
  assert.equal(result.totalLabel, "3 votes");
  assert.deepEqual(result.rows.map(r=>[r.votes,r.shareLabel,r.lead]), [[2,"67%","Leading"],[1,"33%",null],[0,"0%",null]]);
  assert.ok(Math.abs(result.rows[0].share-200/3)<1e-9);
  assert.equal(result.copyText, "Poll: Pick a day\n3 votes total (rounded shares)\n- Monday: 2 votes (67%) · Leading\n- Tuesday: 1 vote (33%)\n- Wednesday: 0 votes (0%)");
});

test("positive tied leaders are explicitly tied, not winners", () => {
  const result = groupPollResults("Decision?", [opt(1,"A",3), opt(2,"B",3), opt(3,"C",1)]);
  assert.deepEqual(result.rows.map(r=>r.lead), ["Tied for lead","Tied for lead",null]);
  assert.match(result.copyText, /A: 3 votes \(43%\) · Tied for lead\n- B: 3 votes \(43%\) · Tied for lead/);
  assert.doesNotMatch(result.copyText, /winner/i);
});

test("tiny partial percentages are not presented as none or all, with actual bar proportion", () => {
  const result = groupPollResults("Decision?", [opt(1,"A",1), opt(2,"B",999),opt(3,"C",0)]);
  assert.deepEqual(result.rows.map(r=>r.shareLabel),["<1%",">99%","0%"]);
  assert.ok(Math.abs(result.rows[0].share-.1)<1e-9);
  assert.ok(Math.abs(result.rows[1].share-99.9)<1e-9);
  const one=groupPollResults("Decision?",[opt(1,"A",0),opt(2,"B",1)]);
  assert.equal(one.totalLabel,"1 vote");
  assert.deepEqual(one.rows.map(r=>r.shareLabel),["0%","100%"]);
});

test("copy text retains Unicode labels but excludes extra viewer/voter identity fields", () => {
  const result = groupPollResults("部署の日程は？", [
    {...opt(1,"今日 🙂",2), mine:true, voter_ids:[99], email:"private@example.invalid"},
    opt(2,"明日",2)
  ]);
  assert.match(result.copyText, /部署の日程は？\n4 votes total/);
  assert.match(result.copyText, /今日 🙂: 2 votes \(50%\) · Tied for lead/);
  assert.doesNotMatch(JSON.stringify(result), /private@example|voter_ids|mine|\b99\b/);
});
