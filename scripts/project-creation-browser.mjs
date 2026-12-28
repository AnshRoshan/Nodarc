// Opt-in mounted project-creation acceptance. NODE_PATH: app dependencies,
// esbuild and Playwright Core. NODARC_TEST_CHROMIUM: local Chromium binary.
// Actual WorkspaceApp + project switcher + API wrapper. Synthetic reads/writes;
// only the unrelated heavy editor and encrypted chat transport are stubbed.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url), root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { build } = require("esbuild"), { chromium } = require("playwright-core");
const packages = dirname(dirname(require.resolve("react/package.json")));
const { outputFiles } = await build({
  absWorkingDir: root, bundle: true, write: false, jsx: "automatic", target: "es2022",
  nodePaths: [packages], define: { "process.env.NODE_ENV": '"production"', "import.meta.env.BASE_URL": '"/"' },
  stdin: { loader: "js", resolveDir: root, contents: `
    import "./tests/fixtures/workspace-navigation.jsx";
    const original = window.fetch;
    const attempts = [], additions = [], held = [];
    let mode = "lost", expose = true, preflightError = false, holdRead = false, groupDrift = false;
    const json = (body,status=200) => new Response(JSON.stringify(body),{status});
    window.projectFixture = { attempts, held, setMode: value => {mode=value},
      reveal: () => {expose=true}, denyNext: () => {preflightError=true},
      renameNext: () => {groupDrift=true}, holdNext: () => {holdRead=true} };
    window.fetch = async (input,init={}) => {
      const url = new URL(typeof input === "string" ? input : input.url, location.href);
      const method=init.method??"GET", path=url.pathname;
      if (path==="/api/org" && method==="GET") {
        const scoped = url.searchParams.get("org")==="5";
        if (scoped && preflightError) {preflightError=false;return json({},503)}
        const response = await original(input,init), data=await response.json();
        if (expose) data.workspaces.push(...additions);
        if (scoped && groupDrift) {groupDrift=false;data.groups[0].name="Renamed before submit";}
        if (scoped && holdRead) {holdRead=false;return new Promise(resolve=>held.push(()=>resolve(json(data))));}
        return json(data);
      }
      if (/^\\/api\\/groups\\/\\d+\\/workspaces$/.test(path) && method==="POST") {
        if (init.redirect !== "error" || init.credentials !== "include" || !(init.signal instanceof AbortSignal))
          throw new Error("Project request lost its visit-bound same-route options");
        const name=JSON.parse(init.body).name;
        const group_id=Number(path.split("/")[3]), id=900+attempts.length;
        const workspace={id,group_id,created_by:1,name,slug:"created-"+id};
        attempts.push({group_id,name});
        additions.push(workspace);
        if (mode==="lost") return json({},503); // model committed write + missing receipt
        if (mode==="delayed") expose=false;
        return json({workspace});
      }
      const match=/^\\/api\\/workspaces\\/(\\d+)$/.exec(path);
      if (match && Number(match[1])>=900) {
        const workspace=additions.find(w=>w.id===Number(match[1]));
        return workspace?json({workspace,files:[]}):json({},404);
      }
      return original(input,init);
    };
  ` },
  plugins: [{ name: "unused-editor-and-chat-transport-fixture", setup(b) {
    b.onResolve({filter:/^\.\/(EditorPane|editorThemes|crypto)$/}, a => ({path:a.path,namespace:"qa"}));
    b.onLoad({filter:/.*/,namespace:"qa"}, ({path}) => ({
      contents: path==="./crypto"?`export class FetchError extends Error {constructor(message,status){super(message);this.status=status}}
        export async function encFetch(path,init={}) {const r=await fetch(path,{...init,body:init.body&&JSON.stringify(init.body)});if(!r.ok)throw new FetchError("Synthetic refusal",r.status);return r.json()}
        export async function getSession(){throw new Error("Unused fixture socket")}
        export function resetSession(){} export async function wsSeal(){throw new Error("Unused fixture socket")} export async function wsOpen(){throw new Error("Unused fixture socket")}`
        : path==="./editorThemes"?'export const EDITOR_THEMES=[], SWATCHES={}, useEditorThemeId=()=>["default"], registerThemes=()=>{}, resolveMonacoTheme=()=>"vs"'
        :'export default function EditorPane(){return null}'
    }));
  }}],
});
const browser=await chromium.launch({headless:true,executablePath:process.env.NODARC_TEST_CHROMIUM});
try {
  const page=await browser.newPage({viewport:{width:1280,height:850},serviceWorkers:"block"});
  const start="https://navigation.example.invalid/north-quarterly-plan", errors=[], unexpected=[];
  page.setDefaultTimeout(12000); page.on("pageerror",error=>{errors.push(error.message);console.error("Fixture browser:",error.message)});
  await page.route("**/*",route=>{
    if(route.request().url()===start&&route.request().isNavigationRequest())
      return route.fulfill({contentType:"text/html",body:'<!doctype html><div id="root"></div>'});
    if(route.request().url()==="https://navigation.example.invalid/favicon.svg")
      return route.fulfill({contentType:"image/svg+xml",body:'<svg xmlns="http://www.w3.org/2000/svg"/>'});
    unexpected.push(route.request().url());return route.abort();
  });
  await page.routeWebSocket("**/*",ws=>ws.close());
  await page.goto(start);await page.addScriptTag({content:outputFiles[0].text});
  await page.getByText("north-quarterly-plan.txt",{exact:true}).waitFor();
  const dialog=page.getByRole("alertdialog",{name:"New project",exact:true});
  const name=dialog.getByRole("textbox",{name:"Name"}), create=dialog.getByRole("button",{name:"Create",exact:true});
  const refresh=dialog.getByRole("button",{name:"Refresh project list",exact:true});
  const attempts=()=>page.evaluate(()=>window.projectFixture.attempts);
  async function open() {
    await page.getByRole("button",{name:"Switch project",exact:true}).click();
    await page.getByRole("button",{name:"+ New project",exact:true}).click();
    await dialog.getByText("Group: North space",{exact:true}).waitFor();
    await dialog.getByText(/Enrolled members can access projects in this group/).waitFor();
  }
  const close=async()=>{await dialog.getByRole("button",{name:"Close",exact:true}).click();await dialog.waitFor({state:"hidden"})};
  await open(); await name.fill("  Quarterly Plan  ");
  await page.evaluate(()=>window.projectFixture.denyNext());await create.click();
  await dialog.getByText(/No creation request was sent. Try again/).waitFor();
  assert.equal(await name.inputValue(),"  Quarterly Plan  ");assert.deepEqual(await attempts(),[]);
  await page.evaluate(()=>window.projectFixture.renameNext());await create.click();
  await dialog.getByText(/The account or group changed. No creation request was sent/).waitFor();
  assert.deepEqual(await attempts(),[]);await close();

  await open();await name.fill("Quarterly Plan");
  await page.evaluate(()=>window.projectFixture.holdNext());await create.click();
  await page.waitForFunction(()=>window.projectFixture.held.length===1);
  await close();await page.evaluate(()=>window.projectFixture.held[0]());
  await page.evaluate(()=>new Promise(requestAnimationFrame));assert.deepEqual(await attempts(),[]);

  // A lost receipt after a committed creation must not pick a same-name project
  // or resubmit, even when the subsequent list includes the new project.
  await open();await name.fill("Quarterly Plan");await create.click();
  await dialog.getByText(/Creation could not be confirmed/).waitFor();
  assert.deepEqual(await attempts(),[{group_id:10,name:"Quarterly Plan"}]);
  await refresh.click();await dialog.getByText(/Project list refreshed/).waitFor();
  await refresh.click();await dialog.getByText(/Project list refreshed/).waitFor();
  assert.equal(new URL(page.url()).pathname,"/north-quarterly-plan");
  assert.equal((await attempts()).length,1);await close();

  // A valid receipt may precede inclusion in the current results; only its
  // exact ID may be selected, despite the many same-name projects.
  await page.evaluate(()=>window.projectFixture.setMode("delayed"));
  await open();await name.fill("Quarterly Plan");await create.click();
  await dialog.getByText(/current list did not confirm that exact project/).waitFor();
  assert.equal(new URL(page.url()).pathname,"/north-quarterly-plan");
  assert.equal((await attempts()).length,2);
  await page.evaluate(()=>window.projectFixture.reveal());await refresh.click();
  await dialog.waitFor({state:"hidden"});
  await page.waitForURL("**/created-901");
  assert.deepEqual(await attempts(),[{group_id:10,name:"Quarterly Plan"},{group_id:10,name:"Quarterly Plan"}]);
  assert.deepEqual(errors,[]);assert.deepEqual(unexpected,[]);
  console.log("PASS: actual project switcher, visible group/audience, stale scope and exit preflight, uncertain write recovery, exact ACK navigation.");
} finally {await browser.close()}
