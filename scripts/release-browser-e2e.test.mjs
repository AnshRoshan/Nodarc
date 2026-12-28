import assert from "node:assert/strict";
import test from "node:test";
import { fullContainerId, fullImageId, localEndpoint, disposableContainerArgs, relayArgs, cleanupArgs, sameLocalOrigin } from "./release-browser-e2e.mjs";
const container="1".repeat(64), image="sha256:"+"2".repeat(64);
test("disposable image invocation never pulls, mounts, publishes or attaches an external network", () => {
  assert.deepEqual(disposableContainerArgs(image),["create","--pull=never","--network","none","-e","ADMIN_PASSWORD","-e","ADMIN_USERNAME=cortex-release-fixture","-e","DOMAIN=http://127.0.0.1:8080",image]);
  assert.equal(fullImageId(image),true);
  assert.equal(fullImageId("nodarc:local"),false);
  assert.throws(()=>disposableContainerArgs("nodarc:local"));
  assert.deepEqual(relayArgs(container),["exec","-i",container,"nc","127.0.0.1","8080"]);
  assert.deepEqual(cleanupArgs(container),["rm","-f","-v",container]);
  for(const bad of ["","1","another-container","--all","X".repeat(64)]) {
    assert.equal(fullContainerId(bad),false);
    assert.throws(()=>relayArgs(bad));
    assert.throws(()=>cleanupArgs(bad));
  }
});
test("only checked local Unix Docker endpoint accepted; explicit context takes precedence",()=>{
  const fakeDocker=args=>args[1]==="show"?"fixture":"unix:///tmp/fixture.sock";
  assert.equal(localEndpoint({},fakeDocker),"unix:///tmp/fixture.sock");
  assert.equal(localEndpoint({DOCKER_HOST:"unix:///tmp/custom.sock"},()=>{throw Error()}),"unix:///tmp/custom.sock");
  assert.equal(localEndpoint({DOCKER_HOST:"tcp://remote.example:2375",DOCKER_CONTEXT:"fixture"},fakeDocker),"unix:///tmp/fixture.sock");
  for(const bad of ["tcp://127.0.0.1:2375","ssh://remote.example","unix://relative","unix:///tmp/x\nother"])
    assert.throws(()=>localEndpoint({DOCKER_HOST:bad},fakeDocker));
});
test("page requests are restricted to the fixture origin and same-host WebSocket",()=>{
  const local="http://127.0.0.1:43210";
  for(const yes of [local,local+"/api/me","ws://127.0.0.1:43210/api/socket/id","blob:"+local+"/fixture"])
    assert.equal(sameLocalOrigin(yes,local),true);
  for(const no of ["https://example.invalid","http://127.0.0.1:43211","http://localhost:43210","ws://example.invalid","https://127.0.0.1:43210","not-url"])
    assert.equal(sameLocalOrigin(no,local),false);
});
