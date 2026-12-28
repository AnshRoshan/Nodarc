// Synthetic fixture: two local sheets, Data!A2=4 and A3=8. Totals!A1
// contains SUM(Data!A2:A3), recalculated by LibreOffice. An actual Excel 97
// BIFF8 formula record is required: the JS writer produces only a cached value.
// Only the Workbook stream is retained, not the office document properties.
import { gunzipSync } from "node:zlib";
import * as XLSX from "xlsx";

const data = [
  "H4sIAAAAAAAAA+WUT0jUQRTHPzP+9ufstro/TbGCZBHKv4ekS1C2awZ1CTwYRAS5/kGETcPsaK2Zt4SgawSBBF",
  "2qUx0K2r116GS3TtalQ5E/oehi/HLe/tT1X1RCFx/Me2++M+/NzHvzXtR44EZ4WfG2HMAFPqB55hTQwEfgEldx",
  "oCuT7U/+Lzold8goe4e8gg7loNDcR1PJU8FfCe+gGqE0yWOiKC7otNx+RniD8Eo0ihdi816QdurxAcNdBWhFue",
  "oiQ5Zh+hhjmHYO8AYIbsoOIKI6ZcXu2slqvRNnlnI4MzgyOJbJzlMDzPI9SLJG+aTFrbng3/4M13+Js+vwWRRb",
  "xbm1uN/fiDdvg7dtg7dsg0c34fe0AzkCK71cmciqnCuyOueI3JsrF1mTiwS98n+nifPIsR4cTmfGM9NU8sCWLi",
  "49o+OZ7LU72HpRPFGO/fdOHYbwG1JQhoKCnhnFZ/pIgH9RVlxfomKgzBZEOFQ4VvSj7PFtzb3GLHudVFEweZVe",
  "5mnqF73luqsAEwdTB+YHeEtUrXpxofPK6PWR8YAYhjEH4kC/qaXfrKWkNpQ6BkSlS3nrulQczQAJqeoquZuHYe",
  "nx4ty5vu7UZcFzrHk8pCVgahJNwWkRi1bht2RvTXjolGC3hR/GsPDV0qdUY4nehOFd48Rc48RCqrlEf0gDUQbk",
  "pbZbtak2tS/uThV651MrUnEejWFCno2aNInwpZUiyoTbSBnthXpbMXUqIZjaAtMbsJ/ERC36vqFjYpWQXmlnWm",
  "YNwBe6bRT9s8UI+iY83bb8BGX+Ednp+E2CR32PzaSJiZ21iQAndTXP5T+ml/v0CYkIHLT+WH2epSFTx5ApdaSC",
  "IAisutvyrn6bd5dDJfmEpjTh/DhyJHny+7316UyWptP8QzpNSTrZeTp/AaaylHZtCAAA",
].join("");

export function legacyFormulaFixture() {
  const file = XLSX.CFB.utils.cfb_new();
  XLSX.CFB.utils.cfb_add(
    file,
    "Workbook",
    gunzipSync(Buffer.from(data, "base64")),
  );
  return Buffer.from(XLSX.CFB.write(file, { type: "buffer" }));
}

export function xlsxFormulaFixture(formulaRow = 1) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    book,
    XLSX.utils.aoa_to_sheet([["Amount"], [4], [8]]),
    "Data",
  );
  const sheet = {
    ["A" + formulaRow]: { t: "n", v: 12, f: "SUM(Data!A2:A3)" },
    "!ref": "A1:A" + formulaRow,
  };
  XLSX.utils.book_append_sheet(book, sheet, "Totals");
  return XLSX.write(book, { bookType: "xlsx", type: "buffer" });
}
