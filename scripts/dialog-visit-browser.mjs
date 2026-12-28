// Opt-in mounted regression for the shared project/group and confirmation
// dialogs. NODE_PATH: test modules (esbuild, Playwright Core, app deps);
// NODARC_TEST_CHROMIUM: local Chromium binary. No backend or external data.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const { build } = require("esbuild");
const { chromium } = require("playwright-core");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packages = dirname(dirname(require.resolve("react/package.json")));
const { outputFiles } = await build({
  stdin: { loader: "jsx", resolveDir: root, contents: `
    import { createRoot } from "react-dom/client";
    import { useState, StrictMode } from "react";
    import { ChakraProvider } from "@chakra-ui/react";
    import { PromptModal, ConfirmModal } from "./src/Dialogs";
    const observed = window.observed = { actions: [], closes: [] };
    function App() {
      const [mode,setMode] = useState("");
      const close = () => {
        observed.closes.push(mode);
        // Intentionally delay parent closure: several events can arrive while
        // the same open props and portal are still current.
        window.commitClose = () => setMode("");
      };
      return <>
        <button onClick={() => setMode("prompt")}>Open project editor</button>
        <button onClick={() => setMode("confirm")}>Open delete confirmation</button>
        <PromptModal isOpen={mode==="prompt"} title="New project" label="Name"
          initial="" cta="Create" onSubmit={async value => { observed.actions.push(value); }}
          onClose={close} />
        <ConfirmModal isOpen={mode==="confirm"} title="Delete project" body="This cannot be undone."
          onConfirm={async () => { observed.actions.push("deleted"); }} onClose={close} />
      </>;
    }
    createRoot(document.getElementById("root")).render(<StrictMode><ChakraProvider><App /></ChakraProvider></StrictMode>);
  ` },
  bundle: true, write: false, jsx: "automatic", target: "es2022", nodePaths: [packages],
  define: { "process.env.NODE_ENV": '"development"' },
});
const browser = await chromium.launch({ headless: true, executablePath: process.env.NODARC_TEST_CHROMIUM });
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
  const origin = "https://dialog.example.invalid", errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", async route => route.request().url() === origin + "/"
    ? route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="root"></div>' }) : route.abort());
  await page.goto(origin); await page.addScriptTag({ content: outputFiles[0].text });
  const openPrompt = page.getByRole("button", { name: "Open project editor", exact: true });
  const openConfirm = page.getByRole("button", { name: "Open delete confirmation", exact: true });
  const prompt = page.getByRole("alertdialog", { name: "New project", exact: true });
  const confirm = page.getByRole("alertdialog", { name: "Delete project", exact: true });
  const textbox = prompt.getByRole("textbox", { name: "Name" });
  const create = prompt.getByRole("button", { name: "Create", exact: true });
  const remove = confirm.getByRole("button", { name: "Delete", exact: true });
  const observed = () => page.evaluate(() => window.observed);
  const commitClose = () => page.evaluate(() => window.commitClose());
  await openPrompt.click(); await textbox.fill(" ");
  await textbox.press("Enter"); assert.deepEqual((await observed()).actions, []);
  await textbox.fill("  Composed 名称  ");
  await textbox.evaluate(input => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key:"Enter", bubbles:true, cancelable:true, isComposing:true }));
    const legacy = new KeyboardEvent("keydown", { key:"Enter", bubbles:true, cancelable:true });
    Object.defineProperty(legacy, "keyCode", { value:229 });
    input.dispatchEvent(legacy);
    input.dispatchEvent(new KeyboardEvent("keydown", { key:"Enter", bubbles:true, cancelable:true, repeat:true }));
  });
  assert.deepEqual((await observed()).actions, []); assert.deepEqual((await observed()).closes, []);
  // The real Enter submits one name. The parent is intentionally still open,
  // so dispatch a rapid second click and Cancel; none may replay the action.
  await textbox.press("Enter");
  await create.evaluate(button => { button.click(); button.click(); });
  await prompt.getByRole("button", { name: "Cancel", exact: true }).evaluate(button => button.click());
  await commitClose(); await prompt.waitFor({ state: "hidden" });
  assert.deepEqual(await observed(), { actions: ["Composed 名称"], closes: ["prompt"] });

  await openPrompt.click(); assert.equal(await textbox.inputValue(), "");
  await textbox.fill("Second project");
  await create.evaluate(button => { button.click(); button.click(); });
  await commitClose(); await prompt.waitFor({state:"hidden"});
  assert.deepEqual(await observed(), { actions:["Composed 名称","Second project"], closes:["prompt","prompt"] });

  await openPrompt.click(); await textbox.press("Escape"); await commitClose(); await prompt.waitFor({state:"hidden"});
  await openConfirm.click(); await confirm.getByRole("button", {name:"Cancel",exact:true}).click();
  await commitClose(); await confirm.waitFor({state:"hidden"});
  await openConfirm.click(); await remove.evaluate(button => { button.click(); button.click(); });
  await commitClose(); await confirm.waitFor({state:"hidden"});
  assert.deepEqual(await observed(), {actions:["Composed 名称","Second project","deleted"],closes:["prompt","prompt","prompt","confirm","confirm"]});
  await openConfirm.click(); await remove.press("Enter"); await commitClose(); await confirm.waitFor({state:"hidden"});
  assert.deepEqual(await observed(), {actions:["Composed 名称","Second project","deleted","deleted"],closes:["prompt","prompt","prompt","confirm","confirm","confirm"]});
  assert.deepEqual(errors, []);
  console.log("PASS: mounted composition/repeat protection, empty validation, one action per opening, Escape/Cancel, reopening.");
} finally { await browser.close(); }
