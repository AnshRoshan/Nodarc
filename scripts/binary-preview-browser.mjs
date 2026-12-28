// Mounted PDF/Word preview lifetime regression, with generated synthetic
// documents and actual Mammoth browser conversion. No real server or account.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname,resolve } from "node:path";
import { fileURLToPath } from "node:url";
const require=createRequire(import.meta.url);
const root=resolve(dirname(fileURLToPath(import.meta.url)),"..");
const {build}=require("esbuild"),{chromium}=require("playwright"),JSZip=require("jszip");
const mammothPath=require.resolve("mammoth/mammoth.browser.js");
const bundle=await build({
  absWorkingDir:root,bundle:true,write:false,jsx:"automatic",target:"es2022",format:"esm",
  nodePaths:[dirname(dirname(require.resolve("react/package.json")))],
  define:{"process.env.NODE_ENV":'"production"'},
  stdin:{resolveDir:root,loader:"jsx",contents:`
    import React,{useState} from "react";
    import {createRoot} from "react-dom/client";
    import {ChakraProvider} from "@chakra-ui/react";
    import BinaryView from "./src/BinaryView";
    import theme from "./src/theme";
    const file=(kind,visit,large=false)=>({
      id:kind==="pdf"?1:2,workspace_id:1,doc_id:"fixture-"+visit,path:kind==="pdf"?"fixture.pdf":"fixture.docx",
      mime:kind==="pdf"?"application/pdf":"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      kind:"binary",size:large?32*1024*1024+1:100
    });
    window.pending=[];window.calls=[];window.created=[];window.revoked=[];window.conversions=0;
    window.cancelledStreams=0;window.holdConversion=false;
    const create=URL.createObjectURL.bind(URL),revoke=URL.revokeObjectURL.bind(URL);
    URL.createObjectURL=blob=>{const url=create(blob);window.created.push({url,size:blob.size,type:blob.type});return url};
    URL.revokeObjectURL=url=>{window.revoked.push(url);revoke(url)};
    window.fetch=async(input,init={})=>{
      const path=new URL(String(input),location.href).pathname;
      window.calls.push({path,method:init.method||"GET",signal:init.signal,cache:init.cache,redirect:init.redirect,credentials:init.credentials});
      if(!/^\\/api\\/files\\/[12]\\/raw$/.test(path))throw Error("Unexpected "+path);
      // Non-cooperative synthetic transport proves the visit guard even when
      // a response arrives after its AbortSignal has fired.
      return new Promise(resolve=>window.pending.push({path,signal:init.signal,resolve}));
    };
    window.answer=(i,bytes,status,mime)=>window.pending[i].resolve(
      new Response(new Uint8Array(bytes),{status,headers:{"content-type":mime}}));
    window.oversize=i=>window.pending[i].resolve(new Response(new ReadableStream({
      start(controller){controller.enqueue(new Uint8Array(32*1024*1024+1))},
      cancel(){window.cancelledStreams++}
    }),{headers:{"content-type":"application/octet-stream"}}));
    window.holdStream=i=>window.pending[i].resolve(new Response(new ReadableStream({
      start(controller){controller.enqueue(new TextEncoder().encode("%PDF-1.7"))},
      cancel(){window.cancelledStreams++}
    }),{headers:{"content-type":"application/pdf"}}));
    function App(){
      const [active,setActive]=useState(file("pdf","initial"));
      window.show=(kind,visit,large=false)=>setActive(file(kind,visit,large));
      return <ChakraProvider theme={theme}><div style={{height:"500px",display:"flex"}}>
        <BinaryView file={active} canManage={false}/>
      </div></ChakraProvider>;
    }
    createRoot(document.getElementById("root")).render(<App/>);`},
  plugins:[{name:"observe-real-mammoth-conversion",setup(b){
    b.onResolve({filter:/^mammoth$/},()=>({path:"observed-mammoth",namespace:"fixture"}));
    b.onLoad({filter:/.*/,namespace:"fixture"},()=>({resolveDir:root,contents:`
      import actual from ${JSON.stringify(mammothPath)};
      export default {async convertToHtml(...args) {
        window.conversions++;
        const result=await actual.convertToHtml(...args);
        if(window.holdConversion)return new Promise(resolve=>window.releaseConversion=()=>resolve(result));
        return result;
      }};`}));
  }}],
});
const zip=new JSZip();
zip.file("[Content_Types].xml",'<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
zip.file("_rels/.rels",'<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
zip.file("word/document.xml",'<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Fixture Word document</w:t></w:r></w:p></w:body></w:document>');
const word=Array.from(await zip.generateAsync({type:"uint8array"}));
function pdfBytes(){
  let text="%PDF-1.4\n";const offsets=[0];
  const objects=["<< /Type /Catalog /Pages 2 0 R >>","<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 4 0 R >>","<< /Length 0 >>\nstream\nendstream"];
  objects.forEach((object,i)=>{offsets.push(text.length);text+=(i+1)+" 0 obj\n"+object+"\nendobj\n"});
  const xref=text.length;text+="xref\n0 5\n0000000000 65535 f \n"+offsets.slice(1).map(n=>String(n).padStart(10,"0")+" 00000 n \n").join("")+
    "trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n"+xref+"\n%%EOF\n";
  return Array.from(new TextEncoder().encode(text));
}
const pdf=pdfBytes();
const browser=await chromium.launch({headless:true,
  ...(process.env.NODARC_TEST_CHROMIUM?{executablePath:process.env.NODARC_TEST_CHROMIUM}:{})});
try {
  const origin="https://binary-preview.example.invalid";
  const page=await browser.newPage({viewport:{width:390,height:600}});
  page.setDefaultTimeout(10000);
  const errors=[],network=[];page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",route=>{
    const url=route.request().url();
    if(url===origin+"/")return route.fulfill({contentType:"text/html",body:'<!doctype html><div id="root"></div><script type="module" src="/app.js"></script>'});
    if(url===origin+"/app.js")return route.fulfill({contentType:"text/javascript",body:bundle.outputFiles[0].text});
    if(url.startsWith("blob:"+origin+"/"))return route.continue();
    network.push(url);return route.abort();
  });
  await page.routeWebSocket("**/*",ws=>ws.close());
  await page.goto(origin+"/");
  const waitPending=n=>page.waitForFunction(n=>window.pending?.length>=n,n);
  const show=(kind,visit,large=false)=>page.evaluate(args=>window.show(...args),[kind,visit,large]);
  const answer=(i,bytes,status=200,mime="application/octet-stream")=>page.evaluate(args=>window.answer(...args),[i,bytes,status,mime]);
  const stats=()=>page.evaluate(()=>({created:window.created.length,revoked:window.revoked.length,conversions:window.conversions}));
  const pdfObject=page.locator('object[aria-label="PDF preview of fixture.pdf"]');
  const wordText=page.getByText("Fixture Word document",{exact:true});
  const retry=page.getByRole("button",{name:"Retry preview",exact:true});
  const error=message=>page.getByRole("alert").filter({hasText:message}).waitFor();
  await waitPending(1);
  await show("pdf","same-id-new-doc");await waitPending(2);
  assert.ok(await page.evaluate(()=>window.pending[0].signal.aborted));
  await answer(0,pdf);await answer(1,pdf);
  await pdfObject.waitFor({state:"attached"});assert.deepEqual(await stats(),{created:1,revoked:0,conversions:0});
  await show("word","departed");await waitPending(3);
  assert.equal(await pdfObject.count(),0);assert.deepEqual(await stats(),{created:1,revoked:1,conversions:0});
  await show("pdf","bad-response");await waitPending(4);
  assert.ok(await page.evaluate(()=>window.pending[2].signal.aborted));
  await answer(2,word);await answer(3,pdf,200,"text/html");
  await error("not a supported PDF");assert.deepEqual(await stats(),{created:1,revoked:1,conversions:0});
  await retry.focus();await page.keyboard.press("Enter");await waitPending(5);
  await answer(4,word);await error("not a supported PDF");assert.equal(await pdfObject.count(),0);
  await retry.click();await waitPending(6);await answer(5,pdf,503,"application/pdf");
  await error("preview could not be loaded");await retry.click();await waitPending(7);
  await answer(6,pdf);await pdfObject.waitFor({state:"attached"});
  assert.deepEqual(await stats(),{created:2,revoked:1,conversions:0});
  // Real Mammoth loads a valid synthetic Word document, then its old result
  // vanishes on a same-ID identity change before any new content arrives.
  await show("word","current");await waitPending(8);await answer(7,word);
  await wordText.waitFor();assert.deepEqual(await stats(),{created:2,revoked:2,conversions:1});
  await show("word","denied");await waitPending(9);assert.equal(await wordText.count(),0);
  await answer(8,word,403);await error("no longer have access");assert.equal((await stats()).conversions,1);
  await retry.click();await waitPending(10);await page.evaluate(()=>window.oversize(9));
  await error("32 MiB");assert.equal(await page.evaluate(()=>window.cancelledStreams),1);
  assert.equal((await stats()).conversions,1);assert.equal(await retry.count(),0);
  // An already started parser cannot be stopped, but its result must not
  // appear after changing visits.
  await page.evaluate(()=>window.holdConversion=true);
  await show("word","started-parser");await waitPending(11);await answer(10,word);
  await page.waitForFunction(()=>typeof window.releaseConversion==="function");
  await show("pdf","pending-stream");await waitPending(12);
  await page.evaluate(()=>window.releaseConversion());await page.evaluate(()=>window.holdStream(11));
  await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  assert.equal(await wordText.count(),0);assert.equal(await pdfObject.count(),0);
  await show("word","metadata-too-large",true);await error("32 MiB");
  await page.waitForFunction(()=>window.cancelledStreams===2);
  assert.equal(await page.evaluate(()=>window.pending.length),12);
  assert.deepEqual(await stats(),{created:2,revoked:2,conversions:2});
  assert.ok(await page.evaluate(()=>window.calls.every(c=>c.method==="GET"&&c.signal&&c.cache==="no-store"&&c.redirect==="error"&&c.credentials==="same-origin")));
  assert.deepEqual(network,[]);assert.deepEqual(errors,[]);
  console.log("Passed: actual Word conversion and PDF Blob lifecycle, stale/aborted reads, wrong-format/denial/retry, stream and metadata limits, no unintended requests.");
} finally {await browser.close()}
