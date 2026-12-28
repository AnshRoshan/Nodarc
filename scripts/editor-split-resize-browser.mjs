// Manual mounted EditorPane and real spreadsheet worker regression.
// NODE_PATH=<browser test modules> NODARC_TEST_CHROMIUM=<installed Chromium>
// node scripts/editor-split-resize-browser.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require=createRequire(import.meta.url);
const {build}=require("esbuild"), {chromium}=require("playwright"), XLSX=require("xlsx");
const root=resolve(dirname(fileURLToPath(import.meta.url)),"..");
const options={absWorkingDir:root,bundle:true,write:false,platform:"browser",format:"esm",jsx:"automatic",target:"es2022",
  nodePaths:[dirname(dirname(require.resolve("react/package.json")))],
  define:{"process.env.NODE_ENV":'"production"',"import.meta.env.BASE_URL":'"/"'}};
const [app,worker]=await Promise.all([
  build({...options,stdin:{resolveDir:root,loader:"jsx",contents:`
    import React from "react";import {createRoot} from "react-dom/client";
    import {ChakraProvider,Flex} from "@chakra-ui/react";
    import EditorPane from "./src/EditorPane";import theme from "./src/theme";
    const files=["Left.xlsx","Right.xlsx"].map((path,i)=>({id:i+1,path,kind:"binary",workspace_id:1,doc_id:"sheet-"+i,size:50,mime:""}));
    const groups=files.map(file=>({files:[file],activeFileId:file.id}));
    window.actions=[];
    function App(){
      const [focused,setFocused]=React.useState(0);
      return <ChakraProvider theme={theme}><Flex direction="column" h="100vh" minW={0}>
        <EditorPane groups={groups} workspaceFiles={files} focused={focused}
          userLabel="Fixture" canManage={true} recents={[]} settingsActive={false}
          onFocusGroup={setFocused} sidebarOpen onToggleSidebar={()=>{}}
          onSelectTab={(...args)=>window.actions.push(["select",...args])}
          onCloseTab={(...args)=>window.actions.push(["close",...args])}/>
      </Flex></ChakraProvider>;
    }
    createRoot(document.querySelector("main")).render(<App/>);`},
    plugins:[{name:"isolated-surfaces",setup(b){
      // Keep the actual EditorPane and spreadsheet editor/worker. The
      // unrelated text, HTML and canvas surfaces are inert in this fixture.
      b.onResolve({filter:/^(\.\/configuredMonacoEditor|\.\/(editorThemes|rustpad|HtmlPreview|BinaryView|LargeTextPreview|Whiteboard|MarkdownPreview))$/},
        a=>({path:a.path,namespace:"fixture"}));
      b.onLoad({filter:/.*/,namespace:"fixture"},a=>({resolveDir:root,loader:"jsx",contents:
        a.path==="./BinaryView"?'import React from "react";import Spreadsheet from "./src/Spreadsheet";export default function View({file}){return <Spreadsheet file={file}/>;}'
        :a.path==="./editorThemes"?'export const useEditorThemeId=()=>["default"];export const registerThemes=()=>{};export const resolveMonacoTheme=()=>"vs"'
        :a.path==="./rustpad"?"export default class Rustpad {constructor(){throw Error('Unexpected socket')}}"
        :"export default function InertSurface(){return null}"
      }));
    }}]}),
  build({...options,entryPoints:["src/excelWorker.ts"]}),
]);
const bytes=name=>{
  const book=XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet([["Title"],[name]]),"Sheet");
  return XLSX.write(book,{type:"buffer",bookType:"xlsx"});
};
const data=new Map([[1,bytes("Original left")],[2,bytes("Original right")]]);
const browser=await chromium.launch({headless:true,
  ...(process.env.NODARC_TEST_CHROMIUM?{executablePath:process.env.NODARC_TEST_CHROMIUM}:{})});
try{
  const page=await browser.newPage({viewport:{width:1280,height:840},serviceWorkers:"block"});
  const origin="https://split.example.invalid",io=[],errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",r=>{
    const url=new URL(r.request().url()),method=r.request().method();
    if(url.origin!==origin)return r.abort();
    if(url.pathname==="/")return r.fulfill({contentType:"text/html",body:'<!doctype html><main></main><script type="module" src="/app.js"></script>'});
    if(url.pathname==="/app.js")return r.fulfill({contentType:"application/javascript",body:app.outputFiles[0].text});
    if(url.pathname==="/excelWorker")return r.fulfill({contentType:"application/javascript",body:worker.outputFiles[0].text});
    const match=/^\/api\/files\/(1|2)\/raw$/.exec(url.pathname);
    if(url.pathname.startsWith("/api/"))io.push([method,url.pathname]);
    if(match&&method==="GET")return r.fulfill({contentType:"application/octet-stream",body:data.get(Number(match[1])),headers:{"X-Cortex-Revision":"4"}});
    return r.fulfill({status:404,body:""});
  });
  await page.routeWebSocket("**/*",ws=>ws.close());
  await page.goto(origin);
  const left=page.locator('[data-editor-group="0"]'),right=page.locator('[data-editor-group="1"]');
  const divider=page.getByRole("separator",{name:"Resize editor panes"});
  await divider.waitFor();
  const value=async expected=>{
    assert.equal(await divider.getAttribute("aria-valuenow"),String(expected));
    const fraction=await divider.evaluate(el=>el.previousElementSibling.getBoundingClientRect().width/el.parentElement.getBoundingClientRect().width);
    assert.ok(Math.abs(fraction-expected/100)<0.015,`left pane fraction ${fraction}, expected ${expected/100}`);
  };
  const change=async(group,oldText,newText)=>{
    await group.getByRole("cell",{name:oldText,exact:true}).click();
    await group.getByRole("textbox",{name:"Formula bar"}).fill(newText);
    await group.getByRole("cell",{name:newText,exact:true}).waitFor();
  };
  await change(left,"Original left","Unsaved left");
  await change(right,"Original right","Unsaved right");
  const before=io.slice();
  assert.deepEqual(before.sort(),[["GET","/api/files/1/raw"],["GET","/api/files/2/raw"]]);
  const leftCell=await left.getByRole("cell",{name:"Unsaved left",exact:true}).elementHandle();
  const rightCell=await right.getByRole("cell",{name:"Unsaved right",exact:true}).elementHandle();
  assert.equal(await divider.getAttribute("aria-orientation"),"vertical");
  assert.equal(await divider.getAttribute("aria-valuemin"),"20");
  assert.equal(await divider.getAttribute("aria-valuemax"),"80");
  assert.equal(await divider.getAttribute("aria-controls"),await left.getAttribute("id"));
  assert.equal(await divider.getAttribute("tabindex"),"0");
  // It is reachable by ordinary keyboard focus traversal, not just script focus.
  await right.getByRole("button",{name:"Right.xlsx",exact:true}).focus();
  await page.keyboard.press("Shift+Tab");
  assert.ok(await divider.evaluate(el=>el===document.activeElement));
  assert.equal(await divider.evaluate(el=>getComputedStyle(el).outlineStyle),"solid");
  await value(50);
  for(const [key,expected] of [["ArrowLeft",45],["ArrowRight",50],["Home",20],["ArrowLeft",20],["End",80],["ArrowRight",80],["ArrowDown",80]]){
    await page.keyboard.press(key);await value(expected);
    assert.ok(await divider.evaluate(el=>el===document.activeElement));
  }
  await page.keyboard.press("Home");await value(20);
  // Real pointer drag is still the same ratio update, including the clamp.
  const mouseDrag=async fraction=>{
    const d=await divider.boundingBox();
    const row=await divider.evaluate(el=>{const r=el.parentElement.getBoundingClientRect();return {x:r.x,width:r.width}});
    await page.mouse.move(d.x+d.width/2,d.y+d.height/2);await page.mouse.down();
    await page.mouse.move(row.x+row.width*fraction,d.y+d.height/2,{steps:4});await page.mouse.up();
  };
  await mouseDrag(.6);await value(60);
  await mouseDrag(.92);await value(80);
  // Keyboard navigation on a file tab remains unrelated to resizing.
  await right.getByRole("button",{name:"Right.xlsx",exact:true}).focus();
  await page.keyboard.press("ArrowLeft");await value(80);
  // Same narrow layout as the existing compact editor workflow.
  await page.setViewportSize({width:390,height:844});
  await divider.focus();await page.keyboard.press("Home");await value(20);
  await page.keyboard.press("ArrowRight");await value(25);
  assert.ok(await divider.evaluate(el=>el===document.activeElement));
  assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem("cortex-split-ratio"))),0.25);
  assert.ok(await left.getByRole("cell",{name:"Unsaved left",exact:true}).evaluate((el,old)=>el===old,leftCell));
  assert.ok(await right.getByRole("cell",{name:"Unsaved right",exact:true}).evaluate((el,old)=>el===old,rightCell));
  assert.ok(await left.getByRole("button",{name:"Save",exact:true}).isEnabled());
  assert.ok(await right.getByRole("button",{name:"Save",exact:true}).isEnabled());
  assert.deepEqual(io.sort(),before);
  assert.deepEqual(await page.evaluate(()=>window.actions),[]);
  assert.deepEqual(errors,[]);
  console.log("PASS: genuine mounted split layout, keyboard focus and ratio/clamps, mouse drag, narrow layout, unchanged existing ratio preference, stable real workbook cells and unsaved edits, no writes or additional reads.");
}finally{await browser.close();}
