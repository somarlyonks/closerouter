// SQLite storage on node:sqlite. One DatabaseSync is shared by every caller:
// openDatabase() replaces whatever handle is live and closeDatabase() releases
// it. Rows come back as plain objects so a row's prototype matches Node's in
// every world (node:sqlite hands out null-prototype rows).

import {DatabaseSync} from 'node:sqlite'

export type SqlParam = string | number | boolean | null | Uint8Array
export type SqlValue = string | number | null | Uint8Array
export type SqlRow = Record<string, SqlValue>

export interface RunResult {
    changes: number
    lastInsertRowid: number
}

type BoundValue = string | number | null | Uint8Array

const LAST_RESULT_QUERY = 'SELECT changes() AS changes, last_insert_rowid() AS rowid'
const VERSION_QUERY = 'SELECT sqlite_version() AS version'
const BUSY_TIMEOUT_MS = 5000
const QUOTE_STARTS = '\'"`['

let database: DatabaseSync | undefined
let availability: boolean | undefined

/** True when this build can open a database. Probed once, because a build
 *  without node:sqlite support only fails when a handle is opened. */
export function sqliteAvailable (): boolean {
    if (availability === undefined) {
        try {
            const probe = new DatabaseSync(':memory:')
            probe.close()
            availability = true
        } catch {
            availability = false
        }
    }
    return availability
}

/** Open (or replace) the shared connection. SQLite's own special filenames
 *  apply: ":memory:" opens an in-memory database. */
export function openDatabase (path: string): void {
    closeDatabase()
    const opened = new DatabaseSync(path)
    try {
        opened.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
    } catch (e) {
        opened.close()
        throw e
    }
    database = opened
}

export function closeDatabase (): void {
    const open = database
    if (open === undefined) return
    database = undefined
    open.close()
}

/**
 * Run one statement with bound parameters, or a ;-separated batch when it takes
 * none, and return `{changes, lastInsertRowid}` of the last statement. A batch
 * cannot be parameterized: SQLite prepares one statement per call, so binding
 * into a batch would silently run the first statement only.
 */
export function run (sql: string, params: SqlParam[] = []): RunResult {
    const db = requireDatabase()
    if (params.length === 0) {
        db.exec(sql)
        const last = db.prepare(LAST_RESULT_QUERY).get()
        return {
            changes: typeof last?.changes === 'number' ? last.changes : 0,
            lastInsertRowid: typeof last?.rowid === 'number' ? last.rowid : 0,
        }
    }
    if (hasStatementAfter(sql)) throw new Error('sqlite: parameters bind to one statement, not a batch')

    const result = db.prepare(sql).run(...params.map(bindValue))
    return {changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid)}
}

/** Run a synchronous action in an immediate transaction; nested transactions are unsupported. */
export function withTransaction (action: () => void): void {
    run('BEGIN IMMEDIATE')
    try {
        action()
        run('COMMIT')
    } catch (e) {
        try {
            run('ROLLBACK')
        } catch (rollbackError) {
            console.error('sqlite rollback failed:', rollbackError instanceof Error ? rollbackError.message : String(rollbackError))
        }
        throw e
    }
}

/** Run one query and return all rows as plain objects keyed by column name. */
export function all (sql: string, params: SqlParam[] = []): SqlRow[] {
    return requireDatabase().prepare(sql).all(...params.map(bindValue)).map(toSqlRow)
}

/** Run one query and return the first row, or undefined when there are none. */
export function get (sql: string, params: SqlParam[] = []): SqlRow | undefined {
    const row = requireDatabase().prepare(sql).get(...params.map(bindValue))
    return row === undefined ? undefined : toSqlRow(row)
}

export function getSqliteVersion (): string {
    if (!sqliteAvailable()) throw new Error('sqlite unavailable')
    if (database !== undefined) return readVersion(database)

    const temporary = new DatabaseSync(':memory:')
    try {
        return readVersion(temporary)
    } finally {
        temporary.close()
    }
}

function readVersion (db: DatabaseSync): string {
    const row = db.prepare(VERSION_QUERY).get()
    if (typeof row?.version === 'string') return row.version
    throw new Error('sqlite ok (unknown version)')
}

function requireDatabase (): DatabaseSync {
    if (database === undefined) throw new Error('sqlite: no database is open')
    return database
}

/** node:sqlite has no boolean storage class; 1 and 0 are SQLite's own numbers.
 *  Every JS number binds as REAL (a bound 1000 has typeof(?)= 'real'), so a query
 *  whose integer arithmetic must stay integral spells out CAST(? AS INTEGER). */
function bindValue (param: SqlParam): BoundValue {
    if (typeof param === 'boolean') return param ? 1 : 0
    return param
}

function toSqlRow (row: Record<string, unknown>): SqlRow {
    return {...row} as SqlRow
}

/** True when a statement follows the first `;`, outside string literals,
 *  quoted identifiers and comments - the shapes SQLite's own lexer skips. */
function hasStatementAfter (sql: string): boolean {
    let i = 0
    let sawSemicolon = false
    while (i < sql.length) {
        const char = sql[i]
        if (char === '-' && sql[i + 1] === '-') {
            const lineEnd = sql.indexOf('\n', i)
            i = lineEnd === -1 ? sql.length : lineEnd + 1
            continue
        }
        if (char === '/' && sql[i + 1] === '*') {
            const commentEnd = sql.indexOf('*/', i + 2)
            i = commentEnd === -1 ? sql.length : commentEnd + 2
            continue
        }
        if (sawSemicolon) {
            if (!/\s/.test(char)) return true
            i += 1
            continue
        }
        if (char === ';') {
            sawSemicolon = true
            i += 1
            continue
        }
        i = isQuoteStart(char) ? skipQuoted(sql, i) : i + 1
    }
    return false
}

function isQuoteStart (char: string): boolean {
    return QUOTE_STARTS.includes(char)
}

function skipQuoted (sql: string, start: number): number {
    const open = sql[start]
    const close = open === '[' ? ']' : open
    let i = start + 1
    while (i < sql.length) {
        if (sql[i] !== close) {
            i += 1
            continue
        }
        // a doubled closing quote escapes itself: 'it''s', "a""b", `a``b`
        if (open !== '[' && sql[i + 1] === close) {
            i += 2
            continue
        }
        return i + 1
    }
    return sql.length
}
