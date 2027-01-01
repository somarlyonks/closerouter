import {sqliteAvailable, all, get, exec, run, withTransaction, type SqlParam, type SqlRow, type SqlValue} from '../../db'
import type {ModelAlias} from '../../config'
import type {UsageCounts} from './helper'

export interface UsageEntry extends UsageCounts {
    id?: number
    requestId: string
    time: number
    method: string
    path: string
    provider?: string
    model?: string
    status?: number
    durationMs?: number
    ttftMs?: number
    generationMs?: number
    requestBody?: string
    responseBody?: string
}

let initialized = false

export const SCHEMA_VERSION = 3

const MIGRATIONS: Array<(v: number) => void> = [
    (clientVersion) => {
        withTransaction(() => {
            createUsageTable()
            exec('CREATE INDEX IF NOT EXISTS usage_time ON usage (time)')
            exec(`PRAGMA user_version = ${clientVersion + 1}`)
        })
    },
    (clientVersion) => {
        // VACUUM cannot run inside a transaction; re-running on crash before stamping user_version is safe.
        console.log('usage db: migrating to incremental auto_vacuum (one-time VACUUM)')
        exec('PRAGMA auto_vacuum = INCREMENTAL')
        exec('VACUUM')
        exec(`PRAGMA user_version = ${clientVersion + 1}`)
    },
    (clientVersion) => {
        withTransaction(() => {
            exec(`CREATE INDEX IF NOT EXISTS usage_analytics ON usage (
                time, provider, model, status, duration_ms, ttft_ms,
                input_tokens, output_tokens, cached_tokens
            ) WHERE status IS NULL OR status < 400 OR status >= 500`)
            exec(`CREATE INDEX IF NOT EXISTS usage_provider_model ON usage (
                provider, model
            ) WHERE provider IS NOT NULL AND model IS NOT NULL AND (status IS NULL OR status < 400 OR status >= 500)`)
            exec(`PRAGMA user_version = ${clientVersion + 1}`)
        })
    },
]

const createUsageTable = (): void => {
    exec(`CREATE TABLE IF NOT EXISTS usage (
        id INTEGER PRIMARY KEY,
        request_id TEXT NOT NULL,
        time INTEGER NOT NULL,
        method TEXT NOT NULL,
        path TEXT NOT NULL,
        provider TEXT,
        model TEXT,
        status INTEGER,
        duration_ms INTEGER,
        ttft_ms INTEGER,
        generation_ms INTEGER,
        input_tokens INTEGER,
        output_tokens INTEGER,
        cached_tokens INTEGER,
        request_body TEXT,
        response_body TEXT
    )`)
}

function readSchemaVersion (): number {
    const row = get('PRAGMA user_version')
    return typeof row?.user_version === 'number' ? row.user_version : 0
}

/** Create or migrate the usage table if the db is available; safe to call any time. */
export function initUsage (): void {
    if (!sqliteAvailable()) return
    const version = readSchemaVersion()
    if (version > SCHEMA_VERSION) {
        throw new Error(`usage db schema version ${version} is newer than this build supports (${SCHEMA_VERSION}); upgrade closerouter`)
    }

    for (let v = version; v < SCHEMA_VERSION; v++) {
        MIGRATIONS[v]!(v)
    }
    initialized = true
}

/** Stop all usage recording and reads. Called once the underlying database is
 *  closed, so a response 'close' handler firing afterwards can never touch the
 *  dead handle (its row is dropped instead of corrupting state). */
export function closeUsageLog (): void {
    initialized = false
}

/** Row-value coercers shared by every usage read. SQLite hands back loosely
 *  typed columns, so each is narrowed back to its expected JS type. */
const asNum = (v: SqlValue | undefined): number => typeof v === 'number' ? v : 0
const asOptNum = (v: SqlValue | undefined): number | undefined => typeof v === 'number' ? v : undefined
const asStr = (v: SqlValue | undefined): string | undefined => typeof v === 'string' ? v : undefined
const asStr0 = (v: SqlValue | undefined): string => typeof v === 'string' ? v : ''

const USAGE_COLUMNS = 'id, request_id, time, method, path, provider, model, status, duration_ms, ttft_ms, generation_ms, input_tokens, output_tokens, cached_tokens'

function mapUsageRow (row: SqlRow): UsageEntry {
    return {
        id: asOptNum(row.id),
        requestId: asStr0(row.request_id),
        time: asNum(row.time),
        method: asStr0(row.method),
        path: asStr0(row.path),
        provider: asStr(row.provider),
        model: asStr(row.model),
        status: asOptNum(row.status),
        durationMs: asOptNum(row.duration_ms),
        ttftMs: asOptNum(row.ttft_ms),
        generationMs: asOptNum(row.generation_ms),
        inputTokens: asOptNum(row.input_tokens),
        outputTokens: asOptNum(row.output_tokens),
        cachedTokens: asOptNum(row.cached_tokens),
    }
}

export interface UsageLogQuery {
    limit?: number
    offset?: number
    /** Case-insensitive substring matched against method, path, provider,
     *  model and status. */
    search?: string
}

export interface UsageLogPage {
    entries: UsageEntry[]
    /** Rows matching the search, across every page. */
    total: number
}

const LOG_LIMIT_MAX = 1000
const LOG_LIMIT_DEFAULT = 500

/** Single-term case-insensitive substring filter, OR-combined across the
 *  matched columns; shared by the page query and its count. */
function logMatch (search: string | undefined): {clause: string, params: SqlParam[]} {
    const term = search?.trim().toLowerCase()
    if (!term) return {clause: '', params: []}
    const like = `%${term}%`
    return {
        clause: ` WHERE (lower(method) LIKE ? OR lower(path) LIKE ? OR lower(provider) LIKE ? OR lower(model) LIKE ? OR CAST(status AS TEXT) LIKE ?)`,
        params: [like, like, like, like, like],
    }
}

/** One page of history, newest page first: page 0 holds the newest rows. The
 *  page itself is returned oldest-first so callers can prepend rows; total
 *  counts every search match, not just this page. */
export function loadUsage (query: UsageLogQuery = {}): UsageLogPage {
    if (!initialized) return {entries: [], total: 0}
    const limit = Math.min(LOG_LIMIT_MAX, Math.max(1, Math.floor(query.limit ?? LOG_LIMIT_DEFAULT)))
    const offset = Math.max(0, Math.floor(query.offset ?? 0))
    const {clause, params} = logMatch(query.search)
    try {
        let total = 0
        let entries: UsageEntry[] = []
        // One transaction so the count and the page always see the same rows,
        // even if inserts ever run off this synchronous call path.
        withTransaction(() => {
            total = asNum(get(`SELECT COUNT(*) AS count FROM usage${clause}`, params)?.count)
            entries = all(
                `SELECT ${USAGE_COLUMNS} FROM (SELECT * FROM usage${clause} ORDER BY id DESC LIMIT ? OFFSET ?) ORDER BY id ASC`,
                [...params, limit, offset],
            ).map(mapUsageRow)
        })
        return {entries, total}
    } catch (e) {
        console.error('usage page load failed:', e instanceof Error ? e.message : String(e))
        return {entries: [], total: 0}
    }
}

/** Fetch the stored request/response bodies for one row by its integer id. */
export function loadUsageBody (id: number): {requestBody?: string, responseBody?: string} | undefined {
    if (!initialized) return undefined
    try {
        const row = get('SELECT request_body, response_body FROM usage WHERE id = ?', [id])
        if (!row) return undefined
        return {
            requestBody: asStr(row.request_body),
            responseBody: asStr(row.response_body),
        }
    } catch (e) {
        console.error('usage body load failed:', e instanceof Error ? e.message : String(e))
        return undefined
    }
}

export interface UsageFilters {
    from?: number
    to?: number
    provider?: string
    model?: string
}

export interface UsageBucket {
    bucket: number
    count: number
    inTokens: number
    outTokens: number
    cachedTokens: number
}

export interface UsageSeriesModelPoint {
    bucket: number
    model: string
    count: number
    inTokens: number
    outTokens: number
}

export interface UsageGroup {
    key: string
    count: number
    inTokens: number
    outTokens: number
    cachedTokens: number
}

/** A provider/model combination seen in the usage table. */
export interface UsagePair {
    provider: string
    model: string
}

export interface UsageStats {
    count: number
    inTokens: number
    outTokens: number
    cachedTokens: number
    avgDurationMs: number
    avgTtftMs: number
    errorCount: number
    series: UsageBucket[]
    seriesByModel: UsageSeriesModelPoint[]
    byProvider: UsageGroup[]
    byModel: UsageGroup[]
    providerModels: UsagePair[]
}

const QUARTER_HOUR = 900_000
const HOUR = 3_600_000
const DAY = 86_400_000

const emptyStats = (): UsageStats => ({
    count: 0, inTokens: 0, outTokens: 0, cachedTokens: 0,
    avgDurationMs: 0, avgTtftMs: 0, errorCount: 0,
    series: [], seriesByModel: [], byProvider: [], byModel: [],
    providerModels: [],
})

/** AND-combined time-range/provider/model filters plus the success-only rule
 *  (4xx client errors are excluded, null status and 5xx kept), shared by every
 *  usage aggregation query. */
function usageWhere (filters: UsageFilters): {clause: string, params: SqlParam[]} {
    const where: string[] = []
    const params: SqlParam[] = []
    if (filters.from !== undefined) {
        where.push('time >= ?')
        params.push(filters.from)
    }
    if (filters.to !== undefined) {
        where.push('time <= ?')
        params.push(filters.to)
    }
    if (filters.provider) {
        where.push('provider = ?')
        params.push(filters.provider)
    }
    if (filters.model) {
        where.push('model = ?')
        params.push(filters.model)
    }
    where.push('(status IS NULL OR status < 400 OR status >= 500)')
    return {clause: ` WHERE ${where.join(' AND ')}`, params}
}

const USAGE_METRICS_SQL = `COUNT(*) AS count,
                    COALESCE(SUM(input_tokens), 0) AS in_tokens,
                    COALESCE(SUM(output_tokens), 0) AS out_tokens,
                    COALESCE(SUM(cached_tokens), 0) AS cached_tokens`

function rowMetrics (row: SqlRow): {count: number, inTokens: number, outTokens: number, cachedTokens: number} {
    return {
        count: asNum(row.count),
        inTokens: asNum(row.in_tokens),
        outTokens: asNum(row.out_tokens),
        cachedTokens: asNum(row.cached_tokens),
    }
}

interface RolledUpStats {
    count: number
    inTokens: number
    outTokens: number
    cachedTokens: number
    avgDurationMs: number
    avgTtftMs: number
    errorCount: number
    series: UsageBucket[]
    seriesByModel: UsageSeriesModelPoint[]
    byProvider: UsageGroup[]
    byModel: UsageGroup[]
}

function addToGroup (
    groups: Map<string | undefined, UsageGroup>,
    rawKey: string | undefined,
    metrics: {count: number, inTokens: number, outTokens: number, cachedTokens: number},
): void {
    const existing = groups.get(rawKey)
    if (existing !== undefined) {
        existing.count += metrics.count
        existing.inTokens += metrics.inTokens
        existing.outTokens += metrics.outTokens
        existing.cachedTokens += metrics.cachedTokens
    } else {
        groups.set(rawKey, {key: rawKey ?? '(unknown)', ...metrics})
    }
}

function compareStrings (a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0
}

function rollupUsageStats (rows: SqlRow[]): RolledUpStats {
    let count = 0
    let inTokens = 0
    let outTokens = 0
    let cachedTokens = 0
    let sumDuration = 0
    let countDuration = 0
    let sumTtft = 0
    let countTtft = 0
    let errorCount = 0

    // Keyed on the raw nullable column value so SQL NULL stays distinct from
    // a literal '(unknown)' string, matching SQLite GROUP BY semantics.
    const providerMap = new Map<string | undefined, UsageGroup>()
    const modelMap = new Map<string | undefined, UsageGroup>()
    const seriesMap = new Map<number, UsageBucket>()
    const seriesByModelMap = new Map<string, UsageSeriesModelPoint>()

    for (const row of rows) {
        const bucket = asNum(row.bucket)
        const provider = asStr(row.provider)
        const model = asStr(row.model)
        const metrics = rowMetrics(row)

        count += metrics.count
        inTokens += metrics.inTokens
        outTokens += metrics.outTokens
        cachedTokens += metrics.cachedTokens
        sumDuration += asNum(row.sum_duration)
        countDuration += asNum(row.count_duration)
        sumTtft += asNum(row.sum_ttft)
        countTtft += asNum(row.count_ttft)
        errorCount += asNum(row.error_count)

        addToGroup(providerMap, provider, metrics)
        addToGroup(modelMap, model, metrics)

        const bucketEntry = seriesMap.get(bucket)
        if (bucketEntry !== undefined) {
            bucketEntry.count += metrics.count
            bucketEntry.inTokens += metrics.inTokens
            bucketEntry.outTokens += metrics.outTokens
            bucketEntry.cachedTokens += metrics.cachedTokens
        } else {
            seriesMap.set(bucket, {bucket, ...metrics})
        }

        const modelLabel = model ?? '(unknown)'
        const seriesKey = `${bucket}\0${modelLabel}`
        const modelPoint = seriesByModelMap.get(seriesKey)
        if (modelPoint !== undefined) {
            modelPoint.count += metrics.count
            modelPoint.inTokens += metrics.inTokens
            modelPoint.outTokens += metrics.outTokens
        } else {
            seriesByModelMap.set(seriesKey, {
                bucket,
                model: modelLabel,
                count: metrics.count,
                inTokens: metrics.inTokens,
                outTokens: metrics.outTokens,
            })
        }
    }

    const byProvider = [...providerMap.values()].sort((a, b) => b.count - a.count)
    const byModel = [...modelMap.values()].sort((a, b) => b.count - a.count)
    const rawSeries = [...seriesMap.values()].sort((a, b) => a.bucket - b.bucket)
    const rawSeriesByModel = [...seriesByModelMap.values()].sort((a, b) => a.bucket - b.bucket || compareStrings(a.model, b.model))
    const {series, seriesByModel} = mergeSeries(rawSeries, rawSeriesByModel)

    return {
        count,
        inTokens,
        outTokens,
        cachedTokens,
        avgDurationMs: countDuration > 0 ? Math.round(sumDuration / countDuration) : 0,
        avgTtftMs: countTtft > 0 ? Math.round(sumTtft / countTtft) : 0,
        errorCount,
        series,
        seriesByModel,
        byProvider,
        byModel,
    }
}

export function loadUsageStats (filters: UsageFilters = {}): UsageStats {
    if (!initialized) return emptyStats()
    try {
        const {clause, params} = usageWhere(filters)
        const span = (filters.from !== undefined && filters.to !== undefined) ? filters.to - filters.from : 0
        const bucketMs = span > 0 && span <= 3 * DAY ? HOUR : DAY

        const rows = all(
            `SELECT (time / CAST(? AS INTEGER)) * CAST(? AS INTEGER) AS bucket,
                    provider,
                    model,
                    ${USAGE_METRICS_SQL},
                    COALESCE(SUM(duration_ms), 0) AS sum_duration,
                    COUNT(duration_ms) AS count_duration,
                    COALESCE(SUM(ttft_ms), 0) AS sum_ttft,
                    COUNT(ttft_ms) AS count_ttft,
                    COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END), 0) AS error_count
             FROM usage${clause}
             GROUP BY bucket, provider, model`,
            [bucketMs, bucketMs, ...params],
        )

        // All-time provider/model pairs for the filter menus: deliberately
        // ignores from/to and the provider/model filters so an active filter
        // can't shrink the list it was selected from.
        const providerModels = all(
            `SELECT DISTINCT provider, model
             FROM usage
             WHERE provider IS NOT NULL AND model IS NOT NULL
               AND (status IS NULL OR status < 400 OR status >= 500)
             ORDER BY provider, model`,
        ).map(row => ({
            provider: asStr(row.provider) ?? '',
            model: asStr(row.model) ?? '',
        })).filter(p => p.provider !== '' && p.model !== '')

        return {...rollupUsageStats(rows), providerModels}
    } catch (e) {
        console.error('usage stats failed:', e instanceof Error ? e.message : String(e))
        return emptyStats()
    }
}

function mergeSeries (series: UsageBucket[], seriesByModel: UsageSeriesModelPoint[]): {series: UsageBucket[], seriesByModel: UsageSeriesModelPoint[]} {
    const MAX_BUCKETS = 45
    if (series.length <= MAX_BUCKETS) return {series, seriesByModel}

    const groupSize = Math.ceil(series.length / MAX_BUCKETS)
    const grouped: UsageBucket[] = []
    const groupStartOfBucket = new Map<number, number>()
    for (let i = 0; i < series.length; i++) {
        const src = series[i]
        const gi = Math.floor(i / groupSize)
        const start = grouped.length > gi ? grouped[gi].bucket : src.bucket
        groupStartOfBucket.set(src.bucket, start)
        const g = grouped.length > gi
            ? grouped[gi]
            : {bucket: src.bucket, count: 0, inTokens: 0, outTokens: 0, cachedTokens: 0}
        g.count += src.count
        g.inTokens += src.inTokens
        g.outTokens += src.outTokens
        g.cachedTokens += src.cachedTokens
        grouped[gi] = g
    }

    const groupedByModel = new Map<string, UsageSeriesModelPoint>()
    for (const p of seriesByModel) {
        const start = groupStartOfBucket.get(p.bucket)
        if (start === undefined) continue
        const key = `${start}|${p.model}`
        const g = groupedByModel.get(key)
        if (g === undefined) {
            groupedByModel.set(key, {bucket: start, model: p.model, count: p.count, inTokens: p.inTokens, outTokens: p.outTokens})
        } else {
            g.count += p.count
            g.inTokens += p.inTokens
            g.outTokens += p.outTokens
        }
    }

    return {
        series: grouped,
        seriesByModel: [...groupedByModel.values()].sort((a, b) => a.bucket - b.bucket || a.model.localeCompare(b.model)),
    }
}

/** Roll up ascending 15-minute integer buckets into local calendar-day midnight
 *  buckets. Every IANA timezone offset and DST transition aligns to 15-minute
 *  boundaries, so no 15-minute bucket straddles local midnight. */
function rollupLocalDays (rows: SqlRow[]): UsageBucket[] {
    const result: UsageBucket[] = []
    let dayStart = 0
    let dayEnd = 0

    for (const row of rows) {
        const bucket = asNum(row.bucket)
        const metrics = rowMetrics(row)
        if (result.length > 0 && bucket >= dayStart && bucket < dayEnd) {
            const last = result[result.length - 1]!
            last.count += metrics.count
            last.inTokens += metrics.inTokens
            last.outTokens += metrics.outTokens
            last.cachedTokens += metrics.cachedTokens
        } else {
            const d = new Date(bucket)
            dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
            dayEnd = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime()
            result.push({bucket: dayStart, ...metrics})
        }
    }

    return result
}

export function loadUsageHeatmap (filters: UsageFilters = {}): UsageBucket[] {
    if (!initialized) return []
    try {
        const {clause, params} = usageWhere(filters)
        const rows = all(
            `SELECT (time / CAST(? AS INTEGER)) * CAST(? AS INTEGER) AS bucket,
                    ${USAGE_METRICS_SQL}
             FROM usage${clause}
             GROUP BY bucket
             ORDER BY bucket`,
            [QUARTER_HOUR, QUARTER_HOUR, ...params],
        )
        return rollupLocalDays(rows)
    } catch (e) {
        console.error('usage heatmap failed:', e instanceof Error ? e.message : String(e))
        return []
    }
}

/** Insert one usage row. Returns false when storage is unavailable or the
 *  insert failed, so the usage API can tell a writer its row was dropped. */
export function recordUsage (entry: UsageEntry): boolean {
    if (!initialized) return false
    try {
        run(
            'INSERT INTO usage (request_id, time, method, path, provider, model, status, duration_ms, ttft_ms, generation_ms, input_tokens, output_tokens, cached_tokens, request_body, response_body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [
                entry.requestId,
                entry.time,
                entry.method,
                entry.path,
                entry.provider ?? null,
                entry.model ?? null,
                entry.status ?? null,
                entry.durationMs ?? null,
                entry.ttftMs ?? null,
                entry.generationMs ?? null,
                entry.inputTokens ?? null,
                entry.outputTokens ?? null,
                entry.cachedTokens ?? null,
                entry.requestBody ?? null,
                entry.responseBody ?? null,
            ],
        )
        return true
    } catch (e) {
        console.error('usage insert failed:', e instanceof Error ? e.message : String(e))
        return false
    }
}

const RETENTION_SWEEP_INTERVAL_MS = DAY

/** Canonical model id for a `provider`/`model` pair, or the model unchanged
 *  when the pair is not aliased. The provider column is never rewritten - it
 *  records which backend actually served the request. */
export function applyAlias (alias: ModelAlias | undefined, provider: string | undefined, model: string | undefined): string | undefined {
    if (alias === undefined || provider === undefined || model === undefined) return model
    const key = `${provider}/${model}`.toLowerCase()
    return Object.hasOwn(alias, key) ? alias[key] : model
}

/** Rename recorded models to their canonical alias, matching
 *  `"<provider>/<model>"` case-insensitively. Idempotent; returns the number
 *  of rows rewritten. */
export function applyModelAliases (alias: ModelAlias | undefined): number {
    if (!initialized || alias === undefined) return 0
    const pairs = Object.entries(alias)
    if (pairs.length === 0) return 0
    try {
        let changes = 0
        withTransaction(() => {
            for (const [key, canonical] of pairs) {
                const slash = key.indexOf('/')
                if (slash <= 0) continue
                const provider = key.slice(0, slash).toLowerCase()
                const model = key.slice(slash + 1).toLowerCase()
                changes += run(
                    'UPDATE usage SET model = ? WHERE lower(provider) = ? AND lower(model) = ? AND model <> ?',
                    [canonical, provider, model, canonical],
                ).changes
            }
        })
        if (changes > 0) console.log(`aliased ${changes} usage row(s)`)
        return changes
    } catch (e) {
        console.error('usage model aliasing failed:', e instanceof Error ? e.message : String(e))
        return 0
    }
}

function sweepAgedBodies (retentionDays: number): void {
    if (expireUsageBodies(retentionDays) === 0) return
    try {
        exec('PRAGMA incremental_vacuum')
    } catch (e) {
        console.error('usage db incremental vacuum failed:', e instanceof Error ? e.message : String(e))
    }
}

export function startRetentionSweep (retentionDays: number, intervalMs: number = RETENTION_SWEEP_INTERVAL_MS): {stop: () => void} {
    // 0 turns retention off - the sweep is never armed
    if (retentionDays < 1) return {stop: () => {}}
    sweepAgedBodies(retentionDays)
    const timer = setInterval(() => sweepAgedBodies(retentionDays), intervalMs)
    timer.unref()
    return {stop: () => clearInterval(timer)}
}

export function expireUsageBodies (maxAgeDays: number): number {
    if (!initialized) return 0
    if (maxAgeDays < 1) return 0
    try {
        const cutoff = Date.now() - maxAgeDays * DAY
        const {changes} = run('UPDATE usage SET request_body = NULL, response_body = NULL WHERE time < ? AND status = 200 AND (request_body IS NOT NULL OR response_body IS NOT NULL)', [cutoff])
        if (changes > 0) console.log(`cleared bodies on ${changes} usage row(s) older than ${maxAgeDays} days`)
        return changes
    } catch (e) {
        console.error('usage body expiration failed:', e instanceof Error ? e.message : String(e))
        return 0
    }
}
