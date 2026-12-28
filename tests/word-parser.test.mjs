import assert from "node:assert/strict";
import test from "node:test";
import mammoth from "mammoth";

// Hand-authored, minimal ZIP/OOXML: content types, package relationships,
// and one word/document.xml part; no real document, media, macros, links,
// or external data. The good document contains bold "Nodarc & नमस्ते"
// followed by a single table cell containing "Cell 1". The bad document
// has an ordinary unmatched XML closing tag.
const validDocx = Buffer.from(
  "UEsDBBQAAAAIAAAAIQDMVIwQ4AAAAJwBAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbH2Qy07DMBBFf8XyFsUTukAIJekCyhJY" +
  "lA+w7Eli4Zc8bil/z6QtXaDC0r6PM7rd+hC82GMhl2Ivb1UrBUaTrItTL9+3z829XA/d9isjCbZG6uVca34AIDNj0KRSxsjK" +
  "mErQlZ9lgqzNh54QVm17BybFirE2demQQ/eEo975KjYH/j5hC3qS4vFkXFi91Dl7Z3RlHfbR/qI0Z4Li5NFDs8t0wwYJVwmL" +
  "8jfgnHvlHYqzKN50qS86sAs+U7Fgk9kFTqr/a67cmcbRGbzkl7ZckkEiHjh4dVGCdvHnfjjOPXwDUEsDBBQAAAAIAAAAIQA2" +
  "V97cogAAABgBAAALAAAAX3JlbHMvLnJlbHONzzsOwjAMBuCrRN6pCwNCqGkXhNQVlQNEiZtGNA8l4XV7MjBQxMBo+/dnueke" +
  "dmY3isl4x2Fd1cDISa+M0xzOw3G1g65tTjSLXBJpMiGxsuIShynnsEdMciIrUuUDuTIZfbQilzJqDEJehCbc1PUW46cBS5P1" +
  "ikPs1RrY8Az0j+3H0Ug6eHm15PKPE1+JIouoKXO4+6hQvdtVYQHbBhcvti9QSwMEFAAAAAgAAAAhAOxqqWjbAAAARwEAABEA" +
  "AAB3b3JkL2RvY3VtZW50LnhtbG2QPU4DMRCFr2K5oCOzoUBo2XWKSJRRCjiA1zbJSv6TPWThBFTcwpGoqDmOj8KuLQUh0byn" +
  "kd/7ZuRu82o0OakQR2d7ul41lCgrnBztoadPjw/Xd3TDuqmVTrwYZZHMeRvbqadHRN8CRHFUhseV88rOb88uGI7zGA4wuSB9" +
  "cELFOOOMhpumuQXDR0sX5ODk2+J+kVBkX2wA1sFlQrZzkgdBrrjx9ySnz5y+cvrO54+cUj6/L1msjaKFh4MuVhHi7x5kW6U1" +
  "Wf/ThJqGWoULKCqB+1APq4fD76ewH1BLAQIUAxQAAAAIAAAAIQDMVIwQ4AAAAJwBAAATAAAAAAAAAAAAAACAAQAAAABbQ29u" +
  "dGVudF9UeXBlc10ueG1sUEsBAhQDFAAAAAgAAAAhADZX3tyiAAAAGAEAAAsAAAAAAAAAAAAAAIABEQEAAF9yZWxzLy5yZWxz" +
  "UEsBAhQDFAAAAAgAAAAhAOxqqWjbAAAARwEAABEAAAAAAAAAAAAAAIAB3AEAAHdvcmQvZG9jdW1lbnQueG1sUEsFBgAAAAAD" +
  "AAMAuQAAAOYCAAAAAA==",
  "base64",
);
const invalidDocx = Buffer.from(
  "UEsDBBQAAAAIAAAAIQDMVIwQ4AAAAJwBAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbH2Qy07DMBBFf8XyFsUTukAIJekCyhJY" +
  "lA+w7Eli4Zc8bil/z6QtXaDC0r6PM7rd+hC82GMhl2Ivb1UrBUaTrItTL9+3z829XA/d9isjCbZG6uVca34AIDNj0KRSxsjK" +
  "mErQlZ9lgqzNh54QVm17BybFirE2demQQ/eEo975KjYH/j5hC3qS4vFkXFi91Dl7Z3RlHfbR/qI0Z4Li5NFDs8t0wwYJVwmL" +
  "8jfgnHvlHYqzKN50qS86sAs+U7Fgk9kFTqr/a67cmcbRGbzkl7ZckkEiHjh4dVGCdvHnfjjOPXwDUEsDBBQAAAAIAAAAIQA2" +
  "V97cogAAABgBAAALAAAAX3JlbHMvLnJlbHONzzsOwjAMBuCrRN6pCwNCqGkXhNQVlQNEiZtGNA8l4XV7MjBQxMBo+/dnueke" +
  "dmY3isl4x2Fd1cDISa+M0xzOw3G1g65tTjSLXBJpMiGxsuIShynnsEdMciIrUuUDuTIZfbQilzJqDEJehCbc1PUW46cBS5P1" +
  "ikPs1RrY8Az0j+3H0Ug6eHm15PKPE1+JIouoKXO4+6hQvdtVYQHbBhcvti9QSwMEFAAAAAgAAAAhAMS17uiZAAAAwwAAABEA" +
  "AAB3b3JkL2RvY3VtZW50LnhtbEWOzQrCMBCEXyXk4M1u9SBS+3MTvOsDxCTWQHc3JGmrb28iiJcZlpn52HZ44SQWG6Jj6uSu" +
  "qqWwpNk4Gjt5u563Rzn07doY1jNaSiL3KTZrJ58p+QYg6qdFFSv2lnL24IAq5TOMsHIwPrC2MWYcTrCv6wOgciQL8s7mXdwX" +
  "CUVSf6FFTc6IjUJ/EjNlVuabFr41+I3g/1D/AVBLAQIUAxQAAAAIAAAAIQDMVIwQ4AAAAJwBAAATAAAAAAAAAAAAAACAAQAA" +
  "AABbQ29udGVudF9UeXBlc10ueG1sUEsBAhQDFAAAAAgAAAAhADZX3tyiAAAAGAEAAAsAAAAAAAAAAAAAAIABEQEAAF9yZWxz" +
  "Ly5yZWxzUEsBAhQDFAAAAAgAAAAhAMS17uiZAAAAwwAAABEAAAAAAAAAAAAAAIAB3AEAAHdvcmQvZG9jdW1lbnQueG1sUEsF" +
  "BgAAAAADAAMAuQAAAKQCAAAAAA==",
  "base64",
);

test("Word parser preserves ordinary OOXML text, entities, style and table content", async () => {
  const result = await mammoth.convertToHtml({ buffer: validDocx });
  assert.match(result.value, /<strong>Nodarc &amp; नमस्ते<\/strong>/);
  assert.match(result.value, /<table>[\s\S]*Cell 1[\s\S]*<\/table>/);
  assert.deepEqual(result.messages, []);
});

test("Word parser rejects a malformed XML document rather than producing a preview", async () => {
  await assert.rejects(mammoth.convertToHtml({ buffer: invalidDocx }));
});
