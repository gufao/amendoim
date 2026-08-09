use sqlx::{Column, PgPool, Row, TypeInfo};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::Mutex;

use crate::models::result::{ColumnMeta, QueryResult};

/// Maps connection_id -> the PostgreSQL backend PIDs currently running a query
/// for that connection.
///
/// A list, not a single slot. The UI runs a best-effort row count after the
/// rows it belongs to have already arrived, so a new dispatch — a page change, a
/// different table — routinely starts while the previous one's count is still
/// running. With one slot per connection, whichever of the two finished first
/// erased the registration of the other, and cancelling then silently did
/// nothing to a query the user was still waiting on.
pub type ActiveQueryPids = Arc<Mutex<HashMap<String, Vec<i32>>>>;

pub fn create_active_query_pids() -> ActiveQueryPids {
    Arc::new(Mutex::new(HashMap::new()))
}

/// `read_only`: run inside `BEGIN READ ONLY` and always roll back.
///
/// Used for MCP queries that run without the user approving them. A keyword
/// blocklist cannot be the security boundary for SQL — `SELECT … INTO` creates a
/// table, `SELECT setval(…)` wrecks a sequence, and any volatile function can
/// write without a single blocked keyword appearing. Postgres knows what writes
/// and we don't, so let it be the authority; `is_auto_runnable` stays only as a
/// cheap pre-filter that decides whether to *ask* the user.
///
/// `timeout_ms`: cap the query with `statement_timeout`. For queries the user
/// started, leave this off — they chose to wait, and they can press Stop. It is
/// for work the app decided to do on its own, like the background row count,
/// where nobody is watching and there is no affordance to cancel. A row `LIMIT`
/// is not a substitute: it bounds rows returned, not rows examined, so a
/// selective predicate over a huge table still scans the whole thing.
// Eight positional parameters, three of them Option/bool, is past the point
// where the call site reads clearly — `(.., false, None)` says nothing. Folding
// them into an options struct is the real fix and is a refactor of its own,
// separate from the bug this timeout was added for.
#[allow(clippy::too_many_arguments)]
pub async fn execute_query(
    pool: &PgPool,
    sql: &str,
    limit: Option<i64>,
    offset: Option<i64>,
    active_pids: &ActiveQueryPids,
    connection_id: &str,
    read_only: bool,
    timeout_ms: Option<i64>,
) -> Result<QueryResult, String> {
    let start = Instant::now();

    // Acquire a dedicated connection so that the PID we track matches the
    // connection that actually executes the query (pool.fetch_one and
    // pool.fetch_all could hand out different connections).
    let mut conn = pool
        .acquire()
        .await
        .map_err(|e| format!("Failed to acquire connection: {}", e))?;

    // Get and store the backend PID for cancellation support
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *conn)
        .await
        .map_err(|e| format!("Failed to get backend PID: {}", e))?;

    register_pid(active_pids, connection_id, pid).await;

    // Bind the value rather than interpolating it: SET does not take
    // parameters, so this goes through set_config(), which does.
    let timeout_error = match timeout_ms {
        Some(ms) => sqlx::query("SELECT set_config('statement_timeout', $1::text, false)")
            .bind(ms)
            .execute(&mut *conn)
            .await
            .err()
            .map(|e| format!("Failed to set statement timeout: {}", e)),
        None => None,
    };

    // Held rather than `?`-returned so that the deregistration below runs on
    // every exit path. An early return here used to leak this PID into the
    // registry forever.
    let begin_error = if read_only {
        sqlx::query("BEGIN READ ONLY")
            .execute(&mut *conn)
            .await
            .err()
            .map(|e| format!("Failed to open read-only transaction: {}", e))
    } else {
        None
    };

    let result = match timeout_error.or(begin_error) {
        Some(e) => Err(e),
        None => execute_query_inner(&mut conn, sql, limit, offset, start).await,
    };

    if read_only {
        // Roll back rather than commit: a read-only transaction has nothing to
        // persist, and this way nothing survives even if something did slip
        // past Postgres' own check. The connection goes back to the pool, so
        // this must run whether the query succeeded or failed — and it is a
        // harmless no-op warning if BEGIN itself never landed.
        let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
    }

    if timeout_ms.is_some() {
        // The connection goes back to the pool, so the timeout must not ride
        // along with it onto somebody else's query. RESET after the ROLLBACK:
        // a SET inside an aborted transaction would be undone by it.
        let _ = sqlx::query("RESET statement_timeout")
            .execute(&mut *conn)
            .await;
    }

    // Always deregister, even on error.
    deregister_pid(active_pids, connection_id, pid).await;

    result
}

async fn register_pid(active_pids: &ActiveQueryPids, connection_id: &str, pid: i32) {
    active_pids
        .lock()
        .await
        .entry(connection_id.to_string())
        .or_default()
        .push(pid);
}

/// Remove only *our* PID. Removing the connection's whole entry would deregister
/// queries that are still running — the row count and the query whose rows are
/// being displayed overlap routinely — and cancelling would then silently do
/// nothing to a query the user is still waiting on.
async fn deregister_pid(active_pids: &ActiveQueryPids, connection_id: &str, pid: i32) {
    let mut registry = active_pids.lock().await;
    if let Some(list) = registry.get_mut(connection_id) {
        if let Some(i) = list.iter().position(|p| *p == pid) {
            list.remove(i);
        }
        if list.is_empty() {
            registry.remove(connection_id);
        }
    }
}

/// Render a sqlx error for the UI, keeping the SQLSTATE when Postgres gave us
/// one. sqlx's `Display` prints only the server's message text, and that text
/// is localized (`lc_messages`), so matching on it — as the frontend must, to
/// tell "the user cancelled" apart from a real failure — is unreliable on any
/// server that isn't running in English. The five-character code is not.
fn db_error_message(e: &sqlx::Error) -> String {
    match e.as_database_error() {
        Some(db) => match db.code() {
            Some(code) => format!("Query error [{}]: {}", code, db.message()),
            None => format!("Query error: {}", db.message()),
        },
        None => format!("Query error: {}", e),
    }
}

async fn execute_query_inner(
    conn: &mut sqlx::PgConnection,
    sql: &str,
    limit: Option<i64>,
    offset: Option<i64>,
    start: Instant,
) -> Result<QueryResult, String> {
    // For SELECT queries, wrap with limit/offset if not already present.
    // Strip leading whitespace AND leading comments before classifying — a
    // `-- comment` or `/* comment */` on the line above a SELECT/WITH must not
    // demote the query to the "DML" branch (which would lose the result set
    // and report `rows_affected` instead).
    let body = strip_leading_ws_and_comments(sql);
    let body_upper = body.to_uppercase();
    let is_select = body_upper.starts_with("SELECT") || body_upper.starts_with("WITH");
    let sql_upper = sql.to_uppercase();

    let final_sql = if is_select && limit.is_some() {
        let has_limit = sql_upper.contains(" LIMIT ");
        if has_limit {
            sql.to_string()
        } else {
            let mut q = sql.trim_end_matches(';').to_string();
            if let Some(l) = limit {
                q = format!("{} LIMIT {}", q, l);
            }
            if let Some(o) = offset {
                q = format!("{} OFFSET {}", q, o);
            }
            q
        }
    } else {
        sql.to_string()
    };

    if is_select {
        let rows = sqlx::query(&final_sql)
            .fetch_all(&mut *conn)
            .await
            .map_err(|e| db_error_message(&e))?;

        let execution_time_ms = start.elapsed().as_millis();

        let columns: Vec<ColumnMeta> = if let Some(first_row) = rows.first() {
            first_row
                .columns()
                .iter()
                .map(|col| ColumnMeta {
                    name: col.name().to_string(),
                    data_type: col.type_info().name().to_string(),
                })
                .collect()
        } else {
            Vec::new()
        };

        let mut result_rows: Vec<HashMap<String, serde_json::Value>> = Vec::new();
        for row in &rows {
            let mut map = HashMap::new();
            for col in row.columns() {
                let name = col.name().to_string();
                let value = pg_value_to_json(row, col.ordinal(), col.type_info().name());
                map.insert(name, value);
            }
            result_rows.push(map);
        }

        let row_count = result_rows.len();

        Ok(QueryResult {
            columns,
            rows: result_rows,
            row_count,
            total_rows: None,
            total_rows_estimated: false,
            total_rows_at_least: false,
            execution_time_ms,
            affected_rows: None,
        })
    } else {
        // Split multiple statements by semicolons so each can be executed
        // individually (prepared statements only support one command at a time).
        // The splitter respects string literals, dollar quoting, and comments
        // so that semicolons inside JSON values or text don't cut a statement.
        let statements = split_sql_statements(&final_sql);

        let mut total_affected = 0u64;
        for stmt in &statements {
            let result = sqlx::query(stmt)
                .execute(&mut *conn)
                .await
                .map_err(|e| db_error_message(&e))?;
            total_affected += result.rows_affected();
        }

        let execution_time_ms = start.elapsed().as_millis();

        Ok(QueryResult {
            columns: Vec::new(),
            rows: Vec::new(),
            row_count: 0,
            total_rows: None,
            total_rows_estimated: false,
            total_rows_at_least: false,
            execution_time_ms,
            affected_rows: Some(total_affected),
        })
    }
}

pub async fn cancel_query(
    pool: &PgPool,
    active_pids: &ActiveQueryPids,
    connection_id: &str,
) -> Result<(), String> {
    let pids: Vec<i32> = {
        let registry = active_pids.lock().await;
        registry.get(connection_id).cloned().unwrap_or_default()
    };

    if pids.is_empty() {
        return Err("No active query to cancel".into());
    }

    // One connection for the whole batch. Cancelling has to compete for the
    // same pool as the queries it is cancelling, so acquiring per PID would
    // multiply the worst case by the number of PIDs — exactly when the pool is
    // busy and the user most wants out.
    let mut conn = pool
        .acquire()
        .await
        .map_err(|e| format!("Failed to acquire connection to cancel: {}", e))?;

    // Cancel everything in flight on this connection: "stop" means the rows and
    // the row count the user is waiting on, not whichever one we registered
    // last. Note this also aborts an overlapping CSV export or pending-changes
    // UPDATE on the same connection; both fail safely.
    //
    // Keep going after a failure. Giving up on the first one would leave the
    // rest running, which is the whole thing this is meant to prevent.
    let mut failures: Vec<String> = Vec::new();
    for pid in &pids {
        if let Err(e) = sqlx::query("SELECT pg_cancel_backend($1)")
            .bind(pid)
            .execute(&mut *conn)
            .await
        {
            failures.push(e.to_string());
        }
    }

    if failures.len() == pids.len() {
        return Err(format!("Failed to cancel query: {}", failures.join("; ")));
    }

    Ok(())
}

/// Return the substring of `sql` after skipping all leading whitespace and
/// SQL comments (line `-- ...\n` and block `/* ... */`, nested). Used to
/// classify a query as SELECT/WITH vs DML when the user wrote header comments
/// above their query.
fn strip_leading_ws_and_comments(sql: &str) -> &str {
    let bytes = sql.as_bytes();
    let n = bytes.len();
    let mut i = 0;
    loop {
        // whitespace
        while i < n && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        // line comment
        if i + 1 < n && bytes[i] == b'-' && bytes[i + 1] == b'-' {
            i += 2;
            while i < n && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // block comment (nested)
        if i + 1 < n && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            let mut depth: u32 = 1;
            i += 2;
            while i < n && depth > 0 {
                if i + 1 < n && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                    depth += 1;
                    i += 2;
                } else if i + 1 < n && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            continue;
        }
        break;
    }
    &sql[i..]
}

/// Split a SQL string into individual statements at top-level semicolons,
/// respecting single-quoted strings (with `''` escape), double-quoted
/// identifiers, dollar-quoting (`$$...$$` or `$tag$...$tag$`), line comments
/// (`-- ...\n`), and block comments (`/* ... */`, nested allowed).
/// Statements that can modify data or schema. Anything containing one of these
/// as a whole word is never auto-run.
const WRITING_KEYWORDS: [&str; 13] = [
    "INSERT", "UPDATE", "DELETE", "DROP", "ALTER", "CREATE", "TRUNCATE", "GRANT", "REVOKE",
    "COPY", "MERGE", "CALL",
    // `SELECT … INTO` is Postgres' spelling of CREATE TABLE AS, and it starts
    // with SELECT, so nothing else here would catch it.
    "INTO",
];

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// Whole-word search, so `SELECT updated_at` isn't read as an UPDATE.
fn contains_word(haystack: &str, word: &str) -> bool {
    let bytes = haystack.as_bytes();
    let mut from = 0;
    while let Some(pos) = haystack[from..].find(word) {
        let start = from + pos;
        let end = start + word.len();
        let before_ok = start == 0 || !is_ident_byte(bytes[start - 1]);
        let after_ok = end == haystack.len() || !is_ident_byte(bytes[end]);
        if before_ok && after_ok {
            return true;
        }
        from = start + 1;
    }
    false
}

/// Whether `sql` may run without asking the user to confirm first.
///
/// This gates SQL arriving over MCP, where the sender is any local process that
/// can reach 127.0.0.1:7432 — not necessarily the user. Read-only queries run
/// straight away (that is the point of the feature); anything that could write
/// waits for a click.
///
/// Deliberately stricter than the SELECT classification used for LIMIT wrapping:
/// that one only has to be right about the shape of the result set, this one is
/// a safety gate. So:
///   - every statement of a multi-statement script must pass, otherwise
///     `SELECT 1; DROP TABLE t` would sneak through on its first statement;
///   - a writing keyword anywhere disqualifies the statement, otherwise a
///     data-modifying CTE (`WITH x AS (DELETE ... RETURNING *) SELECT * FROM x`)
///     would pass just for starting with WITH.
///
/// A read-only query that merely mentions one of those words in a string literal
/// is a false positive. It costs one extra click, which is the side to err on.
pub(crate) fn is_auto_runnable(sql: &str) -> bool {
    let statements = split_sql_statements(sql);
    if statements.is_empty() {
        return false;
    }
    statements.iter().all(|stmt| {
        let body = strip_leading_ws_and_comments(stmt).to_ascii_uppercase();
        (body.starts_with("SELECT") || body.starts_with("WITH"))
            && !WRITING_KEYWORDS.iter().any(|kw| contains_word(&body, kw))
    })
}

fn split_sql_statements(sql: &str) -> Vec<String> {
    let mut statements: Vec<String> = Vec::new();
    let mut current = String::new();
    let bytes = sql.as_bytes();
    let n = bytes.len();
    let mut i = 0;
    let mut in_single = false;
    let mut in_double = false;
    let mut in_line_comment = false;
    let mut block_depth: u32 = 0;
    let mut dollar_tag: Option<String> = None;
    while i < n {
        if let Some(tag) = &dollar_tag {
            if sql[i..].starts_with(tag.as_str()) {
                current.push_str(tag);
                i += tag.len();
                dollar_tag = None;
                continue;
            }
            let ch = sql[i..].chars().next().unwrap();
            current.push(ch);
            i += ch.len_utf8();
            continue;
        }
        let c = bytes[i];
        if in_line_comment {
            let ch = sql[i..].chars().next().unwrap();
            current.push(ch);
            i += ch.len_utf8();
            if ch == '\n' {
                in_line_comment = false;
            }
            continue;
        }
        if block_depth > 0 {
            if c == b'/' && i + 1 < n && bytes[i + 1] == b'*' {
                block_depth += 1;
                current.push_str("/*");
                i += 2;
                continue;
            }
            if c == b'*' && i + 1 < n && bytes[i + 1] == b'/' {
                block_depth -= 1;
                current.push_str("*/");
                i += 2;
                continue;
            }
            let ch = sql[i..].chars().next().unwrap();
            current.push(ch);
            i += ch.len_utf8();
            continue;
        }
        if in_single {
            if c == b'\'' {
                if i + 1 < n && bytes[i + 1] == b'\'' {
                    current.push_str("''");
                    i += 2;
                    continue;
                }
                current.push('\'');
                i += 1;
                in_single = false;
                continue;
            }
            let ch = sql[i..].chars().next().unwrap();
            current.push(ch);
            i += ch.len_utf8();
            continue;
        }
        if in_double {
            if c == b'"' {
                if i + 1 < n && bytes[i + 1] == b'"' {
                    current.push_str("\"\"");
                    i += 2;
                    continue;
                }
                current.push('"');
                i += 1;
                in_double = false;
                continue;
            }
            let ch = sql[i..].chars().next().unwrap();
            current.push(ch);
            i += ch.len_utf8();
            continue;
        }
        match c {
            b'\'' => {
                in_single = true;
                current.push('\'');
                i += 1;
            }
            b'"' => {
                in_double = true;
                current.push('"');
                i += 1;
            }
            b'-' if i + 1 < n && bytes[i + 1] == b'-' => {
                in_line_comment = true;
                current.push_str("--");
                i += 2;
            }
            b'/' if i + 1 < n && bytes[i + 1] == b'*' => {
                block_depth = 1;
                current.push_str("/*");
                i += 2;
            }
            b'$' => {
                // Try to parse $tag$ where tag follows PG identifier rules
                // (letter/underscore/non-ASCII first, then alnum/underscore/non-ASCII).
                let mut j = i + 1;
                let mut is_first = true;
                let mut valid = true;
                while j < n {
                    let b = bytes[j];
                    if b == b'$' {
                        break;
                    }
                    let is_alpha = b.is_ascii_alphabetic() || b == b'_' || b >= 0x80;
                    let is_digit = b.is_ascii_digit();
                    if is_first {
                        if !is_alpha {
                            valid = false;
                            break;
                        }
                        is_first = false;
                    } else if !(is_alpha || is_digit) {
                        valid = false;
                        break;
                    }
                    j += 1;
                }
                if valid && j < n && bytes[j] == b'$' {
                    let tag = sql[i..=j].to_string();
                    current.push_str(&tag);
                    i = j + 1;
                    dollar_tag = Some(tag);
                } else {
                    current.push('$');
                    i += 1;
                }
            }
            b';' => {
                let trimmed = current.trim();
                if !trimmed.is_empty() {
                    statements.push(trimmed.to_string());
                }
                current.clear();
                i += 1;
            }
            _ => {
                let ch = sql[i..].chars().next().unwrap();
                current.push(ch);
                i += ch.len_utf8();
            }
        }
    }
    let trimmed = current.trim();
    if !trimmed.is_empty() {
        statements.push(trimmed.to_string());
    }
    statements
}

fn pg_value_to_json(row: &sqlx::postgres::PgRow, ordinal: usize, type_name: &str) -> serde_json::Value {
    match type_name {
        "BOOL" => row
            .try_get::<bool, _>(ordinal)
            .ok()
            .map(serde_json::Value::Bool)
            .unwrap_or(serde_json::Value::Null),
        "INT2" => row
            .try_get::<i16, _>(ordinal)
            .ok()
            .map(|v| serde_json::Value::Number(v.into()))
            .unwrap_or(serde_json::Value::Null),
        "INT4" => row
            .try_get::<i32, _>(ordinal)
            .ok()
            .map(|v| serde_json::Value::Number(v.into()))
            .unwrap_or(serde_json::Value::Null),
        "INT8" => row
            .try_get::<i64, _>(ordinal)
            .ok()
            .map(|v| serde_json::Value::Number(v.into()))
            .unwrap_or(serde_json::Value::Null),
        "FLOAT4" => row
            .try_get::<f32, _>(ordinal)
            .ok()
            .and_then(|v| serde_json::Number::from_f64(v as f64))
            .map(serde_json::Value::Number)
            .unwrap_or(serde_json::Value::Null),
        "FLOAT8" => row
            .try_get::<f64, _>(ordinal)
            .ok()
            .and_then(|v| serde_json::Number::from_f64(v))
            .map(serde_json::Value::Number)
            .unwrap_or(serde_json::Value::Null),
        // NUMERIC has arbitrary precision — represent as a string to preserve
        // every digit. Without this branch every NUMERIC column (including
        // round(avg(...)::numeric, N) aggregate results) silently collapsed to
        // NULL because the fallback's try_get::<String> can't decode NUMERIC.
        "NUMERIC" => row
            .try_get::<bigdecimal::BigDecimal, _>(ordinal)
            .ok()
            .map(|v| serde_json::Value::String(v.to_string()))
            .unwrap_or(serde_json::Value::Null),
        "JSON" | "JSONB" => row
            .try_get::<serde_json::Value, _>(ordinal)
            .unwrap_or(serde_json::Value::Null),
        "UUID" => row
            .try_get::<uuid::Uuid, _>(ordinal)
            .ok()
            .map(|v| serde_json::Value::String(v.to_string()))
            .unwrap_or(serde_json::Value::Null),
        "TIMESTAMPTZ" => row
            .try_get::<chrono::DateTime<chrono::Utc>, _>(ordinal)
            .ok()
            .map(|v| serde_json::Value::String(v.to_rfc3339()))
            .unwrap_or(serde_json::Value::Null),
        "TIMESTAMP" => row
            .try_get::<chrono::NaiveDateTime, _>(ordinal)
            .ok()
            .map(|v| serde_json::Value::String(v.format("%Y-%m-%d %H:%M:%S").to_string()))
            .unwrap_or(serde_json::Value::Null),
        "DATE" => row
            .try_get::<chrono::NaiveDate, _>(ordinal)
            .ok()
            .map(|v| serde_json::Value::String(v.to_string()))
            .unwrap_or(serde_json::Value::Null),
        "TIME" | "TIMETZ" => row
            .try_get::<chrono::NaiveTime, _>(ordinal)
            .ok()
            .map(|v| serde_json::Value::String(v.to_string()))
            .unwrap_or(serde_json::Value::Null),
        _ => row
            .try_get::<String, _>(ordinal)
            .ok()
            .map(serde_json::Value::String)
            .unwrap_or(serde_json::Value::Null),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        create_active_query_pids, deregister_pid, is_auto_runnable, register_pid,
        split_sql_statements, strip_leading_ws_and_comments,
    };

    fn classify_is_select(sql: &str) -> bool {
        let body = strip_leading_ws_and_comments(sql).to_uppercase();
        body.starts_with("SELECT") || body.starts_with("WITH")
    }

    #[test]
    fn strip_handles_no_leading_anything() {
        assert_eq!(strip_leading_ws_and_comments("SELECT 1"), "SELECT 1");
    }

    #[test]
    fn strip_handles_leading_whitespace() {
        assert_eq!(strip_leading_ws_and_comments("   \n\tSELECT 1"), "SELECT 1");
    }

    #[test]
    fn strip_handles_line_comment() {
        assert_eq!(
            strip_leading_ws_and_comments("-- a comment\nSELECT 1"),
            "SELECT 1"
        );
    }

    #[test]
    fn strip_handles_block_comment() {
        assert_eq!(
            strip_leading_ws_and_comments("/* hello */ SELECT 1"),
            "SELECT 1"
        );
    }

    #[test]
    fn strip_handles_nested_block_comment() {
        assert_eq!(
            strip_leading_ws_and_comments("/* outer /* inner */ still outer */ SELECT 1"),
            "SELECT 1"
        );
    }

    #[test]
    fn strip_handles_multiple_consecutive_comments() {
        let sql = "-- first\n-- second\n/* third */\n  WITH x AS (SELECT 1) SELECT * FROM x";
        assert_eq!(
            strip_leading_ws_and_comments(sql),
            "WITH x AS (SELECT 1) SELECT * FROM x"
        );
    }

    #[test]
    fn strip_leaves_body_when_no_comments_match() {
        // A `-` that isn't `--` shouldn't trigger comment-skip.
        assert_eq!(strip_leading_ws_and_comments("-1 + 2"), "-1 + 2");
    }

    #[test]
    fn classify_select_after_line_comment() {
        // Regression: a leading -- comment used to demote the query to the DML
        // branch and lose the result set (reported as "X linhas afetadas").
        assert!(classify_is_select(
            "-- Export consolidado\n-- another line\nWITH foo AS (SELECT 1)\nSELECT * FROM foo"
        ));
    }

    #[test]
    fn classify_select_after_block_comment() {
        assert!(classify_is_select("/* header */\nSELECT 1"));
    }

    #[test]
    fn classify_select_lowercase_with_comment() {
        assert!(classify_is_select("-- nope\nselect 1"));
    }

    #[test]
    fn classify_not_select_for_insert_with_comment() {
        assert!(!classify_is_select("-- header\nINSERT INTO t VALUES (1)"));
    }

    #[test]
    fn classify_not_select_for_update() {
        assert!(!classify_is_select("UPDATE t SET x = 1"));
    }

    #[test]
    fn splits_simple_statements() {
        let r = split_sql_statements("SELECT 1; SELECT 2;");
        assert_eq!(r, vec!["SELECT 1", "SELECT 2"]);
    }

    #[test]
    fn ignores_semicolons_in_single_quoted_string() {
        let sql = "SELECT '{\"mime_type\":\"audio/ogg; codecs=opus\"}'::jsonb;";
        let r = split_sql_statements(sql);
        assert_eq!(r.len(), 1);
        assert!(r[0].contains("audio/ogg; codecs=opus"));
    }

    #[test]
    fn ignores_semicolons_in_dollar_quoted_string() {
        let sql = "DO $$ BEGIN PERFORM 'a;b'; END $$; SELECT 1;";
        let r = split_sql_statements(sql);
        assert_eq!(r.len(), 2);
        assert!(r[0].starts_with("DO $$"));
    }

    #[test]
    fn ignores_semicolons_in_tagged_dollar_quote() {
        let sql = "SELECT $tag$one;two;three$tag$; SELECT 1;";
        let r = split_sql_statements(sql);
        assert_eq!(r.len(), 2);
        assert!(r[0].contains("one;two;three"));
    }

    #[test]
    fn handles_doubled_single_quote_escape() {
        let sql = "SELECT 'it''s; here'; SELECT 1;";
        let r = split_sql_statements(sql);
        assert_eq!(r.len(), 2);
        assert!(r[0].contains("it''s; here"));
    }

    #[test]
    fn ignores_semicolons_in_line_comment() {
        let sql = "SELECT 1 -- comment; with semi\n; SELECT 2;";
        let r = split_sql_statements(sql);
        assert_eq!(r.len(), 2);
    }

    #[test]
    fn ignores_semicolons_in_block_comment() {
        let sql = "SELECT 1 /* a; b; c */; SELECT 2;";
        let r = split_sql_statements(sql);
        assert_eq!(r.len(), 2);
    }

    #[test]
    fn keeps_dollar_in_positional_param() {
        let sql = "INSERT INTO t VALUES ($1, $2); SELECT 1;";
        let r = split_sql_statements(sql);
        assert_eq!(r.len(), 2);
        assert!(r[0].contains("$1"));
    }

    #[test]
    fn auto_runs_plain_reads() {
        assert!(is_auto_runnable("SELECT * FROM users"));
        assert!(is_auto_runnable("  select 1"));
        assert!(is_auto_runnable("-- header\nSELECT 1"));
        assert!(is_auto_runnable("/* x */ WITH t AS (SELECT 1) SELECT * FROM t"));
        assert!(is_auto_runnable("SELECT 1; SELECT 2;"));
    }

    #[test]
    fn never_auto_runs_writes() {
        assert!(!is_auto_runnable("DELETE FROM users"));
        assert!(!is_auto_runnable("UPDATE users SET name = 'x'"));
        assert!(!is_auto_runnable("DROP TABLE users"));
        assert!(!is_auto_runnable("INSERT INTO t VALUES (1)"));
        assert!(!is_auto_runnable("TRUNCATE t"));
        assert!(!is_auto_runnable("-- innocent\nDROP TABLE users"));
    }

    #[test]
    fn a_trailing_write_does_not_ride_along_on_a_leading_select() {
        // The LIMIT-wrapping classifier only inspects the first statement, so
        // this is exactly the shape that must not slip through the safety gate.
        assert!(!is_auto_runnable("SELECT 1; DROP TABLE users"));
        assert!(!is_auto_runnable("SELECT 1; DELETE FROM users;"));
    }

    #[test]
    fn a_writing_cte_does_not_pass_for_starting_with_with() {
        assert!(!is_auto_runnable(
            "WITH gone AS (DELETE FROM users RETURNING *) SELECT * FROM gone"
        ));
        assert!(!is_auto_runnable(
            "WITH n AS (INSERT INTO t VALUES (1) RETURNING id) SELECT * FROM n"
        ));
    }

    #[test]
    fn select_into_is_never_auto_run() {
        // `SELECT ... INTO` is CREATE TABLE AS in disguise: it starts with
        // SELECT and contains none of the other writing keywords.
        assert!(!is_auto_runnable("SELECT 1 AS x INTO pwned"));
        assert!(!is_auto_runnable("SELECT * INTO pwned FROM pg_class"));
        assert!(!is_auto_runnable("select 1 into pwned"));
        assert!(!is_auto_runnable("SELECT * INTO UNLOGGED t FROM pg_class"));
    }

    #[test]
    fn keyword_match_is_whole_word_only() {
        // `updated_at` / `created_at` must not be read as UPDATE / CREATE,
        // otherwise the most ordinary query in the app needs a confirmation.
        assert!(is_auto_runnable("SELECT updated_at, created_at FROM users"));
        assert!(is_auto_runnable("SELECT * FROM deleted_users"));
        assert!(is_auto_runnable("SELECT insertion_id FROM t"));
    }

    /// Integration check for the read-only wrapper — the layer that actually
    /// stops writes, as opposed to `is_auto_runnable`, which only decides
    /// whether to ask. Needs a real Postgres, so it is `#[ignore]`d and CI skips
    /// it. Run with:
    ///   AMENDOIM_TEST_DB=postgres://user:pass@localhost:5432/db \
    ///     cargo test --lib read_only -- --ignored --nocapture
    #[tokio::test]
    #[ignore]
    async fn read_only_transaction_blocks_side_effects_a_keyword_scan_cannot_see() {
        let url = match std::env::var("AMENDOIM_TEST_DB") {
            Ok(u) => u,
            Err(_) => panic!("set AMENDOIM_TEST_DB to run this test"),
        };
        let pool = sqlx::PgPool::connect(&url).await.expect("connect");
        let pids = super::create_active_query_pids();

        sqlx::raw_sql("DROP SEQUENCE IF EXISTS amendoim_ro_probe; CREATE SEQUENCE amendoim_ro_probe START 1;")
            .execute(&pool)
            .await
            .expect("setup sequence");

        // `is_auto_runnable` says yes — no writing keyword appears anywhere.
        assert!(is_auto_runnable("SELECT setval('amendoim_ro_probe', 99)"));

        // ... but Postgres must refuse it under the read-only wrapper.
        let err = super::execute_query(
            &pool,
            "SELECT setval('amendoim_ro_probe', 99)",
            None,
            None,
            &pids,
            "test-conn",
            true,
            None,
        )
        .await
        .expect_err("setval must be rejected in a read-only transaction");
        assert!(
            err.contains("read-only transaction"),
            "unexpected error: {err}"
        );

        let last: i64 = sqlx::query_scalar("SELECT last_value FROM amendoim_ro_probe")
            .fetch_one(&pool)
            .await
            .expect("read sequence");
        assert_eq!(last, 1, "the sequence must not have moved");

        // SELECT ... INTO is rejected too, even though the caller asked to run it.
        let err = super::execute_query(
            &pool,
            "SELECT 1 AS x INTO amendoim_ro_probe_tbl",
            None,
            None,
            &pids,
            "test-conn",
            true,
            None,
        )
        .await
        .expect_err("SELECT INTO must be rejected");
        assert!(err.contains("read-only transaction"), "unexpected error: {err}");

        // A plain read still works, and the connection is usable afterwards —
        // i.e. the ROLLBACK really closed the transaction before the connection
        // went back to the pool.
        let ok = super::execute_query(&pool, "SELECT 1 AS n", None, None, &pids, "test-conn", true, None)
            .await
            .expect("plain read must succeed under read-only");
        assert_eq!(ok.row_count, 1);

        sqlx::raw_sql("DROP SEQUENCE IF EXISTS amendoim_ro_probe")
            .execute(&pool)
            .await
            .ok();
    }

    /// The row count and the query whose rows are on screen run concurrently on
    /// the same connection. With a single PID slot per connection, the count
    /// finishing deregistered a query that was still running, and Stop then had
    /// nothing to cancel.
    #[tokio::test]
    async fn a_finishing_query_does_not_deregister_one_still_running() {
        let pids = create_active_query_pids();

        register_pid(&pids, "conn-1", 100).await; // page of rows
        register_pid(&pids, "conn-1", 200).await; // its row count
        deregister_pid(&pids, "conn-1", 200).await; // the count comes back first

        assert_eq!(
            pids.lock().await.get("conn-1"),
            Some(&vec![100]),
            "the query still running must stay cancellable"
        );
    }

    #[tokio::test]
    async fn the_entry_is_dropped_once_nothing_is_running() {
        let pids = create_active_query_pids();

        register_pid(&pids, "conn-1", 100).await;
        deregister_pid(&pids, "conn-1", 100).await;

        assert!(pids.lock().await.get("conn-1").is_none());
    }

    #[tokio::test]
    async fn connections_do_not_deregister_each_other() {
        let pids = create_active_query_pids();

        register_pid(&pids, "conn-1", 100).await;
        register_pid(&pids, "conn-2", 100).await; // same PID number, other server
        deregister_pid(&pids, "conn-1", 100).await;

        assert!(pids.lock().await.get("conn-1").is_none());
        assert_eq!(pids.lock().await.get("conn-2"), Some(&vec![100]));
    }

    #[tokio::test]
    async fn deregistering_an_unknown_pid_is_a_no_op() {
        let pids = create_active_query_pids();

        register_pid(&pids, "conn-1", 100).await;
        deregister_pid(&pids, "conn-1", 999).await;
        deregister_pid(&pids, "conn-unknown", 100).await;

        assert_eq!(pids.lock().await.get("conn-1"), Some(&vec![100]));
    }

    #[test]
    fn empty_input_is_not_auto_runnable() {
        assert!(!is_auto_runnable(""));
        assert!(!is_auto_runnable("   \n  "));
        assert!(!is_auto_runnable("-- just a comment"));
    }
}
