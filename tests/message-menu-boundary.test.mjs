import test from "node:test";
import assert from "node:assert/strict";
import { measureMessageMenuRoom, measureAnchoredMessageMenuRoom, MESSAGE_MENU_GUTTER, MESSAGE_MENU_INSET } from "../src/messageMenuBoundary.ts";

test("compact controls retain full touch/desktop sizing inside ordinary chat panes",()=>{
  assert.deepEqual(measureMessageMenuRoom(320,140,true),{width:272,height:132,usable:true});
  assert.deepEqual(measureMessageMenuRoom(390,700,true),{width:272,height:352,usable:true});
  assert.deepEqual(measureMessageMenuRoom(1280,700,false),{width:216,height:276,usable:true});
  assert.deepEqual(measureMessageMenuRoom(320,70,false),{width:216,height:62,usable:true});
});

test("small timelines use only their real remaining space and refuse unusable action targets",()=>{
  assert.deepEqual(measureMessageMenuRoom(320,60,true),{width:272,height:52,usable:true});
  assert.deepEqual(measureMessageMenuRoom(320,59,true),{width:272,height:51,usable:false});
  assert.deepEqual(measureMessageMenuRoom(279,400,true),{width:271,height:352,usable:false});
  assert.deepEqual(measureMessageMenuRoom(320,49,false),{width:216,height:41,usable:false});
  assert.deepEqual(measureMessageMenuRoom(223,400,false),{width:215,height:276,usable:false});
  assert.deepEqual(measureMessageMenuRoom(NaN,Infinity,false),{width:0,height:0,usable:false});
});

const rect=(left,top,right,bottom)=>({left,top,right,bottom});
const pane=rect(0,0,320,700);

test("anchored popup fits a whole cap on the available side instead of crossing its trigger",()=>{
  assert.deepEqual(measureAnchoredMessageMenuRoom(pane,rect(260,20,304,64),pane,true),{width:272,height:352,usable:true,side:"bottom"});
  assert.deepEqual(measureAnchoredMessageMenuRoom(pane,rect(260,650,304,694),pane,true),{width:272,height:352,usable:true,side:"top"});
  assert.deepEqual(measureAnchoredMessageMenuRoom(pane,rect(260,328,304,372),pane,true),{width:272,height:316,usable:true,side:"top"});
  assert.deepEqual(measureAnchoredMessageMenuRoom(pane,rect(260,328,292,360),pane,false),{width:216,height:276,usable:true,side:"top"});
});

test("only the real visible pane side counts, including keyboard/viewport clipping",()=>{
  const visible=rect(0,100,320,430);
  assert.deepEqual(measureAnchoredMessageMenuRoom(pane,rect(260,170,304,214),visible,true),{width:272,height:204,usable:true,side:"bottom"});
  assert.equal(measureAnchoredMessageMenuRoom(pane,rect(260,420,304,464),visible,true).usable,false);
  assert.equal(measureAnchoredMessageMenuRoom(pane,rect(260,170,304,214),rect(0,100,279,430),true).usable,false);
  assert.equal(measureAnchoredMessageMenuRoom(pane,rect(260,170,304,214),rect(0,Infinity,320,430),true).usable,false);
  assert.equal(measureAnchoredMessageMenuRoom(rect(0,0,320,120),rect(260,64,304,108),pane,true).height,52);
  assert.equal(measureAnchoredMessageMenuRoom(rect(0,0,320,120),rect(260,64,304,108),pane,true).usable,true);
  assert.equal(measureAnchoredMessageMenuRoom(rect(0,0,320,119),rect(260,63,304,107),pane,true).usable,false);
});

test("every admitted dense-grid placement retains the gutter, pane inset and compact caps",()=>{
  const clip=rect(0,17,320,541);
  for(const coarse of [false,true])for(let top=17;top<540;top+=3){
    const h=coarse?44:32,anchor=rect(260,top,260+h,top+h);
    const room=measureAnchoredMessageMenuRoom(pane,anchor,clip,coarse);
    if(!room.usable)continue;
    const distance=room.side==="top"?anchor.top-clip.top:clip.bottom-anchor.bottom;
    assert.ok(room.height+MESSAGE_MENU_INSET+MESSAGE_MENU_GUTTER<=distance);
    assert.ok(room.height<=(coarse?352:276));
    assert.ok(room.height>=(coarse?52:42));
    assert.equal(room.width,coarse?272:216);
  }
});
