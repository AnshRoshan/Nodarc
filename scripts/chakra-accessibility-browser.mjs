// Manual browser regression for actual installed Chakra v2 controls and the
// application's theme, using only a synthetic intercepted origin.
// NODE_PATH=<test toolchain> NODARC_TEST_CHROMIUM=<chrome> node scripts/chakra-accessibility-browser.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { build } = require("esbuild");
const { chromium } = require("playwright-core");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(resolve(root, "rustpad-server/src/lib.rs"), "utf8");
const policy = source.match(/const CSP: &str = "([^"]+)";/);
assert.ok(policy);
const csp = policy[1].replace(/\\\n\s*/g, " ");
const bundle = await build({
  absWorkingDir: root, bundle: true, write: false, minify: true,
  platform: "browser", format: "esm", target: "es2022", jsx: "automatic",
  conditions: ["production"],
  define: {"process.env.NODE_ENV": '"production"', "import.meta.env.DEV": "false", "import.meta.env.PROD": "true"},
  stdin: {resolveDir: root, sourcefile: "chakra-fixture.jsx", loader: "jsx", contents: `
    import React,{useState,useRef} from "react";
    import {createRoot} from "react-dom/client";
    import {ChakraProvider,Button,Checkbox,Modal,ModalOverlay,ModalContent,ModalHeader,ModalBody,ModalFooter,useToast} from "@chakra-ui/react";
    import theme from "./src/theme";
    function Fixture(){
      const [mixed,setMixed]=useState(true),[checked,setChecked]=useState(false),[open,setOpen]=useState(false);
      const opener=useRef(null),cancel=useRef(null);
      const toast=useToast({position:"bottom-right",duration:null,isClosable:true});
      return <>
        <Checkbox isIndeterminate={mixed} isChecked={checked} onChange={e=>{setMixed(false);setChecked(e.target.checked)}}>Select team members</Checkbox>
        <Button onClick={()=>toast({title:"Fixture saved",status:"success"})}>Show notification</Button>
        <Button ref={opener} onClick={()=>setOpen(true)}>Review membership</Button>
        <Modal isOpen={open} onClose={()=>setOpen(false)} initialFocusRef={cancel} finalFocusRef={opener}>
          <ModalOverlay/><ModalContent><ModalHeader>Confirm membership</ModalHeader>
          <ModalBody>Review synthetic selection.</ModalBody>
          <ModalFooter><Button ref={cancel} onClick={()=>setOpen(false)}>Cancel</Button><Button>Confirm</Button></ModalFooter>
          </ModalContent>
        </Modal>
      </>;
    }
    const mode=location.search.includes("light")?"light":"dark";
    createRoot(document.querySelector("#root")).render(<ChakraProvider theme={theme}
      colorModeManager={{type:"localStorage",get:()=>mode,set(){}}}><Fixture/></ChakraProvider>);
  `},
});
const js = bundle.outputFiles[0].text;
const browser = await chromium.launch({headless:true,
  ...(process.env.NODARC_TEST_CHROMIUM ? {executablePath:process.env.NODARC_TEST_CHROMIUM}: {})});
try {
  const origin="https://chakra-fixture.example.invalid";
  for(const [width,mode] of [[390,"light"],[1280,"dark"]]) {
    const page=await browser.newPage({viewport:{width,height:800},serviceWorkers:"block"});
    const errors=[],unexpected=[];
    page.on("pageerror",e=>errors.push(e.message));
    page.on("console",m=>{if(m.type()==="error" && /content security policy|Refused to/i.test(m.text()))errors.push(m.text());});
    await page.routeWebSocket("**/*",s=>{unexpected.push("websocket");s.close()});
    await page.route("**/*",route=>{
      const req=route.request(),url=new URL(req.url());
      if(url.origin===origin && req.method()==="GET"){
        if(url.pathname==="/")return route.fulfill({contentType:"text/html",headers:{"Content-Security-Policy":csp},
          body:'<!doctype html><meta name="viewport" content="width=device-width"><div id="root"></div><script type="module" src="/fixture.js"></script>'});
        if(url.pathname==="/fixture.js")return route.fulfill({contentType:"application/javascript",body:js});
      }
      unexpected.push(req.url());return route.abort();
    });
    await page.goto(origin+"/?"+mode);
    const checkbox=page.getByRole("checkbox",{name:"Select team members"});
    await checkbox.waitFor();
    assert.equal(await checkbox.evaluate(input=>input.indeterminate),true);
    assert.equal(await checkbox.getAttribute("aria-checked"),"mixed");
    await page.getByText("Select team members",{exact:true}).click();
    assert.equal(await checkbox.isChecked(),true);
    assert.equal(await checkbox.evaluate(input=>input.indeterminate),false);
    const manager=page.locator("#chakra-toast-manager-bottom-right");
    await manager.waitFor({state:"attached"});
    assert.equal(await manager.getAttribute("aria-hidden"),"true");
    await page.getByRole("button",{name:"Show notification"}).click();
    await page.getByText("Fixture saved",{exact:true}).waitFor();
    assert.notEqual(await manager.getAttribute("aria-hidden"),"true");
    assert.equal(await manager.getAttribute("aria-live"),"polite");
    await manager.getByRole("button",{name:/close/i}).click();
    await page.waitForFunction(()=>document.querySelector("#chakra-toast-manager-bottom-right")?.getAttribute("aria-hidden")==="true");
    const opener=page.getByRole("button",{name:"Review membership"});
    await opener.click();
    const modal=page.getByRole("dialog",{name:"Confirm membership"});
    await modal.waitFor();
    const cancel=modal.getByRole("button",{name:"Cancel"});
    await page.waitForFunction(()=>document.activeElement?.textContent==="Cancel");
    await page.keyboard.press("Tab");
    assert.equal(await modal.evaluate(el=>el.contains(document.activeElement)),true);
    await page.keyboard.press("Escape");
    await modal.waitFor({state:"hidden"});
    await page.waitForFunction(()=>document.activeElement?.textContent==="Review membership");
    assert.deepEqual(errors,[]);
    assert.deepEqual(unexpected,[]);
    await page.close();
  }
  console.log("PASS Chakra mixed checkbox and label, empty vs active toast accessibility, and modal keyboard focus/return in light mobile and dark desktop under production CSP.");
} finally { await browser.close(); }
