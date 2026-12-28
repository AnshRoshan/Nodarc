import type { SheetData } from "./Spreadsheet.tsx";
import type { SheetOp } from "./excelWorker.ts";
import type { WorkbookFormat } from "./spreadsheetFormat.ts";
import { workbookEditValue } from "./spreadsheetEditValue.ts";

type Edits = Record<string, Record<string, string>>;
type Ops = Record<string, SheetOp[]>;
type SavedWorkbook = {
  buf: ArrayBuffer;
  sheets: SheetData[];
  omittedSheets: number;
  hasFormulas: boolean;
};

// Both explicit Save and the local-copy action use the same guarded worker.
// Transfer a clone of the original and a snapshot of the edit batch, never
// detach or advance the editor's acknowledged baseline during preparation.
export async function serializeEditedWorkbook(
  buf: ArrayBuffer, edits: Edits, ops: Ops, bookType: WorkbookFormat,
  signal?: AbortSignal,
): Promise<SavedWorkbook> {
  const aborted = () => new DOMException("Workbook preparation cancelled", "AbortError");
  if (signal?.aborted) throw aborted();
  const editPayload = Object.fromEntries(Object.entries(edits).flatMap(([name, cells]) => {
    const list = Object.entries(cells).map(([key, value]) => {
      const [row, col] = key.split(":").map(Number);
      return {row, col, value: workbookEditValue(value)};
    });
    return list.length ? [[name, list]] : [];
  }));
  const transferable = buf.slice(0);
  const worker = new Worker(new URL("./excelWorker", import.meta.url), {type: "module"});
  let cancel: (() => void) | undefined;
  try {
    return await new Promise<SavedWorkbook>((resolve, reject) => {
      cancel = () => reject(aborted());
      signal?.addEventListener("abort", cancel, {once:true});
      if (signal?.aborted) { cancel(); return; }
      worker.onmessage = (event: MessageEvent) => {
        const result = event.data as ({ok:true} & SavedWorkbook) | {ok:false;error:string};
        if (result.ok) resolve(result);
        else reject(new Error(result.error));
      };
      worker.onerror = () => reject(new Error("Failed to prepare spreadsheet"));
      worker.postMessage({id:2, cmd:"save", buf:transferable, edits:editPayload, ops, bookType}, [transferable]);
    });
  } finally {
    if (cancel) signal?.removeEventListener("abort", cancel);
    worker.terminate();
  }
}

export function workbookCopyName(name: string, format: WorkbookFormat) {
  return `${name.replace(/\.[^.]+$/, "") || "workbook"}-unsaved-copy.${format}`;
}
