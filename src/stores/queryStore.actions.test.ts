import { describe, it, expect, beforeEach, vi } from "vitest";

// Mock the Tauri bridge BEFORE importing the store so the store binds to mocks.
vi.mock("../lib/tauri", () => ({
  executeQuery: vi.fn(),
  previewTable: vi.fn(),
  cancelQuery: vi.fn(),
}));
vi.mock("../lib/analytics", () => ({
  trackEvent: vi.fn(),
}));
vi.mock("./connectionStore", () => {
  const state = { activeConnectionId: "conn-1" as string | null };
  return {
    useConnectionStore: {
      getState: () => state,
      __setActive: (id: string | null) => {
        state.activeConnectionId = id;
      },
    },
  };
});

import * as api from "../lib/tauri";
import { useQueryStore, evictTableCacheForConnection, TABLE_SEARCH_FILTER_ID, type SortSpec } from "./queryStore";

const apiMock = api as unknown as {
  executeQuery: ReturnType<typeof vi.fn>;
  previewTable: ReturnType<typeof vi.fn>;
};

function emptyResult(
  overrides: Partial<{
    rows: Record<string, unknown>[];
    total_rows: number | null;
    total_rows_estimated: boolean;
    total_rows_at_least: boolean;
  }> = {}
) {
  return {
    columns: [{ name: "id", data_type: "INT4" }, { name: "name", data_type: "TEXT" }],
    rows: [],
    row_count: 0,
    total_rows: null,
    total_rows_estimated: false,
    total_rows_at_least: false,
    execution_time_ms: 1,
    affected_rows: null,
    ...overrides,
  };
}

function resetStore() {
  // Re-seed the store between tests.
  useQueryStore.setState({
    activeView: "editor",
    activeQueryId: null,
    sql: "",
    result: null,
    isExecuting: false,
    error: null,
    page: 0,
    pageSize: 100,
    tableContext: null,
    filters: [],
    sort: null,
    pendingChanges: {},
    selectedRowIndex: null,
  });
}

beforeEach(() => {
  localStorage.clear();
  apiMock.executeQuery.mockReset();
  apiMock.previewTable.mockReset();
  resetStore();
});

describe("evictTableCacheForConnection", () => {
  const KEY = "amendoim.tableStateCache.v1";

  function seed(cache: Record<string, unknown>) {
    localStorage.setItem(KEY, JSON.stringify(cache));
  }

  function read(): Record<string, unknown> {
    const raw = localStorage.getItem(KEY);
    return raw ? JSON.parse(raw) : {};
  }

  function waitForWrite() {
    // persistTableCache debounces 250ms via setTimeout.
    return new Promise((r) => setTimeout(r, 300));
  }

  it("removes entries scoped to the given connection", async () => {
    seed({
      "conn-1::public.users": { filters: [], pageSize: 100, lastUsed: 1 },
      "conn-1::public.orders": { filters: [], pageSize: 50, lastUsed: 2 },
      "conn-2::public.users": { filters: [], pageSize: 25, lastUsed: 3 },
    });

    evictTableCacheForConnection("conn-1");
    await waitForWrite();

    const remaining = read();
    expect(Object.keys(remaining)).toEqual(["conn-2::public.users"]);
  });

  it("is a no-op when no entries match (does not write)", async () => {
    seed({
      "conn-2::public.users": { filters: [], pageSize: 25, lastUsed: 3 },
    });
    const before = localStorage.getItem(KEY);

    evictTableCacheForConnection("conn-1");
    await waitForWrite();

    expect(localStorage.getItem(KEY)).toBe(before);
  });

  it("is a no-op when cache is empty", async () => {
    evictTableCacheForConnection("conn-1");
    await waitForWrite();
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("only matches the connection prefix, not partial substring", async () => {
    // "conn-1" must not match "conn-10" — eviction uses the `::` separator.
    seed({
      "conn-1::public.users": { filters: [], pageSize: 100, lastUsed: 1 },
      "conn-10::public.users": { filters: [], pageSize: 100, lastUsed: 2 },
    });

    evictTableCacheForConnection("conn-1");
    await waitForWrite();

    expect(Object.keys(read())).toEqual(["conn-10::public.users"]);
  });
});

describe("useQueryStore — setSort action", () => {
  beforeEach(() => {
    useQueryStore.setState({
      tableContext: { schema: "public", table: "users" },
      result: emptyResult({ total_rows: 42, total_rows_estimated: true }),
      page: 3,
      pageSize: 100,
    });
  });

  it("no-ops when the sort is identical (no refetch fired)", async () => {
    useQueryStore.setState({ sort: { column: "id", direction: "asc" } });

    apiMock.previewTable.mockResolvedValueOnce(emptyResult());
    apiMock.executeQuery.mockResolvedValueOnce(emptyResult());

    useQueryStore.getState().setSort({ column: "id", direction: "asc" });

    expect(apiMock.previewTable).not.toHaveBeenCalled();
    expect(apiMock.executeQuery).not.toHaveBeenCalled();
  });

  it("clearing sort (null → null) is a no-op", () => {
    useQueryStore.getState().setSort(null);
    expect(apiMock.previewTable).not.toHaveBeenCalled();
    expect(apiMock.executeQuery).not.toHaveBeenCalled();
  });

  it("resets page to 0 when changing sort", async () => {
    apiMock.executeQuery.mockResolvedValueOnce(emptyResult());
    useQueryStore.getState().setSort({ column: "created_at", direction: "desc" });

    expect(useQueryStore.getState().page).toBe(0);
  });

  it("with no filters: builds SQL with ORDER BY and calls executeQuery (not previewTable)", async () => {
    apiMock.executeQuery.mockResolvedValueOnce(emptyResult());

    useQueryStore.getState().setSort({ column: "created_at", direction: "desc" });

    // setSort triggers fetchPreviewPage asynchronously
    await new Promise((r) => setTimeout(r, 0));

    expect(apiMock.previewTable).not.toHaveBeenCalled();
    expect(apiMock.executeQuery).toHaveBeenCalledOnce();
    const sql = apiMock.executeQuery.mock.calls[0][0] as string;
    expect(sql).toBe(
      `SELECT * FROM "public"."users" ORDER BY "created_at" DESC LIMIT 100`
    );
  });

  it("preserves prior total_rows across sort (full-table count is unchanged)", async () => {
    apiMock.executeQuery.mockResolvedValueOnce(emptyResult({ total_rows: null, total_rows_estimated: false }));

    useQueryStore.getState().setSort({ column: "id", direction: "asc" });
    await new Promise((r) => setTimeout(r, 0));

    const result = useQueryStore.getState().result;
    expect(result?.total_rows).toBe(42);
    expect(result?.total_rows_estimated).toBe(true);
  });

  it("with active filters: routes through applyFilters (ORDER BY inside filtered SQL)", async () => {
    useQueryStore.setState({
      filters: [
        { id: "f1", column: "name", operator: "LIKE", value: "ali", enabled: true },
      ],
    });
    apiMock.executeQuery.mockResolvedValue(emptyResult());

    useQueryStore.getState().setSort({ column: "created_at", direction: "asc" });
    await new Promise((r) => setTimeout(r, 0));

    // applyFilters fires two queries: the data SELECT and a COUNT(*).
    expect(apiMock.executeQuery).toHaveBeenCalled();
    const sql = apiMock.executeQuery.mock.calls[0][0] as string;
    expect(sql).toBe(
      `SELECT * FROM "public"."users" WHERE "name"::text LIKE '%ali%' ORDER BY "created_at" ASC LIMIT 100`
    );
  });

  it("clearing sort (null) when no filters falls back to fast previewTable", async () => {
    useQueryStore.setState({ sort: { column: "id", direction: "asc" } });
    apiMock.previewTable.mockResolvedValueOnce(emptyResult());

    useQueryStore.getState().setSort(null);
    await new Promise((r) => setTimeout(r, 0));

    expect(apiMock.previewTable).toHaveBeenCalledOnce();
    expect(apiMock.executeQuery).not.toHaveBeenCalled();
  });
});

describe("useQueryStore — fetchPreviewPage", () => {
  beforeEach(() => {
    useQueryStore.setState({
      tableContext: { schema: "public", table: "users" },
      result: emptyResult({ total_rows: 99, total_rows_estimated: true }),
      page: 2,
      pageSize: 25,
    });
  });

  it("without sort: uses previewTable with offset = page * pageSize", async () => {
    apiMock.previewTable.mockResolvedValueOnce(emptyResult());

    await useQueryStore.getState().fetchPreviewPage();

    expect(apiMock.previewTable).toHaveBeenCalledWith("public", "users", 25, 50);
    expect(apiMock.executeQuery).not.toHaveBeenCalled();
  });

  it("with sort: builds ORDER BY SQL with correct LIMIT/OFFSET", async () => {
    useQueryStore.setState({ sort: { column: "name", direction: "asc" } satisfies SortSpec });
    apiMock.executeQuery.mockResolvedValueOnce(emptyResult());

    await useQueryStore.getState().fetchPreviewPage();

    const sql = apiMock.executeQuery.mock.calls[0][0] as string;
    expect(sql).toBe(
      `SELECT * FROM "public"."users" ORDER BY "name" ASC LIMIT 25 OFFSET 50`
    );
  });

  it("with sort: drops the result if user switched table mid-flight (stale guard)", async () => {
    useQueryStore.setState({ sort: { column: "id", direction: "asc" } });
    apiMock.executeQuery.mockImplementationOnce(async () => {
      // Simulate the user navigating to a different table while the query is in-flight.
      useQueryStore.setState({ tableContext: { schema: "public", table: "orders" } });
      return emptyResult({ rows: [{ id: 1, name: "stale" }] });
    });

    await useQueryStore.getState().fetchPreviewPage();

    // The stale result must not overwrite the new tableContext's state.
    expect(useQueryStore.getState().result?.rows).toEqual([]); // still the seed result
  });

  it("does nothing if there is no tableContext", async () => {
    useQueryStore.setState({ tableContext: null });
    await useQueryStore.getState().fetchPreviewPage();
    expect(apiMock.previewTable).not.toHaveBeenCalled();
    expect(apiMock.executeQuery).not.toHaveBeenCalled();
  });
});

describe("useQueryStore — setTableSearch persistence", () => {
  const KEY = "amendoim.tableStateCache.v1";

  function waitForWrite() {
    // persistTableCache debounces 250ms via setTimeout.
    return new Promise((r) => setTimeout(r, 300));
  }

  beforeEach(() => {
    useQueryStore.setState({
      tableContext: { schema: "public", table: "users" },
      result: emptyResult(),
      filters: [],
    });
    apiMock.executeQuery.mockResolvedValue(emptyResult());
    apiMock.previewTable.mockResolvedValue(emptyResult());
  });

  it("never persists the reserved table-search filter (session-only)", async () => {
    useQueryStore.getState().setTableSearch("maria");
    await waitForWrite();

    const cache = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    const entry = cache["conn-1::public.users"];
    expect(entry).toBeDefined();
    const ids = (entry.filters as { id: string }[]).map((f) => f.id);
    expect(ids).not.toContain(TABLE_SEARCH_FILTER_ID);
  });

  it("still persists regular column filters while stripping the search filter", async () => {
    useQueryStore.setState({
      filters: [{ id: "f1", column: "name", operator: "LIKE", value: "x", enabled: true }],
    });
    useQueryStore.getState().setTableSearch("maria");
    await waitForWrite();

    const cache = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    const ids = (cache["conn-1::public.users"].filters as { id: string }[]).map((f) => f.id);
    expect(ids).toContain("f1");
    expect(ids).not.toContain(TABLE_SEARCH_FILTER_ID);
  });

  it("keeps the search active in live state (only persistence is stripped)", () => {
    useQueryStore.getState().setTableSearch("maria");
    const ids = useQueryStore.getState().filters.map((f) => f.id);
    expect(ids).toContain(TABLE_SEARCH_FILTER_ID);
  });
});

describe("useQueryStore — resetDataState", () => {
  it("clears sort along with other per-table state", () => {
    useQueryStore.setState({
      sort: { column: "id", direction: "desc" },
      filters: [{ id: "f1", column: "name", operator: "=", value: "x", enabled: true }],
      page: 5,
      result: emptyResult(),
      tableContext: { schema: "s", table: "t" },
    });

    useQueryStore.getState().resetDataState();

    const s = useQueryStore.getState();
    expect(s.sort).toBeNull();
    expect(s.filters).toEqual([]);
    expect(s.page).toBe(0);
    expect(s.tableContext).toBeNull();
    expect(s.result).toBeNull();
  });
});

describe("useQueryStore — applyFilters row counting", () => {
  beforeEach(() => {
    useQueryStore.setState({
      tableContext: { schema: "public", table: "users" },
      result: emptyResult(),
      filters: [{ id: "f1", column: "name", operator: "=", value: "alice", enabled: true }],
    });
  });

  it("paints the rows without waiting for the count to come back", async () => {
    const rows = emptyResult({ rows: [{ id: 1, name: "alice" }] });
    // The count never resolves — standing in for the multi-minute count(*) on a
    // huge table that used to keep the rows off screen for its whole duration.
    apiMock.executeQuery
      .mockResolvedValueOnce(rows)
      .mockReturnValueOnce(new Promise(() => {}));

    await useQueryStore.getState().applyFilters();

    const s = useQueryStore.getState();
    expect(s.result?.rows).toEqual([{ id: 1, name: "alice" }]);
    expect(s.isExecuting).toBe(false);
  });

  it("counts against a capped subquery instead of the whole table", async () => {
    apiMock.executeQuery.mockResolvedValue(emptyResult());

    await useQueryStore.getState().applyFilters();

    const countSql = apiMock.executeQuery.mock.calls[1][0] as string;
    expect(countSql).toBe(
      `SELECT count(*) AS total FROM (SELECT 1 FROM "public"."users" WHERE "name" = 'alice' LIMIT 100001) _ame_count`
    );
  });

  it("patches the total in once the count lands", async () => {
    apiMock.executeQuery
      .mockResolvedValueOnce(emptyResult({ rows: [{ id: 1 }] }))
      .mockResolvedValueOnce(emptyResult({ rows: [{ total: 42 }] }));

    await useQueryStore.getState().applyFilters();
    await Promise.resolve();
    await Promise.resolve();

    const s = useQueryStore.getState();
    expect(s.result?.total_rows).toBe(42);
    expect(s.result?.total_rows_at_least).toBe(false);
  });

  it("reports a total that overflows the cap as a floor", async () => {
    apiMock.executeQuery
      .mockResolvedValueOnce(emptyResult({ rows: [{ id: 1 }] }))
      .mockResolvedValueOnce(emptyResult({ rows: [{ total: 100001 }] }));

    await useQueryStore.getState().applyFilters();
    await Promise.resolve();
    await Promise.resolve();

    const s = useQueryStore.getState();
    expect(s.result?.total_rows).toBe(100000);
    expect(s.result?.total_rows_at_least).toBe(true);
  });

  it("keeps the rows when the count fails outright", async () => {
    apiMock.executeQuery
      .mockResolvedValueOnce(emptyResult({ rows: [{ id: 1 }] }))
      .mockRejectedValueOnce(new Error("terminating connection due to administrator command"));

    await useQueryStore.getState().applyFilters();
    await Promise.resolve();
    await Promise.resolve();

    const s = useQueryStore.getState();
    expect(s.result?.rows).toEqual([{ id: 1 }]);
    expect(s.error).toBeNull();
  });
});

describe("useQueryStore — superseded responses", () => {
  it("a slow sort landing late does not overwrite the newer sort's rows", async () => {
    useQueryStore.setState({
      tableContext: { schema: "public", table: "users" },
      result: emptyResult(),
      filters: [],
      sort: { column: "amount", direction: "desc" } as SortSpec,
    });

    let releaseSlow: (v: unknown) => void = () => {};
    const slow = new Promise((resolve) => {
      releaseSlow = resolve;
    });
    apiMock.executeQuery.mockReturnValueOnce(slow);

    // First (slow) sort is dispatched but not awaited.
    const slowRun = useQueryStore.getState().fetchPreviewPage();

    // User changes their mind: a second, fast sort takes over and paints.
    useQueryStore.setState({ sort: { column: "created_at", direction: "desc" } as SortSpec });
    apiMock.executeQuery.mockResolvedValueOnce(emptyResult({ rows: [{ id: "fast" }] }));
    await useQueryStore.getState().fetchPreviewPage();
    expect(useQueryStore.getState().result?.rows).toEqual([{ id: "fast" }]);

    // Now the abandoned query finally answers.
    releaseSlow(emptyResult({ rows: [{ id: "slow" }] }));
    await slowRun;

    expect(useQueryStore.getState().result?.rows).toEqual([{ id: "fast" }]);
    expect(useQueryStore.getState().isExecuting).toBe(false);
  });
});

describe("useQueryStore — count bounding and staleness", () => {
  beforeEach(() => {
    useQueryStore.setState({
      tableContext: { schema: "public", table: "users" },
      result: emptyResult(),
      filters: [{ id: "f1", column: "name", operator: "=", value: "alice", enabled: true }],
    });
  });

  it("gives the background count a wall-clock deadline the rows query does not get", async () => {
    apiMock.executeQuery.mockResolvedValue(emptyResult());

    await useQueryStore.getState().applyFilters();

    // executeQuery(sql, limit, offset, readOnly, timeoutMs)
    expect(apiMock.executeQuery.mock.calls[0][4]).toBeUndefined();
    expect(apiMock.executeQuery.mock.calls[1][4]).toBe(10_000);
  });

  it("carries a capped total's floor across a sort re-fetch instead of promoting it to exact", async () => {
    // A search left the total as a floor…
    useQueryStore.setState({
      filters: [],
      sort: { column: "name", direction: "desc" } as SortSpec,
      result: emptyResult({ total_rows: 100_000, total_rows_at_least: true }),
    });
    apiMock.executeQuery.mockResolvedValue(emptyResult({ rows: [{ id: 1 }] }));

    await useQueryStore.getState().fetchPreviewPage();

    const s = useQueryStore.getState();
    expect(s.result?.total_rows).toBe(100_000);
    expect(s.result?.total_rows_at_least).toBe(true);
  });
});

describe("useQueryStore — cancellation vs server-side timeout", () => {
  beforeEach(() => {
    useQueryStore.setState({
      tableContext: { schema: "public", table: "users" },
      result: emptyResult(),
      filters: [],
      sort: { column: "created_at", direction: "desc" } as SortSpec,
    });
  });

  it("stays quiet when the user pressed Stop", async () => {
    let reject: (e: unknown) => void = () => {};
    apiMock.executeQuery.mockReturnValueOnce(new Promise((_, r) => { reject = r; }));

    const run = useQueryStore.getState().fetchPreviewPage();
    await useQueryStore.getState().cancelQuery();
    reject(new Error("Query error [57014]: canceling statement due to user request"));
    await run;

    expect(useQueryStore.getState().error).toBeNull();
    expect(useQueryStore.getState().isExecuting).toBe(false);
  });

  it("still reports a statement_timeout, which carries the very same SQLSTATE", async () => {
    apiMock.executeQuery.mockRejectedValueOnce(
      new Error("Query error [57014]: canceling statement due to statement timeout")
    );

    await useQueryStore.getState().fetchPreviewPage();

    expect(useQueryStore.getState().error).toContain("57014");
    expect(useQueryStore.getState().isExecuting).toBe(false);
  });
});

describe("useQueryStore — response arriving after its table is gone", () => {
  it("clears the spinner instead of leaving it turning forever", async () => {
    useQueryStore.setState({
      tableContext: { schema: "public", table: "users" },
      result: null,
      filters: [],
    });

    let release: (v: unknown) => void = () => {};
    apiMock.previewTable.mockReturnValueOnce(new Promise((r) => { release = r; }));

    const run = useQueryStore.getState().previewTable("public", "users");
    // Connection switch / new tab wipes the table context mid-flight.
    useQueryStore.getState().resetDataState();
    release(emptyResult({ rows: [{ id: 1 }] }));
    await run;

    const s = useQueryStore.getState();
    expect(s.isExecuting).toBe(false);
    expect(s.result).toBeNull(); // the orphaned rows are still dropped
  });
});

describe("useQueryStore — editor auto-count", () => {
  it("wraps arbitrary user SQL in a bounded subquery rather than counting it raw", async () => {
    useQueryStore.setState({ tableContext: null, sql: "SELECT * FROM message" });
    apiMock.executeQuery.mockResolvedValue(emptyResult({ rows: [{ id: 1 }] }));

    await useQueryStore.getState().executeQuery();
    await Promise.resolve();

    const countSql = apiMock.executeQuery.mock.calls[1][0] as string;
    expect(countSql).toBe(
      `SELECT count(*) AS total FROM (SELECT 1 FROM (SELECT * FROM message) _ame_src LIMIT 100001) _ame_count`
    );
    expect(apiMock.executeQuery.mock.calls[1][4]).toBe(10_000);
  });
});
