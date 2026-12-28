import assert from "node:assert/strict";

// The main harness supplies an already authenticated page on its isolated
// loopback bridge. Observe traffic without routing or replacing any response.
export async function verifyChatSearchContext({page,origin,groupId,original,reply,replyId}) {
  const historyPath=`/api/chat-history/groups/${groupId}`;
  const historyReads=[];
  const trackHistory=request=>{
    const url=new URL(request.url());
    if(url.origin===origin&&url.pathname.startsWith("/api/chat-history/")) {
      historyReads.push([request.method(),url.pathname,url.searchParams.get("before_id"),url.searchParams.get("limit")]);
    }
  };
  const search=page.getByRole("dialog",{name:"Search this conversation",exact:true});
  const matches=search.getByRole("list",{name:"Search matches",exact:true});
  const words=search.getByLabel("Words to find",{exact:true});
  const context=search.getByRole("list",{name:"Message and preceding context",exact:true});
  const view=matches.getByRole("button",{name:`View context for match #${replyId}`,exact:true});

  page.on("request",trackHistory);
  try {
    await page.getByRole("button",{name:"Search this conversation",exact:true}).press("Enter");
    await words.fill("roundtrip reply");
    await words.press("Enter");
    await matches.getByText(reply,{exact:true}).waitFor({state:"visible"});
    await view.waitFor({state:"visible"});
    assert.equal(await view.getAttribute("aria-expanded"),"false");
    assert.equal(await context.count(),0,"Result context must start collapsed");
    assert.deepEqual(historyReads,[],"Search alone must not request history");

    const [result]=await Promise.all([
      page.waitForResponse(response=>{
        const url=new URL(response.url());
        return url.origin===origin&&url.pathname===historyPath&&response.request().method()==="GET";
      }),
      view.press("Enter"),
    ]);
    assert.equal(result.status(),200,"Context lookup must succeed against the backend");
    assert.deepEqual(historyReads,[["GET",historyPath,String(replyId+1),"10"]],"Context lookup must use the scoped bounded cursor");
    await context.getByText(original,{exact:true}).waitFor({state:"visible"});
    await context.getByText(reply,{exact:true}).waitFor({state:"visible"});
    const entries=context.getByRole("listitem");
    const n=await entries.count();
    assert.ok(n>=2&&n<=10,"Context must remain bounded and include the preceding message");
    assert.equal(await entries.nth(n-2).getByText(original,{exact:true}).count(),1);
    assert.equal(await entries.nth(n-1).getByText(reply,{exact:true}).count(),1);
    const close=matches.getByRole("button",{name:"Close context",exact:true});
    assert.equal(await close.getAttribute("aria-expanded"),"true");
    assert.ok(await close.evaluate(el=>el===document.activeElement),"The expanded toggle must retain keyboard focus");

    await words.fill("roundtrip alpha");
    await words.press("Enter");
    await matches.getByText(original,{exact:true}).waitFor({state:"visible"});
    await context.waitFor({state:"hidden"});
    await matches.getByText(reply,{exact:true}).waitFor({state:"hidden"});
    assert.deepEqual(historyReads,[["GET",historyPath,String(replyId+1),"10"]],"New search must clear context without fetching it");
    await words.press("Escape");
    await search.waitFor({state:"hidden"});
    for(const message of [original,reply]) {
      const timeline=page.locator("[data-chat-row]").filter({has:page.getByText(message,{exact:true})});
      await timeline.waitFor({state:"visible"});
      assert.equal(await timeline.count(),1,"Context must not duplicate a live message");
    }
  } finally { page.off("request",trackHistory); }
}
