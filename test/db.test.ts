import {test} from 'node:test'
import assert from 'node:assert/strict'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'http'
import {
    sqliteAvailable, openDatabase, closeDatabase, exec, run, all, get, withTransaction, type SqlParam,
} from '../lib/db'
import {initUsage, closeUsageLog, recordUsage, applyAlias, applyModelAliases, loadUsage, loadUsageBody, loadUsageStats, loadUsageHeatmap, expireUsageBodies, startRetentionSweep, SCHEMA_VERSION} from '../lib/server/logs/db'
import {recordUsageEntry} from '../lib/server/logs/helper'
import {handleStatus} from '../lib/server/status'
import {handle} from '../lib/router'
import type {RuntimeConfig} from '../lib/config'

/** Minimal RuntimeConfig for the /status handler test - the handler only reads dbPath. */
function statusConfig (dbPath: string | undefined): RuntimeConfig {
    return {port: 0, key: 'k', dbPath, retentionDays: 7, alias: {}, providers: {}}
}

// The SQL tests need a working node:sqlite, which every supported build and
// Node 24 runtime provides - the probe keeps them out of the way where it is
// missing.
const available = sqliteAvailable()

function sqlTests (): void {
    test('open, insert, and select round-trip', () => {
        openDatabase(':memory:')
        run('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, score REAL)')
        const inserted = run('INSERT INTO t (name, score) VALUES (?, ?)', ['alice', 1.5])
        assert.equal(inserted.changes, 1)
        assert.equal(inserted.lastInsertRowid, 1)
        const rows = all('SELECT id, name, score FROM t')
        assert.equal(rows.length, 1)
        assert.equal(rows[0]!.id as number, 1)
        assert.equal(rows[0]!.name as string, 'alice')
        assert.equal(rows[0]!.score as number, 1.5)
    })

    test('params bind null, booleans, and text with escapes', () => {
        openDatabase(':memory:')
        run('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT, n INTEGER)')
        run('INSERT INTO t (v, n) VALUES (?, ?)', ['a"b\nc🐱', null])
        run('INSERT INTO t (v, n) VALUES (?, ?)', ['plain', true])
        run('INSERT INTO t (v, n) VALUES (?, ?)', ['more', false])
        const rows = all('SELECT id, v, n FROM t ORDER BY id')
        assert.equal(rows.length, 3)
        assert.equal(rows[0]!.v as string, 'a"b\nc🐱')
        assert.ok(rows[0]!.n === null)
        assert.equal(rows[1]!.n as number, 1)
        assert.equal(rows[2]!.n as number, 0)
    })

    test('blob params round-trip as bytes', () => {
        openDatabase(':memory:')
        run('CREATE TABLE t (id INTEGER PRIMARY KEY, data BLOB)')
        run('INSERT INTO t (data) VALUES (?)', [new Uint8Array([0xde, 0xad, 0xbe, 0xaf])])
        const row = get('SELECT data FROM t')
        assert.equal(Buffer.from(row?.data as Uint8Array).toString('hex'), 'deadbeaf')
    })

    test('get returns the first row or undefined', () => {
        openDatabase(':memory:')
        run('CREATE TABLE t (id INTEGER PRIMARY KEY)')
        assert.ok(get('SELECT * FROM t') === undefined)
        run('INSERT INTO t VALUES (1)')
        run('INSERT INTO t VALUES (2)')
        const first = get('SELECT id FROM t ORDER BY id')
        assert.equal(first?.id as number, 1)
        assert.equal(all('SELECT id FROM t ORDER BY id').length, 2)
    })

    test('errors carry the sqlite message', () => {
        openDatabase(':memory:')
        assert.throws(() => all('SELECT * FROM nope'), /no such table/)
        assert.throws(() => run('UPDATE nope SET id = 1'), /no such table/)
    })

    test('batch statements run in one exec call', () => {
        openDatabase(':memory:')
        exec('CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1); INSERT INTO t VALUES (2)')
        assert.equal(all('SELECT COUNT(*) AS n FROM t')[0]!.n as number, 2)
    })

    test('changes tracks affected rows', () => {
        openDatabase(':memory:')
        exec('CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1); INSERT INTO t VALUES (2); INSERT INTO t VALUES (3)')
        const deleted = run('DELETE FROM t WHERE id <= ?', [2])
        assert.equal(deleted.changes, 2)
    })

    test('rows are plain objects and bound numbers keep integer division', () => {
        openDatabase(':memory:')
        run('CREATE TABLE t (id INTEGER PRIMARY KEY, time INTEGER)')
        run('INSERT INTO t (time) VALUES (?)', [1782705600005])
        const rows = all('SELECT (time / CAST(? AS INTEGER)) * CAST(? AS INTEGER) AS bucket FROM t', [86_400_000, 86_400_000])
        assert.equal(rows.length, 1)
        assert.equal(rows[0]?.bucket as number, 1782691200000)
        assert.equal(Object.getPrototypeOf(rows[0]), Object.prototype)
    })

    test('withTransaction commits a successful action', () => {
        openDatabase(':memory:')
        run('CREATE TABLE t (id INTEGER PRIMARY KEY)')
        withTransaction(() => {
            run('INSERT INTO t VALUES (1)')
            run('INSERT INTO t VALUES (2)')
        })
        assert.equal(all('SELECT COUNT(*) AS n FROM t')[0]!.n as number, 2)
    })

    test('withTransaction rolls back and rethrows a failed action', () => {
        openDatabase(':memory:')
        run('CREATE TABLE t (id INTEGER PRIMARY KEY)')
        assert.throws(() => withTransaction(() => {
            run('INSERT INTO t VALUES (1)')
            throw new Error('stop transaction')
        }), /stop transaction/)
        assert.equal(all('SELECT COUNT(*) AS n FROM t')[0]!.n as number, 0)
    })

    test('openDatabase configures a busy timeout', () => {
        openDatabase(':memory:')
        assert.equal(get('PRAGMA busy_timeout')?.timeout as number, 5000)
    })

    test('a file-backed database persists across close and reopen', () => {
        const path = join(tmpdir(), 'closerouter-db-test.db')
        openDatabase(path)
        run('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)')
        run('INSERT OR REPLACE INTO kv VALUES (?, ?)', ['persisted', 'yes'])
        closeDatabase()
        openDatabase(path)
        assert.equal(get('SELECT v FROM kv WHERE k = ?', ['persisted'])?.v as string, 'yes')
        closeDatabase()
    })

    test('usage rows persist through recordUsage', () => {
        openDatabase(':memory:')
        initUsage()
        recordUsage({
            requestId: 'req-1',
            time: 1234,
            method: 'POST',
            path: '/v1/chat/completions',
            provider: 'p',
            model: 'm',
            status: 200,
            durationMs: 42,
            ttftMs: 5,
            generationMs: 30,
            inputTokens: 10,
            outputTokens: 20,
            cachedTokens: 3,
            requestBody: '{"model": "p/m"}',
            responseBody: '{"choices": []}',
        })
        recordUsage({requestId: 'req-2', time: 5678, method: 'POST', path: '/v1/responses'})
        const rows = all('SELECT * FROM usage ORDER BY id')
        assert.equal(rows.length, 2)
        assert.equal(rows[0]!.request_id as string, 'req-1')
        assert.equal(rows[0]!.provider as string, 'p')
        assert.equal(rows[0]!.time as number, 1234)
        assert.equal(rows[0]!.model as string, 'm')
        assert.equal(rows[0]!.status as number, 200)
        assert.equal(rows[0]!.duration_ms as number, 42)
        assert.equal(rows[0]!.input_tokens as number, 10)
        assert.ok(rows[0]!.cached_tokens !== null)
        assert.equal(rows[0]!.cached_tokens as number, 3)
        assert.equal(rows[0]!.request_body as string, '{"model": "p/m"}')
        assert.equal(rows[0]!.response_body as string, '{"choices": []}')
        assert.ok(rows[1]!.provider === null)
        assert.ok(rows[1]!.input_tokens === null)
        assert.ok(rows[1]!.request_body === null)
        assert.ok(rows[1]!.response_body === null)
        const entries = loadUsage().entries
        assert.equal(entries.length, 2)
        assert.equal(entries[0]!.requestId as string, 'req-1')
        assert.ok((entries[0]!.id as number) >= 1)
        assert.ok(entries[0]!.requestBody === undefined)
        assert.ok(entries[0]!.responseBody === undefined)
        assert.ok(entries[1]!.requestBody === undefined)
        // bodies are fetched on demand by integer row id
        const body = loadUsageBody(entries[0]!.id as number)
        assert.equal(body?.requestBody as string, '{"model": "p/m"}')
        assert.equal(body?.responseBody as string, '{"choices": []}')
        assert.ok(loadUsageBody(entries[1]!.id as number)?.requestBody === undefined)
        assert.ok(loadUsageBody(-1) === undefined)
        initUsage()
        assert.equal(all('SELECT COUNT(*) AS n FROM usage')[0]!.n as number, 2)
    })

    test('recordUsage stores the row verbatim; the writer aliases before posting', () => {
        openDatabase(':memory:')
        initUsage()
        const alias = {'scnet/deepseek-v4.1-flash': 'deepseek-v4.1-flash'}
        assert.equal(applyAlias(alias, 'SCNet', 'DeepSeek-V4.1-Flash'), 'deepseek-v4.1-flash')
        assert.equal(applyAlias(alias, 'ark', 'other-model'), 'other-model', 'an unlisted pair keeps its model')
        recordUsage({
            requestId: 'raw', time: 1, method: 'POST', path: '/v1/chat/completions',
            provider: 'SCNet', model: 'DeepSeek-V4.1-Flash', status: 200,
        })
        const rows = all('SELECT request_id, provider, model FROM usage ORDER BY id')
        assert.equal(rows[0]!.provider as string, 'SCNet')
        assert.equal(rows[0]!.model as string, 'DeepSeek-V4.1-Flash', 'the owner never rewrites what it receives')
    })

    test('recordUsageEntry writes an owned db in-process without touching the caller row', () => {
        openDatabase(':memory:')
        initUsage()
        const entry = {requestId: 'local', time: 1, method: 'POST', path: '/v1/x', provider: 'SCNet', model: 'deepseek-v4.1-flash', status: 200}
        recordUsageEntry(entry, {...statusConfig(':memory:'), alias: {'scnet/deepseek-v4.1-flash': 'unused'}})
        const row = get('SELECT provider, model FROM usage WHERE request_id = ?', ['local'])
        assert.equal(row?.model as string, 'deepseek-v4.1-flash', 'recording stores the row it is handed')
        assert.equal(row?.provider as string, 'SCNet', 'the provider column is never rewritten')
        assert.equal(entry.model, 'deepseek-v4.1-flash', 'aliasing belongs to the request middleware, not to recording')
    })

    test('recordUsageEntry drops the row when dbPath is undefined', () => {
        openDatabase(':memory:')
        initUsage()
        const entry = {requestId: 'disabled', time: 1, method: 'POST', path: '/v1/x', provider: 'p', model: 'm', status: 200}
        recordUsageEntry(entry, {...statusConfig(undefined), alias: {'p/m': 'aliased'}})
        assert.equal(loadUsage().total, 0)
        assert.equal(entry.model, 'm')
    })

    test('recordUsage reports whether the row was stored', () => {
        openDatabase(':memory:')
        initUsage()
        assert.equal(recordUsage({requestId: 'stored', time: 1, method: 'POST', path: '/v1/x'}), true)

        closeUsageLog()
        assert.equal(recordUsage({requestId: 'closed', time: 1, method: 'POST', path: '/v1/x'}), false, 'recording is off after closeUsageLog')
        initUsage()

        closeDatabase()
        assert.equal(recordUsage({requestId: 'lost', time: 1, method: 'POST', path: '/v1/x'}), false, 'a failed insert is reported, not swallowed')
    })

    test('applyModelAliases backfills rows strictly and idempotently', () => {
        openDatabase(':memory:')
        initUsage()
        recordUsage({requestId: 'a', time: 1, method: 'POST', path: '/v1/x', provider: 'SCNet', model: 'DeepSeek-V4.1-Flash'})
        recordUsage({requestId: 'b', time: 1, method: 'POST', path: '/v1/x', provider: 'SCNet', model: 'SCNet/DeepSeek-V4.1-Flash'})
        recordUsage({requestId: 'c', time: 1, method: 'POST', path: '/v1/x', provider: 'ark', model: 'deepseek-v4.1-flash'})
        recordUsage({requestId: 'd', time: 1, method: 'POST', path: '/v1/x', provider: 'scnet', model: 'deepseek-v4.1-flash'})
        const alias = {'scnet/deepseek-v4.1-flash': 'deepseek-v4.1-flash'}
        assert.equal(applyModelAliases(alias), 1, 'only the case-variant row changes')
        assert.equal(applyModelAliases(alias), 0, 'second pass is a no-op')
        assert.equal(applyModelAliases({}), 0)
        assert.equal(applyModelAliases(undefined), 0)
        const rows = all('SELECT request_id, provider, model FROM usage ORDER BY id')
        assert.equal(rows[0]!.model as string, 'deepseek-v4.1-flash')
        assert.equal(rows[1]!.model as string, 'SCNet/DeepSeek-V4.1-Flash', 'strict match leaves prefixed ids alone')
        assert.equal(rows[2]!.model as string, 'deepseek-v4.1-flash')
        assert.equal(rows[3]!.provider as string, 'scnet')
    })

    test('loadUsage pages newest-first and counts every filter match', () => {
        openDatabase(':memory:')
        initUsage()
        const row = (id: string, provider: string, model: string, status = 200) =>
            recordUsage({requestId: id, time: Date.now(), method: 'POST', path: '/v1/chat/completions', provider, model, status})
        row('r1', 'alpha', 'a-1')
        row('r2', 'beta', 'b-1')
        row('r3', 'alpha', 'a-2')
        row('r4', 'beta', 'b-2')
        row('r5', 'alpha', 'a-1')

        // page 0 holds the newest rows, returned oldest-first within the page
        const first = loadUsage({limit: 2, offset: 0})
        assert.equal(first.total, 5)
        assert.deepEqual(first.entries.map(e => e.requestId), ['r4', 'r5'])

        const second = loadUsage({limit: 2, offset: 2})
        assert.equal(second.total, 5)
        assert.deepEqual(second.entries.map(e => e.requestId), ['r2', 'r3'])

        const last = loadUsage({limit: 2, offset: 4})
        assert.deepEqual(last.entries.map(e => e.requestId), ['r1'])

        // the search spans provider, model and path, and shrinks the total
        const byProvider = loadUsage({search: 'alpha'})
        assert.equal(byProvider.total, 3)
        assert.deepEqual(byProvider.entries.map(e => e.requestId), ['r1', 'r3', 'r5'])
        const byModel = loadUsage({search: 'b-1'})
        assert.deepEqual(byModel.entries.map(e => e.requestId), ['r2'])
        assert.equal(loadUsage({search: 'chat/completions'}).total, 5)
        assert.equal(loadUsage({search: 'no-such-row'}).total, 0)
        // a limit below 1 clamps to one row instead of returning nothing
        assert.equal(loadUsage({limit: 0}).entries.length, 1)
    })

    test('expireUsageBodies clears bodies on expired successful rows and keeps the rest', () => {
        openDatabase(':memory:')
        initUsage()
        const DAY = 86_400_000
        const now = Date.now()
        const row = (id: string, time: number, status = 200) =>
            recordUsage({requestId: id, time, method: 'POST', path: '/v1/chat/completions', provider: 'p', model: 'm', status, requestBody: `{"req":"${id}"}`, responseBody: `{"res":"${id}"}`})
        row('old', now - 61 * DAY)
        row('old-err', now - 61 * DAY, 500)
        row('mid', now - 31 * DAY)
        row('fresh', now - 1 * DAY)

        expireUsageBodies(60)
        const after = all('SELECT request_id, request_body, response_body FROM usage ORDER BY id')
        // rows are kept - only successful (200) expired bodies are dropped
        assert.deepEqual(after.map(r => r.request_id as string), ['old', 'old-err', 'mid', 'fresh'])
        assert.ok(after[0]!.request_body === null && after[0]!.response_body === null)
        assert.equal(after[1]!.request_body as string, '{"req":"old-err"}')
        assert.equal(after[1]!.response_body as string, '{"res":"old-err"}')
        assert.equal(after[2]!.request_body as string, '{"req":"mid"}')
        assert.equal(after[3]!.request_body as string, '{"req":"fresh"}')

        const changesBefore = get('SELECT total_changes() AS n')?.n as number
        expireUsageBodies(60)
        assert.equal(get('SELECT total_changes() AS n')?.n as number, changesBefore)
        assert.equal(all('SELECT COUNT(*) AS n FROM usage')[0]!.n as number, 4)

        // a stricter policy clears the next-oldest successful row's bodies too
        expireUsageBodies(30)
        const stricter = all('SELECT request_id, request_body FROM usage ORDER BY id')
        assert.ok(stricter[2]!.request_body === null)
        assert.equal(stricter[1]!.request_body as string, '{"req":"old-err"}')
        assert.equal(stricter[3]!.request_body as string, '{"req":"fresh"}')
    })

    test('startRetentionSweep clears expired bodies periodically without restart', async () => {
        openDatabase(':memory:')
        initUsage()
        const DAY = 86_400_000
        const now = Date.now()
        recordUsage({requestId: 'old', time: now - 200 * DAY, method: 'POST', path: '/v1/chat/completions', status: 200, requestBody: 'big-old', responseBody: 'big-old'})
        recordUsage({requestId: 'err', time: now - 400 * DAY, method: 'POST', path: '/v1/chat/completions', status: 500, requestBody: 'err-body', responseBody: 'err-body'})
        recordUsage({requestId: 'new', time: now, method: 'POST', path: '/v1/chat/completions', status: 200, requestBody: 'small', responseBody: 'small'})

        const sweep = startRetentionSweep(7, 20)
        // the first run is immediate - the expired successful body is cleared before any tick
        const immediately = all('SELECT request_id, request_body FROM usage ORDER BY id')
        assert.ok(immediately[0]!.request_body === null)
        assert.equal(immediately[1]!.request_body as string, 'err-body')
        assert.equal(immediately[2]!.request_body as string, 'small')
        await new Promise(r => setTimeout(r, 80))
        sweep.stop()

        const rows = all('SELECT request_id, request_body FROM usage ORDER BY id')
        assert.equal(rows.length, 3)
        assert.ok(rows[0]!.request_body === null)
        assert.equal(rows[1]!.request_body as string, 'err-body')
        assert.equal(rows[2]!.request_body as string, 'small')

        // stopping the sweep leaves newer expired rows alone until the next sweep
        const later = Date.now()
        recordUsage({requestId: 'old2', time: later - 300 * DAY, method: 'POST', path: '/v1/chat/completions', status: 200, requestBody: 'stale', responseBody: 'stale'})
        await new Promise(r => setTimeout(r, 60))
        const rows2 = all('SELECT request_id, request_body FROM usage WHERE request_id = ?', ['old2'])
        assert.equal(rows2[0]!.request_body as string, 'stale')
    })

    test('retentionDays 0 turns retention off', async () => {
        openDatabase(':memory:')
        initUsage()
        const DAY = 86_400_000
        const now = Date.now()
        recordUsage({requestId: 'old', time: now - 200 * DAY, method: 'POST', path: '/v1/chat/completions', status: 200, requestBody: 'big', responseBody: 'big'})

        expireUsageBodies(0)
        assert.equal(all('SELECT request_body FROM usage')[0]!.request_body as string, 'big')

        const sweep = startRetentionSweep(0, 20)
        await new Promise(r => setTimeout(r, 60))
        sweep.stop()
        assert.equal(all('SELECT request_body FROM usage')[0]!.request_body as string, 'big')
    })

    test('a closed usage log answers empty reads instead of throwing', () => {
        openDatabase(':memory:')
        initUsage()
        recordUsage({requestId: 'gone', time: 1, method: 'POST', path: '/v1/x', status: 200, requestBody: 'req', responseBody: 'res'})

        closeUsageLog()
        closeDatabase()
        const page = loadUsage()
        assert.equal(page.entries.length, 0)
        assert.equal(page.total, 0)
        assert.ok(loadUsageBody(1) === undefined)
        assert.equal(loadUsageStats().count, 0)
        assert.equal(loadUsageHeatmap().length, 0)
        assert.equal(expireUsageBodies(7), 0)
        assert.equal(recordUsage({requestId: 'dropped', time: 1, method: 'POST', path: '/v1/x'}), false)
    })

    test('the retention sweep reclaims the file size left by nulled bodies', () => {
        const path = join(tmpdir(), `closerouter-retention-${process.pid}-${Date.now()}.db`)
        openDatabase(path)
        try {
            initUsage()
            const DAY = 86_400_000
            const now = Date.now()
            const blob = 'x'.repeat(256 * 1024)
            for (let i = 0; i < 8; i++) {
                recordUsage({requestId: `old-${i}`, time: now - 60 * DAY, method: 'POST', path: '/v1/chat/completions', status: 200, requestBody: blob, responseBody: blob})
            }
            const grown = get('PRAGMA page_count')?.page_count as number
            assert.ok(grown > 1000, `expected a multi-page db, got ${grown}`)

            // nulling in place leaves the pages on the freelist - the file keeps its size
            assert.equal(expireUsageBodies(30), 8)
            const fragmented = get('PRAGMA page_count')?.page_count as number
            assert.ok((get('PRAGMA freelist_count')?.freelist_count as number) > 0, 'expected nulled bodies to land on the freelist')

            // a sweep with nothing left to clear rewrites nothing
            const idle = startRetentionSweep(7)
            idle.stop()
            assert.equal(get('PRAGMA page_count')?.page_count as number, fragmented)

            // a sweep that clears bodies hands the freed pages back to the OS
            for (let i = 0; i < 8; i++) {
                recordUsage({requestId: `older-${i}`, time: now - 90 * DAY, method: 'POST', path: '/v1/chat/completions', status: 200, requestBody: blob, responseBody: blob})
            }
            const sweep = startRetentionSweep(30)
            sweep.stop()
            const after = get('PRAGMA page_count')?.page_count as number
            assert.ok(after < grown / 2, `expected the file to shrink, ${grown} -> ${after} pages`)
            // the mode claimed at creation keeps future sweeps reclaimable without a full rewrite
            assert.equal(get('PRAGMA auto_vacuum')?.auto_vacuum as number, 2)
        } finally {
            closeDatabase()
        }
    })

    test('the v1 -> v2 migration flips a legacy db so retention sweeps reclaim', () => {
        const path = join(tmpdir(), `closerouter-legacy-vacuum-${process.pid}-${Date.now()}.db`)
        openDatabase(path)
        try {
            initUsage() // fresh db: mode claimed at creation
            assert.equal(get('PRAGMA auto_vacuum')?.auto_vacuum as number, 2)

            // regress it to a legacy db: stamped v1, mode NONE
            run('PRAGMA auto_vacuum = NONE')
            run('VACUUM')
            run('PRAGMA user_version = 1')
            assert.equal(get('PRAGMA auto_vacuum')?.auto_vacuum as number, 0)

            // re-init runs the v1 -> v2 step and flips the mode back once
            initUsage()
            assert.equal(get('PRAGMA auto_vacuum')?.auto_vacuum as number, 2)
            assert.equal(get('PRAGMA user_version')?.user_version as number, SCHEMA_VERSION)

            // and the sweep reclaims on the flipped db
            const DAY = 86_400_000
            const now = Date.now()
            const blob = 'x'.repeat(256 * 1024)
            for (let i = 0; i < 8; i++) {
                recordUsage({requestId: `old-${i}`, time: now - 60 * DAY, method: 'POST', path: '/v1/chat/completions', status: 200, requestBody: blob, responseBody: blob})
            }
            const grown = get('PRAGMA page_count')?.page_count as number
            const sweep = startRetentionSweep(7)
            sweep.stop()
            const after = get('PRAGMA page_count')?.page_count as number
            assert.ok(after < grown / 2, `expected the flipped db to reclaim, ${grown} -> ${after} pages`)

            // the flip persists: a reopened db reads incremental, no re-flip
            closeDatabase()
            openDatabase(path)
            assert.equal(get('PRAGMA auto_vacuum')?.auto_vacuum as number, 2)
        } finally {
            closeDatabase()
        }
    })

    test('GET /status reports the sqlite version only when a db is configured, without disturbing it', async () => {
        closeDatabase() // clean unopened state regardless of prior tests
        const status = async (dbPath: string | undefined): Promise<{sqlite?: string}> => {
            const server = createServer((req, res) => {
                handle(handleStatus)({req, env: {config: statusConfig(dbPath)}, responseLog: {}}, res)
            })
            const port = await new Promise<number>((resolve, reject) => {
                server.on('error', reject)
                server.listen(0, '127.0.0.1', () => resolve((server.address() as {port: number}).port))
            })
            try {
                const res = await fetch(`http://127.0.0.1:${port}/status`)
                assert.equal(res.status, 200)
                return await res.json() as {sqlite?: string}
            } finally {
                await new Promise<void>(r => server.close(() => r()))
            }
        }

        // db disabled: nothing reported at all
        assert.ok((await status(undefined)).sqlite === undefined)
        // configured (in-memory or file): the sqlite version is reported, not the path
        assert.match((await status('')).sqlite ?? '', /^\d+\.\d+/)
        assert.match((await status('/tmp/x.db')).sqlite ?? '', /^\d+\.\d+/)

        // a live usage database stays intact across status probes - the probe
        // must query the existing handle, never replace it
        openDatabase(':memory:')
        initUsage()
        recordUsage({requestId: 'probe', time: Date.now(), method: 'POST', path: '/v1/chat/completions', status: 200})
        const countBefore = all('SELECT COUNT(*) AS n FROM usage')[0]!.n as number
        assert.match((await status('')).sqlite ?? '', /^\d+\.\d+/)
        // the probe wrote nothing and the handle is still the same connection
        assert.equal(all('SELECT COUNT(*) AS n FROM usage')[0]!.n as number, countBefore)
        recordUsage({requestId: 'after', time: Date.now(), method: 'POST', path: '/v1/chat/completions', status: 200})
        assert.equal(all('SELECT COUNT(*) AS n FROM usage')[0]!.n as number, countBefore + 1)
    })

    test('initUsage stamps the schema version on a fresh db', () => {
        openDatabase(':memory:')
        assert.equal(get('PRAGMA user_version')?.user_version as number, 0)
        initUsage()
        assert.equal(get('PRAGMA user_version')?.user_version as number, SCHEMA_VERSION)
        assert.equal(all('SELECT COUNT(*) AS n FROM usage')[0]!.n as number, 0)
    })

    test('initUsage rolls back fresh schema creation when setup fails', () => {
        openDatabase(':memory:')
        run('CREATE TABLE usage_time (id INTEGER PRIMARY KEY)')

        assert.throws(() => initUsage(), /usage_time/)
        assert.equal(get('PRAGMA user_version')?.user_version as number, 0)
        assert.ok(!get(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'usage'`))
    })

    test('initUsage migrates a pre-versioning db forward and preserves its rows', () => {
        openDatabase(':memory:')
        // simulate the historical (pre-stamping) usage schema: current shape, no version stamp
        run(`CREATE TABLE usage (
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
        run(`INSERT INTO usage (request_id, time, method, path, provider, model, status)
            VALUES (?, ?, ?, ?, ?, ?, ?)`, ['legacy', 1234, 'POST', '/v1/chat/completions', 'p', 'm', 200])
        assert.equal(get('PRAGMA user_version')?.user_version as number, 0)

        initUsage()

        assert.equal(get('PRAGMA user_version')?.user_version as number, SCHEMA_VERSION)
        // the v0 path runs the auto_vacuum migration too
        assert.equal(get('PRAGMA auto_vacuum')?.auto_vacuum as number, 2)
        const rows = all('SELECT request_id, time, status FROM usage')
        assert.equal(rows.length, 1)
        assert.equal(rows[0]!.request_id as string, 'legacy')
        assert.equal(rows[0]!.status as number, 200)
        // anything the current shape requires that the old db may lack is in place
        assert.ok(get(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'usage_time'`))
    })

    test('initUsage re-runs are idempotent - version and rows unchanged', () => {
        openDatabase(':memory:')
        initUsage()
        recordUsage({requestId: 'kept', time: 1, method: 'POST', path: '/v1/x'})
        initUsage()
        initUsage()
        assert.equal(get('PRAGMA user_version')?.user_version as number, SCHEMA_VERSION)
        assert.equal(all('SELECT COUNT(*) AS n FROM usage')[0]!.n as number, 1)
    })

    test('initUsage refuses a db stamped with a newer schema version', () => {
        openDatabase(':memory:')
        run(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`)
        assert.throws(() => initUsage(), /newer/)
        // refused before any writes - the db stays untouched
        assert.ok(!get(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'usage'`))
    })

    test('initUsage creates covering partial indexes at schema version 3 on fresh and upgraded dbs', () => {
        assert.equal(SCHEMA_VERSION, 3)

        openDatabase(':memory:')
        initUsage()
        assert.equal(get('PRAGMA user_version')?.user_version as number, 3)
        assert.ok(get(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'usage_time'`))
        assert.ok(get(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'usage_analytics'`))
        assert.ok(get(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'usage_provider_model'`))

        // simulate upgrading an existing v2 database that lacks the v3 indexes
        openDatabase(':memory:')
        initUsage()
        run('DROP INDEX usage_analytics')
        run('DROP INDEX usage_provider_model')
        run('PRAGMA user_version = 2')
        run(`INSERT INTO usage (request_id, time, method, path, provider, model, status)
            VALUES (?, ?, ?, ?, ?, ?, ?)`, ['v2-row', 1000, 'POST', '/v1/chat/completions', 'p1', 'm1', 200])

        initUsage()
        assert.equal(get('PRAGMA user_version')?.user_version as number, 3)
        assert.ok(get(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'usage_time'`))
        assert.ok(get(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'usage_analytics'`))
        assert.ok(get(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'usage_provider_model'`))
        assert.equal(all('SELECT COUNT(*) AS n FROM usage')[0]!.n as number, 1)
    })

    test('usage analytics queries use covering partial indexes', () => {
        openDatabase(':memory:')
        initUsage()
        const now = Date.now()
        recordUsage({
            requestId: 'qp1', time: now, method: 'POST', path: '/v1/chat/completions',
            provider: 'p1', model: 'm1', status: 200, durationMs: 100, ttftMs: 10,
            inputTokens: 10, outputTokens: 20, cachedTokens: 2,
        })

        const planDetails = (sql: string, params: SqlParam[] = []): string =>
            all(`EXPLAIN QUERY PLAN ${sql}`, params).map(r => String(r.detail)).join('\n')

        const statsUnfiltered = planDetails(
            `SELECT (time / CAST(? AS INTEGER)) * CAST(? AS INTEGER) AS bucket, provider, model,
                    COUNT(*) AS count, COALESCE(SUM(input_tokens), 0) AS in_tokens,
                    COALESCE(SUM(output_tokens), 0) AS out_tokens, COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
                    COALESCE(SUM(duration_ms), 0) AS sum_duration, COUNT(duration_ms) AS count_duration,
                    COALESCE(SUM(ttft_ms), 0) AS sum_ttft, COUNT(ttft_ms) AS count_ttft,
                    COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END), 0) AS error_count
             FROM usage WHERE (status IS NULL OR status < 400 OR status >= 500)
             GROUP BY bucket, provider, model`,
            [86_400_000, 86_400_000],
        )
        assert.match(statsUnfiltered, /COVERING INDEX usage_analytics/)

        const statsFiltered = planDetails(
            `SELECT (time / CAST(? AS INTEGER)) * CAST(? AS INTEGER) AS bucket, provider, model,
                    COUNT(*) AS count, COALESCE(SUM(input_tokens), 0) AS in_tokens,
                    COALESCE(SUM(output_tokens), 0) AS out_tokens, COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
                    COALESCE(SUM(duration_ms), 0) AS sum_duration, COUNT(duration_ms) AS count_duration,
                    COALESCE(SUM(ttft_ms), 0) AS sum_ttft, COUNT(ttft_ms) AS count_ttft,
                    COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END), 0) AS error_count
             FROM usage WHERE time >= ? AND time <= ? AND (status IS NULL OR status < 400 OR status >= 500)
             GROUP BY bucket, provider, model`,
            [86_400_000, 86_400_000, now - 86_400_000, now],
        )
        assert.match(statsFiltered, /COVERING INDEX usage_analytics/)

        const providerModelsPlan = planDetails(
            `SELECT DISTINCT provider, model
             FROM usage
             WHERE provider IS NOT NULL AND model IS NOT NULL
               AND (status IS NULL OR status < 400 OR status >= 500)
             ORDER BY provider, model`,
        )
        assert.match(providerModelsPlan, /usage_provider_model/)

        const heatmapPlan = planDetails(
            `SELECT (time / CAST(? AS INTEGER)) * CAST(? AS INTEGER) AS bucket,
                    COUNT(*) AS count, COALESCE(SUM(input_tokens), 0) AS in_tokens,
                    COALESCE(SUM(output_tokens), 0) AS out_tokens, COALESCE(SUM(cached_tokens), 0) AS cached_tokens
             FROM usage WHERE time >= ? AND time <= ? AND (status IS NULL OR status < 400 OR status >= 500)
             GROUP BY bucket ORDER BY bucket`,
            [900_000, 900_000, now - 86_400_000, now],
        )
        assert.match(heatmapPlan, /COVERING INDEX usage_analytics/)
    })

    test('loadUsageStats aggregates totals, filters, series and breakdowns', () => {
        openDatabase(':memory:')
        initUsage()
        const DAY = 86_400_000
        const base = Date.now() - 10 * DAY
        const row = (id: string, time: number, provider: string, model: string, status: number, inTok: number, outTok: number) =>
            recordUsage({
                requestId: id, time, method: 'POST', path: '/v1/chat/completions',
                provider, model, status, durationMs: 100, ttftMs: 10,
                inputTokens: inTok, outputTokens: outTok, cachedTokens: Math.floor(inTok / 10),
            })
        row('s1', base, 'p1', 'm1', 200, 10, 20)
        row('s2', base + DAY, 'p1', 'm1', 200, 30, 40)
        row('s3', base + 2 * DAY, 'p2', 'm2', 500, 50, 60)

        const stats = loadUsageStats()
        assert.equal(stats.count, 3)
        assert.equal(stats.inTokens, 90)
        assert.equal(stats.outTokens, 120)
        assert.equal(stats.cachedTokens, 9)
        assert.equal(stats.errorCount, 1)
        assert.equal(stats.avgDurationMs, 100)
        assert.equal(stats.series.length, 3)
        assert.equal(stats.byProvider.length, 2)
        assert.equal(stats.byModel.length, 2)
        assert.equal(stats.byProvider[0]!.key, 'p1')
        assert.equal(stats.byProvider[0]!.count, 2)

        assert.equal(stats.seriesByModel.length, 3)
        const sbm = (bucket: number, model: string) =>
            stats.seriesByModel.find(p => p.bucket === Math.floor(bucket / DAY) * DAY && p.model === model)
        const s1 = sbm(base, 'm1')
        assert.ok(s1)
        assert.equal(s1!.count, 1)
        assert.equal(s1!.inTokens, 10)
        assert.equal(s1!.outTokens, 20)
        assert.ok(sbm(base + DAY, 'm2') === undefined)
        const hourly = loadUsageStats({from: base, to: base + 2 * DAY})
        assert.equal(hourly.series.length, 3)
        assert.equal(hourly.seriesByModel.length, 3)

        const p1 = loadUsageStats({provider: 'p1'})
        assert.equal(p1.count, 2)
        assert.equal(p1.inTokens, 40)

        const m2 = loadUsageStats({model: 'm2'})
        assert.equal(m2.count, 1)

        const from = loadUsageStats({from: base + 2 * DAY})
        assert.equal(from.count, 1)

        const to = loadUsageStats({to: base + DAY})
        assert.equal(to.count, 2)

        const range = loadUsageStats({from: base + DAY, to: base + DAY})
        assert.equal(range.count, 1)

        const fromAndProvider = loadUsageStats({from: base, provider: 'p2'})
        assert.equal(fromAndProvider.count, 1)

        // All-time provider/model pairs ignore every filter, so the filter
        // menus can't shrink the list a selection was made from.
        const pairKey = (p: {provider: string, model: string}) => `${p.provider}/${p.model}`
        assert.deepEqual(stats.providerModels.map(pairKey), ['p1/m1', 'p2/m2'])
        assert.deepEqual(p1.providerModels.map(pairKey), ['p1/m1', 'p2/m2'])
        assert.deepEqual(fromAndProvider.providerModels.map(pairKey), ['p1/m1', 'p2/m2'])
    })

    test('loadUsageStats merges series beyond 45 buckets', () => {
        openDatabase(':memory:')
        initUsage()
        const DAY = 86_400_000
        const base = Math.floor((Date.now() - 150 * DAY) / DAY) * DAY + 4 * 3_600_000 // day-aligned mid-day
        const row = (id: string, time: number, provider: string, model: string, status: number, inTok: number, outTok: number) =>
            recordUsage({
                requestId: id, time, method: 'POST', path: '/v1/chat/completions',
                provider, model, status, durationMs: 100, ttftMs: 10,
                inputTokens: inTok, outputTokens: outTok, cachedTokens: 0,
            })
        // 120 daily rows across two models, alternating so each model has 60 buckets
        for (let d = 0; d < 120; d++) {
            row(`m${d}`, base + d * DAY, 'p1', d % 2 === 0 ? 'mA' : 'mB', 200, 10, 20)
        }

        const stats = loadUsageStats({from: base - DAY, to: base + 121 * DAY})
        // 120 daily buckets -> group size = ceil(120/45) = 3 -> 40 groups
        assert.equal(stats.series.length, 40)
        assert.equal(stats.series.length, Math.ceil(120 / Math.ceil(120 / 45)))
        // bucket = first member of the group
        assert.equal(stats.series[0]!.bucket, Math.floor(base / DAY) * DAY)
        assert.equal(stats.series[1]!.bucket, Math.floor((base + 3 * DAY) / DAY) * DAY)
        assert.equal(stats.series.reduce((n, b) => n + b.count, 0), 120)
        assert.equal(stats.series.reduce((n, b) => n + b.inTokens, 0), 1200)
        assert.equal(stats.series.reduce((n, b) => n + b.outTokens, 0), 2400)
        assert.equal(stats.seriesByModel.length, 80)
        const pt = (bucket: number, model: string) =>
            stats.seriesByModel.find(p => p.bucket === bucket && p.model === model)
        const g0mA = pt(stats.series[0]!.bucket, 'mA')
        assert.ok(g0mA)
        assert.equal(g0mA!.count, 2)
        assert.equal(g0mA!.inTokens, 20)
        const g0mB = pt(stats.series[0]!.bucket, 'mB')
        assert.ok(g0mB)
        assert.equal(g0mB!.count, 1)
        assert.equal(g0mB!.inTokens, 10)
        assert.equal(stats.seriesByModel.reduce((n, p) => n + p.count, 0), 120)
        const small = loadUsageStats({from: base - DAY, to: base + 2 * DAY})
        assert.equal(small.series.length, 3)
    })

    test('loadUsageStats excludes 4xx responses but keeps null statuses and 5xx', () => {
        openDatabase(':memory:')
        initUsage()
        const DAY = 86_400_000
        const base = Math.floor(Date.now() / DAY) * DAY
        const row = (id: string, time: number, provider: string, model: string, status: number | undefined, inTok: number, outTok: number) =>
            recordUsage({
                requestId: id, time, method: 'POST', path: '/v1/chat/completions',
                provider, model, status, durationMs: 100, ttftMs: 10,
                inputTokens: inTok, outputTokens: outTok, cachedTokens: 0,
            })
        row('ok1', base, 'p1', 'm1', 200, 10, 20)
        row('nf1', base + DAY, 'p1', 'm2', 404, 10, 20)
        row('bad', base + DAY + 1, 'p1', 'm2', 401, 10, 20)
        row('err', base + 2 * DAY, 'p1', 'm1', 500, 10, 20)
        row('null', base + 3 * DAY, 'p1', 'm1', undefined, 10, 20)

        const stats = loadUsageStats({from: base - DAY, to: base + 4 * DAY})
        assert.equal(stats.count, 3)
        assert.equal(stats.inTokens, 30)
        assert.equal(stats.errorCount, 1)
        assert.equal(stats.series.length, 3)
        assert.equal(stats.byModel.length, 1)
        assert.equal(stats.seriesByModel.length, 3)
        // m2 only ever appeared on 4xx rows, so it is not a filter option
        assert.deepEqual(stats.providerModels.map(p => `${p.provider}/${p.model}`), ['p1/m1'])
    })

    const DAY_MS = 86_400_000

    // Oracle for the SQL bucketing.
    const localMidnight = (ms: number): number => {
        const offset = new Date(ms).getTimezoneOffset() * 60_000
        return Math.floor((ms - offset) / DAY_MS) * DAY_MS + offset
    }

    const todayLocalMidnight = (): number => localMidnight(Date.now())

    const seedHeatRow = (id: string, time: number, provider: string, model: string, status: number, inTok: number, outTok: number, cachedTok = 0) =>
        recordUsage({
            requestId: id, time, method: 'POST', path: '/v1/chat/completions',
            provider, model, status, durationMs: 100, ttftMs: 10,
            inputTokens: inTok, outputTokens: outTok, cachedTokens: cachedTok,
        })

    test('loadUsageHeatmap buckets rows by local calendar day, SQL-side', () => {
        openDatabase(':memory:')
        initUsage()
        const today = todayLocalMidnight()
        // rows straddle every local-day boundary: last ms of yesterday, exact
        // midnight, mid-day, and last ms of today
        seedHeatRow('y-end', today - 1, 'p1', 'm1', 200, 1, 2, 0)
        seedHeatRow('t-start', today, 'p1', 'm1', 200, 10, 20, 1)
        seedHeatRow('t-noon', today + 12 * 3_600_000, 'p2', 'm2', 200, 30, 40, 3)
        seedHeatRow('t-4xx', today + 3_600_000, 'p1', 'm1', 404, 100, 200)
        seedHeatRow('t-end', today + DAY_MS - 1, 'p1', 'm1', 200, 5, 6)

        const heatmap = loadUsageHeatmap()
        // only the two days holding rows - no zero-filled gaps in between
        assert.equal(heatmap.length, 2)
        assert.equal(heatmap[0]!.bucket, localMidnight(today - 1))
        assert.equal(heatmap[0]!.count, 1)
        assert.equal(heatmap[0]!.inTokens, 1)
        assert.equal(heatmap[0]!.outTokens, 2)
        assert.equal(heatmap[0]!.cachedTokens, 0)
        assert.equal(heatmap[1]!.bucket, today)
        assert.equal(heatmap[1]!.count, 3)
        assert.equal(heatmap[1]!.inTokens, 45)
        assert.equal(heatmap[1]!.outTokens, 66)
        assert.equal(heatmap[1]!.cachedTokens, 4)
    })

    test('loadUsageHeatmap honors from/to, provider and model filters', () => {
        openDatabase(':memory:')
        initUsage()
        const today = todayLocalMidnight()
        seedHeatRow('y1', today - 1, 'p1', 'm1', 200, 1, 2)
        seedHeatRow('t1', today, 'p1', 'm1', 200, 10, 20)
        seedHeatRow('t2', today + 12 * 3_600_000, 'p2', 'm2', 200, 30, 40)
        seedHeatRow('n1', today + DAY_MS + 3_600_000, 'p1', 'm2', 200, 50, 60)

        const range = loadUsageHeatmap({from: today, to: today + DAY_MS - 1})
        assert.deepEqual(range.map(b => b.bucket), [today])
        assert.equal(range[0]!.count, 2)

        const byProvider = loadUsageHeatmap({provider: 'p2'})
        assert.deepEqual(byProvider.map(b => b.bucket), [today])
        assert.equal(byProvider[0]!.count, 1)
        assert.equal(byProvider[0]!.inTokens, 30)

        // m1 rows live on both earlier days; the day gap stays sparse
        const byModel = loadUsageHeatmap({model: 'm1'})
        assert.deepEqual(byModel.map(b => b.bucket), [localMidnight(today - 1), today])
        assert.equal(byModel[0]!.count, 1)
        assert.equal(byModel[1]!.count, 1)

        const combined = loadUsageHeatmap({from: today, provider: 'p1', model: 'm1'})
        assert.deepEqual(combined.map(b => b.bucket), [today])
        assert.equal(combined[0]!.inTokens, 10)
    })

    test('loadUsageStats handles empty results, null durations, and null vs literal unknown keys', () => {
        openDatabase(':memory:')
        initUsage()

        // empty database returns zeroes without NaN
        const empty = loadUsageStats()
        assert.equal(empty.count, 0)
        assert.equal(empty.avgDurationMs, 0)
        assert.equal(empty.avgTtftMs, 0)
        assert.equal(empty.errorCount, 0)
        assert.deepEqual(empty.series, [])
        assert.deepEqual(empty.seriesByModel, [])
        assert.deepEqual(empty.byProvider, [])
        assert.deepEqual(empty.byModel, [])
        assert.deepEqual(empty.providerModels, [])

        const base = Math.floor(Date.now() / DAY_MS) * DAY_MS + 3_600_000
        // all-NULL duration/ttft rows
        recordUsage({
            requestId: 'n1', time: base, method: 'POST', path: '/v1/chat/completions',
            status: 200, inputTokens: 10, outputTokens: 20,
        })
        const allNull = loadUsageStats()
        assert.equal(allNull.count, 1)
        assert.equal(allNull.avgDurationMs, 0)
        assert.equal(allNull.avgTtftMs, 0)

        // add literal '(unknown)' provider/model, another provider with same model,
        // a 4xx (excluded) and a 5xx (included in errorCount), with selective durations
        recordUsage({
            requestId: 'u1', time: base + 1000, method: 'POST', path: '/v1/chat/completions',
            provider: '(unknown)', model: '(unknown)', status: 200,
            durationMs: 100, ttftMs: 10, inputTokens: 5, outputTokens: 6,
        })
        recordUsage({
            requestId: 'p1m1', time: base + 2000, method: 'POST', path: '/v1/chat/completions',
            provider: 'p1', model: 'm1', status: 502,
            durationMs: 200, ttftMs: 30, inputTokens: 7, outputTokens: 8,
        })
        recordUsage({
            requestId: 'p2m1', time: base + 3000, method: 'POST', path: '/v1/chat/completions',
            provider: 'p2', model: 'm1', status: undefined,
            inputTokens: 3, outputTokens: 4,
        })
        recordUsage({
            requestId: '4xx', time: base + 4000, method: 'POST', path: '/v1/chat/completions',
            provider: 'p1', model: 'm1', status: 429,
            durationMs: 9999, ttftMs: 9999, inputTokens: 100, outputTokens: 100,
        })

        const stats = loadUsageStats()
        assert.equal(stats.count, 4)
        assert.equal(stats.errorCount, 1)
        // averages ignore NULL rows: (100 + 200) / 2 = 150, (10 + 30) / 2 = 20
        assert.equal(stats.avgDurationMs, 150)
        assert.equal(stats.avgTtftMs, 20)

        // NULL and literal '(unknown)' stay distinct in byProvider and byModel
        const unknownProviders = stats.byProvider.filter(g => g.key === '(unknown)')
        assert.equal(unknownProviders.length, 2)
        assert.deepEqual(unknownProviders.map(g => g.inTokens).sort((a, b) => a - b), [5, 10])

        const unknownModels = stats.byModel.filter(g => g.key === '(unknown)')
        assert.equal(unknownModels.length, 2)
        assert.deepEqual(unknownModels.map(g => g.inTokens).sort((a, b) => a - b), [5, 10])

        // seriesByModel merges NULL with '(unknown)' and merges same model across providers
        assert.equal(stats.series.length, 1)
        assert.equal(stats.seriesByModel.length, 2)
        assert.deepEqual(stats.seriesByModel.map(p => p.model), ['(unknown)', 'm1'])
        assert.equal(stats.seriesByModel[0]!.count, 2)
        assert.equal(stats.seriesByModel[0]!.inTokens, 15)
        assert.equal(stats.seriesByModel[1]!.count, 2)
        assert.equal(stats.seriesByModel[1]!.inTokens, 10)
    })
}

if (available) {
    sqlTests()
} else {
    test('SQL suite requires a build with node:sqlite', () => {
        assert.ok(true)
    })
}
