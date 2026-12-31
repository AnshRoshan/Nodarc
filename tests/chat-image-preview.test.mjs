import test from "node:test";
import assert from "node:assert/strict";
import { currentSingleImage, previewDimensions, loadedPreviewImage, drawLoadedPreview,
  MAX_PREVIEW_PIXELS, MAX_PREVIEW_SIDE } from "../src/chatImagePreview.ts";

const locator="/api/chat-image/42",origin="https://chat.example.invalid";
const row={id:5,body:`![Sample image](${locator})`};
const decoded=(overrides={})=>({
  getAttribute:name=>name==="src"?locator:null,currentSrc:origin+locator,
  complete:true,naturalWidth:4000,naturalHeight:2000,...overrides,
});

test("only a unique currently loaded canonical single-image attachment is admitted",()=>{
  assert.deepEqual(currentSingleImage([row],5,locator),{message:5,locator,name:"Sample image",kind:"image"});
  for(const [rows,id,url] of [[[],5,locator],[[row,row],5,locator],[[row],4,locator],
    [[row],5,"https://example.invalid/api/chat-image/42"],[[row],5,"/api/chat-image/43"],
    [[{...row,body:"ordinary text"}],5,locator],
    [[{...row,body:`mixed ![Image](${locator})`}],5,locator],
    [[{...row,body:`[File](${locator})`}],5,locator]]){
    assert.equal(currentSingleImage(rows,id,url),null);
  }
});

test("preview dimensions never upscale, preserve aspect to pixel rounding and bound pixels",()=>{
  assert.deepEqual(previewDimensions(10,20),{width:10,height:20});
  assert.deepEqual(previewDimensions(4000,2000),{width:2048,height:1024});
  for(const [w,h] of [[4000,4000],[900,1000000],[1000000,900],[Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER]]){
    const result=previewDimensions(w,h);
    assert.ok(result&&result.width>0&&result.height>0);
    assert.ok(result.width<=Math.min(w,MAX_PREVIEW_SIDE)&&result.height<=Math.min(h,MAX_PREVIEW_SIDE));
    assert.ok(result.width*result.height<=MAX_PREVIEW_PIXELS);
  }
  for(const args of [[0,2],[-1,5],[NaN,4],[Infinity,1],[1.5,8]])assert.equal(previewDimensions(...args),null);
});

test("only the exact already-decoded source can be drawn, never a stale or foreign source",()=>{
  assert.equal(loadedPreviewImage(decoded(),locator,origin),true);
  for(const source of [decoded({complete:false}),decoded({naturalWidth:0}),
    decoded({currentSrc:origin+"/api/chat-image/43"}),decoded({currentSrc:"https://outside.invalid"+locator}),
    decoded({getAttribute:()=>"/api/chat-image/43"})]){
    assert.equal(loadedPreviewImage(source,locator,origin),false);
  }
});

test("draws only a bounded frame into supplied canvas; close clears buffer; failure also clears",()=>{
  const source=decoded(),draws=[],canvas={width:300,height:150,getContext:type=>{
    assert.equal(type,"2d");return {drawImage:(...args)=>draws.push(args)};
  }};
  const clear=drawLoadedPreview(canvas,source,locator,origin);
  assert.equal(typeof clear,"function");
  assert.deepEqual(draws,[[source,0,0,2048,1024]]);
  assert.deepEqual([canvas.width,canvas.height],[2048,1024]);
  clear();clear();assert.deepEqual([canvas.width,canvas.height],[0,0]);
  assert.equal(drawLoadedPreview(canvas,decoded({complete:false}),locator,origin),null);
  assert.equal(draws.length,1);assert.deepEqual([canvas.width,canvas.height],[0,0]);
  canvas.getContext=()=>({drawImage:()=>{throw Error("decode changed")}});
  assert.equal(drawLoadedPreview(canvas,source,locator,origin),null);
  assert.deepEqual([canvas.width,canvas.height],[0,0]);
  canvas.getContext=()=>null;
  assert.equal(drawLoadedPreview(canvas,source,locator,origin),null);
  assert.deepEqual([canvas.width,canvas.height],[0,0]);
});
