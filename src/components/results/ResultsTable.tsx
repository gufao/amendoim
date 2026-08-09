import { useState, useMemo, useRef, useCallback, useEffect } from "react";
import {
  useReactTable,
  getCoreRowModel,
  flexRender,
  type SortingState,
  type ColumnDef,
} from "@tanstack/react-table";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowUpDown, ArrowUp, ArrowDown, TableProperties, Loader2, Check, Square } from "lucide-react";
import { writeText as clipboardWriteText } from "@tauri-apps/plugin-clipboard-manager";
import { useResultsQuery } from "../../hooks/useQuery";
import { useSchemaStore } from "../../stores/schemaStore";
import { useT } from "../../i18n";
import { formatCellValue, truncate } from "../../lib/format";
import { FilterBar } from "./FilterBar";
import { TableSearch } from "./TableSearch";
import { ResultsToolbar } from "./ResultsToolbar";
import { RowDetail } from "./RowDetail";
import { InlineEdit } from "./InlineEdit";

function tsvEscape(s: string): string {
  if (s.includes("\t") || s.includes("\n") || s.includes("\r") || s.includes('"')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

const ROW_HEIGHT = 30;

/**
 * Stop button for a query the grid started. The editor has one; the grid did
 * not, which left a table preview that turned into a multi-minute scan with no
 * way out — switching table or connection only makes the frontend ignore the
 * result, the server keeps working on it.
 */
function CancelQueryButton({
  onCancel,
  label,
}: {
  onCancel: () => void | Promise<void>;
  label: string;
}) {
  const [cancelling, setCancelling] = useState(false);
  return (
    <button
      onClick={() => {
        setCancelling(true);
        Promise.resolve(onCancel()).finally(() => setCancelling(false));
      }}
      disabled={cancelling}
      className="flex items-center gap-1 px-2 py-0.5 rounded-md border border-border text-[11px] text-text-muted hover:bg-bg-hover hover:text-text-secondary disabled:opacity-50 transition-colors"
    >
      <Square size={9} />
      {label}
    </button>
  );
}

export function ResultsTable() {
  const {
    result,
    isExecuting,
    error,
    tableContext,
    pendingChanges,
    selectedRowIndex,
    page,
    pageSize,
    updateCellValue,
    setSelectedRowIndex,
    sort,
    setSort,
    cancelQuery,
  } = useResultsQuery();
  const t = useT();
  const sorting: SortingState = useMemo(
    () => (sort ? [{ id: sort.column, desc: sort.direction === "desc" }] : []),
    [sort]
  );
  const onSortingChange = useCallback(
    (updater: SortingState | ((old: SortingState) => SortingState)) => {
      const next = typeof updater === "function" ? updater(sorting) : updater;
      if (next.length === 0) {
        setSort(null);
      } else {
        const s = next[0];
        setSort({ column: s.id, direction: s.desc ? "desc" : "asc" });
      }
    },
    [setSort, sorting]
  );
  const [editingCell, setEditingCell] = useState<{
    rowIndex: number;
    column: string;
  } | null>(null);
  const [selectedRows, setSelectedRows] = useState<Set<number>>(new Set());
  const [selectionAnchor, setSelectionAnchor] = useState<number | null>(null);
  const [copyToast, setCopyToast] = useState<number | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const isEditable = !!tableContext;

  const schemaKey = tableContext ? `${tableContext.schema}.${tableContext.table}` : "";
  const schemaColumns = useSchemaStore(
    useCallback(
      (s) => (schemaKey ? s.columns[schemaKey] : undefined),
      [schemaKey]
    )
  ) ?? [];
  const pkColumns = useMemo(
    () => schemaColumns.filter((c) => c.is_primary_key).map((c) => c.name),
    [schemaColumns]
  );

  useEffect(() => {
    setSelectedRows(new Set());
    setSelectionAnchor(null);
  }, [result]);

  useEffect(() => {
    if (selectedRowIndex === null || !result) return;
    const handler = (e: KeyboardEvent) => {
      if (editingCell) return;
      // Don't hijack arrow/escape while typing in an input (e.g. the table
      // search or filter boxes) — same guard the Cmd+C / Cmd+A handlers use.
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === "input" || tag === "textarea" || target?.isContentEditable) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        const next = Math.min(selectedRowIndex + 1, result.rows.length - 1);
        setSelectedRowIndex(next);
        setSelectedRows(new Set([next]));
        setSelectionAnchor(next);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        const next = Math.max(selectedRowIndex - 1, 0);
        setSelectedRowIndex(next);
        setSelectedRows(new Set([next]));
        setSelectionAnchor(next);
      } else if (e.key === "Escape") {
        setSelectedRowIndex(null);
        setSelectedRows(new Set());
        setSelectionAnchor(null);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [selectedRowIndex, result, editingCell, setSelectedRowIndex]);

  const handleRowClick = useCallback(
    (rowIndex: number, event: React.MouseEvent) => {
      const isShift = event.shiftKey;
      const isMeta = event.metaKey || event.ctrlKey;

      if (isShift && selectionAnchor !== null) {
        // Range select — extend from anchor to the clicked row
        const min = Math.min(selectionAnchor, rowIndex);
        const max = Math.max(selectionAnchor, rowIndex);
        const next = new Set<number>();
        for (let i = min; i <= max; i++) next.add(i);
        setSelectedRows(next);
        // Multi-row → close the detail pane (it only makes sense for a single row)
        setSelectedRowIndex(null);
        setEditingCell(null);
        // Prevent the browser from creating a native text selection on shift-click
        window.getSelection()?.removeAllRanges();
      } else if (isMeta) {
        const next = new Set(selectedRows);
        if (next.has(rowIndex)) next.delete(rowIndex);
        else next.add(rowIndex);
        setSelectedRows(next);
        setSelectionAnchor(rowIndex);
        setSelectedRowIndex(next.size === 1 ? Array.from(next)[0] : null);
        setEditingCell(null);
      } else {
        // Plain click: single selection, opens detail pane
        setSelectedRows(new Set([rowIndex]));
        setSelectionAnchor(rowIndex);
        setSelectedRowIndex(rowIndex);
        setEditingCell(null);
      }
    },
    [selectedRows, selectionAnchor, setSelectedRowIndex]
  );

  // Cmd/Ctrl+C → copy selected rows as TSV (header + data, full values).
  // Falls through to native browser copy when the user has a text selection
  // or focus is inside an input/editor.
  useEffect(() => {
    const handler = async (e: KeyboardEvent) => {
      const isMeta = e.metaKey || e.ctrlKey;
      if (!isMeta || (e.key !== "c" && e.key !== "C")) return;
      if (selectedRows.size === 0 || !result) return;

      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === "input" || tag === "textarea" || target?.isContentEditable) return;

      const textSel = window.getSelection()?.toString() ?? "";
      if (textSel.length > 0) return;

      e.preventDefault();

      const indices = Array.from(selectedRows).sort((a, b) => a - b);
      const cols = result.columns;
      const lines: string[] = [];
      lines.push(cols.map((c) => tsvEscape(c.name)).join("\t"));
      for (const i of indices) {
        const row = result.rows[i];
        if (!row) continue;
        lines.push(cols.map((c) => tsvEscape(formatCellValue(row[c.name]))).join("\t"));
      }

      try {
        await clipboardWriteText(lines.join("\n"));
        setCopyToast(indices.length);
      } catch {
        // Best-effort; native plugin should not fail under normal conditions
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [selectedRows, result]);

  // Cmd/Ctrl+A → select all rows on the current page
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const isMeta = e.metaKey || e.ctrlKey;
      if (!isMeta || (e.key !== "a" && e.key !== "A")) return;
      if (!result || result.rows.length === 0) return;

      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === "input" || tag === "textarea" || target?.isContentEditable) return;

      e.preventDefault();
      const all = new Set<number>();
      for (let i = 0; i < result.rows.length; i++) all.add(i);
      setSelectedRows(all);
      setSelectionAnchor(0);
      setSelectedRowIndex(null);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [result, setSelectedRowIndex]);

  useEffect(() => {
    if (copyToast === null) return;
    const timer = setTimeout(() => setCopyToast(null), 1800);
    return () => clearTimeout(timer);
  }, [copyToast]);

  const handleCellDoubleClick = useCallback(
    (rowIndex: number, column: string) => {
      if (!isEditable) return;
      setEditingCell({ rowIndex, column });
    },
    [isEditable]
  );

  const handleSelectAllClick = useCallback(() => {
    if (!result || result.rows.length === 0) return;
    const allSelected = selectedRows.size === result.rows.length;
    if (allSelected) {
      setSelectedRows(new Set());
      setSelectionAnchor(null);
      setSelectedRowIndex(null);
    } else {
      const all = new Set<number>();
      for (let i = 0; i < result.rows.length; i++) all.add(i);
      setSelectedRows(all);
      setSelectionAnchor(0);
      setSelectedRowIndex(null);
    }
  }, [result, selectedRows.size, setSelectedRowIndex]);

  const handleInlineEditSave = useCallback(
    (rowIndex: number, column: string, newValue: unknown) => {
      updateCellValue(rowIndex, column, newValue);
      setEditingCell(null);
    },
    [updateCellValue]
  );

  const handleInlineEditTab = useCallback(
    (rowIndex: number, colIndex: number) => {
      if (!result) return;
      const nextCol = result.columns[colIndex + 1];
      if (nextCol) {
        setEditingCell({ rowIndex, column: nextCol.name });
      } else {
        setEditingCell(null);
      }
    },
    [result]
  );

  const columns = useMemo<ColumnDef<Record<string, unknown>>[]>(() => {
    if (!result?.columns) return [];
    return result.columns.map((col, colIndex) => ({
      accessorKey: col.name,
      header: col.name,
      cell: (info) => {
        const rowIndex = info.row.index;
        const originalValue = info.getValue();
        const pendingVal = pendingChanges?.[rowIndex]?.[col.name];
        const hasPending = pendingVal !== undefined;
        const value = hasPending ? pendingVal : originalValue;
        const isNull = value === null || value === undefined;
        const isEditing = editingCell?.rowIndex === rowIndex && editingCell?.column === col.name;

        if (isEditing) {
          return (
            <InlineEdit
              value={value}
              onSave={(newVal) => handleInlineEditSave(rowIndex, col.name, newVal)}
              onCancel={() => setEditingCell(null)}
              onTab={() => handleInlineEditTab(rowIndex, colIndex)}
            />
          );
        }

        const formatted = formatCellValue(value);
        return (
          <span
            className={`block truncate ${
              isNull ? "text-text-faint italic" : "text-text-secondary"
            }`}
            onDoubleClick={(e) => {
              e.stopPropagation();
              handleCellDoubleClick(rowIndex, col.name);
            }}
          >
            {isNull ? t("results.null") : truncate(formatted, 80)}
          </span>
        );
      },
      size: Math.max(120, Math.min(300, col.name.length * 9 + 60)),
    }));
  // eslint-disable-next-line react-hooks/exhaustive-deps -- t and callbacks are stable enough; including them causes infinite re-render via useReactTable
  }, [result?.columns, pendingChanges, editingCell]);

  const data = useMemo(() => result?.rows || [], [result?.rows]);

  const table = useReactTable({
    data,
    columns,
    state: { sorting },
    onSortingChange,
    manualSorting: true,
    getCoreRowModel: getCoreRowModel(),
    columnResizeMode: "onChange",
  });

  const rows = table.getRowModel().rows;

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 10,
  });

  const virtualItems = virtualizer.getVirtualItems();

  const selectedRowData = selectedRowIndex !== null ? result?.rows[selectedRowIndex] : null;

  if (!result) {
    if (isExecuting) {
      return (
        <div className="flex-1 flex items-center justify-center bg-bg-primary">
          <div className="flex flex-col items-center gap-3 animate-fade-in">
            <div className="w-6 h-6 border-2 border-accent/30 border-t-accent rounded-full animate-spin" />
            <span className="text-xs text-text-muted">{t("results.executing")}</span>
            {/* Opening a large table is the slowest thing the grid does and the
                one state with nothing else on screen — it needs the way out
                most, not least. */}
            <CancelQueryButton onCancel={cancelQuery} label={t("editor.stop")} />
          </div>
        </div>
      );
    }

    if (error) {
      return (
        <div className="flex-1 flex items-start p-4 bg-bg-primary overflow-auto">
          <div className="w-full rounded-lg border border-error/20 bg-error-muted p-4 animate-fade-in">
            <div className="text-xs font-semibold text-error mb-2">{t("results.error")}</div>
            <pre className="text-xs text-text-secondary whitespace-pre-wrap break-words font-mono leading-relaxed select-text">
              {error}
            </pre>
          </div>
        </div>
      );
    }

    return (
      <div className="flex-1 flex items-center justify-center bg-bg-primary">
        <div className="flex flex-col items-center gap-2 text-text-faint">
          <TableProperties size={20} />
          <span className="text-xs">{t("results.empty")}</span>
        </div>
      </div>
    );
  }

  if (result.affected_rows !== null) {
    return (
      <div className="flex-1 flex items-center justify-center bg-bg-primary">
        <div className="flex flex-col items-center gap-2 animate-fade-in">
          <div className="flex items-center gap-2 px-4 py-2.5 rounded-lg bg-success-muted text-success text-xs font-medium">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="20 6 9 17 4 12" />
            </svg>
            {t("results.queryExecuted")}
          </div>
          <div className="flex items-center gap-3 text-[11px] text-text-muted">
            <span>{t("results.rowsAffected", { count: result.affected_rows })}</span>
            <span className="text-text-faint">·</span>
            <span>{t("results.executionTime", { time: result.execution_time_ms })}</span>
          </div>
        </div>
      </div>
    );
  }

  if (result.rows.length === 0) {
    return (
      <div className="flex flex-col h-full bg-bg-primary">
        <TableSearch />
        <FilterBar />
        {error ? (
          <div className="px-4 pt-2 overflow-auto flex-1">
            <div className="rounded-lg border border-error/20 bg-error-muted p-3 animate-fade-in">
              <div className="text-xs font-semibold text-error mb-1">{t("results.error")}</div>
              <pre className="text-xs text-text-secondary whitespace-pre-wrap break-words font-mono leading-relaxed select-text">
                {error}
              </pre>
            </div>
          </div>
        ) : (
          <div className="flex-1 flex items-center justify-center">
            <div className="text-xs text-text-faint">{t("results.noRows")}</div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full bg-bg-primary relative">
      <TableSearch />
      <FilterBar />
      <ResultsToolbar />

      {error ? (
        <div className="flex-1 flex items-start p-4 overflow-auto">
          <div className="w-full rounded-lg border border-error/20 bg-error-muted p-3 animate-fade-in">
            <div className="text-xs font-semibold text-error mb-1">{t("results.error")}</div>
            <pre className="text-xs text-text-secondary whitespace-pre-wrap break-words font-mono leading-relaxed select-text">
              {error}
            </pre>
          </div>
        </div>
      ) : (
        <div className="flex-1 flex min-h-0">
          <div ref={scrollRef} className="flex-1 overflow-auto relative min-w-0">
            {isExecuting && (
              <div className="absolute inset-0 z-20 bg-bg-primary/60 flex items-center justify-center">
                <div className="flex items-center gap-2 text-xs text-text-muted">
                  <Loader2 size={14} className="animate-spin text-accent" />
                  {t("results.executing")}
                  <CancelQueryButton onCancel={cancelQuery} label={t("editor.stop")} />
                </div>
              </div>
            )}

            <table
              className="border-collapse text-xs tabular-nums"
              style={{ width: table.getCenterTotalSize() }}
            >
              <thead className="sticky top-0 z-10">
                {table.getHeaderGroups().map((headerGroup) => (
                  <tr key={headerGroup.id}>
                    <th
                      onClick={handleSelectAllClick}
                      title={t("results.selectAll")}
                      className={`bg-bg-tertiary border-b border-border px-3 py-2 text-right font-medium w-12 text-[10px] cursor-pointer hover:bg-bg-hover transition-colors select-none ${
                        result && selectedRows.size === result.rows.length && result.rows.length > 0
                          ? "text-accent"
                          : "text-text-faint hover:text-text-secondary"
                      }`}
                    >
                      #
                    </th>
                    {headerGroup.headers.map((header) => (
                      <th
                        key={header.id}
                        className="bg-bg-tertiary border-b border-border px-3 py-2 text-left font-semibold text-text-muted select-none transition-colors group relative"
                        style={{ width: header.getSize() }}
                      >
                        <div
                          className="flex items-center gap-1.5 cursor-pointer hover:text-text-primary"
                          onClick={header.column.getToggleSortingHandler()}
                        >
                          <span className="truncate">
                            {flexRender(header.column.columnDef.header, header.getContext())}
                          </span>
                          <span className="shrink-0">
                            {{
                              asc: <ArrowUp size={11} className="text-accent" />,
                              desc: <ArrowDown size={11} className="text-accent" />,
                            }[header.column.getIsSorted() as string] ?? (
                              <ArrowUpDown size={11} className="text-text-faint opacity-0 group-hover:opacity-100 transition-opacity" />
                            )}
                          </span>
                        </div>
                        <div
                          onMouseDown={header.getResizeHandler()}
                          onTouchStart={header.getResizeHandler()}
                          className={`absolute right-0 top-0 h-full w-[3px] cursor-col-resize select-none touch-none ${
                            header.column.getIsResizing()
                              ? "bg-accent"
                              : "opacity-0 group-hover:opacity-100 bg-border hover:bg-accent/60"
                          }`}
                        />
                      </th>
                    ))}
                  </tr>
                ))}
              </thead>
              <tbody>
                {virtualItems.length > 0 && virtualItems[0].start > 0 && (
                  <tr>
                    <td style={{ height: virtualItems[0].start }} colSpan={columns.length + 1} />
                  </tr>
                )}
                {virtualItems.map((virtualRow) => {
                  const row = rows[virtualRow.index];
                  const i = virtualRow.index;
                  const isFocused = i === selectedRowIndex;
                  const isInRange = selectedRows.has(i);
                  const isSelected = isFocused || isInRange;
                  return (
                    <tr
                      key={row.id}
                      className={`border-b border-border-subtle transition-colors cursor-pointer select-none ${
                        isSelected
                          ? "bg-accent/10 border-l-2 border-l-accent"
                          : "hover:bg-bg-hover/50"
                      }`}
                      onClick={(e) => handleRowClick(i, e)}
                    >
                      <td className="px-3 py-[6px] text-right text-text-faint text-[10px] bg-bg-surface border-r border-border-subtle">
                        {(page || 0) * (pageSize || 100) + i + 1}
                      </td>
                      {row.getVisibleCells().map((cell) => {
                        const rowIndex = row.index;
                        const colName = cell.column.id;
                        const hasPending = !!pendingChanges?.[rowIndex]?.[colName];

                        return (
                          <td
                            key={cell.id}
                            className={`px-3 py-[6px] border-r border-border-subtle/50 ${
                              hasPending ? "bg-accent/10" : ""
                            }`}
                            style={{
                              width: cell.column.getSize(),
                              maxWidth: cell.column.getSize(),
                            }}
                          >
                            {flexRender(cell.column.columnDef.cell, cell.getContext())}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
                {virtualItems.length > 0 && (
                  <tr>
                    <td
                      style={{ height: virtualizer.getTotalSize() - virtualItems[virtualItems.length - 1].end }}
                      colSpan={columns.length + 1}
                    />
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {selectedRowIndex !== null && selectedRowData && result.columns && (
            <RowDetail
              rowIndex={selectedRowIndex}
              rowData={selectedRowData}
              columns={result.columns}
              pkColumns={pkColumns}
              onClose={() => setSelectedRowIndex(null)}
            />
          )}
        </div>
      )}

      {selectedRows.size > 1 && copyToast === null && (
        <div className="absolute bottom-3 left-3 z-30 flex items-center gap-2 px-3 py-1.5 rounded-md bg-bg-elevated border border-border shadow-lg shadow-black/30 text-[11px] text-text-secondary animate-fade-in">
          <span className="font-medium text-accent tabular-nums">{selectedRows.size}</span>
          <span>{t("results.rowsSelected")}</span>
          <span className="text-text-faint">·</span>
          <span className="text-text-faint">{t("results.copyHint")}</span>
        </div>
      )}

      {copyToast !== null && (
        <div className="absolute bottom-3 left-3 z-30 flex items-center gap-2 px-3 py-1.5 rounded-md bg-bg-elevated border border-success/40 shadow-lg shadow-black/30 text-[11px] text-success animate-fade-in">
          <Check size={12} />
          <span>{t("results.copiedRows", { count: copyToast })}</span>
        </div>
      )}
    </div>
  );
}
