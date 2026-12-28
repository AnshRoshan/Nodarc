// Opt-in mounted selected-enrollment review; NODE_PATH: app deps, esbuild,
// Playwright Core; NODARC_TEST_CHROMIUM: local Chromium binary. Synthetic
// roster and group requests only, using the actual membership dialog.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const require=createRequire(import.meta.url),root=resolve(dirname(fileURLToPath(import.meta.url)),"..");
const {build}=require("esbuild"),{chromium}=require("playwright-core");
const packages=dirname(dirname(require.resolve("react/package.json")));
const {outputFiles}=await build({
  absWorkingDir:root,bundle:true,write:false,jsx:"automatic",target:"es2022",nodePaths:[packages],
  define:{"process.env.NODE_ENV":'"production"'},
  stdin:{loader:"jsx",resolveDir:root,contents:`
    import {createRoot} from "react-dom/client";import {ChakraProvider} from "@chakra-ui/react";
    import Dialog from "./src/GroupMembershipDialog";
    createRoot(document.getElementById("root")).render(
      <ChakraProvider><Dialog groupName="Team" groupScope="group"
        scope={{groupId:7,orgId:5,actorEmail:"manager@example.invalid",actorRole:"user"}}
        onChanged={()=>{}} onClose={()=>{}} onLeft={()=>{}} /></ChakraProvider>);
  `},
});
const browser=await chromium.launch({headless:true,executablePath:process.env.NODARC_TEST_CHROMIUM});
try {
  const page=await browser.newPage({viewport:{width:390,height:844},serviceWorkers:"block"});
  const origin="https://team.example.invalid",errors=[],changes=[];
  page.setDefaultTimeout(12000);page.on("pageerror",error=>errors.push(error.message));
  const people=[
    {id:1,name:"Owner",email:"manager@example.invalid",role:"user"},
    {id:2,name:"Alex",email:"amy@example.invalid",role:"user"},
    {id:3,name:"Alex",email:"alex@example.invalid",role:"user"},
    {id:4,name:"Casey",email:"casey@example.invalid",role:"user"},
    {id:5,name:"Dana",email:"dana@example.invalid",role:"admin"},
    {id:6,name:"Eli",email:"eli@example.invalid",role:"user"},
    {id:7,name:"Fran",email:"fran@example.invalid",role:"user"},
  ];
  const group={id:7,org_id:5,scope:"group",name:"Team",created_by:1},enrolled=[1];
  let failId=null, switchAfterId=null, actor=people[0];
  await page.route("**/*",async route=>{
    const request=route.request(),url=new URL(request.url());
    if(url.origin!==origin)throw Error("Unexpected external request");
    if(url.pathname==="/")return route.fulfill({contentType:"text/html",body:'<!doctype html><div id="root"></div>'});
    if(request.method()==="GET"){
      if(url.pathname==="/api/me")return route.fulfill({json:actor});
      if(url.pathname==="/api/org")return route.fulfill({json:{org:{id:5},groups:[group],members:people,workspaces:[],isOwner:false}});
      if(url.pathname==="/api/groups/7")return route.fulfill({json:{group,member_ids:enrolled,workspaces:[]}});
      if(url.pathname==="/api/groups/7/purpose")return route.fulfill({json:{group_id:7,org_id:5,scope:"group",purpose:"",can_manage:true}});
      if(url.pathname==="/api/groups/7/audience")return route.fulfill({status:503});
    }
    if(url.pathname==="/api/groups/7/members"&&request.method()==="POST"){
      const {user_id}=request.postDataJSON();changes.push(user_id);
      if(user_id===failId)return route.fulfill({status:503});
      enrolled.push(user_id);
      if(user_id===switchAfterId) actor=people[4]; // another eligible organization manager
      return route.fulfill({json:{ok:true}});
    }
    throw Error("Unexpected fixture request: "+request.method()+" "+url.pathname);
  });
  await page.goto(origin);await page.addScriptTag({content:outputFiles[0].text});
  const checkbox=(label)=>page.getByRole("checkbox",{name:`Select ${label} for direct membership`,exact:true});
  const amy=()=>checkbox("Alex (amy@example.invalid)"),alex=()=>checkbox("Alex (alex@example.invalid)");
  const casey=()=>checkbox("Casey (casey@example.invalid)"),dana=()=>checkbox("Dana (dana@example.invalid)");
  const renamed=()=>checkbox("Renamed (alex@example.invalid)");
  const search=page.getByRole("textbox",{name:"Search people"}), start=page.getByRole("button",{name:"Select accounts to add",exact:true});
  const review=page.getByRole("button",{name:"Review selected accounts",exact:true});
  const commit=page.getByRole("button",{name:"Add selected",exact:true}),list=page.getByRole("list",{name:"Accounts to add"});
  const cancel=page.getByRole("button",{name:"Cancel",exact:true});
  const choose=async box=>{await box.press("Space");assert.equal(await box.isChecked(),true)};
  // Chakra renders a visually hidden input inside its clickable label.
  await start.click();await amy().locator("..").click();assert.equal(await amy().isChecked(),true);
  await search.fill("casey@");assert.equal(await amy().count(),0);await choose(casey());
  await page.getByText("2 selected for direct membership",{exact:true}).waitFor();
  await search.fill("");assert.equal(await amy().isChecked(),true);assert.equal(await casey().isChecked(),true);
  await review.click();await list.waitFor();
  assert.deepEqual(await list.getByRole("listitem").allTextContents(),["Alex (amy@example.invalid)","Casey (casey@example.invalid)"]);
  assert.deepEqual(changes,[]);await cancel.click();await review.waitFor();
  assert.equal(await amy().isChecked(),true);assert.equal(await casey().isChecked(),true);
  await page.getByRole("button",{name:"Clear selection",exact:true}).click();
  assert.equal(await amy().isChecked(),false);assert.equal(await review.isDisabled(),true);
  await page.getByRole("button",{name:"Stop selecting",exact:true}).click();
  await page.getByRole("button",{name:"Add everyone (6 left)",exact:true}).waitFor();
  await page.getByRole("button",{name:"Refresh invitations",exact:true}).waitFor();

  await start.click();await choose(amy());await choose(alex());await review.click();
  people[2].name="Renamed";await commit.click();
  await page.getByText("Membership changed. Refresh and confirm again.",{exact:true}).waitFor();
  await start.waitFor();assert.deepEqual(changes,[]);

  await start.click();await choose(amy());await choose(renamed());await choose(casey());await review.click();
  failId=3;await commit.click();
  await page.getByText("Some additions may have completed. Refresh membership before trying again.",{exact:true}).waitFor();
  await start.waitFor();assert.deepEqual(changes,[2,3]);assert.deepEqual(enrolled,[1,2]);
  assert.equal(await page.getByRole("button",{name:"Remove Alex (amy@example.invalid)",exact:true}).count(),1);

  failId=null;await start.click();await choose(casey());await choose(dana());await review.click();
  assert.deepEqual(await list.getByRole("listitem").allTextContents(),["Casey (casey@example.invalid)","Dana (dana@example.invalid)"]);
  await commit.click();await page.getByText("Members added.",{exact:true}).waitFor();
  await page.getByRole("button",{name:"Add everyone (3 left)",exact:true}).waitFor();
  assert.deepEqual(changes,[2,3,4,5]);assert.deepEqual(enrolled,[1,2,4,5]);assert.deepEqual(errors,[]);
  // After one successful addition another manager's session becomes live.
  // The original reviewed batch stops, and its partial notice survives a
  // failed current-scope roster refresh. It must not add Eli or Fran.
  await start.click();await choose(renamed());await choose(checkbox("Eli (eli@example.invalid)"));await choose(checkbox("Fran (fran@example.invalid)"));
  await review.click();switchAfterId=3;await commit.click();
  await page.getByText("Some additions may have completed. Refresh membership before trying again. Group access is unavailable.",{exact:true}).waitFor();
  assert.deepEqual(changes,[2,3,4,5,3]);assert.deepEqual(enrolled,[1,2,4,5,3]);
  await page.getByRole("button",{name:"Try again",exact:true}).click();
  await page.getByText("Group access is unavailable.",{exact:true}).waitFor();
  assert.deepEqual(changes,[2,3,4,5,3]);assert.deepEqual(errors,[]);
  console.log("PASS: mounted mobile selective enrollment, cross-search selection, precise review/cancel, stale refusal, partial stop, exact successful subset and session-switch stop.");
} finally {await browser.close()}
