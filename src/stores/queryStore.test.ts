import { describe, it, expect } from "vitest";
import {
  buildFilteredSql,
  buildCappedCountSql,
  readCappedCount,
  isCancellationError,
  COUNT_CAP,
  type Filter,
  ANY_COLUMN_VALUE,
} from "./queryStore";

const SCHEMA = "public";
const TABLE = "users";

function f(partial: Partial<Filter>): Filter {
  return {
    id: "x",
    column: "name",
    operator: "=",
    value: "alice",
    enabled: true,
    ...partial,
  };
}

describe("buildFilteredSql", () => {
  it("omits ORDER BY when no sort is given (regression: previous behavior)", () => {
    const sql = buildFilteredSql(SCHEMA, TABLE, [], 100, []);
    expect(sql).toBe(`SELECT * FROM "public"."users" LIMIT 100`);
  });

  it("appends a plain ORDER BY ASC when sorted ascending", () => {
    const sql = buildFilteredSql(SCHEMA, TABLE, [], 100, [], 0, {
      column: "created_at",
      direction: "asc",
    });
    expect(sql).toBe(
      `SELECT * FROM "public"."users" ORDER BY "created_at" ASC LIMIT 100`
    );
  });

  it("appends a plain ORDER BY DESC when sorted descending", () => {
    const sql = buildFilteredSql(SCHEMA, TABLE, [], 100, [], 0, {
      column: "created_at",
      direction: "desc",
    });
    expect(sql).toBe(
      `SELECT * FROM "public"."users" ORDER BY "created_at" DESC LIMIT 100`
    );
  });

  // Regression: `DESC NULLS LAST` is an ordering no ordinary btree index can
  // produce (a plain index is ASC NULLS LAST, so a backward scan yields
  // DESC NULLS FIRST). Asking for it forces the planner to sort the entire
  // relation before LIMIT can apply — on a 900M-row table that is minutes of
  // full scan instead of a millisecond index scan. Never emit an explicit
  // NULLS placement; Postgres' defaults are exactly what the index provides.
  it("never emits an explicit NULLS placement, in either direction", () => {
    for (const direction of ["asc", "desc"] as const) {
      const sql = buildFilteredSql(SCHEMA, TABLE, [], 100, [], 0, {
        column: "created_at",
        direction,
      });
      expect(sql).not.toMatch(/NULLS/i);
    }
  });

  it("works for non-date columns (e.g. name) — sort is column-agnostic", () => {
    const sql = buildFilteredSql(SCHEMA, TABLE, [], 50, [], 0, {
      column: "name",
      direction: "asc",
    });
    expect(sql).toBe(
      `SELECT * FROM "public"."users" ORDER BY "name" ASC LIMIT 50`
    );
  });

  it("preserves clause order WHERE → ORDER BY → LIMIT → OFFSET", () => {
    const sql = buildFilteredSql(
      SCHEMA,
      TABLE,
      [f({ column: "name", operator: "=", value: "alice" })],
      25,
      ["name", "created_at"],
      50,
      { column: "created_at", direction: "desc" }
    );
    expect(sql).toBe(
      `SELECT * FROM "public"."users" WHERE "name" = 'alice' ORDER BY "created_at" DESC LIMIT 25 OFFSET 50`
    );
  });

  it("places ORDER BY before LIMIT even with offset and no filters", () => {
    const sql = buildFilteredSql(SCHEMA, TABLE, [], 10, [], 30, {
      column: "id",
      direction: "asc",
    });
    expect(sql).toBe(
      `SELECT * FROM "public"."users" ORDER BY "id" ASC LIMIT 10 OFFSET 30`
    );
  });

  it("ignores disabled filters but still applies sort", () => {
    const sql = buildFilteredSql(
      SCHEMA,
      TABLE,
      [f({ enabled: false })],
      100,
      ["name"],
      0,
      { column: "id", direction: "asc" }
    );
    expect(sql).toBe(
      `SELECT * FROM "public"."users" ORDER BY "id" ASC LIMIT 100`
    );
  });

  it("does not include ORDER BY when sort is null", () => {
    const sql = buildFilteredSql(SCHEMA, TABLE, [], 100, [], 0, null);
    expect(sql).toBe(`SELECT * FROM "public"."users" LIMIT 100`);
  });

  it("does not include ORDER BY when sort.column is empty", () => {
    const sql = buildFilteredSql(SCHEMA, TABLE, [], 100, [], 0, {
      column: "",
      direction: "asc",
    });
    expect(sql).toBe(`SELECT * FROM "public"."users" LIMIT 100`);
  });

  it("combines ANY-column filter with sort correctly", () => {
    const sql = buildFilteredSql(
      SCHEMA,
      TABLE,
      [f({ column: ANY_COLUMN_VALUE, operator: "LIKE", value: "ali" })],
      100,
      ["name", "email"],
      0,
      { column: "name", direction: "asc" }
    );
    expect(sql).toBe(
      `SELECT * FROM "public"."users" WHERE ("name"::text LIKE '%ali%' OR "email"::text LIKE '%ali%') ORDER BY "name" ASC LIMIT 100`
    );
  });
});

describe("buildCappedCountSql", () => {
  it("bounds the count at one row past the cap", () => {
    expect(buildCappedCountSql(`SELECT 1 FROM "public"."users" WHERE "a" = 'b'`)).toBe(
      `SELECT count(*) AS total FROM (SELECT 1 FROM "public"."users" WHERE "a" = 'b' LIMIT ${COUNT_CAP + 1}) _ame_count`
    );
  });
});

describe("readCappedCount", () => {
  it("reads an exact total below the cap", () => {
    expect(readCappedCount([{ total: 42 }])).toEqual({ total: 42, atLeast: false });
  });

  it("reads a total arriving as a string (bigint columns come back as text)", () => {
    expect(readCappedCount([{ total: "7" }])).toEqual({ total: 7, atLeast: false });
  });

  it("treats a total exactly at the cap as exact", () => {
    expect(readCappedCount([{ total: COUNT_CAP }])).toEqual({ total: COUNT_CAP, atLeast: false });
  });

  it("reports the overflow row as a floor, not a total", () => {
    expect(readCappedCount([{ total: COUNT_CAP + 1 }])).toEqual({
      total: COUNT_CAP,
      atLeast: true,
    });
  });

  it("returns null for anything unusable, so the caller keeps the old total", () => {
    expect(readCappedCount([])).toBeNull();
    expect(readCappedCount([{ total: null }])).toBeNull();
    expect(readCappedCount([{ total: "not a number" }])).toBeNull();
  });
});

describe("isCancellationError", () => {
  it("recognises the SQLSTATE the backend now prefixes", () => {
    expect(
      isCancellationError("Query error [57014]: canceling statement due to user request")
    ).toBe(true);
  });

  it("recognises a localized cancellation by its code alone", () => {
    // lc_messages=pt_BR — the text is translated, the code is not.
    expect(
      isCancellationError(
        "Query error [57014]: cancelando declaração devido a pedido do usuário"
      )
    ).toBe(true);
  });

  it("does not mistake a server-side kill for a user cancellation", () => {
    // 57P01: what the DBA's pg_terminate_backend looks like. The user did not
    // ask for this, so it must still surface as an error.
    expect(
      isCancellationError(
        "Query error [57P01]: terminating connection due to administrator command"
      )
    ).toBe(false);
  });

  it("does not fire on unrelated errors that merely contain the word", () => {
    expect(
      isCancellationError(`Query error [42P01]: relation "cancellation" does not exist`)
    ).toBe(false);
  });
});
