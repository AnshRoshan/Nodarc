// Manual real-worker mounted check. NODE_PATH=<toolchain modules>
// CORTEX_TEST_CHROMIUM=<installed Chrome> node scripts/workbook-copy-browser.mjs
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require=createRequire(import.meta.url);
const {build}=require("esbuild"), {chromium}=require("playwright-core"), XLSX=require("xlsx");
const root=resolve(dirname(fileURLToPath(import.meta.url)),"..");
const options={bundle:true,write:false,platform:"browser",format:"esm",jsx:"automatic",
  target:"es2022",absWorkingDir:root,nodePaths:[dirname(dirname(require.resolve("react/package.json"))),dirname(dirname(require.resolve("xlsx")))],
  define:{"process.env.NODE_ENV":'"production"'}};
const [app,worker]=await Promise.all([
  build({...options,stdin:{loader:"jsx",resolveDir:root,contents:`
    import React,{useState} from "react"; import {createRoot} from "react-dom/client";
    import {ChakraProvider} from "@chakra-ui/react"; import SpreadsheetView from "./src/Spreadsheet";
    function Fixture() {
      const [file,setFile]=useState({id:1,workspace_id:1,doc_id:"original",path:"Budget.xlsx",mime:"",kind:"binary"});
      window.visit=setFile;
      return <ChakraProvider><div style={{height:"95vh"}}>{file && <SpreadsheetView file={file}/>}</div></ChakraProvider>;
    }
    createRoot(document.querySelector("#root")).render(<Fixture/>);`}}),
  build({...options,entryPoints:["src/excelWorker.ts"]}),
]);
const makeBook=(type="xlsx")=>{
  const book=XLSX.utils.book_new();
  const budget=XLSX.utils.aoa_to_sheet([["Code","Amount"],["Original",4]]);
  if(type==="xlsx"){
    budget.A6010={t:"s",v:"Outside loaded preview"};
    budget["!ref"]="A1:B6010";
    budget.B2.z="0.00";
  }
  XLSX.utils.book_append_sheet(book,budget,"Budget");
  if(type!=="csv") XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet([["Notes"],["Retained note"]]),"Notes");
  return XLSX.write(book,{bookType:type,type:"buffer"});
};
const data=new Map([[1,makeBook()],[2,makeBook("xls")],[3,makeBook("csv")],[4,makeBook()]]);
const revisions=new Map(), requests=[];
const server=createServer(async(req,res)=>{
  const send=(type,body,headers={})=>{res.writeHead(200,{"Content-Type":type,...headers});res.end(body)};
  if(req.url==="/") return send("text/html",'<main id="root"></main><script type="module" src="/app.js"></script>');
  if(req.url==="/app.js") return send("text/javascript",app.outputFiles[0].contents);
  if(req.url==="/excelWorker") return send("text/javascript",worker.outputFiles[0].contents);
  const route=/^\/api\/files\/(\d+)\/(raw|blob|download)$/.exec(req.url);
  if(!route) return res.writeHead(404).end();
  const id=Number(route[1]), operation=route[2], rev=revisions.get(id)??4;
  requests.push([req.method,id,operation]);
  if(req.method==="GET") return send("application/octet-stream",data.get(id),{"X-Cortex-Revision":String(rev)});
  assert.equal(req.method,"PUT"); assert.equal(operation,"blob"); assert.equal(id,1);
  assert.equal(req.headers["x-cortex-revision"],String(rev));
  const chunks=[];for await(const part of req) chunks.push(part);
  data.set(id,Buffer.concat(chunks)); revisions.set(id,rev+1);
  return send("application/json",JSON.stringify({ok:true,revision:rev+1}));
});
await new Promise(r=>server.listen(0,"127.0.0.1",r));
let browser;
try{
  browser=await chromium.launch({headless:true,...(process.env.CORTEX_TEST_CHROMIUM?{executablePath:process.env.CORTEX_TEST_CHROMIUM}:{})});
  const page=await browser.newPage({acceptDownloads:true,viewport:{width:1280,height:800}});
  const errors=[],downloads=[];
  page.on("pageerror",e=>errors.push(e.message));page.on("download",d=>downloads.push(d.suggestedFilename()));
  const base="http://127.0.0.1:"+server.address().port;
  await page.route("**/*",r=>new URL(r.request().url()).origin===base?r.continue():r.abort());
  // Hold a genuine worker result, not a fake returned workbook. Leaving the
  // view must abort the preparation and never deliver even this late result.
  await page.addInitScript(()=>{
    const Native=window.Worker;
    window.Worker=class extends Native {
      constructor(...args){
        super(...args);
        this.addEventListener("message",e=>{
          if(window.holdResult && e.data.id===2){
            e.stopImmediatePropagation();
            window.heldWorker=this;
            window.releaseResult=()=>this.dispatchEvent(new MessageEvent("message",{data:e.data}));
          }
        });
      }
      terminate(){if(window.heldWorker===this) window.heldTerminated=true;super.terminate();}
    };
  });
  await page.goto(base);
  const button=page.getByRole("button",{name:"Download edited workbook",exact:true});
  const save=page.getByRole("button",{name:"Save",exact:true});
  const formula=page.getByRole("textbox",{name:"Formula bar"});
  const cell=name=>page.getByRole("cell",{name,exact:true});
  const change=async(oldValue,newValue)=>{await cell(oldValue).click();await formula.fill(newValue);await cell(newValue).waitFor()};
  const copy=async(filename)=>{
    const before=requests.length;
    const pending=page.waitForEvent("download");await button.click();
    const d=await pending;assert.equal(d.suggestedFilename(),filename);
    const bytes=await readFile(await d.path());
    assert.equal(requests.length,before,"copy must not contact the server");
    assert.ok(await save.isEnabled(),"copy must keep local dirty state");
    return bytes;
  };
  await cell("Original").waitFor();assert.ok(await button.isDisabled());
  const original=Buffer.from(data.get(1));
  await change("Original","00127");
  await page.getByRole("button",{name:"Notes",exact:true}).click();
  await change("Retained note","Edited note");
  // Exercise the local structural-op payload as well as cell edits.
  await page.getByRole("button",{name:"+ Row",exact:true}).click();
  const out=await copy("Budget-unsaved-copy.xlsx");
  const book=XLSX.read(out,{cellNF:true});
  assert.deepEqual(book.SheetNames,["Budget","Notes"]);
  assert.equal(book.Sheets.Budget.A6010.v,"Outside loaded preview");
  assert.deepEqual([book.Sheets.Budget.A2.t,book.Sheets.Budget.A2.v],["s","00127"]);
  assert.equal(book.Sheets.Budget.B2.z,"0.00");
  assert.equal(book.Sheets.Notes.A3.v,"Edited note");
  assert.deepEqual(data.get(1),original);
  assert.equal(requests.filter(r=>r[0]!=="GET").length,0);
  // An explicit later save is still an ordinary CAS request and includes the
  // same edits; a second save must not undo earlier changes.
  await save.click();await page.getByText("Spreadsheet saved",{exact:true}).waitFor();
  const committed=XLSX.read(data.get(1));
  assert.equal(committed.Sheets.Notes.A3.v,"Edited note");
  assert.equal(committed.Sheets.Budget.A2.v,"00127");
  await cell("Edited note").waitFor();await change("Edited note","After Save");
  await copy("Budget-unsaved-copy.xlsx");
  await save.click();await page.waitForFunction(()=>[...document.querySelectorAll("button")].some(b=>b.textContent.trim()==="Save"&&b.disabled));
  assert.equal(revisions.get(1),6);
  const second=XLSX.read(data.get(1));assert.equal(second.Sheets.Budget.A2.v,"00127");
  assert.equal(second.Sheets.Notes.A3.v,"After Save");

  const visit=async(id,path,mime,kind="binary",doc_id="doc-"+id)=>page.evaluate(file=>window.visit(file),
    {id,path,mime,kind,workspace_id:1,doc_id});
  await visit(2,"Ledger.bin","application/vnd.ms-excel");
  await change("Original","New stock");
  const legacy=await copy("Ledger-unsaved-copy.xls");
  assert.equal(legacy.subarray(0,8).toString("hex"),"d0cf11e0a1b11ae1");
  assert.equal(XLSX.read(legacy).Sheets.Budget.A2.v,"New stock");
  await visit(3,"Records.csv","text/csv","text");
  await change("Original","Local csv");
  const csv=await copy("Records-unsaved-copy.csv");
  assert.match(new TextDecoder().decode(csv),/Local csv/);
  assert.equal(requests.filter(r=>r[0]!=="GET").length,2);

  // A pending result must be suppressed even for the same numeric file ID
  // when the mounted resource identity changes, and the new visit must load
  // its own unedited data instead of inheriting the prior edits.
  await page.evaluate(()=>window.holdResult=true);
  const previousDownloads=downloads.length;
  await button.click();
  await page.waitForFunction(()=>typeof window.releaseResult==="function");
  await visit(3,"Records.csv","text/csv","text","new-document-identity");
  await cell("Original").waitFor();
  await page.waitForFunction(()=>window.heldTerminated===true);
  await page.evaluate(()=>{window.holdResult=false;window.releaseResult()});
  await page.waitForTimeout(200);
  assert.equal(downloads.length,previousDownloads);
  assert.ok(await button.isDisabled());assert.ok(await save.isDisabled());
  assert.equal(requests.filter(r=>r[0]!=="GET").length,2);
  assert.deepEqual(errors,[]);
  console.log("PASS: actual multi-sheet edited copy preserves values, formatting sample, off-preview content, structure, format and dirty state; no shared requests; later saves succeed and a departed resource's late result is suppressed.");
}finally{await browser?.close();server.closeAllConnections();server.close();}
