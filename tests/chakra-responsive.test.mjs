import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

// Chakra's responsive normalization used to loop indefinitely when the
// computed array ended in null. A subprocess timeout prevents a regression
// from hanging the whole frontend test suite.
test("Chakra responsive objects trim trailing empty breakpoints and preserve interior ones", () => {
  const result = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { objectToArrayNotation } from "@chakra-ui/utils";
    console.log(JSON.stringify([
      objectToArrayNotation({base: "small", md: "wide"}),
      objectToArrayNotation({base: "small"}),
      objectToArrayNotation({}),
    ]));
  `], { encoding: "utf8", timeout: 5000 });
  assert.deepEqual(JSON.parse(result), [["small", null, "wide"], ["small"], []]);
});
