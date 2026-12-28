// Mounted Markdown preview navigation acceptance; synthetic documents only.
// Requires esbuild, app dependencies, Playwright and Chromium.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const require=createRequire(import.meta.url);
const root=resolve(dirname(fileURLToPath(import.meta.url)),"..");
const {build}=require("esbuild"),{chromium}=require("playwright");
const bundle=await build({
  absWorkingDir:root,bundle:true,write:false,jsx:"automatic",target:"es2022",
  nodePaths:[dirname(dirname(require.resolve("react/package.json")))],
  define:{"process.env.NODE_ENV":'"production"'},
  stdin:{resolveDir:root,loader:"jsx",contents:`
    import React,{useState} from "react";
    import {createRoot} from "react-dom/client";
    import {ChakraProvider} from "@chakra-ui/react";
    import MarkdownPreview from "./src/MarkdownPreview";
    import theme from "./src/theme";
    const fill=Array.from({length:12},(_,i)=>"Paragraph "+i+" with ordinary fixture text.").join("\\n\\n");
    const document=label=>[
      "# Intro", "[Second details](#details-2) · [Private resource](#cortex-file=abc) · [Other file](other.md) · [External](https://external.example.invalid/doc)",
      fill,"## Details",label+" first section",fill,"## Details",label+" second section",fill,
      "Details-2","---------",fill,"> ### Nested heading",fill,"~~~md","## Fenced fake heading","~~~",fill
    ].join("\\n\\n").replace("Details-2\\n\\n---------","Details-2\\n---------").replace("~~~md\\n\\n## Fenced fake heading\\n\\n~~~","~~~md\\n## Fenced fake heading\\n~~~");
    const file={id:1,workspace_id:1,path:"docs/plan.md",doc_id:"fixture-1",kind:"text"};
    const workspaceFiles=[file,{id:2,workspace_id:1,path:"docs/other.md",doc_id:"fixture-2",kind:"text"}];
    window.opened=[];
    function App(){
      const [right,setRight]=useState(document("Right"));
      window.replaceRight=setRight;
      const single=location.search==="?single";
      return <ChakraProvider theme={theme}><div style={{display:"flex",height:"100vh",overflow:"hidden"}}>
        {!single&&<section aria-label="Left preview" style={{width:"50%",display:"flex",minWidth:0}}>
          <MarkdownPreview text={document("Left")} file={file} workspaceFiles={workspaceFiles} onOpenFile={id=>window.opened.push(id)}/>
        </section>}
        <section aria-label="Right preview" style={{width:single?"100%":"50%",display:"flex",minWidth:0}}>
          <MarkdownPreview text={right} file={file} workspaceFiles={workspaceFiles} onOpenFile={id=>window.opened.push(id)}/>
        </section>
      </div></ChakraProvider>;
    }
    createRoot(window.document.querySelector("#root")).render(<App/>);`},
  // The fixture has no Mermaid blocks; keep its unrelated dynamic diagram
  // engine inert without changing the real Markdown renderer/remark parser.
  plugins:[{name:"unused-diagram-engine",setup(b){
    b.onResolve({filter:/^mermaid$/},()=>({path:"mermaid",namespace:"unused"}));
    b.onLoad({filter:/.*/,namespace:"unused"},()=>({contents:"export default {}"}));
  }}],
});
const browser=await chromium.launch({headless:true,
  ...(process.env.NODARC_TEST_CHROMIUM?{executablePath:process.env.NODARC_TEST_CHROMIUM}:{})});
try {
  const origin="https://markdown.example.invalid";
  async function mount(single,width,height) {
    const page=await browser.newPage({viewport:{width,height},serviceWorkers:"block"});
    const errors=[],requests=[];page.on("pageerror",e=>errors.push(e.message));
    page.setDefaultTimeout(8000);
    await page.route("**/*",route=>{
      if(route.request().isNavigationRequest()&&route.request().url().startsWith(origin+"/"))
        return route.fulfill({contentType:"text/html",body:'<!doctype html><div id="root"></div>'});
      requests.push(route.request().url());return route.abort();
    });
    await page.routeWebSocket("**/*",ws=>ws.close());
    await page.goto(origin+"/"+(single?"?single":"")+"#fixture");
    await page.addScriptTag({content:bundle.outputFiles[0].text});
    const right=page.getByRole("region",{name:"Right preview"});
    await right.getByRole("heading",{name:"Intro",exact:true}).waitFor();
    return {page,right,errors,requests};
  }
  const split=await mount(false,1280,600),{page,right}=split;
  const left=page.getByRole("region",{name:"Left preview"});
  const outline=right.getByRole("navigation",{name:"On this page"});
  const details=right.locator("details"),summary=details.locator("summary");
  await summary.waitFor();
  assert.equal(await details.getAttribute("open"),null);
  const ids=await page.locator("[data-markdown-heading]").evaluateAll(els=>els.map(el=>el.id));
  assert.equal(ids.length,new Set(ids).size);
  assert.equal(ids.length,10); // five actual headings in each preview, no fenced impostor
  const scrollTop=region=>region.evaluate(el=>el.firstElementChild.scrollTop);
  const hash=()=>page.evaluate(()=>location.hash);
  assert.equal(await scrollTop(left),0);
  assert.equal(await scrollTop(right),0);
  await summary.focus();await page.keyboard.press("Enter");await outline.waitFor();
  assert.deepEqual(await outline.getByRole("button").allTextContents(),["Intro","Details","Details","Details-2","Nested heading"]);
  // Native keyboard traversal through the compact outline selects the second
  // duplicate heading in THIS pane only.
  await page.keyboard.press("Tab");await page.keyboard.press("Tab");await page.keyboard.press("Tab");
  assert.ok(await outline.getByRole("button",{name:"Details",exact:true}).nth(1).evaluate(el=>el===document.activeElement));
  await page.keyboard.press("Space");
  const second=right.getByRole("heading",{name:"Details",exact:true}).nth(1);
  assert.ok(await second.evaluate(el=>el===document.activeElement));
  assert.ok(await scrollTop(right)>0);assert.equal(await scrollTop(left),0);assert.equal(await hash(),"#fixture");
  // Authored known fragments also navigate within the current preview.
  const authored=right.getByRole("link",{name:"Second details"});
  await authored.focus();await page.keyboard.press("Enter");
  assert.ok(await second.evaluate(el=>el===document.activeElement));assert.equal(await hash(),"#fixture");
  assert.equal(await right.getByRole("link",{name:"Private resource"}).getAttribute("href"),"#cortex-file=abc");
  const external=right.getByRole("link",{name:"External",exact:true});
  assert.equal(await external.getAttribute("href"),"https://external.example.invalid/doc");
  assert.equal(await external.getAttribute("target"),"_blank");
  assert.equal(await external.getAttribute("rel"),"noreferrer");
  await right.getByRole("link",{name:"Other file"}).focus();await page.keyboard.press("Enter");
  assert.deepEqual(await page.evaluate(()=>window.opened),[2]);assert.equal(await hash(),"#fixture");
  await page.evaluate(()=>window.replaceRight(["# Updated","## Current section","New content"].join("\n\n")));
  await right.getByRole("heading",{name:"Current section",exact:true}).waitFor();
  assert.deepEqual(await outline.getByRole("button").allTextContents(),["Updated","Current section"]);
  assert.equal(await left.getByRole("heading",{name:"Details",exact:true}).count(),2);
  assert.deepEqual(split.errors,[]);assert.deepEqual(split.requests,[]);await page.close();

  // A wide pane still has the sticky desktop outline; a narrow single pane
  // uses the disclosure without exposing hidden duplicate navigation controls.
  for(const [width,height,compact] of [[1280,800,false],[390,600,true]]) {
    const {page,right,errors,requests}=await mount(true,width,height);
    if(compact){await right.locator("details summary").focus();await page.keyboard.press("Space")}
    else assert.equal(await right.locator("details").isVisible(),false);
    const nav=right.getByRole("navigation",{name:"On this page"});
    assert.equal(await nav.count(),1);await nav.getByRole("button",{name:"Nested heading"}).focus();
    await page.keyboard.press("Enter");
    assert.ok(await right.getByRole("heading",{name:"Nested heading"}).evaluate(el=>el===document.activeElement));
    assert.ok(await scrollTop(right)>0);assert.equal(await page.evaluate(()=>location.hash),"#fixture");
    assert.deepEqual(errors,[]);assert.deepEqual(requests,[]);await page.close();
  }
  console.log("Passed: actual Markdown two-pane local navigation, mobile and desktop keyboard outlines, duplicate headings, live update, and preserved resource links.");
} finally {await browser.close();}
