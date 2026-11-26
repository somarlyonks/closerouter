// End-to-end log capture tests: POST a /v1 request through a real server +
// mock backend, then verify the completed request landed in the usage DB and is
// served by the authenticated GET /logs history + /logs/<id> detail endpoints.
//
// These need a working node:sqlite, so they are skipped (with a placeholder)
// where the runtime has none.

import {test} from 'node:test'
import assert from 'node:assert/strict'
import type {IncomingMessage, Server, ServerResponse} from 'http'
import {createServer} from 'http'
import {sqliteAvailable, openDatabase} from '../lib/db'
import {initUsage, recordUsage} from '../lib/server/logs/db'
import {startServer} from '../lib/server'
import type {ModelConfig, RuntimeConfig} from '../lib/config'
import {getFreePort} from './helpers'

const available = sqliteAvailable()

interface Backend {
    baseUrl: string
    close: () => Promise<void>
}

function startBackend (handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<Backend> {
    const server = createServer(handler)
    return new Promise((resolve, reject) => {
        server.on('error', reject)
        server.listen(0, '127.0.0.1', () => {
            const port = (server.address() as {port: number}).port
            resolve({
                baseUrl: `http://127.0.0.1:${port}`,
                close: () => new Promise<void>(r => server.close(() => r())),
            })
        })
    })
}

function listen (server: Server): Promise<number> {
    return new Promise(resolve => server.on('listening', () => resolve((server.address() as {port: number}).port)))
}

async function configFor (backend: string, alias: Record<string, string> = {}): Promise<RuntimeConfig> {
    const models: ModelConfig[] = [{id: 'm'}]
    return {
        port: await getFreePort(),
        key: 'logkey',
        dbPath: ':memory:',
        retentionDays: 7,
        alias,
        providers: {
            p: {base_url: backend, api_key: 'bk', models},
        },
    }
}

interface HistoryEntry {
    id: number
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
    inputTokens?: number
    outputTokens?: number
    cachedTokens?: number
}

const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 25))

/** logMiddleware writes the row from the response 'close' handler, which may
 *  run after the client's last byte arrives, so history reads wait for it
 *  instead of assuming the insert already happened. */
async function waitForEntry (port: number, key: string, match: (entry: HistoryEntry) => boolean): Promise<HistoryEntry> {
    const deadline = Date.now() + 2000
    for (;;) {
        const found = (await fetchHistory(port, key)).find(match)
        if (found !== undefined) return found
        if (Date.now() >= deadline) throw new Error('history row was not persisted in time')
        await settle()
    }
}

async function fetchHistory (port: number, key: string): Promise<HistoryEntry[]> {
    const res = await fetch(`http://127.0.0.1:${port}/logs`, {
        headers: {accept: 'application/json', authorization: `Bearer ${key}`},
    })
    assert.equal(res.status, 200)
    const payload = await res.json() as {entries: HistoryEntry[]}
    return payload.entries
}

async function fetchHistoryPage (port: number, key: string, query: string): Promise<{entries: HistoryEntry[], total: number}> {
    const res = await fetch(`http://127.0.0.1:${port}/logs${query ? `?${query}` : ''}`, {
        headers: {accept: 'application/json', authorization: `Bearer ${key}`},
    })
    assert.equal(res.status, 200)
    return res.json() as Promise<{entries: HistoryEntry[], total: number}>
}

async function fetchDetail (port: number, key: string, id: number): Promise<{requestBody?: string, responseBody?: string}> {
    const res = await fetch(`http://127.0.0.1:${port}/logs/${id}`, {
        headers: {accept: 'application/json', authorization: `Bearer ${key}`},
    })
    assert.equal(res.status, 200)
    return res.json() as Promise<{requestBody?: string, responseBody?: string}>
}

function integrationTests (): void {
    test('chat completion bodies are captured and served by history/detail', async () => {
        const backend = await startBackend((_req, res) => {
            res.writeHead(200, {'content-type': 'text/event-stream'})
            res.write('data: {"choices":[]}\n\n')
            setTimeout(() => {
                res.write('data: [DONE]\n\n')
                res.end()
            }, 5)
        })
        openDatabase(':memory:')
        initUsage()
        const {server} = startServer(await configFor(backend.baseUrl))
        const port = await listen(server)
        try {
            const body = JSON.stringify({model: 'p/m', messages: []})
            const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'authorization': 'Bearer logkey',
                    'x-client-request-id': 'client-abc-123',
                },
                body,
            })
            assert.equal(res.status, 200)
            assert.equal(res.headers.get('x-closerouter-request-id'), 'client-abc-123')
            await res.text()

            const entry = await waitForEntry(port, 'logkey', e => e.requestId === 'client-abc-123')
            assert.equal(entry.method, 'POST')
            assert.equal(entry.path, '/v1/chat/completions')
            assert.ok(entry.provider === 'p', 'provider is p')
            assert.ok(entry.model === 'm', 'model is m')
            assert.ok(entry.status === 200, 'status is 200')
            assert.ok(typeof entry.durationMs === 'number', 'durationMs is a number')
            assert.ok((entry.ttftMs ?? 0) >= 0)

            const detail = await fetchDetail(port, 'logkey', entry.id)
            assert.ok(detail.requestBody === body, 'request body is captured verbatim')
            assert.match(detail.responseBody ?? '', /data: \{"choices":\[\]\}/)
        } finally {
            await new Promise<void>(r => server.close(() => r()))
            await backend.close()
        }
    })

    test('the recorded model is normalized through the config alias map', async () => {
        const backend = await startBackend((_req, res) => {
            res.writeHead(200, {'content-type': 'application/json'})
            res.end(JSON.stringify({id: 'x', choices: [], usage: {prompt_tokens: 1, completion_tokens: 2}}))
        })
        openDatabase(':memory:')
        initUsage()
        const {server} = startServer(await configFor(backend.baseUrl, {'p/m': 'canonical-m'}))
        const port = await listen(server)
        try {
            const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
                method: 'POST',
                headers: {'authorization': 'Bearer logkey', 'content-type': 'application/json'},
                body: JSON.stringify({model: 'p/m', messages: []}),
            })
            assert.equal(res.status, 200)
            await res.text()

            const entry = await waitForEntry(port, 'logkey', e => e.method === 'POST')
            assert.ok(entry.provider === 'p', 'provider is untouched')
            assert.ok(entry.model === 'canonical-m', 'model is rewritten through the alias')
        } finally {
            await new Promise<void>(r => server.close(() => r()))
            await backend.close()
        }
    })

    test('POST /logs stores a posted row and serves it back', async () => {
        openDatabase(':memory:')
        initUsage()
        const {server} = startServer(await configFor('http://127.0.0.1:1'))
        const port = await listen(server)
        try {
            const res = await fetch(`http://127.0.0.1:${port}/logs`, {
                method: 'POST',
                headers: {'content-type': 'application/json', 'authorization': 'Bearer logkey'},
                body: JSON.stringify({
                    requestId: 'posted-1',
                    time: Date.now(),
                    method: 'POST',
                    path: '/v1/chat/completions',
                    provider: 'p',
                    model: 'canonical-m',
                    status: 200,
                    inputTokens: 3,
                }),
            })
            assert.equal(res.status, 201)
            assert.deepEqual(await res.json(), {ok: true})

            const entry = await waitForEntry(port, 'logkey', e => e.requestId === 'posted-1')
            assert.equal(entry.model, 'canonical-m', 'the owner stores a posted row verbatim')
            assert.equal(entry.inputTokens, 3)
        } finally {
            await new Promise<void>(r => server.close(() => r()))
        }
    })

    test('GET /logs pages newest-first and filters server-side', async () => {
        openDatabase(':memory:')
        initUsage()
        for (let i = 1; i <= 5; i++) {
            recordUsage({
                requestId: `r${i}`,
                time: Date.now(),
                method: 'POST',
                path: '/v1/chat/completions',
                provider: i % 2 === 0 ? 'beta' : 'alpha',
                model: 'm',
            })
        }
        const {server} = startServer(await configFor('http://127.0.0.1:1'))
        const port = await listen(server)
        try {
            const page = await fetchHistoryPage(port, 'logkey', 'limit=2&offset=0')
            assert.equal(page.total, 5)
            assert.deepEqual(page.entries.map(e => e.requestId), ['r4', 'r5'])

            const second = await fetchHistoryPage(port, 'logkey', 'limit=2&offset=2')
            assert.deepEqual(second.entries.map(e => e.requestId), ['r2', 'r3'])

            const filtered = await fetchHistoryPage(port, 'logkey', 'q=beta')
            assert.equal(filtered.total, 2)
            assert.deepEqual(filtered.entries.map(e => e.requestId), ['r2', 'r4'])

            // no params keeps the pre-pagination contract: last 500, plus a total
            const all = await fetchHistoryPage(port, 'logkey', '')
            assert.equal(all.total, 5)
            assert.deepEqual(all.entries.map(e => e.requestId), ['r1', 'r2', 'r3', 'r4', 'r5'])

            // a non-numeric page bound is ignored instead of failing the request
            const ignored = await fetchHistoryPage(port, 'logkey', 'limit=abc&offset=abc')
            assert.deepEqual(ignored.entries.map(e => e.requestId), ['r1', 'r2', 'r3', 'r4', 'r5'])
        } finally {
            await new Promise<void>(r => server.close(() => r()))
        }
    })

    test('responses stream usage is captured and recorded in logs', async () => {
        const backend = await startBackend((_req, res) => {
            res.writeHead(200, {'content-type': 'text/event-stream'})
            res.write('event: response.output_text.delta\n')
            res.write('data: {"delta":"hi"}\n\n')
            setTimeout(() => {
                res.write('event: response.completed\n')
                res.write('data: {"type":"response.completed","id":"resp_1","status":"completed","output":[],"usage":{"input_tokens":125,"input_tokens_details":{"cached_tokens":100},"output_tokens":45,"total_tokens":170}}\n\n')
                res.end()
            }, 5)
        })
        openDatabase(':memory:')
        initUsage()
        const {server} = startServer(await configFor(backend.baseUrl))
        const port = await listen(server)
        try {
            const res = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'authorization': 'Bearer logkey',
                },
                body: JSON.stringify({model: 'p/m', stream: true, input: 'hi'}),
            })
            assert.equal(res.status, 200)
            await res.text()

            const entry = await waitForEntry(port, 'logkey', e => e.path === '/v1/responses')
            assert.ok(entry.status === 200, 'status is 200')
            assert.ok(entry.inputTokens === 125, 'inputTokens is 125')
            assert.ok(entry.outputTokens === 45, 'outputTokens is 45')
            assert.ok(entry.cachedTokens === 100, 'cachedTokens is 100')

            const detail = await fetchDetail(port, 'logkey', entry.id)
            assert.match(detail.responseBody ?? '', /response\.completed/)
        } finally {
            await new Promise<void>(r => server.close(() => r()))
            await backend.close()
        }
    })

    test('GET /usage serves filtered stats with the optional heatmap', async () => {
        openDatabase(':memory:')
        initUsage()
        const now = new Date()
        const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
        const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime()
        const row = (id: string, time: number, provider: string, model: string, status: number, inTok: number, outTok: number) =>
            recordUsage({
                requestId: id, time, method: 'POST', path: '/v1/chat/completions',
                provider, model, status, inputTokens: inTok, outputTokens: outTok,
            })
        row('u0', today - 1000, 'p', 'm', 200, 7, 8)
        row('u1', today + 1000, 'p', 'm', 200, 10, 20)
        row('u2', today + 2000, 'p', 'm', 200, 5, 6)
        row('u3', today + 3000, 'q', 'n', 404, 100, 200)
        row('u4', today + 4000, 'q', 'n', 500, 1, 2)
        row('u5', tomorrow + 1000, 'p', 'm', 200, 3, 4)

        const {server} = startServer(await configFor('http://127.0.0.1:1'))
        const port = await listen(server)
        const usage = (query: string) => fetch(`http://127.0.0.1:${port}/usage${query}`, {
            headers: {authorization: 'Bearer logkey'},
        })
        try {
            const allRes = await usage('')
            assert.equal(allRes.status, 200)
            const all = await allRes.json() as {
                count: number
                inTokens: number
                errorCount: number
                providerModels: Array<{provider: string, model: string}>
                heatmap?: unknown
            }
            assert.equal(all.count, 5, '4xx rows are excluded from usage stats')
            assert.equal(all.inTokens, 26)
            assert.equal(all.errorCount, 1)
            assert.equal(all.heatmap, undefined, 'the heatmap is opt-in')
            assert.deepEqual(all.providerModels.map(p => `${p.provider}/${p.model}`), ['p/m', 'q/n'])

            const filteredRes = await usage(`?from=${today}&to=${tomorrow - 1}&provider=p&heatmap=1`)
            assert.equal(filteredRes.status, 200)
            const filtered = await filteredRes.json() as {
                count: number
                inTokens: number
                heatmap?: Array<{bucket: number, count: number}>
            }
            assert.equal(filtered.count, 2)
            assert.equal(filtered.inTokens, 15)
            assert.equal(filtered.heatmap?.length, 1)
            assert.equal(filtered.heatmap?.[0]?.bucket, today)
            assert.equal(filtered.heatmap?.[0]?.count, 2)

            // a non-numeric bound is ignored instead of narrowing the range to nothing
            const ignored = await (await usage('?from=abc')).json() as {count: number}
            assert.equal(ignored.count, 5)
        } finally {
            await new Promise<void>(r => server.close(() => r()))
        }
    })
}

if (available) {
    integrationTests()
} else {
    test('logs integration suite requires a build with node:sqlite', () => {
        // Placeholder so `npm test` reports a visible skip instead of nothing.
    })
}
