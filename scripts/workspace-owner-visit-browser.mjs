// Opt-in mounted ownership dialog check. Only synthetic in-memory state and
// intercepted same-origin requests; no real accounts or workspace mutations.
// NODE_PATH: application dependencies, esbuild, Playwright Core.
// NODARC_TEST_CHROMIUM: local Chromium binary.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require=createRequire(import.meta.url);
const root=resolve(dirname(fileURLToPath(import.meta.url)),"..");
const {build}=require("esbuild");
const {chromium}=require("playwright-core");
const {outputFiles}=await build({
  absWorkingDir:root,bundle:true,write:false,jsx:"automatic",target:"es2022",
  nodePaths:[dirname(dirname(require.resolve("react/package.json")))],
  define:{"process.env.NODE_ENV":'"production"'},
  stdin:{loader:"jsx",resolveDir:root,contents:`
    import { createRoot } from "react-dom/client";
    import { ChakraProvider } from "@chakra-ui/react";
    import WorkspaceOwnerDialog from "./src/WorkspaceOwnerDialog";
    createRoot(document.getElementById("root")).render(
      <ChakraProvider><WorkspaceOwnerDialog
        scope={{orgId:7,groupId:8,workspaceId:9,actorId:1,actorEmail:"owner@example.invalid",actorRole:"user"}}
        onClose={()=>{}} onRefresh={()=>{}} /></ChakraProvider>);
  `},
});
const browser=await chromium.launch({headless:true,executablePath:process.env.NODARC_TEST_CHROMIUM});
try {
  const page=await browser.newPage({viewport:{width:390,height:844},serviceWorkers:"block"});
  const origin="https://handoff.example.invalid";
  const roster=[
    {id:1,email:"owner@example.invalid",name:"Owner",role:"user"},
    {id:2,email:"recipient@example.invalid",name:"Recipient",role:"user"},
    {id:4,email:"admin@example.invalid",name:"Administrator",role:"admin"},
    {id:5,email:"group-owner@example.invalid",name:"Group Owner",role:"user"},
  ];
  const group={id:8,org_id:7,name:"Team",scope:"group",created_by:5};
  const project={id:9,group_id:8,created_by:1,name:"Documents",slug:"documents"};
  const writes=[],errors=[];
  let actor=roster[0],switchOnDetail=true,failRead=false,loseReceipt=false;
  page.setDefaultTimeout(12000);
  page.on("pageerror",error=>errors.push(error.message));
  await page.route("**/*",async route=>{
    const request=route.request(),url=new URL(request.url());
    if(url.origin!==origin)throw Error("Unexpected external request");
    if(url.pathname==="/")return route.fulfill({contentType:"text/html",body:'<!doctype html><div id="root"></div>'});
    if(request.method()==="GET"){
      if(url.pathname==="/api/me")return route.fulfill({json:actor});
      if(url.pathname==="/api/org")return route.fulfill({json:{org:{id:7},groups:[group],workspaces:[project],members:roster,isOwner:false}});
      if(url.pathname==="/api/groups/8"){
        if(switchOnDetail){switchOnDetail=false;actor=roster[2];}
        if(failRead)return route.fulfill({status:503});
        return route.fulfill({json:{group,workspaces:[project],member_ids:[1,2,5]}});
      }
    }
    if(url.pathname==="/api/workspaces/9/owner"&&request.method()==="POST"){
      const body=request.postDataJSON();writes.push(body);project.created_by=body.user_id;
      if(loseReceipt){failRead=true;return route.abort("failed");}
      return route.fulfill({json:{ok:true}});
    }
    throw Error("Unexpected fixture request: "+request.method()+" "+url.pathname);
  });
  await page.goto(origin);
  await page.addScriptTag({content:outputFiles[0].text});
  const reload=page.getByRole("button",{name:"Refresh workspace",exact:true});
  const candidate=page.getByRole("combobox",{name:"New workspace owner"});
  const review=page.getByRole("button",{name:"Review transfer",exact:true});
  const confirm=page.getByRole("button",{name:"Transfer ownership",exact:true});
  const failedRead=page.getByText("Workspace access or ownership could not be verified. Refresh and try again.",{exact:true});
  const stale=page.getByText("Ownership or eligible members changed. Review the current workspace and confirm again.",{exact:true});
  const uncertainty=page.getByText("Ownership change not confirmed. Review the current owner before trying again.",{exact:true});

  // Session switch during the first roster read exposes no old review.
  await failedRead.waitFor();assert.equal(await candidate.count(),0);assert.deepEqual(writes,[]);
  actor=roster[0];await reload.click();await candidate.waitFor();
  await candidate.selectOption("2");await review.click();await confirm.waitFor();
  assert.deepEqual(writes,[]);
  // Switch to another authorized manager during confirmation's fresh proof.
  switchOnDetail=true;await confirm.click();await stale.waitFor();await failedRead.waitFor();
  assert.equal(await candidate.count(),0);assert.deepEqual(writes,[]);
  actor=roster[0];await reload.click();await candidate.waitFor();

  // A legitimate handoff commits but its response and subsequent read are lost.
  await candidate.selectOption("2");await review.click();await confirm.waitFor();
  loseReceipt=true;await confirm.click();await uncertainty.waitFor();await failedRead.waitFor();
  assert.deepEqual(writes,[{user_id:2,expected_owner_id:1,expected_group_id:8}]);
  assert.equal(await candidate.count(),0);
  // An explicit inspection while reads still fail must not replay and must
  // retain the uncertain-write warning until the visit ends or a new review.
  await reload.click();await failedRead.waitFor();await uncertainty.waitFor();
  assert.equal(writes.length,1);
  failRead=false;await reload.click();
  await page.getByText("Current owner: Recipient (recipient@example.invalid)",{exact:true}).waitFor();
  await page.getByText("You no longer manage this workspace.",{exact:true}).waitFor();
  assert.equal(await candidate.count(),0);assert.equal(writes.length,1);assert.deepEqual(errors,[]);
  console.log("PASS: mounted mobile owner dialog refuses stale session review/handoff, preserves lost-receipt notice across read failure, and inspects the current owner without replay.");
} finally {await browser.close()}
