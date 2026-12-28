// Mounted editor-tab check with native keyboard events and synthetic files.
// Requires React/Chakra, esbuild, Playwright and an isolated Chromium binary
// (optionally NODARC_TEST_CHROMIUM). Heavy editor surfaces are inert.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { build } = require("esbuild"), { chromium } = require("playwright");
const bundle = await build({
  absWorkingDir: root, bundle: true, write: false, jsx: "automatic", target: "es2022",
  nodePaths: [dirname(dirname(require.resolve("react/package.json")))],
  define: { "process.env.NODE_ENV": '"production"', "import.meta.env.BASE_URL": '"/"' },
  stdin: { resolveDir: root, loader: "jsx", contents: `
    import React,{useState} from "react";
    import {createRoot} from "react-dom/client";
    import {ChakraProvider} from "@chakra-ui/react";
    import EditorPane from "./src/EditorPane";
    import theme from "./src/theme";
    const files=["docs/plan.md","notes/plan.md"].map((path,i)=>({
      id:i+1,path,kind:"text",workspace_id:1,doc_id:"fixture-"+i,size:50
    }));
    window.actions=[];
    function App(){
      const [groups,setGroups]=useState([{files,activeFileId:1}]);
      const [focused,setFocused]=useState(0);
      window.splitFixture=()=>setGroups(Array.from({length:2},()=>({files:[files[0]],activeFileId:1})));
      const [settings,setSettings]=useState(false),[sidebar,setSidebar]=useState(true);
      const select=(gi,id)=>{window.actions.push(["select",id]);setSettings(false);setFocused(gi);
        setGroups(gs=>gs.map((g,i)=>i===gi?{...g,activeFileId:id}:g))};
      const close=(gi,id)=>{window.actions.push(["close",id]);setFocused(0);setGroups(gs=>{
        const mapped=gs.map((g,i)=>{
          if(i!==gi)return g;
          const remaining=g.files.filter(f=>f.id!==id);
          return {files:remaining,activeFileId:g.activeFileId===id
            ?remaining.at(-1)?.id??null:g.activeFileId};
        }).filter(g=>g.files.length);
        return mapped.length?mapped:[{files:[],activeFileId:null}];
      })};
      return <ChakraProvider theme={theme}><button onClick={()=>setSettings(true)}>Show settings</button>
        <EditorPane groups={groups} workspaceFiles={files} focused={focused}
          userLabel="Fixture" canManage={false} recents={[]}
          settingsActive={settings} settingsNode={<div>Fixture settings</div>}
          onCloseSettings={()=>setSettings(false)} onSelectTab={select} onCloseTab={close}
          onFocusGroup={setFocused} sidebarOpen={sidebar} onToggleSidebar={()=>setSidebar(s=>!s)}
          onSplit={()=>window.actions.push(["split"])}/>
      </ChakraProvider>;
    }
    createRoot(document.getElementById("root")).render(<App/>);` },
  plugins:[{name:"inert-unrelated-surfaces",setup(b){
    b.onResolve({filter:/^(@monaco-editor\/react|monaco-editor\/esm\/vs\/editor\/editor.api|\.\/(editorThemes|rustpad|HtmlPreview|BinaryView|LargeTextPreview|Whiteboard|MarkdownPreview))$/},
      a=>({path:a.path,namespace:"qa"}));
    b.onLoad({filter:/.*/,namespace:"qa"},a=>({contents:
      a.path==="./editorThemes"?'export const useEditorThemeId=()=>["default"];export const registerThemes=()=>{};export const resolveMonacoTheme=()=>"vs"'
      :a.path.includes("editor.api")?"export const KeyMod={},KeyCode={},editor={}"
      :a.path==="./rustpad"?"export default class Rustpad {constructor(){throw Error('Unexpected socket')}}"
      :"export default function InertSurface(){return null}"
    }));
  }}],
});
const browser=await chromium.launch({headless:true,
  ...(process.env.NODARC_TEST_CHROMIUM ? {executablePath:process.env.NODARC_TEST_CHROMIUM} : {})});
try {
  const page=await browser.newPage({viewport:{width:390,height:844},serviceWorkers:"block"});
  const errors=[];page.on("pageerror",e=>errors.push(e.message));page.setDefaultTimeout(7000);
  await page.route("**/*",route=>route.request().isNavigationRequest()&&route.request().url()==="https://tabs.example.invalid/"
    ?route.fulfill({contentType:"text/html",body:'<!doctype html><div id="root"></div>'}):route.abort());
  await page.routeWebSocket("**/*",ws=>ws.close());
  await page.goto("https://tabs.example.invalid/");
  await page.addScriptTag({content:bundle.outputFiles[0].text});
  const button=name=>page.getByRole("button",{name,exact:true});
  await button("docs/plan.md").waitFor();
  assert.equal(await button("docs/plan.md").getAttribute("aria-current"),"page");
  assert.equal(await page.locator("button button").count(),0);
  const key=k=>page.keyboard.press(k);
  const focused=async name=>assert.ok(await button(name).evaluate(el=>el===document.activeElement),name);
  const actions=()=>page.evaluate(()=>window.actions);
  await key("Tab");await focused("Show settings");await key("Tab");await focused("docs/plan.md");
  await key("Tab");await focused("Close docs/plan.md");await key("Tab");await focused("notes/plan.md");
  assert.deepEqual(await actions(),[]);
  await key("Space");
  assert.equal(await button("notes/plan.md").getAttribute("aria-current"),"page");
  await key("Tab");await focused("Close notes/plan.md");
  await key("Tab");await focused("Toggle explorer");
  await key("Enter");assert.equal(await button("Toggle explorer").getAttribute("aria-pressed"),"false");
  await key("Tab");await focused("Open preview tab");await key("Enter");
  assert.equal(await button("Preview").getAttribute("aria-current"),"page");
  // The newly inserted tab's close button precedes the toolbar.
  await key("Shift+Tab");await focused("Toggle explorer");await key("Shift+Tab");await focused("Close preview");
  await key("Space");assert.equal(await button("Preview").count(),0);await focused("notes/plan.md");
  assert.equal(await button("notes/plan.md").getAttribute("aria-current"),"page");
  // Exercise a keyboard close on an inactive tab. It must not select that tab.
  await key("Shift+Tab");await focused("Close docs/plan.md");
  assert.deepEqual(await button("Close docs/plan.md").evaluate(el=>({
    opacity:getComputedStyle(el).opacity,outline:getComputedStyle(el).outlineStyle,
  })),{opacity:"1",outline:"solid"});
  await key("Enter");await focused("notes/plan.md");
  assert.equal(await button("docs/plan.md").count(),0);
  assert.deepEqual(await actions(),[["select",2],["close",1]]);
  // Closing Settings by keyboard returns to the underlying document.
  await key("Shift+Tab");await focused("Show settings");await key("Space");
  await key("Tab");await key("Tab");await key("Tab");await focused("Close settings");await key("Enter");
  await focused("notes/plan.md");
  // Last file closure returns focus to the welcome pane, not the body.
  await key("Tab");await focused("Close notes/plan.md");await key("Enter");await focused("Find a file");
  assert.deepEqual(await actions(),[["select",2],["close",1],["close",2]]);
  // A split with the same document in both groups can reuse a close
  // control's DOM node when the first group disappears.
  await page.evaluate(()=>window.splitFixture());
  const strips=page.getByRole("group",{name:"Open editor tabs"});
  await strips.nth(1).waitFor();
  await strips.first().getByRole("button",{name:"docs/plan.md",exact:true}).focus();
  await key("Tab");assert.ok(await strips.first().getByRole("button",{name:"Close docs/plan.md",exact:true}).evaluate(el=>el===document.activeElement));
  await key("Enter");assert.equal(await strips.count(),1);await focused("docs/plan.md");
  assert.deepEqual(errors,[]);
  console.log("Passed: actual keyboard tab selection, inactive close, preview/settings close, and last-tab/split-group focus recovery.");
} finally { await browser.close(); }
