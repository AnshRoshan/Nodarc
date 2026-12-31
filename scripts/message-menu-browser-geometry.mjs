import assert from "node:assert/strict";

// Diagnose a genuinely unusable test-pane before attempting to open. Do
// not expand the fixture or bypass a disabled/overlapping product menu.
export async function assertAvailableMessageMenuRoom(trigger){
  const facts=await trigger.evaluate(button=>{
    let timeline=button.parentElement;
    while(timeline&&getComputedStyle(timeline).overflowY!=="auto")timeline=timeline.parentElement;
    return timeline&&{width:timeline.clientWidth,height:timeline.clientHeight,
      viewportWidth:innerWidth,viewportHeight:innerHeight,
      coarse:matchMedia("(hover: none), (any-pointer: coarse)").matches};
  });
  assert.ok(facts&&Math.min(facts.width,facts.viewportWidth-8)-8>=(facts.coarse?272:216)&&
    Math.min(facts.height,facts.viewportHeight-16)-8>=(facts.coarse?52:42),
    "Test conversation does not have usable menu room: "+JSON.stringify(facts));
}

// Synthetic mounted regression only: wait for the exact menu's animation and
// then check its real boundary and native pointer hit at the composer center.
export async function assertMessageMenuGeometry(page,trigger){
  const id=await trigger.getAttribute("aria-controls");
  assert.ok(id);
  await page.waitForFunction(menuId=>{
    const element=document.getElementById(menuId);
    return !!element&&!!element.parentElement?.getAttribute("data-popper-placement")&&
      Math.abs(element.getBoundingClientRect().width-element.offsetWidth)<0.5;
  },id);
  const facts=await trigger.evaluate(button=>{
    const popup=document.getElementById(button.getAttribute("aria-controls"));
    let timeline=button.parentElement;
    while(timeline&&getComputedStyle(timeline).overflowY!=="auto")timeline=timeline.parentElement;
    const composer=document.querySelector("textarea");
    if(!popup||!timeline||!composer)return null;
    const rect=el=>{const {x,y,width,height,top,bottom,left,right}=el.getBoundingClientRect();
      return {x,y,width,height,top,bottom,left,right};};
    const composerRect=rect(composer);
    const hit=document.elementFromPoint(composerRect.x+composerRect.width/2,composerRect.y+composerRect.height/2);
    return {popup:rect(popup),timeline:rect(timeline),composer:composerRect,
      composerReachable:hit===composer||composer.contains(hit),hitTag:hit?.tagName,
      coarse:matchMedia("(hover: none), (any-pointer: coarse)").matches,
      placement:popup.parentElement?.getAttribute("data-popper-placement")};
  });
  assert.ok(facts,"message timeline, popup and composer must exist");
  assert.ok(facts.popup.top>=facts.timeline.top-1&&facts.popup.bottom<=facts.timeline.bottom+1&&
    facts.popup.left>=facts.timeline.left-1&&facts.popup.right<=facts.timeline.right+1,
    "Menu escaped its conversation timeline: "+JSON.stringify(facts));
  assert.ok(facts.composerReachable,"Composer center was covered: "+JSON.stringify(facts));
  assert.ok(facts.popup.width>=(facts.coarse?264:212)&&facts.popup.width<=(facts.coarse?272:220)&&
    facts.popup.height<=(facts.coarse?352:276),"Popup exceeded compact pointer-appropriate bounds: "+JSON.stringify(facts));
  return facts;
}
