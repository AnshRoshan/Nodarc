// Mounted conversation alert mute acceptance; no backend, credentials, or real data.
// NODE_PATH=<esbuild, React app dependencies, Playwright> \
// CORTEX_TEST_CHROMIUM=<pinned Chromium, optional> node scripts/conversation-alert-mutes-browser.mjs
// Mounts the actual WorkspaceApp, ChatView, Explorer list, and switches. Only
// heavyweight editor and encrypted chat transport are replaced by local fixtures.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const { build } = require("esbuild"), { chromium } = (()=>{try{return require("playwright")}catch{return require("playwright-core")}})();
const result = await build({
  absWorkingDir: root, entryPoints: ["tests/fixtures/conversation-alert-mutes.jsx"], bundle: true, write: false,
  jsx: "automatic", target: "es2022", nodePaths: [dirname(dirname(require.resolve("react/package.json")))],
  define: { "process.env.NODE_ENV": '"production"', "import.meta.env.BASE_URL": '"/"' }, plugins: [{
    name: "unused-heavy-editor-and-chat-transport-fixture", setup(b) {
      b.onResolve({filter:/^\.\/(EditorPane|editorThemes|crypto)$/}, a => ({path:a.path,namespace:"qa"}));
      b.onLoad({filter:/.*/,namespace:"qa"}, ({path}) => ({
        contents: path === "./crypto" ? `export class FetchError extends Error {
          constructor(message,status) { super(message); this.status=status; }
        }
        export async function encFetch(path, init={}) {
          const r=await fetch(path,{...init,body:init.body && JSON.stringify(init.body)});
          if(!r.ok) throw new FetchError("Synthetic route failure",r.status);
          return r.json();
        }
        export async function getSession() { throw new Error("Unused fixture socket"); }
        export function resetSession() {}
        export async function wsSeal() { throw new Error("Unused fixture socket"); }
        export async function wsOpen() { throw new Error("Unused fixture socket"); }`
        : path === "./editorThemes" ? 'export const EDITOR_THEMES=[], SWATCHES={}, useEditorThemeId=()=>["default"], registerThemes=()=>{}, resolveMonacoTheme=()=>"vs"'
        : 'export default function UnusedEditorPane(){return null}'
      }));
    }
  }],
});
const browser=await chromium.launch({ headless:true,
  ...(process.env.CORTEX_TEST_CHROMIUM ? { executablePath:process.env.CORTEX_TEST_CHROMIUM } : {}) });
const origin = "https://navigation.example.invalid";
const start = origin + "/north-quarterly-plan";
const progress = s => console.log("PASS " + s);
const chat = page => page.getByRole("navigation",{name:"Conversations",exact:true});
// Conversation buttons include their preview/sender and presence in their
// accessible names. Match the exact rendered title, not a substring of that
// composite name: a group preview may mention the same name as a DM title.
const conversationRow = (page, title) => chat(page).getByRole("button")
  .filter({has:page.getByText(title,{exact:true})});
const files = page => page.getByRole("navigation",{name:"Files",exact:true});
const file = (page, slug) => files(page).getByText(slug+".txt",{exact:true});
const groupInput = page => page.getByPlaceholder("Message the group…",{exact:true});
const dmInput = page => page.getByPlaceholder("Message Peer Example…",{exact:true});
async function press(locator,key="Enter"){await locator.focus();await locator.press(key);}
async function assertReady(page,input,value="") {
  await input.waitFor();
  await page.waitForFunction(([placeholder,value])=>{
    const el=[...document.querySelectorAll("textarea")].find(e=>e.placeholder===placeholder);
    return !!el && !el.disabled && el.value===value;
  },[await input.getAttribute("placeholder"),value]);
}
async function browserPage(width, sidebarWidth) {
  const context=await browser.newContext({viewport:{width,height:860},serviceWorkers:"block"});
  const page=await context.newPage(); page.setDefaultTimeout(15000);
  const errors=[], attempted=[];
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",route=>{
    if(route.request().isNavigationRequest() && route.request().url()===start)
      return route.fulfill({contentType:"text/html",body:'<!doctype html><div id="root"></div>'});
    attempted.push(route.request().url());return route.abort();
  });
  await page.routeWebSocket("**/*",ws=>ws.close());
  await page.goto(start);
  if (sidebarWidth != null)
    await page.evaluate(w => localStorage.setItem("cortex-sidebar-w", JSON.stringify(w)), sidebarWidth);
  await page.addScriptTag({content:result.outputFiles[0].text});
  await file(page,"north-quarterly-plan").waitFor();
  return {context,page,errors,attempted};
}
async function noLeaks(page,errors,attempted) {
  assert.deepEqual(errors,[],"uncaught browser errors");
  assert.deepEqual(attempted.filter(u=>!u.startsWith(origin+"/")),[],"fixture attempted unexpected external HTTP");
  assert.deepEqual(await page.evaluate(()=>window.qaFixture.sends),[],"navigation sent a message");
}
async function showList(page){
  const back=page.getByRole("button",{name:"Back to conversations",exact:true});
  if(await back.isVisible())await press(back);
  await chat(page).waitFor();
}
async function selectChat(page,kind,name){
  await showList(page);
  await chat(page).getByRole("button",{name:kind==="group"?"Groups":"People",exact:true}).click();
  await conversationRow(page,name).click();
  await assertReady(page,kind==="group"?groupInput(page):dmInput(page));
}
async function refresh(page){
  const before=await page.evaluate(()=>window.qaFixture.reads.filter(x=>x[1]==="/api/chat/overview").length);
  await page.evaluate(()=>window.qaFixture.pollOverview());
  await page.waitForFunction(n=>window.qaFixture.reads.filter(x=>x[1]==="/api/chat/overview").length>n,before);
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
}
async function change(page,changes){
  await page.evaluate(changes=>changes.forEach(([key,body,unread])=>window.qaFixture.update(key,body,unread)),changes);
  await refresh(page);
}
// Exercise the real sidebar and detail pane, not the static Pages demo.
async function unreadFilterAcceptance(width, sidebarWidth) {
  const {context,page,errors,attempted}=await browserPage(width,sidebarWidth);
  try {
    await press(page.getByRole("button",{name:"Chat",exact:true}));
    await selectChat(page,"group","North space");
    await showList(page);
    await refresh(page);
    const nav=chat(page);
    const filters=nav.getByRole("group",{name:"Conversation filters",exact:true});
    const choose=label=>filters.getByRole("button",{name:label,exact:true});
    const north=conversationRow(page,"North space");
    const south=conversationRow(page,"South space");
    const peer=conversationRow(page,"Peer Example");
    const personal=conversationRow(page,"Personal");
    const markers=()=>page.evaluate(()=>Object.keys(localStorage)
      .filter(key=>key.startsWith("cortex-chat-read-v2:")).sort()
      .map(key=>[key,localStorage.getItem(key)]));
    await press(choose("Unread"),"Space");
    assert.equal(await choose("Unread").getAttribute("aria-pressed"),"true");
    assert.equal(await choose("Unread").evaluate(el=>el===document.activeElement),true);
    await nav.getByText("No unread chats.",{exact:true}).waitFor();
    assert.equal(await north.count(),0);
    assert.equal(await peer.count(),0);

    // Newly observed activity may add either kind while the user is filtering.
    await change(page,[["g:20","South unread",3],["dm:2","Peer unread",2]]);
    await south.waitFor(); await peer.waitFor();
    assert.equal(await north.count(),0);
    assert.equal(await personal.count(),0);
    assert.equal(await south.getByText("3",{exact:true}).count(),1);
    assert.equal(await peer.getByText("2",{exact:true}).count(),1);
    const before=await markers();
    assert.ok(before.length>0,"read marker fixture was not initialized");
    const search=nav.getByRole("textbox",{name:"Search conversations or people"});
    await search.fill("South");
    await south.waitFor();
    assert.equal(await peer.count(),0);
    await search.fill("fixture unmatched");
    await nav.getByText("No unread chats match your search.",{exact:true}).waitFor();
    await search.fill("");
    await south.waitFor(); await peer.waitFor();

    // The filter never retargets the current conversation or changes its
    // unread markers, and changing back restores the original list behavior.
    await press(choose("People"));
    await peer.waitFor();assert.equal(await south.count(),0);
    await press(choose("Groups"));
    await south.waitFor(); await north.waitFor(); await personal.waitFor();
    assert.equal(await peer.count(),0);
    assert.equal(await north.getAttribute("aria-current"),"true");
    await press(choose("All"));
    await peer.waitFor(); await south.waitFor(); await north.waitFor();
    await press(choose("Unread"),"Space");
    assert.deepEqual(await markers(),before,"filter selection or search changed a read marker");
    assert.equal(await choose("Unread").getAttribute("aria-pressed"),"true");
    assert.equal(await choose("Unread").evaluate(el=>el===document.activeElement),true);
    assert.equal(await filters.evaluate(el=>{
      const parent=el.closest("nav").getBoundingClientRect();
      const boxes=[...el.querySelectorAll("button")].map(button=>button.getBoundingClientRect());
      return boxes.length===4 && boxes.every(box=>box.width>0 && box.height>0 &&
        box.left>=parent.left && box.right<=parent.right+1 &&
        box.left>=0 && box.right<=innerWidth+1);
    }),true,"filter row overflows the conversation sidebar");

    // A fresh projection with no unread activity removes the rows rather than
    // leaving stale phantom unread counts. The selection remains North.
    await change(page,[["g:20","South caught up",0],["dm:2","Peer caught up",0]]);
    await nav.getByText("No unread chats.",{exact:true}).waitFor();
    assert.equal(await south.count(),0); assert.equal(await peer.count(),0);
    assert.deepEqual(await markers(),before,"filtering the refreshed overview advanced a marker");
    const openCurrent=nav.getByRole("button",{name:"Open current conversation",exact:true});
    if(await openCurrent.isVisible())await press(openCurrent);
    await assertReady(page,groupInput(page));
    await page.getByText("Group fixture message 10",{exact:true}).waitFor();
    await noLeaks(page,errors,attempted);
    progress(width+"px"+(sidebarWidth?" at "+sidebarWidth+"px sidebar":"")+
      " actual positive-only Unread filter, live update, search, current selection, read-marker purity, keyboard and fit");
  } finally { await context.close(); }
}

try {
  for(const [width,sidebarWidth] of [[320,undefined],[1280,180]])
    await unreadFilterAcceptance(width,sidebarWidth);
  for(const width of [390,1280]){
    const {context,page,errors,attempted}=await browserPage(width);
    try{
      const bell=page.getByRole("button",{name:/^Conversation alerts for this visit:/});
      const labels={default:"General settings",mentions:"Mentions only",muted:"Muted"};
      const toasts=page.locator("#chakra-toast-manager-bottom-right");
      const toast=label=>toasts.getByText(label,{exact:true});
      const alerts=()=>page.evaluate(()=>window.qaFixture.alerts());
      const modeIs=async mode=>{
        await bell.waitFor();
        await page.waitForFunction(label=>[...document.querySelectorAll("button")]
          .some(b=>!b.disabled&&b.getAttribute("aria-label")===`Conversation alerts for this visit: ${label}`),labels[mode]);
      };
      const pressed=expected=>modeIs(expected?"muted":"default");
      const popup=page.getByRole("dialog",{name:"Conversation alert mode",exact:true});
      const radio=mode=>popup.getByRole("radio",{name:labels[mode],exact:true});
      const bellFocused=()=>page.waitForFunction(()=>document.activeElement?.getAttribute("aria-label")?.startsWith("Conversation alerts for this visit:"));
      const alertOptionsClosed=async phase=>{
        try {
          await popup.waitFor({state:"hidden"});
          // Check the actual DOM section as well as the accessible locator.
          // Opacity zero or a hidden positioner is not sufficient if the
          // inner motion element overrides visibility during its exit.
          await page.waitForFunction(()=>[...document.querySelectorAll('[aria-label="Conversation alert mode"]')].every(el=>{
            const r=el.getBoundingClientRect();
            return getComputedStyle(el).display==="none" && r.width===0 && r.height===0;
          }));
          assert.equal(await bell.getAttribute("aria-expanded"),"false");
        } catch(error) {
          const state=await page.evaluate(()=>{
            const brief=el=>{
              if(!el)return null;
              const style=getComputedStyle(el);
              return {tag:el.tagName,role:el.getAttribute("role"),label:el.getAttribute("aria-label")?.slice(0,100),
                expanded:el.getAttribute("aria-expanded"),hidden:el.getAttribute("aria-hidden"),
                display:style.display,visibility:style.visibility,opacity:style.opacity};
            };
            return {
              bell:brief(document.querySelector('button[aria-label^="Conversation alerts for this visit:"]')),
              focus:brief(document.activeElement),
              panels:[...document.querySelectorAll('[aria-label="Conversation alert mode"]')].slice(0,4)
                .map(el=>({...brief(el),parent:brief(el.parentElement),children:el.childElementCount}))
            };
          }).catch(()=>({unavailable:true}));
          console.error("Synthetic alert popup close failure",width,phase,JSON.stringify(state));
          throw error;
        }
      };
      const openAlertOptions=async (key="Enter")=>{
        const current=(await bell.getAttribute("aria-label")).split(": ").at(-1);
        try {
          await press(bell,key);
          await popup.waitFor();
          await popup.getByText("Until you leave this organization or reload. General settings still apply. Unread counts stay.",{exact:true}).waitFor();
          assert.equal(await popup.getByRole("radio",{name:current,exact:true}).isChecked(),true);
          await page.waitForFunction(()=>document.activeElement?.matches('input[type="radio"]:checked') &&
            !!document.activeElement.closest('[aria-label="Conversation alert mode"]'));
          assert.equal(await popup.evaluate(el=>{
            const r=el.getBoundingClientRect();return r.left>=-1&&r.right<=innerWidth+1;
          }),true,"alert options exceed viewport");
        } catch(error) {
          // Bounded diagnostics only after a failure, with no message text,
          // identifiers, credentials, or DOM markup. Keep assertion intact.
          const state=await page.evaluate(()=>{
            const opener=document.querySelector('button[aria-label^="Conversation alerts for this visit:"]');
            const panel=document.querySelector('[aria-label="Conversation alert mode"]');
            const active=document.activeElement,style=panel?getComputedStyle(panel):null;
            const checked=panel?.querySelectorAll('input[type="radio"]:checked')??[];
            const bounds=panel?.getBoundingClientRect();
            return {hasFocus:document.hasFocus(),documentHidden:document.hidden,
              expanded:opener?.getAttribute("aria-expanded"),display:style?.display,
              visibility:style?.visibility,opacity:style?.opacity,
              width:bounds?.width,height:bounds?.height,
              checkedCount:checked.length,checkedDisabled:checked[0]?.disabled,
              activeTag:active?.tagName,activeRole:active?.getAttribute("role"),
              activeIsBell:active===opener,activeInPanel:!!panel&&panel.contains(active),
              activeIsCheckedRadio:!!active?.matches('input[type="radio"]:checked')};
          }).catch(()=>({unavailable:true}));
          console.error("Synthetic alert popup open failure",width,key,JSON.stringify(state));
          throw error;
        }
      };
      const chooseMode=async (mode,key="Enter")=>{
        await openAlertOptions(key);
        const option=radio(mode);
        await option.check();
        await modeIs(mode);
        assert.equal(await option.isChecked(),true);
        await press(option,"Escape");
        await alertOptionsClosed("selection Escape");
        await bellFocused();
      };
      await press(page.getByRole("button",{name:"Chat",exact:true}));
      await selectChat(page,"group","North space");
      await pressed(false);
      assert.ok(await bell.evaluate(b=>b.getBoundingClientRect().right<=window.innerWidth+1));

      // Real keyboard transitions, with no simulated focus transfer: Escape
      // restores the bell; Tab reaches the actual next header control; the
      // reverse Tab returns to the bell through the native radio tab stop.
      await openAlertOptions("Space");
      await page.keyboard.press("Escape");
      await alertOptionsClosed("Escape"); await bellFocused();
      await openAlertOptions();
      await page.keyboard.press("Tab");
      await alertOptionsClosed("Tab");
      const clear=page.getByRole("button",{name:"Clear conversation",exact:true});
      assert.equal(await clear.evaluate(el=>document.activeElement===el),true,"Tab did not reach the next header control");
      await openAlertOptions();
      await page.keyboard.press("Shift+Tab");
      await alertOptionsClosed("Shift+Tab"); await bellFocused();
      await pressed(false);
      await change(page,[["g:10","North first alert",2],["g:20","South first alert",3]]);
      await toast("North first alert").waitFor();await toast("South first alert").waitFor();
      await chooseMode("muted","Space");await pressed(true);
      await toast("North first alert").waitFor({state:"hidden"});
      assert.equal(await toast("South first alert").isVisible(),true,"mute closed another conversation's toast");
      // No audible replay from a newly observed but individually muted thread.
      await page.waitForTimeout(450);
      const beforeMute=await alerts();
      await change(page,[["g:10","North muted activity",7]]);
      assert.equal(await toast("North muted activity").count(),0);
      assert.equal((await alerts()).soundStarts,beforeMute.soundStarts);
      // Search remains available; the scope toggle belongs to alerts only.
      await page.getByRole("button",{name:"Search this conversation",exact:true}).click();
      const search=page.getByRole("dialog",{name:"Search this conversation",exact:true});
      await search.waitFor();await search.getByLabel("Words to find",{exact:true}).press("Escape");
      await search.waitFor({state:"hidden"});await pressed(true);

      // An independently selected DM is not muted. Inactive group unread
      // counts and passive inbox entries retain the muted activity.
      await selectChat(page,"dm","Peer Example");await pressed(false);
      await showList(page);await chat(page).getByRole("button",{name:"Groups",exact:true}).click();
      const north=conversationRow(page,"North space");
      assert.match(await north.textContent(),/North muted activity/);
      assert.equal(await north.getByText("7",{exact:true}).count(),1);
      await page.getByRole("button",{name:"Notifications",exact:true}).click();
      const inbox=page.getByRole("dialog",{name:"Notifications",exact:true});
      await inbox.getByText("North muted activity",{exact:true}).waitFor();
      await inbox.getByRole("button",{name:"Close notifications",exact:true}).click();
      await inbox.waitFor({state:"hidden"});
      await selectChat(page,"dm","Peer Example");await pressed(false);
      await chooseMode("muted");await pressed(true);
      await selectChat(page,"group","North space");await pressed(true);
      await chooseMode("default");await pressed(false);
      await refresh(page);
      assert.equal(await toast("North muted activity").count(),0,"unmute replayed a watermark");
      await page.waitForTimeout(450);
      const beforeUnmute=await alerts();
      await change(page,[["g:10","North live after unmute",8],["dm:2","Peer muted activity",9]]);
      await toast("North live after unmute").waitFor();
      assert.equal(await toast("Peer muted activity").count(),0);
      assert.ok((await alerts()).soundStarts>beforeUnmute.soundStarts);

      // Mentions-only is an independent third mode. Tightening closes
      // the selected chat's transient alerts, not unread markers or inbox.
      const readMarkers=()=>page.evaluate(()=>Object.keys(localStorage)
        .filter(key=>key.startsWith("cortex-chat-read-v2:")).sort().map(key=>[key,localStorage.getItem(key)]));
      const beforeMode=await readMarkers();
      await chooseMode("mentions");
      await toast("North live after unmute").waitFor({state:"hidden"});
      assert.deepEqual(await readMarkers(),beforeMode);
      await page.waitForTimeout(450);
      const beforeMention=await alerts();
      await change(page,[["g:10","North not a mention",11]]);
      assert.equal(await toast("North not a mention").count(),0);
      assert.equal((await alerts()).soundStarts,beforeMention.soundStarts);
      await chooseMode("default"); await refresh(page);
      assert.equal(await toast("North not a mention").count(),0,"relaxing mentions replayed a watermark");
      await chooseMode("mentions");
      await change(page,[["g:10","@Fixture Member North true mention",12]]);
      await toast("@Fixture Member North true mention").waitFor();
      assert.ok((await alerts()).soundStarts>beforeMention.soundStarts);

      // Synthetic desktop permission/notification/focus, no OS permission or
      // audio device. A muted DM and a non-mention group update cannot alert.
      await page.evaluate(()=>window.qaFixture.setFocused(false));
      const beforeDesktop=await alerts();
      await change(page,[["dm:2","Peer background muted",10],["g:10","North background non-mention",13]]);
      assert.equal((await alerts()).desktop.length,beforeDesktop.desktop.length);
      assert.equal(await toast("North background non-mention").count(),0);
      await change(page,[["g:10","@Fixture Member North background mention",14]]);
      await page.waitForFunction(n=>window.qaFixture.alerts().desktop.length===n+1,beforeDesktop.desktop.length);
      const created=await alerts();
      assert.equal(created.soundStarts,beforeDesktop.soundStarts);
      assert.equal(created.permissionRequests,0);
      assert.equal(created.desktop.at(-1).closed,false,"desktop notice was not open before return");
      // Background delivery is synthetic. An actual user must return to the
      // app before keyboard interaction; restore its foreground projection,
      // keeping the exact already-created desktop notice available to mute.
      await page.evaluate(()=>window.qaFixture.setFocused(true));
      await page.waitForFunction(()=>document.hasFocus()&&!document.hidden);
      assert.deepEqual(await alerts(),created,"foreground return changed or replayed the desktop notice");
      // Re-open normally on the returned foreground app. Escape must close
      // only the options and restore the bell, without changing delivery.
      await openAlertOptions("Space");
      await page.keyboard.press("Escape");
      await alertOptionsClosed("foreground return Escape");await bellFocused();
      assert.deepEqual(await alerts(),created,"opening/closing options changed or replayed the desktop notice");
      await chooseMode("muted");await pressed(true);
      const mutedAlerts=await alerts();
      assert.equal(mutedAlerts.desktop.at(-1).closed,true,"explicit mute did not close this thread's desktop alert");
      assert.deepEqual(mutedAlerts,{...created,desktop:created.desktop.map((notice,index)=>
        index===created.desktop.length-1?{...notice,closed:true}:notice
      )},"explicit mute altered another notice, sound or permission state");

      // Current accepted group projection disappears and reappears with the
      // same numeric ID: the old visit choice must not resurrect.
      await page.evaluate(()=>window.qaFixture.hideGroup(10,true));await refresh(page);
      await bell.waitFor({state:"detached"});
      await page.evaluate(()=>window.qaFixture.hideGroup(10,false));await refresh(page);
      await pressed(false);

      // Both restrictive modes are memory-only; exact account switch
      // reuses the synthetic viewer ID but starts an entirely fresh visit.
      await chooseMode("mentions");await modeIs("mentions");
      await selectChat(page,"dm","Peer Example");await pressed(true);
      await page.evaluate(()=>window.qaFixture.switchAccount());
      // The existing global section preference restores the conversation
      // list, not the previous account's current mute state.
      await chat(page).waitFor();
      await selectChat(page,"group","North space");await pressed(false);
      await selectChat(page,"dm","Peer Example");await pressed(false);
      await chooseMode("muted");await pressed(true);
      await showList(page);
      await page.getByRole("button",{name:"Account",exact:true}).click();
      await page.getByRole("menuitem",{name:"Sign out",exact:true}).click();
      await page.waitForFunction(()=>window.qaFixture.logoutCount===1);
      // Synthetic logout callback intentionally leaves this fixture visible:
      // the explicit logout action already cleared the in-memory choices.
      // Existing draft purge closes a still-mounted desktop conversation,
      // so reopen via a different conversation before inspecting the DM.
      await selectChat(page,"group","North space");await pressed(false);
      await selectChat(page,"dm","Peer Example");await pressed(false);

      if(width===1280){
        // Exercise a genuine existing roster-loss path: the group details
        // read becomes unavailable when opening its membership panel.
        await selectChat(page,"group","South space");await pressed(false);
        await chooseMode("muted");await pressed(true);
        await page.evaluate(()=>window.qaFixture.denyDetail(20,true));
        await page.getByRole("button",{name:"Switch space",exact:true}).click();
        await page.getByRole("button",{name:"South space actions",exact:true}).click();
        await page.getByRole("menuitem",{name:"Manage members…",exact:true}).click();
        await chat(page).getByRole("button",{name:"Groups",exact:true}).click();
        await conversationRow(page,"South space").waitFor({state:"detached"});
        await selectChat(page,"group","North space");await pressed(false);
      }
      assert.equal(await page.evaluate(()=>Object.keys(localStorage).some(k=>/mute/i.test(k))),false);
      await noLeaks(page,errors,attempted);
      progress(width+"px actual group/DM independent visit alert modes, true mentions, passive unread/inbox, no replay, scoped desktop closure, admission and account reset");
    }finally{await context.close();}
  }
} finally {await browser.close();}
