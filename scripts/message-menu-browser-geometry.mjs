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
    if(!element||!element.parentElement?.getAttribute("data-popper-placement"))return false;
    const css=getComputedStyle(element);
    return css.opacity==="1"&&(css.transform==="none"||new DOMMatrixReadOnly(css.transform).isIdentity)&&
      element.getAnimations().every(animation=>animation.playState!=="running"&&!animation.pending)&&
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
    const composerRect=rect(composer), triggerRect=rect(button);
    const hit=document.elementFromPoint(composerRect.x+composerRect.width/2,composerRect.y+composerRect.height/2);
    // The expanded More button remains the same native target at all five
    // interior hit points. Do not mistake an overlapping portalled action
    // (e.g. Copy) for a usable underlying trigger or force a pointer action.
    const triggerHits=[[.5,.5],[.25,.25],[.75,.25],[.25,.75],[.75,.75]].map(([fx,fy])=>{
      const x=triggerRect.left+fx*triggerRect.width,y=triggerRect.top+fy*triggerRect.height;
      const target=document.elementFromPoint(x,y);
      return {x,y,reachable:target===button||button.contains(target),
        tag:target?.tagName,role:target?.getAttribute("role"),label:target?.getAttribute("aria-label")};
    });
    return {popup:rect(popup),timeline:rect(timeline),composer:composerRect,trigger:triggerRect,triggerHits,
      composerReachable:hit===composer||composer.contains(hit),hitTag:hit?.tagName,
      coarse:matchMedia("(hover: none), (any-pointer: coarse)").matches,
      placement:popup.parentElement?.getAttribute("data-popper-placement")};
  });
  assert.ok(facts,"message timeline, popup and composer must exist");
  assert.ok(facts.popup.top>=facts.timeline.top-1&&facts.popup.bottom<=facts.timeline.bottom+1&&
    facts.popup.left>=facts.timeline.left-1&&facts.popup.right<=facts.timeline.right+1,
    "Menu escaped its conversation timeline: "+JSON.stringify(facts));
  assert.ok(facts.composerReachable,"Composer center was covered: "+JSON.stringify(facts));
  const horizontalOverlap=Math.min(facts.popup.right,facts.trigger.right)-Math.max(facts.popup.left,facts.trigger.left);
  const verticalOverlap=Math.min(facts.popup.bottom,facts.trigger.bottom)-Math.max(facts.popup.top,facts.trigger.top);
  assert.ok(horizontalOverlap<=1||verticalOverlap<=1,
    "Open message actions overlap their own trigger: "+JSON.stringify(facts));
  assert.ok(facts.triggerHits.every(hit=>hit.reachable),
    "Open message actions make their own trigger unreachable: "+JSON.stringify(facts));
  assert.ok(facts.popup.width>=(facts.coarse?264:212)&&facts.popup.width<=(facts.coarse?272:220)&&
    facts.popup.height<=(facts.coarse?352:276),"Popup exceeded compact pointer-appropriate bounds: "+JSON.stringify(facts));
  return facts;
}
