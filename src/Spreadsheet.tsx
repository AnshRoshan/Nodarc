// Spreadsheet viewer/editor. Parses in a worker (excelWorker.ts), renders a
// spreadsheet-style grid: click/arrow-key cell selection, type-to-edit,
// Ctrl+C copy (TSV), Ctrl+V paste, whole-row/column selection, a formula
// bar, and insert/delete of rows & columns. Saves go back through the blob
// route for binary workbooks and through the text route for CSVs.
import {
  Alert,
  AlertIcon,
  Box,
  Button,
  Center,
  Checkbox,
  Flex,
  HStack,
  Icon,
  IconButton,
  Input,
  Spinner,
  Text,
  Tooltip,
  chakra,
  useToast,
} from "@chakra-ui/react";
import {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  VscChevronLeft,
  VscChevronRight,
  VscClearAll,
  VscCopy,
  VscDesktopDownload,
  VscDiscard,
  VscEdit,
  VscFileBinary,
  VscRemove,
  VscSave,
} from "react-icons/vsc";

import ContextMenu, { MenuState } from "./ContextMenu";
import { ConfirmModal } from "./Dialogs";
import { BlobSaveConflictError } from "./blobSaveClient";
import * as api from "./api";
import { FileRow, rawUrl } from "./api";
import { SheetOp } from "./excelWorker";
import { clipboardField, parseGridPaste } from "./spreadsheetClipboard";
import { matchingPreviewRows } from "./spreadsheetSearch";
import { serializeEditedWorkbook, workbookCopyName } from "./spreadsheetSerialization";
import { intendedWorkbookFormat, type WorkbookFormat, type WorkbookSource } from "./spreadsheetFormat";
import { columnName, previewCsvRange, serializePreviewCsv } from "./spreadsheetPreviewCsv";

type SheetRow = (string | number | boolean | null)[];
export type SheetData = {
  name: string;
  data: SheetRow[];
  totalRows: number;
  totalColumns: number;
  startRow: number;
  startColumn: number;
  truncated: boolean;
};

// Edited cell values keyed "absRow:absCol" per sheet ("" = cleared cell).
type SheetEdits = Record<string, Record<string, string>>;

const PAGE_ROWS = 100;

function extension(name: string) {
  return name.split(".").pop()?.toLowerCase() ?? "";
}

const MACRO_WORKBOOK_MIME = "application/vnd.ms-excel.sheet.macroenabled.12";

function declaredMacroWorkbook(mime: string, name: string) {
  return extension(name) === "xlsm" ||
    mime.split(";")[0].trim().toLowerCase() === MACRO_WORKBOOK_MIME;
}

export function isSpreadsheet(mime: string, name: string) {
  return intendedWorkbookFormat(name, mime) !== null || declaredMacroWorkbook(mime, name);
}

type Sel = { ar: number; ac: number; fr: number; fc: number };

function normSel(sel: Sel) {
  return {
    r0: Math.min(sel.ar, sel.fr),
    r1: Math.max(sel.ar, sel.fr),
    c0: Math.min(sel.ac, sel.fc),
    c1: Math.max(sel.ac, sel.fc),
  };
}

// Clipboard write with a textarea fallback for browsers that refuse the async
// clipboard API outside of trusted-gesture contexts.
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

// Remap edited-cell keys through a structural op.
function remapEdits(
  edits: Record<string, string>,
  op: SheetOp,
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [k, v] of Object.entries(edits)) {
    let [r, c] = k.split(":").map(Number);
    if (op.type === "insertRow" && r >= op.index) r += 1;
    else if (op.type === "deleteRow") {
      if (r === op.index) continue;
      if (r > op.index) r -= 1;
    } else if (op.type === "insertCol" && c >= op.index) c += 1;
    else if (op.type === "deleteCol") {
      if (c === op.index) continue;
      if (c > op.index) c -= 1;
    }
    next[`${r}:${c}`] = v;
  }
  return next;
}

// Remap a selection through a structural op (deleted coordinates clamp).
function remapSel(sel: Sel, op: SheetOp): Sel {
  const shift = (v: number, del: boolean) =>
    del ? Math.min(v, op.index) : v >= op.index ? v + 1 : v;
  if (op.type === "insertRow")
    return {
      ar: shift(sel.ar, false),
      ac: sel.ac,
      fr: shift(sel.fr, false),
      fc: sel.fc,
    };
  if (op.type === "deleteRow")
    return {
      ar: shift(sel.ar, true),
      ac: sel.ac,
      fr: shift(sel.fr, true),
      fc: sel.fc,
    };
  if (op.type === "insertCol")
    return {
      ar: sel.ar,
      ac: shift(sel.ac, false),
      fr: sel.fr,
      fc: shift(sel.fc, false),
    };
  return {
    ar: sel.ar,
    ac: shift(sel.ac, true),
    fr: sel.fr,
    fc: shift(sel.fc, true),
  };
}

type GridProps = {
  sheet: SheetData;
  edits: Record<string, string>;
  onEdit: (row: number, col: number, value: string) => void;
  onPasteCells: (r: number, c: number, cells: string[][]) => void;
  onEditsClear: () => void;
  onStructural: (op: SheetOp) => void;
  editable: boolean;
  structuralEditable: boolean;
  search: string;
  firstRowHeader: boolean;
};

// The interactive grid for one sheet. Coordinates in selection/edit state are
// absolute (0-based workbook) coordinates so they survive pagination and map
// straight onto the saved workbook.
function SheetGrid({
  sheet,
  edits,
  onEdit,
  onPasteCells,
  onEditsClear,
  onStructural,
  editable,
  structuralEditable,
  search,
  firstRowHeader,
}: GridProps) {
  const gridRef = useRef<HTMLDivElement>(null);
  const toast = useToast();
  const dragging = useRef(false);
  const [menu, setMenu] = useState<MenuState>(null);
  const [sel, setSel] = useState<Sel>({
    ar: sheet.startRow,
    ac: sheet.startColumn,
    fr: sheet.startRow,
    fc: sheet.startColumn,
  });
  const [editing, setEditing] = useState<{
    r: number;
    c: number;
    value: string;
  } | null>(null);

  const columns = Math.min(
    200,
    Math.max(sheet.data[0]?.length ?? 0, sheet.totalColumns, 1),
  );

  // Keep absolute workbook coordinates when filtering and paging local edits.
  const rows = useMemo(
    () => matchingPreviewRows(sheet.data, sheet.startRow, sheet.startColumn, columns, edits, search),
    [sheet.data, sheet.startRow, sheet.startColumn, columns, edits, search],
  );

  const [page, setPage] = useState(0);
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_ROWS));
  const currentPage = Math.min(page, pages - 1);
  useEffect(() => setPage(0), [search, sheet.name, firstRowHeader]);
  const visible = rows.slice(
    currentPage * PAGE_ROWS,
    (currentPage + 1) * PAGE_ROWS,
  );

  const absRow = (i: number) => sheet.startRow + i;
  const valueAt = useCallback(
    (r: number, c: number) => {
      const e = edits[`${r}:${c}`];
      if (e !== undefined) return e;
      const i = r - sheet.startRow;
      const row = sheet.data[i];
      const v = row ? row[c - sheet.startColumn] : null;
      return v == null ? "" : String(v);
    },
    [edits, sheet.data, sheet.startRow, sheet.startColumn],
  );

  const selectionTsv = useCallback((range: Sel = sel) => {
    const { r0, r1, c0, c1 } = normSel(range);
    const lines: string[] = [];
    for (let r = r0; r <= r1; r++) {
      const cells: string[] = [];
      for (let c = c0; c <= c1; c++) {
        cells.push(clipboardField(valueAt(r, c)));
      }
      lines.push(cells.join("\t"));
    }
    return lines.join("\n");
  }, [sel, valueAt]);

  const copySelection = useCallback(() => {
    void copyText(selectionTsv());
  }, [selectionTsv]);

  const pasteText = useCallback(
    (text: string) => {
      if (!editable) return;
      let matrix: string[][];
      try {
        matrix = parseGridPaste(text);
      } catch (error) {
        toast({ title: "Nothing pasted", description: error instanceof Error ? error.message : undefined, status: "error" });
        return;
      }
      if (!matrix.length) return;
      onPasteCells(sel.fr, sel.fc, matrix);
      setSel({
        ar: sel.fr,
        ac: sel.fc,
        fr: sel.fr + matrix.length - 1,
        fc: sel.fc + matrix.reduce((max, row) => Math.max(max, row.length), 1) - 1,
      });
    },
    [editable, sel.fr, sel.fc, onPasteCells, toast],
  );

  const startEdit = (r: number, c: number, initial?: string) => {
    if (!editable) return;
    setEditing({ r, c, value: initial ?? valueAt(r, c) });
  };

  const commitEdit = (move: "down" | "right" | null) => {
    if (!editing) return;
    onEdit(editing.r, editing.c, editing.value);
    const { r, c } = editing;
    setEditing(null);
    gridRef.current?.focus();
    if (move === "down") setSel({ ar: r + 1, ac: c, fr: r + 1, fc: c });
    else if (move === "right") setSel({ ar: r, ac: c + 1, fr: r, fc: c + 1 });
    else setSel({ ar: r, ac: c, fr: r, fc: c });
  };

  const rowRange = (r: number, anchor = r): Sel => ({
    ar: anchor,
    ac: sheet.startColumn,
    fr: r,
    fc: sheet.startColumn + columns - 1,
  });
  const columnRange = (c: number, anchor = c): Sel => ({
    ar: sheet.startRow,
    ac: anchor,
    fr: sheet.startRow + sheet.data.length - 1,
    fc: c,
  });
  const selectRow = (r: number, extend: boolean) =>
    setSel((s) => rowRange(r, extend ? s.ar : r));
  const selectColumn = (c: number, extend: boolean) =>
    setSel((s) => columnRange(c, extend ? s.ac : c));

  const clearRange = () => {
    if (!editable) return;
    const { r0, r1, c0, c1 } = normSel(sel);
    for (let r = r0; r <= r1; r++)
      for (let c = c0; c <= c1; c++) onEdit(r, c, "");
  };

  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (editing) return; // the input handles its own keys
    const move = (dr: number, dc: number) => {
      e.preventDefault();
      const r = Math.max(sheet.startRow, sel.fr + dr);
      const c = Math.max(sheet.startColumn, sel.fc + dc);
      setSel(
        e.shiftKey ? { ...sel, fr: r, fc: c } : { ar: r, ac: c, fr: r, fc: c },
      );
    };
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c") {
      e.preventDefault();
      copySelection();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v") {
      e.preventDefault();
      navigator.clipboard
        ?.readText()
        .then((t) => pasteText(t))
        .catch(() => {});
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
      e.preventDefault();
      const lastRow = sheet.startRow + sheet.data.length - 1;
      setSel({
        ar: sheet.startRow,
        ac: sheet.startColumn,
        fr: lastRow,
        fc: sheet.startColumn + columns - 1,
      });
    } else if (e.shiftKey && e.key === " ") {
      // Shift+Space: select the whole focused row (Excel muscle memory).
      e.preventDefault();
      selectRow(sel.fr, false);
    } else if ((e.ctrlKey || e.metaKey) && e.key === " ") {
      // Ctrl+Space: select the whole focused column.
      e.preventDefault();
      selectColumn(sel.fc, false);
    } else if (e.key === "ArrowUp") move(-1, 0);
    else if (e.key === "ArrowDown") move(1, 0);
    else if (e.key === "ArrowLeft") move(0, -1);
    else if (e.key === "ArrowRight") move(0, 1);
    else if (e.key === "Tab") move(0, e.shiftKey ? -1 : 1);
    else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      const last = sheet.startColumn + columns - 1;
      const target = e.key === "Home" ? sheet.startColumn : last;
      setSel(
        e.ctrlKey
          ? { ar: sheet.startRow, ac: target, fr: sheet.startRow, fc: target }
          : { ...sel, ac: target, fc: target },
      );
    } else if (e.key === "PageUp" || e.key === "PageDown") {
      e.preventDefault();
      setPage((v) =>
        Math.min(pages - 1, Math.max(0, v + (e.key === "PageDown" ? 1 : -1))),
      );
    } else if (e.key === "Enter" || e.key === "F2") {
      e.preventDefault();
      startEdit(sel.fr, sel.fc);
    } else if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      clearRange();
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (!editable) return;
      e.preventDefault();
      startEdit(sel.fr, sel.fc, e.key);
    }
  };

  const isSel = (r: number, c: number) => {
    const { r0, r1, c0, c1 } = normSel(sel);
    return r >= r0 && r <= r1 && c >= c0 && c <= c1;
  };

  const structuralMenu = (
    e: ReactMouseEvent,
    r: number,
    c: number,
  ): NonNullable<MenuState> => ({
    x: e.clientX,
    y: e.clientY,
    actions: [
      {
        label: "Insert row above",
        divider: true,
        icon: VscEdit,
        onClick: () => {
          onStructural({ type: "insertRow", index: r });
          setSel((s) => remapSel(s, { type: "insertRow", index: r }));
        },
      },
      {
        label: "Insert column left",
        icon: VscEdit,
        onClick: () => {
          onStructural({ type: "insertCol", index: c });
          setSel((s) => remapSel(s, { type: "insertCol", index: c }));
        },
      },
      {
        label: "Delete row",
        danger: true,
        icon: VscRemove,
        onClick: () => {
          onStructural({ type: "deleteRow", index: r });
          setSel((s) => remapSel(s, { type: "deleteRow", index: r }));
        },
      },
      {
        label: "Delete column",
        danger: true,
        icon: VscRemove,
        onClick: () => {
          onStructural({ type: "deleteCol", index: c });
          setSel((s) => remapSel(s, { type: "deleteCol", index: c }));
        },
      },
    ],
  });

  const cellMenu = (r: number, c: number, e: ReactMouseEvent) => {
    e.preventDefault();
    if (!isSel(r, c)) setSel({ ar: r, ac: c, fr: r, fc: c });
    setMenu({
      x: e.clientX,
      y: e.clientY,
      actions: [
        {
          label: "Copy",
          icon: VscCopy,
          onClick: () => void copyText(selectionTsv()),
        },
        ...(editable
          ? [
              {
                label: "Paste",
                icon: VscEdit,
                onClick: () => {
                  navigator.clipboard
                    ?.readText()
                    .then((t) => pasteText(t))
                    .catch(() => {});
                },
              },
              {
                label: "Edit cell",
                icon: VscEdit,
                onClick: () => startEdit(r, c),
              },
              { label: "Clear cells", icon: VscClearAll, onClick: clearRange },
            ]
          : []),
        ...(structuralEditable ? structuralMenu(e, r, c).actions : []),
      ],
    });
  };

  const headerCells = Array.from({ length: columns }, (_, k) => {
    const c = sheet.startColumn + k;
    const name =
      firstRowHeader && sheet.data[0]?.[k] != null
        ? String(sheet.data[0][k])
        : columnName(c);
    const inSel = isSel(sheet.startRow, c);
    return (
      <chakra.th
        key={c}
        scope="col"
        onClick={(e) => selectColumn(c, e.shiftKey)}
        onContextMenu={(e) => {
          e.preventDefault();
          const range = columnRange(c);
          setSel(range);
          setMenu({
            x: e.clientX,
            y: e.clientY,
            actions: [
              {
                label: `Copy column ${columnName(c)}`,
                icon: VscCopy,
                onClick: () => void copyText(selectionTsv(range)),
              },
              ...(structuralEditable ? structuralMenu(e, sheet.startRow, c).actions : []),
            ],
          });
        }}
        sx={{
          position: "sticky",
          top: 0,
          zIndex: 2,
          bg: inSel ? "rgba(107,91,255,0.16)" : "surface.hover",
          color: "ink.muted",
          fontWeight: 600,
          fontSize: "10.5px",
          letterSpacing: "0.03em",
          textTransform: "uppercase",
          px: 2,
          py: 1,
          borderBottom: "1px solid",
          borderColor: "surface.borderStrong",
          borderLeft: "1px solid",
          borderLeftColor: "surface.border",
          whiteSpace: "nowrap",
          cursor: "pointer",
          userSelect: "none",
        }}
      >
        {name}
      </chakra.th>
    );
  });

  const focusRef = `${columnName(sel.fc)}${sel.fr + 1}`;

  return (
    <Flex
      direction="column"
      minH={0}
      h="100%"
      outline="none"
      tabIndex={0}
      ref={gridRef}
      onKeyDown={onKeyDown}
      onMouseDown={() => gridRef.current?.focus()}
      _focusVisible={{ boxShadow: "none" }}
    >
      {/* Formula bar: shows the focused cell and edits it directly. */}
      <Flex
        align="center"
        gap={2}
        px={3}
        py={1}
        bg="surface.panel"
        borderBottom="1px solid"
        borderColor="surface.border"
        flexShrink={0}
      >
        <Text
          fontSize="11px"
          fontFamily="mono"
          color="ink.subtle"
          minW="52px"
          fontWeight={600}
        >
          {focusRef}
        </Text>
        <Box h="16px" w="1px" bg="surface.border" />
        <Input
          aria-label="Formula bar"
          variant="unstyled"
          size="xs"
          fontSize="12px"
          fontFamily="mono"
          placeholder={
            editable
              ? "Enter a value for the selected cell…"
              : "Selected cell value"
          }
          isReadOnly={!editable}
          value={editing ? editing.value : valueAt(sel.fr, sel.fc)}
          onChange={(e) => {
            if (editing) setEditing({ ...editing, value: e.target.value });
            else onEdit(sel.fr, sel.fc, e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              if (editing) commitEdit("down");
              gridRef.current?.focus();
            }
          }}
        />
      </Flex>

      <Box flex={1} minH={0} overflow="auto" bg="surface.bg">
        <chakra.table
          sx={{
            borderCollapse: "separate",
            borderSpacing: 0,
            fontSize: "12px",
            tableLayout: "auto",
            "& td, & th": { minWidth: "88px", maxWidth: "360px" },
          }}
        >
          <chakra.thead>
            <tr>
              <chakra.th
                scope="col"
                aria-label="Row number"
                position="sticky"
                top={0}
                left={0}
                zIndex={3}
                bg="surface.hover"
              />
              {headerCells}
            </tr>
          </chakra.thead>
          <chakra.tbody>
            {visible.map((i) => {
              const r = absRow(i);
              return (
                <chakra.tr key={r}>
                  <chakra.th
                    scope="row"
                    onClick={(e) => selectRow(r, e.shiftKey)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      const range = rowRange(r);
                      setSel(range);
                      setMenu({
                        x: e.clientX,
                        y: e.clientY,
                        actions: [
                          {
                            label: `Copy row ${r + 1}`,
                            icon: VscCopy,
                            onClick: () => void copyText(selectionTsv(range)),
                          },
                          ...(structuralEditable
                            ? structuralMenu(e, r, sheet.startColumn).actions
                            : []),
                        ],
                      });
                    }}
                    sx={{
                      position: "sticky",
                      left: 0,
                      zIndex: 1,
                      bg:
                        sel.ar <= r && r <= sel.fr
                          ? "rgba(107,91,255,0.16)"
                          : "surface.hover",
                      color: "ink.subtle",
                      fontWeight: 400,
                      fontSize: "10.5px",
                      fontVariantNumeric: "tabular-nums",
                      px: 2,
                      textAlign: "right",
                      borderBottom: "1px solid",
                      borderColor: "surface.border",
                      borderRight: "1px solid",
                      borderRightColor: "surface.borderStrong",
                      minWidth: "44px",
                      cursor: "pointer",
                      userSelect: "none",
                    }}
                  >
                    {r + 1}
                  </chakra.th>
                  {Array.from({ length: columns }, (_, k) => {
                    const c = sheet.startColumn + k;
                    const selected = isSel(r, c);
                    const isFocus = sel.fr === r && sel.fc === c;
                    const isEditing = editing?.r === r && editing?.c === c;
                    const v = valueAt(r, c);
                    const changed = edits[`${r}:${c}`] !== undefined;
                    return (
                      <chakra.td
                        key={c}
                        onMouseDown={(e) => {
                          if (editing) commitEdit(null);
                          if (e.shiftKey)
                            setSel((s) => ({ ...s, fr: r, fc: c }));
                          else {
                            setSel({ ar: r, ac: c, fr: r, fc: c });
                            if (e.detail === 2) startEdit(r, c);
                          }
                          dragging.current = true;
                          gridRef.current?.focus();
                        }}
                        onMouseMove={() => {
                          if (dragging.current)
                            setSel((s) => ({ ...s, fr: r, fc: c }));
                        }}
                        onMouseUp={() => (dragging.current = false)}
                        onDoubleClick={() => startEdit(r, c)}
                        onContextMenu={(e) => cellMenu(r, c, e)}
                        sx={{
                          px: 2,
                          py: "3px",
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          maxWidth: "360px",
                          color: "ink.base",
                          fontVariantNumeric: "tabular-nums",
                          borderBottom: "1px solid",
                          borderColor: "surface.border",
                          borderRight: "1px solid",
                          borderRightColor: "surface.border",
                          bg: isEditing
                            ? "surface.bg"
                            : selected
                              ? "accent.tint"
                              : changed
                                ? "rgba(230,168,42,0.12)"
                                : "transparent",
                          outline: isFocus ? "2px solid" : "none",
                          outlineColor: "brand.500",
                          outlineOffset: "-2px",
                          cursor: editable ? "cell" : "default",
                          userSelect: "none",
                        }}
                      >
                        {isEditing ? (
                          <Input
                            autoFocus
                            size="xs"
                            variant="unstyled"
                            value={editing.value}
                            fontSize="12px"
                            h="20px"
                            onChange={(e) =>
                              setEditing((ed) =>
                                ed ? { ...ed, value: e.target.value } : ed,
                              )
                            }
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                commitEdit("down");
                              } else if (e.key === "Tab") {
                                e.preventDefault();
                                commitEdit("right");
                              } else if (e.key === "Escape") {
                                e.preventDefault();
                                setEditing(null);
                                gridRef.current?.focus();
                              }
                            }}
                            onBlur={() => commitEdit(null)}
                            sx={{ my: "-3px" }}
                          />
                        ) : (
                          v
                        )}
                      </chakra.td>
                    );
                  })}
                </chakra.tr>
              );
            })}
          </chakra.tbody>
        </chakra.table>
        {visible.length === 0 && (
          <Center flexDirection="column" gap={2} p={10} color="ink.muted">
            <Icon as={VscFileBinary} fontSize="2xl" color="ink.subtle" />
            <Text fontSize="sm">
              {search ? `No cells match “${search}”` : "This sheet is empty"}
            </Text>
          </Center>
        )}
      </Box>

      <ContextMenu state={menu} onClose={() => setMenu(null)} />

      {/* Bottom bar: pagination + selection summary + clipboard + structure. */}
      <Flex
        align="center"
        gap={2}
        px={3}
        py={1}
        borderTop="1px solid"
        borderColor="surface.border"
        bg="surface.panel"
        flexShrink={0}
      >
        <HStack spacing={1}>
          <IconButton
            aria-label="Previous rows"
            icon={<Icon as={VscChevronLeft} />}
            size="xs"
            variant="ghost"
            isDisabled={currentPage === 0}
            onClick={() => setPage((v) => Math.max(0, v - 1))}
          />
          <Text
            fontSize="11px"
            minW="70px"
            textAlign="center"
            color="ink.muted"
          >
            {currentPage + 1} / {pages}
          </Text>
          <IconButton
            aria-label="Next rows"
            icon={<Icon as={VscChevronRight} />}
            size="xs"
            variant="ghost"
            isDisabled={currentPage >= pages - 1}
            onClick={() => setPage((v) => Math.min(pages - 1, v + 1))}
          />
        </HStack>
        <Text fontSize="11px" color="ink.subtle" flex={1} noOfLines={1}>
          {(() => {
            const { r0, r1, c0, c1 } = normSel(sel);
            const n = (r1 - r0 + 1) * (c1 - c0 + 1);
            if (n === 1) return `${columnName(sel.fc)}${sel.fr + 1}`;
            return `${columnName(c0)}${r0 + 1}:${columnName(c1)}${r1 + 1} · ${n.toLocaleString()} cells`;
          })()}
        </Text>
        {structuralEditable && (
          <HStack spacing={1}>
            <Tooltip label="Insert row above selection" openDelay={400}>
              <Button
                size="xs"
                variant="ghost"
                px={2}
                onClick={() => {
                  onStructural({ type: "insertRow", index: sel.fr });
                  setSel((s) =>
                    remapSel(s, { type: "insertRow", index: sel.fr }),
                  );
                }}
              >
                + Row
              </Button>
            </Tooltip>
            <Tooltip label="Delete selected rows" openDelay={400}>
              <IconButton
                aria-label="Delete selected rows"
                icon={<Icon as={VscRemove} />}
                size="xs"
                variant="ghost"
                onClick={() => {
                  const { r0, r1 } = normSel(sel);
                  const op = { type: "deleteRow" as const, index: r0 };
                  for (let k = r0; k <= r1; k++) onStructural(op);
                  setSel((s) => remapSel(s, op));
                }}
              />
            </Tooltip>
            <Tooltip label="Insert column left of selection" openDelay={400}>
              <Button
                size="xs"
                variant="ghost"
                px={2}
                onClick={() => {
                  onStructural({ type: "insertCol", index: sel.ac });
                  setSel((s) =>
                    remapSel(s, { type: "insertCol", index: sel.ac }),
                  );
                }}
              >
                + Col
              </Button>
            </Tooltip>
            <Tooltip label="Delete selected columns" openDelay={400}>
              <IconButton
                aria-label="Delete selected columns"
                icon={<Icon as={VscClearAll} />}
                size="xs"
                variant="ghost"
                onClick={() => {
                  const { c0, c1 } = normSel(sel);
                  const op = { type: "deleteCol" as const, index: c0 };
                  for (let k = c0; k <= c1; k++) onStructural(op);
                  setSel((s) => remapSel(s, op));
                }}
              />
            </Tooltip>
          </HStack>
        )}
        <Button
          size="xs"
          variant="ghost"
          leftIcon={<Icon as={VscCopy} />}
          onClick={copySelection}
        >
          Copy
        </Button>
        {editable && Object.keys(edits).length > 0 && (
          <Button
            size="xs"
            variant="ghost"
            color="orange.400"
            leftIcon={<Icon as={VscDiscard} />}
            onClick={onEditsClear}
          >
            Revert
          </Button>
        )}
      </Flex>
    </Flex>
  );
}

function SpreadsheetView({ file }: { file: FileRow }) {
  return <WorkbookVisit key={JSON.stringify([file.workspace_id, file.id, file.doc_id])} file={file} />;
}

function WorkbookVisit({ file }: { file: FileRow }) {
  const toast = useToast();
  const name = file.path.split("/").pop() ?? file.path;
  const outputFormat = intendedWorkbookFormat(name, file.mime ?? "");
  // Binary workbooks save through the blob route; CSVs are text-kind
  // documents and save through the text route.
  const binary = file.kind === "binary";
  const [sheets, setSheets] = useState<SheetData[]>([]);
  const [omittedSheets, setOmittedSheets] = useState(0);
  const [hasMacros, setHasMacros] = useState(false);
  const macroPreview = declaredMacroWorkbook(file.mime ?? "", name) || hasMacros;
  const [hasFormulas, setHasFormulas] = useState(false);
  // CSV stores literal fields; the parser may expose formula-like text as f.
  const [container, setContainer] = useState<"legacy" | "zip" | "other">("other");
  const [sourceFormat, setSourceFormat] = useState<WorkbookSource | null>(null);
  const incompatibleFormat = sourceFormat !== null && sourceFormat !== outputFormat;
  const formulaWorkbook = (outputFormat !== "csv" || container !== "other") && hasFormulas;
  const legacyFormulaPreview = (outputFormat === "xls" || container === "legacy") && hasFormulas;
  const formulaCsvPreview = container === "zip" && outputFormat === "csv" && hasFormulas;
  const readOnly = macroPreview || legacyFormulaPreview || formulaCsvPreview || incompatibleFormat;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [active, setActive] = useState(0);
  const [edits, setEdits] = useState<SheetEdits>({});
  const [ops, setOps] = useState<Record<string, SheetOp[]>>({});
  const [saving, setSaving] = useState(false);
  const [copying, setCopying] = useState(false);
  const copyRequest = useRef<AbortController | null>(null);
  // The worker and the server acknowledge the same immutable edit batch.
  // A delayed clipboard/menu action must not mutate it while a save is pending
  // or after a conflict; the lock is held until the next authorized load.
  const editLocked = useRef(false);
  const loadEpoch = useRef(0);
  const renderedEpoch = loadEpoch.current;
  const canMutate = () =>
    !readOnly && !editLocked.current && !copyRequest.current && loadEpoch.current === renderedEpoch;
  const [recovery, setRecovery] = useState<{bytes: ArrayBuffer; format: WorkbookFormat} | null>(null);
  const [confirmReload, setConfirmReload] = useState(false);
  const [search, setSearch] = useState("");
  const [firstRowHeader, setFirstRowHeader] = useState(true);
  // Latest blob revision from the server; sent back with every save.
  const revision = useRef(0);
  // Original workbook bytes, kept so saving can re-serialize the full file.
  const original = useRef<ArrayBuffer | null>(null);
  // Bumped only after the user explicitly discards a conflicted local copy.
  const [reloadKey, setReloadKey] = useState(0);

  // No stale asynchronous copy may trigger a download after this workbook
  // visit ends, a file is renamed, or an authorized reload starts.
  useLayoutEffect(() => {
    setCopying(false);
    return () => {
      copyRequest.current?.abort();
      copyRequest.current = null;
    };
  }, [file.id, file.workspace_id, file.doc_id, file.path, file.kind, file.mime, reloadKey]);

  useEffect(() => {
    let cancelled = false;
    const worker = new Worker(new URL("./excelWorker", import.meta.url), {
      type: "module",
    });
    worker.onmessage = (event: MessageEvent) => {
      const result = event.data as
        | { ok: true; sheets: SheetData[]; omittedSheets: number; hasMacros: boolean; hasFormulas: boolean; container: "legacy" | "zip" | "other"; sourceFormat: WorkbookSource }
        | { ok: false; error: string };
      if (cancelled) return;
      if (result.ok) {
        setHasMacros(result.hasMacros);
        setHasFormulas(result.hasFormulas);
        setContainer(result.container);
        setSourceFormat(result.sourceFormat);
        setSheets(result.sheets);
        setOmittedSheets(result.omittedSheets);
        setActive(0);
        setEdits({});
        setOps({});
        editLocked.current = false;
      } else setError(result.error || "Failed to load spreadsheet");
      setLoading(false);
      worker.terminate();
    };
    worker.onerror = () => {
      if (!cancelled) {
        setError("Failed to load spreadsheet");
        setLoading(false);
      }
      worker.terminate();
    };
    // Keep a copy of the bytes: the same buffer is re-parsed on save so the
    // untouched sheets/cells keep their exact values and types.
    void fetch(rawUrl(file), { credentials: "include" })
      .then((response) => {
        if (cancelled) throw new Error("Load cancelled");
        revision.current = Number(
          response.headers.get("x-cortex-revision") ?? 0,
        );
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.arrayBuffer();
      })
      .then((buffer) => {
        if (cancelled) return;
        original.current = buffer;
        worker.postMessage({ id: 1, buf: buffer });
      })
      .catch((reason) => {
        if (!cancelled) {
          setError(
            reason instanceof Error
              ? reason.message
              : "Failed to load spreadsheet",
          );
          setLoading(false);
        }
        worker.terminate();
      });
    return () => {
      cancelled = true;
      worker.terminate();
    };
  }, [file.id, reloadKey]);

  const sheet = sheets[active];
  const sheetEdits = sheet ? (edits[sheet.name] ?? {}) : {};
  const csvHelpId = useId();
  const csvRange = sheet ? previewCsvRange(sheet, sheetEdits) : null;
  const editCount = Object.values(edits).reduce(
    (n, m) => n + Object.keys(m).length,
    0,
  );
  const opCount = Object.values(ops).reduce((n, m) => n + m.length, 0);
  const dirty = editCount > 0 || opCount > 0;

  const onEdit = (row: number, col: number, value: string) => {
    if (!sheet || !canMutate()) return;
    setEdits((prev) => ({
      ...prev,
      [sheet.name]: {
        ...(prev[sheet.name] ?? {}),
        [`${row}:${col}`]: value,
      },
    }));
  };

  // Apply the validated matrix in one state update, without shifting blank rows.
  const onPasteCells = (r: number, c: number, cells: string[][]) => {
    if (!sheet || !canMutate()) return;
    setEdits((prev) => {
      const updated = { ...prev[sheet.name] };
      cells.forEach((row, dr) => row.forEach((value, dc) => {
        updated[`${r + dr}:${c + dc}`] = value;
      }));
      return { ...prev, [sheet.name]: updated };
    });
  };

  // Apply one structural change: record it for the save payload, shift this
  // sheet's pending edits, and update the previewed data in place so the grid
  // reflects the change immediately.
  const onStructural = (op: SheetOp) => {
    if (!sheet || !canMutate() || formulaWorkbook) return;
    const nm = sheet.name;
    setOps((prev) => ({ ...prev, [nm]: [...(prev[nm] ?? []), op] }));
    setEdits((prev) =>
      prev[nm] ? { ...prev, [nm]: remapEdits(prev[nm], op) } : prev,
    );
    setSheets((prev) =>
      prev.map((s) => {
        if (s.name !== nm) return s;
        const insert = op.type.startsWith("insert");
        const isRow = op.type.endsWith("Row");
        const pos = isRow ? op.index - s.startRow : op.index - s.startColumn;
        let data = s.data;
        if (isRow) {
          if (pos >= 0 && pos <= data.length) {
            data = [...data];
            if (insert)
              data.splice(
                pos,
                0,
                new Array(Math.max(1, data[0]?.length ?? 1)).fill(null),
              );
            else data.splice(pos, 1);
          }
        } else {
          data = data.map((row) => {
            const r = [...(row ?? [])];
            if (pos >= 0 && pos <= r.length) {
              if (insert) r.splice(pos, 0, null);
              else r.splice(pos, 1);
            }
            return r;
          });
        }
        return {
          ...s,
          data,
          totalRows: isRow ? s.totalRows + (insert ? 1 : -1) : s.totalRows,
          totalColumns: !isRow
            ? s.totalColumns + (insert ? 1 : -1)
            : s.totalColumns,
        };
      }),
    );
  };

  const revert = () => {
    if (!sheet || !canMutate()) return;
    setEdits((prev) => {
      const next = { ...prev };
      delete next[sheet.name];
      return next;
    });
  };

  const exportCsv = () => {
    if (!sheet || saving) return;
    try {
      const exported = serializePreviewCsv(sheet, sheetEdits);
      const blob = new Blob([exported.csv], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${sheet.name.replace(/[^\w.-]+/g, "_") || "sheet"}-preview-${exported.range.replace(":", "-")}.csv`;
      try {
        document.body.appendChild(a);
        a.click();
      } finally {
        a.remove();
        URL.revokeObjectURL(url);
      }
    } catch (e) {
      toast({
        title: e instanceof Error ? e.message : "CSV preview export failed",
        status: "error",
        duration: 4000,
      });
    }
  };

  const save = async () => {
    if (!sheet || !canMutate() || !outputFormat || sourceFormat !== outputFormat) return;
    const buf = original.current;
    if (!buf) return;
    editLocked.current = true;
    setSaving(true);
    let attempted: {bytes: ArrayBuffer; format: WorkbookFormat} | null = null;
    let conflicted = false;
    try {
      const saved = await serializeEditedWorkbook(buf, edits, ops, outputFormat);
      const out = saved.buf;
      if (binary) {
        attempted = {bytes: out, format: outputFormat};
        revision.current = await api.saveFileBlob(
          file.id,
          new Uint8Array(out),
          revision.current,
        );
      } else {
        // CSVs are text documents: write the serialized CSV back through the
        // text route.
        await api.saveFileText(file.id, new TextDecoder().decode(out));
      }
      // Commit both baselines only after the write succeeds. Clearing the
      // overlay without replacing the preview shows old values, and reusing
      // the initial bytes on a later save can undo an earlier edit.
      original.current = out;
      setSheets(saved.sheets);
      setOmittedSheets(saved.omittedSheets);
      setHasFormulas(saved.hasFormulas);
      setEdits({});
      setOps({});
      toast({ title: "Spreadsheet saved", status: "success", duration: 2000 });
    } catch (e) {
      // Only an actual 409 from the revisioned binary write is a conflict.
      // Keep the exact attempted bytes from this edit batch in memory; don't
      // replace the current server revision or retry writes automatically.
      if (e instanceof BlobSaveConflictError && attempted) {
        conflicted = true;
        setRecovery(attempted);
      } else {
        toast({
          title: e instanceof Error ? e.message : "Save failed",
          status: "error",
          duration: 4000,
        });
      }
    } finally {
      if (!conflicted) editLocked.current = false;
      setSaving(false);
    }
  };

  const downloadLocalWorkbook = (prepared: {bytes: ArrayBuffer; format: WorkbookFormat}) => {
    // Name the local copy by the actual encoding used by the worker.
    const blob = new Blob([prepared.bytes], { type: "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = workbookCopyName(name, prepared.format);
    try {
      document.body.appendChild(a);
      a.click();
    } finally {
      a.remove();
      URL.revokeObjectURL(url);
    }
  };

  const downloadRecovery = () => {
    if (recovery) downloadLocalWorkbook(recovery);
  };

  const downloadEditedWorkbook = async () => {
    if (!dirty || !sheet || !canMutate() || !outputFormat || sourceFormat !== outputFormat) return;
    const buf = original.current;
    if (!buf) return;
    const request = new AbortController();
    copyRequest.current = request;
    setCopying(true);
    const current = () => copyRequest.current === request && !request.signal.aborted;
    try {
      const prepared = await serializeEditedWorkbook(buf, edits, ops, outputFormat, request.signal);
      if (current()) downloadLocalWorkbook({bytes:prepared.buf, format:outputFormat});
    } catch (e) {
      if (current()) toast({
        title:e instanceof Error ? e.message : "Workbook copy failed",
        status:"error", duration:4000,
      });
    } finally {
      if (current()) {
        copyRequest.current = null;
        setCopying(false);
      }
    }
  };

  const discardAndReload = () => {
    if (!recovery) return;
    // This only runs after explicit confirmation. It does not write anything
    // to the workspace and the next read still passes server authorization.
    loadEpoch.current++;
    setRecovery(null);
    setSheets([]);
    setEdits({});
    setOps({});
    original.current = null;
    setError(undefined);
    setLoading(true);
    setReloadKey((k) => k + 1);
  };

  if (loading || error)
    return (
      <Center flex={1} gap={2} role="status" color="ink.muted">
        {error ? (
          <Alert status="error" maxW="560px" borderRadius="lg" role="alert">
            <AlertIcon />
            {error}
          </Alert>
        ) : (
          <>
            <Spinner size="sm" />
            <Text fontSize="sm">Loading spreadsheet...</Text>
          </>
        )}
      </Center>
    );

  if (sheets.length === 0)
    return (
      <Center flex={1} color="ink.muted">
        <Text fontSize="sm">
          This workbook does not contain any visible sheets.
        </Text>
      </Center>
    );

  return (
    <Flex direction="column" flex={1} minH={0}>
      {/* Toolbar */}
      <Flex
        align="center"
        wrap="wrap"
        gap={3}
        px={3}
        py={1.5}
        bg="surface.panel"
        borderBottom="1px solid"
        borderColor="surface.border"
        flexShrink={0}
      >
        <Input
          aria-label={`Search ${sheet?.name ?? "sheet"}`}
          size="xs"
          placeholder="Search cells…"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          maxW="220px"
          bg="surface.bg"
        />
        <Checkbox
          size="sm"
          isChecked={firstRowHeader}
          onChange={(event) => setFirstRowHeader(event.target.checked)}
        >
          <Text fontSize="xs">First row is header</Text>
        </Checkbox>
        {sheet && (
          <Text fontSize="11px" color="ink.subtle" flex={1} noOfLines={1}>
            {sheet.totalRows.toLocaleString()} rows ×{" "}
            {sheet.totalColumns.toLocaleString()} columns
            {sheet.truncated ? " · preview limited for performance" : ""}
          </Text>
        )}
        {dirty && (
          <Text fontSize="11px" color="orange.400" fontWeight={600}>
            {editCount + opCount} unsaved change
            {editCount + opCount === 1 ? "" : "s"}
          </Text>
        )}
        {!readOnly && (
          <Button
            size="xs"
            leftIcon={<Icon as={VscSave} />}
            isLoading={saving}
            isDisabled={!dirty || !!recovery || copying}
            onClick={() => void save()}
          >
            Save
          </Button>
        )}
        {!readOnly && !recovery && (
          <Tooltip label="Download all sheets with your local edits, without saving the shared file" openDelay={300}>
            <Button
              size="xs" variant="ghost"
              leftIcon={<Icon as={VscDesktopDownload} />}
              isLoading={copying}
              isDisabled={!dirty || saving}
              onClick={() => void downloadEditedWorkbook()}
            >
              Download edited workbook
            </Button>
          </Tooltip>
        )}
        <Tooltip label="Download loaded preview, including local edits in range" openDelay={300}>
          <Button
            aria-describedby={csvHelpId}
            leftIcon={<Icon as={VscDesktopDownload} />}
            size="xs"
            variant="ghost"
            isDisabled={!csvRange?.range || saving}
            onClick={exportCsv}
          >
            Export preview CSV
          </Button>
        </Tooltip>
        <Tooltip label="Download shared file (not your unsaved edits)" openDelay={300}>
          <IconButton
            aria-label="Download shared spreadsheet file"
            icon={<Icon as={VscFileBinary} />}
            size="xs"
            variant="ghost"
            onClick={() =>
              api.downloadFile(file).catch(() =>
                toast({
                  title: "Download failed",
                  status: "error",
                  duration: 3000,
                }),
              )
            }
          />
        </Tooltip>
      </Flex>

      {!macroPreview && !legacyFormulaPreview && !formulaCsvPreview && incompatibleFormat && (
        <Alert status="info" py={1} fontSize="xs" flexShrink={0}>
          <AlertIcon boxSize="14px" />
          Read-only preview: the file's original format cannot be safely saved under this name or MIME type. Download the original to edit it in a spreadsheet app.
        </Alert>
      )}
      {!macroPreview && formulaWorkbook && (!incompatibleFormat || legacyFormulaPreview || formulaCsvPreview) && (
        <Alert status="info" py={1} fontSize="xs" flexShrink={0}>
          <AlertIcon boxSize="14px" />
          {legacyFormulaPreview
            ? "Read-only preview: to preserve formulas in legacy XLS workbooks, download the original and edit it in a spreadsheet app."
            : formulaCsvPreview
            ? "Read-only preview: saving this workbook as CSV would discard its formulas. Download the original to edit it in a spreadsheet app."
            : "This workbook contains formulas. You can edit cell values, but row and column changes are unavailable because formula references are not rewritten."}
        </Alert>
      )}
      {macroPreview && (
        <Alert status="info" py={1} fontSize="xs" flexShrink={0}>
          <AlertIcon boxSize="14px" />
          Read-only preview: saving this workbook here could remove its macros.
          Download the shared file to edit the original in a compatible spreadsheet app.
        </Alert>
      )}

      {csvRange && (
        <Text id={csvHelpId} fontSize="xs" color="ink.muted" px={3} py={1} flexShrink={0}>
          {csvRange.range
            ? `CSV: ${csvRange.range} (${csvRange.rows.toLocaleString()} rows × ${csvRange.columns.toLocaleString()} columns), ${csvRange.partial ? "partial sheet" : "loaded sheet"}. All preview pages, regardless of search; includes local edits in range. Values only, not workbook formatting or formulas. CSV readers may reinterpret text.`
            : "No loaded cells to export."}
          {csvRange.omittedEdits > 0 && ` ${csvRange.omittedEdits} local cell edit${csvRange.omittedEdits === 1 ? "" : "s"} outside the export range will not be included.`}
          {" "}Download the shared file for the complete saved file.
        </Text>
      )}

      {recovery && (
        <Alert status="warning" flexShrink={0} alignItems="flex-start" gap={2}>
          <AlertIcon />
          <Box flex={1} minW={0}>
            <Text fontSize="sm" fontWeight={600}>
              This workbook changed elsewhere. Your edits were not saved.
            </Text>
            <Text fontSize="xs">
              The grid shows your local edits. Download a copy to keep them,
              then reload the latest shared version and reconcile manually.
              Leaving this workbook will discard the local recovery copy.
            </Text>
            <Flex mt={2} gap={2} wrap="wrap">
              <Button size="xs" onClick={downloadRecovery}>
                Download unsaved local copy
              </Button>
              <Button
                size="xs"
                variant="outline"
                onClick={() => setConfirmReload(true)}
              >
                Discard edits and reload
              </Button>
            </Flex>
          </Box>
        </Alert>
      )}
      <ConfirmModal
        isOpen={confirmReload}
        title="Discard these local spreadsheet edits?"
        body="This loads the latest shared workbook without your unsaved edits. Download a local copy first if you want to keep them."
        cta="Discard and reload"
        onConfirm={discardAndReload}
        onClose={() => setConfirmReload(false)}
      />

      {omittedSheets > 0 && (
        <Alert status="warning" py={1} fontSize="xs" flexShrink={0}>
          <AlertIcon boxSize="14px" />
          {omittedSheets} additional sheet
          {omittedSheets === 1 ? " was" : "s were"} omitted from this preview.
        </Alert>
      )}

      {/* Grid */}
      {sheet && (
        <SheetGrid
          key={sheet.name}
          sheet={sheet}
          edits={sheetEdits}
          onEdit={onEdit}
          onPasteCells={onPasteCells}
          onEditsClear={revert}
          onStructural={onStructural}
          editable={!readOnly && !saving && !copying && !recovery}
          structuralEditable={!readOnly && !formulaWorkbook && !saving && !copying && !recovery}
          search={search}
          firstRowHeader={firstRowHeader}
        />
      )}

      {/* Sheet tabs (bottom strip, like a spreadsheet app) */}
      {sheets.length > 1 && (
        <Flex
          align="center"
          gap={1}
          px={2}
          py={1}
          borderTop="1px solid"
          borderColor="surface.border"
          bg="surface.panel"
          overflowX="auto"
          flexShrink={0}
          sx={{ "&::-webkit-scrollbar": { height: "0px" } }}
        >
          {sheets.map((s, i) => {
            const isActive = i === active;
            const dirtySheet =
              Object.keys(edits[s.name] ?? {}).length > 0 ||
              (ops[s.name]?.length ?? 0) > 0;
            return (
              <Flex
                key={s.name}
                as="button"
                align="center"
                gap={1.5}
                px={2.5}
                py={1}
                borderRadius="sm"
                fontSize="12px"
                fontWeight={isActive ? 600 : 400}
                color={isActive ? "ink.base" : "ink.muted"}
                bg={isActive ? "surface.hover" : "transparent"}
                _hover={{
                  bg: isActive ? "surface.hover" : "surface.panel",
                  color: "ink.base",
                }}
                whiteSpace="nowrap"
                onClick={() => setActive(i)}
              >
                {s.name}
                {dirtySheet && (
                  <Box boxSize="6px" borderRadius="full" bg="orange.400" />
                )}
              </Flex>
            );
          })}
        </Flex>
      )}
    </Flex>
  );
}

export default SpreadsheetView;
