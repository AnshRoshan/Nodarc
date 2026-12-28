// Manual mounted Explorer check: requires esbuild, React/Chakra, Playwright and
// Chromium (optionally NODARC_TEST_CHROMIUM). No backend or credentials.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const { build } = require("esbuild"), { chromium } = require("playwright");
const bundle = await build({ absWorkingDir: root, bundle: true, write: false,
  jsx: "automatic", target: "es2022", define: {"process.env.NODE_ENV": '"production"'},
  nodePaths:[dirname(dirname(require.resolve("react/package.json")))],
  stdin: { resolveDir: root, loader: "jsx", contents: `
    import React,{useState} from "react";
    import {createRoot} from "react-dom/client";
    import {ChakraProvider} from "@chakra-ui/react";
    import FileTree from "./src/FileTree";
    const file=(path,id)=>({id,workspace_id:1,path,doc_id:String(id),kind:"text",mime:null,size:0});
    const files=[file("Folder/one.md",1),file("Folder/two.md",2),
      ...Array.from({length:301},(_,i)=>file("z"+String(i).padStart(3,"0")+".md",i+3))];
    window.opened=[];
    function App(){
      const [active,setActive]=useState(null),[collapsed,setCollapsed]=useState(new Set());
      return <ChakraProvider><FileTree files={files} workspaceId={1} rootName="Example"
        activeFileId={active} collapsed={collapsed} clipboard={null}
        onOpen={f=>{window.opened.push(f.path);setActive(f.id)}}
        onToggle={path=>setCollapsed(old=>{const n=new Set(old);if(n.has(path))n.delete(path);else n.add(path);return n;})}/>
        <button>After files</button></ChakraProvider>;
    }
    createRoot(document.querySelector("#root")).render(<App/>);` }
});
const browser = await chromium.launch({ headless:true,
  ...(process.env.NODARC_TEST_CHROMIUM ? {executablePath:process.env.NODARC_TEST_CHROMIUM} : {}) });
try {
  const page = await browser.newPage({viewport:{width:390,height:844}});
  const errors=[]; page.on("pageerror",e=>errors.push(e.message));
  await page.setContent('<div id="root"></div>');
  await page.addScriptTag({content:bundle.outputFiles[0].text});
  const group=page.getByRole("group",{name:"Project files"});
  const rootRow=group.getByRole("button",{name:"Example",exact:true});
  await rootRow.waitFor();
  const key=k=>page.keyboard.press(k);
  const focused=()=>page.evaluate(()=>document.activeElement.textContent.trim());
  const filter=page.getByRole("searchbox",{name:"Filter files by path"});
  await key("Tab"); assert.ok(await filter.evaluate(el=>el===document.activeElement));
  await key("Tab"); await key("Tab"); assert.equal(await focused(),"Example");
  await key("ArrowDown"); assert.equal(await focused(),"Folder");
  await key("Space"); assert.equal(await group.getByRole("button",{name:"Folder",exact:true}).getAttribute("aria-expanded"),"false");
  await key("ArrowDown"); assert.equal(await focused(),"z000.md");
  await key("ArrowUp"); await key("Enter"); await key("ArrowDown");
  assert.equal(await focused(),"one.md"); assert.deepEqual(await page.evaluate(()=>window.opened),[]);
  await key("Enter"); assert.equal(await group.getByRole("button",{name:"one.md"}).getAttribute("aria-current"),"page");
  await key("ArrowDown"); await key("Space");
  assert.deepEqual(await page.evaluate(()=>window.opened),["Folder/one.md","Folder/two.md"]);
  await key("End"); assert.match(await focused(),/^Show 2 more$/);
  await key("Enter"); assert.equal(await focused(),"z299.md");
  await key("End"); assert.equal(await focused(),"z300.md");
  await key("Tab"); assert.equal(await focused(),"After files");
  await filter.focus(); await filter.fill("one.md");
  await rootRow.focus(); assert.equal(await rootRow.getAttribute("aria-disabled"),"true");
  await key("End"); assert.equal(await focused(),"one.md");
  await key("Home"); await key("Enter"); assert.equal(await rootRow.getAttribute("aria-expanded"),"true");
  assert.deepEqual(errors,[]);
  console.log("Passed: native keyboard traversal, disclosure, activation, filter, paging and Tab exit.");
} finally { await browser.close(); }
