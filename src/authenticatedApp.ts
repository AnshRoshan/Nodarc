// Loaded only after session authorization. Keep the OT WASM initialization
// unchanged; the actual text editor runtime is loaded on document open.
import "rustpad-wasm";

export { default } from "./App";
