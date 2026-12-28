// Manual mounted regression with an isolated esbuild/Playwright toolchain:
// NODE_PATH=<test modules> node scripts/rustpad-lifecycle-browser.mjs.
// Optional CORTEX_TEST_CHROMIUM selects a local executable. No network,
// actual keys, credentials, or external server. Actual Rustpad/EditorPane;
// minimal Monaco/OT, deferred crypto, debounce, and WebSocket adapters.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { build } = require("esbuild");
const { chromium } = require("playwright");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packages = dirname(dirname(require.resolve("react/package.json")));
const result = await build({
  absWorkingDir: root, bundle: true, write: false, jsx: "automatic", target: "es2022",
  nodePaths: [packages], define: { "process.env.NODE_ENV": '"production"' },
  stdin: {
    resolveDir: root, loader: "jsx", contents: `
import React,{useState} from "react";
import {createRoot} from "react-dom/client";
import {ChakraProvider} from "@chakra-ui/react";
import EditorPane from "./src/EditorPane";
const f=window.fixture={sockets:[],keys:[],seals:[],opens:[],value:"",decorations:[]};
class FixtureSocket {
  static CONNECTING=0; static OPEN=1; static CLOSING=2; static CLOSED=3;
  readyState=0; sent=[]; closes=0;
  constructor(url){this.url=url;f.sockets.push(this)}
  open(){this.readyState=1;this.onopen?.()}
  close(){this.closes++;this.readyState=3;this.onclose?.()}
  send(value){if(this.readyState!==1)throw Error("Socket closed");this.sent.push(JSON.parse(value))}
  frame(message){this.onmessage?.({data:JSON.stringify(message)})}
}
window.WebSocket=FixtureSocket;
const changes=new Set();
const subscribe=(fn)=>{changes.add(fn);return {dispose(){changes.delete(fn)}}};
const emit=()=>{for(const fn of changes)fn({changes:[]})};
const model={
  getValue:()=>f.value,setValue(v){f.value=v;emit()},setEOL(){},getLineCount:()=>1,
  getOffsetAt:p=>p.column-1,getPositionAt:n=>({lineNumber:1,column:n+1}),
  isDisposed:()=>false,
  pushEditOperations(_selections,steps){for(const {range,text} of steps)
    f.value=f.value.slice(0,range.startColumn-1)+text+f.value.slice(range.endColumn-1);emit()},
  deltaDecorations(_previous,next){f.decorations=next;return next.map((_,i)=>String(i))}
};
f.editor={getModel:()=>model,getSelections:()=>[],addCommand(){},
  onDidChangeModelContent:subscribe,onDidChangeCursorPosition:()=>({dispose(){}}),
  onDidChangeCursorSelection:()=>({dispose(){}}),onDidFocusEditorText:()=>({dispose(){}})};
const files=["a.txt","b.txt","c.txt"].map((path,i)=>({id:i+1,path,workspace_id:1,doc_id:"fixture-"+(i+1),kind:"text",size:100}));
function App(){const [id,setId]=useState(1);return <ChakraProvider><EditorPane
  groups={[{files,activeFileId:id}]} workspaceFiles={files} focused={0}
  canManage={true} userLabel="Fixture" recents={[]} settingsActive={false}
  onSelectTab={(_,id)=>setId(id)} onFocusGroup={()=>{}} /></ChakraProvider>}
createRoot(document.getElementById("root")).render(<App/>);
`},
  plugins: [{ name: "controlled-transport", setup(b) {
    b.onResolve({ filter: /^(@monaco-editor\/react|monaco-editor\/esm\/vs\/editor\/editor.api|rustpad-wasm|lodash\.debounce|\.\/(crypto|editorThemes|HtmlPreview|BinaryView|Whiteboard|MarkdownPreview|SoloEditor))$/ },
      args => ({ path: args.path, namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ resolveDir: root, loader: "jsx", contents:
      args.path === "./crypto" ? `
        export const getSession=()=>new Promise(resolve=>window.fixture.keys.push(resolve));
        export const wsSeal=(key,msg)=>new Promise(resolve=>window.fixture.seals.push({key,msg,resolve}));
        export const wsOpen=(key,raw)=>new Promise(resolve=>window.fixture.opens.push({key,raw,resolve}));
        export const encFetch=()=>Promise.reject(Error("Unexpected fixture HTTP call"));
      `
      : args.path === "rustpad-wasm" ? `
        export class OpSeq {static from_str(s){return {is_noop:()=>false,to_string:()=>s,transform_index:i=>i}}}
      `
      : args.path === "lodash.debounce" ? `
        export default (fn,ms)=>{let t;const f=()=>{clearTimeout(t);t=setTimeout(fn,ms)};f.cancel=()=>clearTimeout(t);return f};
      `
      : args.path === "@monaco-editor/react" ? `
        import {useEffect} from "react";
        export default function FixtureMonaco({onMount}){useEffect(()=>onMount(window.fixture.editor),[]);return <div/>}
      `
      : args.path === "./editorThemes" ? 'export const useEditorThemeId=()=>["default"];export const registerThemes=()=>{};export const resolveMonacoTheme=()=>"vs"'
      : args.path.includes("editor.api") ? "export const KeyMod={},KeyCode={},editor={}"
      : "export default function InertEditor(){return null}"
    }));
  }}],
});
const browser = await chromium.launch({
  headless:true,
  ...(process.env.CORTEX_TEST_CHROMIUM ? { executablePath:process.env.CORTEX_TEST_CHROMIUM } : {}),
});
try {
  const page=await browser.newPage({viewport:{width:1200,height:800},serviceWorkers:"block"});
  page.setDefaultTimeout(8000);
  const origin="https://editor.example.invalid/";
  const errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",route=>route.request().isNavigationRequest()&&route.request().url()===origin
    ? route.fulfill({contentType:"text/html",body:'<!doctype html><div id="root"></div>'}) : route.abort());
  await page.routeWebSocket("**/*",ws=>ws.close());
  await page.goto(origin);
  await page.addScriptTag({content:result.outputFiles[0].text});
  const count=name=>page.evaluate(name=>window.fixture[name].length,name);
  const wait=(name,n)=>page.waitForFunction(([name,n])=>window.fixture[name].length>=n,[name,n]);
  const tab=name=>page.getByText(name,{exact:true}).click();
  const socket=(i,action)=>page.evaluate(([i,action])=>window.fixture.sockets[i][action](),[i,action]);
  const sent=i=>page.evaluate(i=>window.fixture.sockets[i].sent,i);
  const closed=i=>page.evaluate(i=>window.fixture.sockets[i].closes,i);
  const finishKey=(i,key)=>page.evaluate(([i,key])=>window.fixture.keys[i]({epk:key,key}),[i,key]);
  const finishSeal=i=>page.evaluate(i=>{
    const {key,msg,resolve}=window.fixture.seals[i];resolve({fixtureKey:key,fixtureMessage:msg});
  },i);
  const frame=(i,value)=>page.evaluate(([i,value])=>window.fixture.sockets[i].frame(value),[i,value]);
  const finishOpen=i=>page.evaluate(i=>{
    const {raw,resolve}=window.fixture.opens[i];resolve(JSON.stringify(raw));
  },i);
  const history=(start,text)=>({History:{start,operations:[{id:50,operation:[text]}]}});
  const flush=()=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  const text=()=>page.evaluate(()=>window.fixture.value);

  // A socket is owned from construction, not only once it has a key.
  await wait("sockets",1);
  await page.evaluate(()=>{window.fixture.lateOpen=window.fixture.sockets[0].onopen});
  await tab("b.txt"); await wait("sockets",2);
  assert.equal(await closed(0),1);
  await page.evaluate(()=>{window.fixture.lateOpen()});
  await flush(); assert.equal(await count("keys"),0);

  // An in-flight key negotiation cannot activate the old tab after disposal.
  await socket(1,"open"); await wait("keys",1);
  await tab("c.txt"); await wait("sockets",3);
  assert.equal(await closed(1),1);
  await finishKey(0,"abandoned-b"); await flush();
  assert.deepEqual(await sent(1),[]);
  await socket(2,"open"); await wait("keys",2);
  await finishKey(1,"old-c"); await wait("seals",1);
  assert.deepEqual((await sent(2))[0],{epk:"old-c"});
  await frame(2,history(0,"STALE")); await wait("opens",1);
  await frame(2,history(1,"QUEUED-STALE"));
  assert.equal(await count("opens"),1);
  await page.evaluate(()=>{window.fixture.lateClose=window.fixture.sockets[2].onclose});
  await socket(2,"close");

  // A reconnect of the *same* document gets new send/receive drains even
  // while the retired socket's first encryption and decryption are pending.
  await wait("sockets",4);
  await socket(3,"open"); await wait("keys",3);
  await finishKey(2,"fresh-c"); await wait("seals",2);
  await frame(3,history(0,"current C")); await wait("opens",2);
  await finishSeal(1); await finishOpen(1); await flush();
  assert.equal(await text(),"current C");
  assert.ok((await sent(3)).some(x=>x.fixtureKey==="fresh-c"));
  await finishSeal(0); await finishOpen(0);
  await page.evaluate(()=>{window.fixture.lateClose()});
  await flush();
  assert.equal(await closed(3),0);
  assert.equal(await text(),"current C");
  assert.equal(await count("opens"),2);
  assert.ok((await sent(3)).every(x=>x.fixtureKey!=="old-c"));

  // Reused Monaco model must never receive a retired tab's late history.
  await frame(3,history(1,"STALE-SWITCH")); await wait("opens",3);
  await tab("a.txt"); await wait("sockets",5);
  assert.equal(await closed(3),1);
  await socket(4,"open"); await wait("keys",4);
  await finishKey(3,"fresh-a");
  await frame(4,history(0,"current A")); await wait("opens",4);
  await frame(4,history(1,"new frame "));
  assert.equal(await count("opens"),4);
  await finishOpen(3); await wait("opens",5);
  await finishOpen(4); await flush();
  assert.equal(await text(),"new frame current A");
  await finishOpen(2); await flush();
  assert.equal(await text(),"new frame current A");

  // The next editor also must not inherit the old collaborator decorations.
  if (await count("opens")!==5) throw Error("Unexpected fixture frame");
  await frame(4,{UserInfo:{id:8,info:{name:"former collaborator",hue:44}}});
  await wait("opens",6); await finishOpen(5);
  await frame(4,{UserCursor:{id:8,data:{cursors:[0],selections:[]}}});
  await wait("opens",7); await finishOpen(6);
  await page.waitForFunction(()=>window.fixture.decorations.length===1);
  await tab("b.txt"); await wait("sockets",6);
  assert.equal(await count("decorations"),0);
  assert.equal(await text(),"");
  assert.deepEqual(errors,[]);
  console.log("Rustpad mounted regression passed: pending socket and handshake disposal, isolated reconnect drains, stale frames and collaborator decorations fenced, ordered current history applies.");
} finally {
  await browser.close();
}
