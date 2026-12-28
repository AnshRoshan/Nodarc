import test from "node:test";
import assert from "node:assert/strict";
import { EMPTY_ACCOUNT_FILTER, filterAccountDirectory } from "../src/accountDirectory.ts";

const row=(id,email,name,role,org_id,org_name)=>Object.freeze({id,email,name,role,org_id,org_name});
const accounts=Object.freeze([
  row(1,"sam-one","Sam","user",10,"Team"),
  row(2,"sam-two","Sam","admin",10,"Team"),
  row(3,"sam-other","Sam","user",20,"Team"),
  row(4,"a[b]+*","Renée","admin",null,null),
  row(5,"member","New member","user",20,"Team"),
]);
const filtered=changes=>filterAccountDirectory(accounts,{...EMPTY_ACCOUNT_FILTER,...changes});

test("literal case-insensitive name or login search distinguishes same-name accounts",()=>{
  assert.deepEqual(filtered({query:"  SAM "}).map(r=>r.id),[1,2,3]);
  assert.deepEqual(filtered({query:"sam-two"}),[accounts[1]]);
  assert.deepEqual(filtered({query:"RENÉE"}),[accounts[3]]);
  assert.deepEqual(filtered({query:"a[b]+*"}),[accounts[3]]);
  assert.deepEqual(filtered({query:".*"}),[]);
  assert.deepEqual(filtered({query:"  "}),accounts);
});
test("role and organization filters compose with search; organization names are not identifiers",()=>{
  assert.deepEqual(filtered({query:"sam",role:"admin"}),[accounts[1]]);
  assert.deepEqual(filtered({query:"sam",role:"user",organization:20}),[accounts[2]]);
  assert.deepEqual(filtered({organization:10}),[accounts[0],accounts[1]]);
  assert.deepEqual(filtered({organization:"unassigned",role:"admin"}),[accounts[3]]);
  assert.deepEqual(filtered({organization:"unassigned",role:"user"}),[]);
  assert.deepEqual(filtered({organization:999}),[]);
});
test("filtering preserves exact objects, stable list order and original authorized records",()=>{
  const all=filtered({});
  assert.equal(all[3],accounts[3]);
  const shown=filtered({role:"user"});
  assert.equal(shown[1],accounts[2]);assert.deepEqual(shown.map(x=>x.id),[1,3,5]);
  assert.deepEqual(accounts.map(x=>x.id),[1,2,3,4,5]);
  assert.deepEqual(filterAccountDirectory([],EMPTY_ACCOUNT_FILTER),[]);
});
