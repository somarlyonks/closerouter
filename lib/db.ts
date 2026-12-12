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

const VERSION_QUERY = 'SELECT sqlite_version() AS version'
const BUSY_TIMEOUT_MS = 5000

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

/** Execute one or more `;`-separated SQL statements without parameters (DDL, PRAGMAs, transactions). */
export function exec (sql: string): void {
    requireDatabase().exec(sql)
}

/** Run a single SQL statement with optional bound parameters and return `{changes, lastInsertRowid}`. */
export function run (sql: string, params: SqlParam[] = []): RunResult {
    const result = requireDatabase().prepare(sql).run(...params.map(bindValue))
    return {changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid)}
}

/** Run a synchronous action in an immediate transaction; nested transactions are unsupported. */
export function withTransaction (action: () => void): void {
    exec('BEGIN IMMEDIATE')
    try {
        action()
        exec('COMMIT')
    } catch (e) {
        try {
            exec('ROLLBACK')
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
