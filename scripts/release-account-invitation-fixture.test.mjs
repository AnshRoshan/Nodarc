import assert from "node:assert/strict";
import test from "node:test";
import { isPrivateAccountInvite } from "./release-account-invitation-fixture.mjs";

test("the browser fixture transfers only a canonical invite at the disposable origin",()=>{
  const origin="http://127.0.0.1:41234", token="a".repeat(64);
  assert.ok(isPrivateAccountInvite(origin+"/#invite="+token,origin));
  for (const link of [
    undefined, "", origin+"/", origin+"/other#invite="+token,
    origin+"/?token=1#invite="+token, origin+"/#invite="+token+"\n",
    origin+"/#invite="+token.toUpperCase(), origin+"/#invite="+token.slice(1),
    "http://127.0.0.1:41235/#invite="+token, "https://example.invalid/#invite="+token,
  ])assert.equal(isPrivateAccountInvite(link,origin),false);
});
