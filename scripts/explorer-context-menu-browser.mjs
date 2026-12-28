// Mounted keyboard Explorer + actual pointer spreadsheet menu regression.
// Requires esbuild, app dependencies, Playwright and Chromium. The workbook
// and all file/actions are synthetic; no server or real data is used.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { build }=require("esbuild"),{ chromium }=require("playwright"),XLSX=require("xlsx");
const opts={
  absWorkingDir:root,bundle:true,write:false,jsx:"automatic",target:"es2022",format:"esm",
  nodePaths:[dirname(dirname(require.resolve("react/package.json"))),dirname(dirname(require.resolve("xlsx")))],
  define:{"process.env.NODE_ENV":'"production"',"import.meta.env.BASE_URL":'"/"'},
};
const [app,worker]=await Promise.all([
  build({...opts,stdin:{resolveDir:root,loader:"jsx",contents:`
    import React,{useState} from "react";
    import {createRoot} from "react-dom/client";
    import {ChakraProvider} from "@chakra-ui/react";
    import FileTree from "./src/FileTree";
    import SpreadsheetView from "./src/Spreadsheet";
    import theme from "./src/theme";
    const file=(id,path)=>({id,path,workspace_id:1,doc_id:"fixture-"+id,kind:"text",size:0});
    const files=[file(1,"Folder/one.md"),file(2,"Folder/two.md")];
    const calls=window.calls=[];
    const record=(action)=>(value)=>calls.push([action,typeof value==="object"?value.path??"fixture":value]);
    function App(){
      const [collapsed,setCollapsed]=useState(new Set());
      return <ChakraProvider theme={theme}>
        {location.search==="?sheet"
          ?<SpreadsheetView file={{id:10,path:"Fixture.xlsx",kind:"binary",mime:"",workspace_id:1}}/>
          :<><FileTree files={files} workspaceId={1} rootName="Project"
            activeFileId={null} collapsed={collapsed} clipboard={null}
            onToggle={p=>setCollapsed(prev=>{const next=new Set(prev);if(next.has(p))next.delete(p);else next.add(p);return next;})}
            onOpen={record("open")} onDownload={record("download")} onDownloadMany={record("archive")}
            onDelete={record("delete")} onMove={record("move")} onTransfer={record("transfer")}
            onClipboardChange={record("clipboard")} onCreate={record("create")} onUpload={record("upload")}
            onUploadFolder={record("upload-folder")}/>
            <button>After files</button></>}
      </ChakraProvider>;
    }
    createRoot(document.querySelector("#root")).render(<App/>);`}}),
  build({...opts,entryPoints:["src/excelWorker.ts"]}),
]);
const workbook=XLSX.utils.book_new();
XLSX.utils.book_append_sheet(workbook,XLSX.utils.aoa_to_sheet([["Heading","Other"],["Fixture target","Untouched"]]),"Fixture");
const bytes=XLSX.write(workbook,{type:"buffer",bookType:"xlsx"});
const origin="https://menu.example.invalid";
const browser=await chromium.launch({headless:true,
  ...(process.env.NODARC_TEST_CHROMIUM?{executablePath:process.env.NODARC_TEST_CHROMIUM}:{})});
try {
  async function mount(sheet=false) {
    const context=await browser.newContext({viewport:{width:320,height:220},serviceWorkers:"block"});
    const requests=[];
    await context.route("**/*",route=>{
      const url=new URL(route.request().url());
      if(url.origin!==origin)return route.abort();
      if(route.request().method()!=="GET"){requests.push([route.request().method(),url.pathname]);return route.abort()}
      if(route.request().isNavigationRequest())return route.fulfill({
        contentType:"text/html",body:'<!doctype html><div id="root"></div><script type="module" src="/app.js"></script>'});
      if(url.pathname==="/app.js")return route.fulfill({contentType:"text/javascript",body:app.outputFiles[0].text});
      if(url.pathname==="/excelWorker")return route.fulfill({contentType:"text/javascript",body:worker.outputFiles[0].text});
      if(url.pathname==="/api/files/10/raw"){requests.push(["GET",url.pathname]);return route.fulfill({
        contentType:"application/octet-stream",headers:{"x-cortex-revision":"0"},body:bytes})}
      return route.abort();
    });
    const page=await context.newPage(),errors=[];
    page.on("pageerror",e=>errors.push(e.message));page.setDefaultTimeout(8000);
    await page.addInitScript(()=>Object.defineProperty(navigator,"clipboard",{value:{
      writeText:async value=>{window.copied=(window.copied||[]).concat(value)},readText:async()=>"",
    }}));
    await page.goto(origin+"/"+(sheet?"?sheet":""));
    return {page,context,requests,errors};
  }
  const explorer=await mount(),{page}=explorer;
  const group=page.getByRole("group",{name:"Project files"});
  const button=name=>group.getByRole("button",{name,exact:true});
  const menu=page.getByRole("menu",{name:"Context actions"});
  const item=name=>menu.getByRole("menuitem",{name,exact:true});
  const focused=async el=>assert.ok(await el.evaluate(node=>node===document.activeElement));
  const key=k=>page.keyboard.press(k);
  const calls=()=>page.evaluate(()=>window.calls);
  await button("Project").waitFor();
  await key("Tab");await key("Tab");await key("Tab");await focused(button("Project"));
  await key("Shift+F10");await focused(item("New File"));
  await key("ArrowDown");await focused(item("New Folder"));await key("Escape");
  assert.equal(await menu.count(),0);await focused(button("Project"));
  await key("ArrowDown");await focused(button("Folder"));
  await key("ContextMenu");await focused(item("New File"));
  await key("End");await focused(item("Delete"));
  // The destructive action is focused, never invoked by navigation. It is
  // visible even though the full folder menu exceeds the short viewport.
  assert.deepEqual(await calls(),[]);
  const box=await menu.boundingBox(),last=await item("Delete").boundingBox();
  assert.ok(box.y>=0&&box.y+box.height<=220&&last.y+last.height<=box.y+box.height+1);
  assert.ok(await menu.evaluate(el=>el.scrollTop)>0);
  await key("Escape");await focused(button("Folder"));
  await key("Shift+F10");await key("Tab");assert.equal(await menu.count(),0);
  await focused(page.getByRole("button",{name:"After files",exact:true}));
  await button("Folder").focus();await key("ArrowDown");await focused(button("one.md"));
  await key("Shift+F10");await key("End");await focused(item("Delete"));await key("ArrowUp");await focused(item("Download"));
  await key("Enter");assert.equal(await menu.count(),0);
  await page.waitForFunction(()=>document.activeElement?.textContent==="one.md");
  assert.deepEqual(await calls(),[["download","Folder/one.md"]]);
  await key("Shift+F10");await key("Home");await key("ArrowDown");await key("ArrowDown");await key("ArrowDown");
  await focused(item("Rename"));await key("Enter");
  const rename=group.getByRole("textbox");await rename.waitFor();
  await focused(rename);assert.equal(await rename.inputValue(),"one.md");
  await key("Escape");assert.equal(await rename.count(),0);
  assert.deepEqual(await calls(),[["download","Folder/one.md"]]);
  // Pointer-opened menu retains the existing direct mouse action.
  await button("two.md").click({button:"right"});await item("Download").click();
  assert.deepEqual(await calls(),[["download","Folder/one.md"],["download","Folder/two.md"]]);
  assert.deepEqual(explorer.requests,[]);assert.deepEqual(explorer.errors,[]);
  await explorer.context.close();

  const sheet=await mount(true),sheetMenu=sheet.page.getByRole("menu",{name:"Context actions"});
  const cell=sheet.page.getByRole("cell",{name:"Fixture target",exact:true});
  await cell.click({button:"right"});
  await sheetMenu.getByRole("menuitem",{name:"Copy",exact:true}).click();
  await sheet.page.waitForFunction(()=>window.copied?.length===1);
  assert.deepEqual(await sheet.page.evaluate(()=>window.copied),["Fixture target"]);
  // Native activation on a focused menu item must not bubble to the grid's
  // own Enter-to-edit shortcut, including through the React portal.
  await cell.click({button:"right"});
  await sheetMenu.getByRole("menuitem",{name:"Copy",exact:true}).focus();
  await sheet.page.keyboard.press("Enter");
  await sheet.page.waitForFunction(()=>window.copied?.length===2);
  assert.equal(await sheet.page.getByRole("button",{name:"Save",exact:true}).isDisabled(),true);
  assert.equal(await cell.textContent(),"Fixture target");
  assert.deepEqual(sheet.requests,[["GET","/api/files/10/raw"]]);assert.deepEqual(sheet.errors,[]);
  await sheet.context.close();
  console.log("Passed: native Explorer context keys, bounded action scroll, explicit Rename/Download and mounted spreadsheet pointer/portal activation.");
} finally {await browser.close()}
