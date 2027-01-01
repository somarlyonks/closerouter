import {test} from 'node:test'
import assert from 'node:assert/strict'
import {dirname, join} from 'path'
import {hashConfig, loadConfig} from '../lib/config'
import {getFreePort, startCrServer, startMockBackend, writeTempConfig} from './helpers'

const API_KEY = 'sk-test'

async function setup (): Promise<{
    port: number
    path: string
    cleanup: () => Promise<void>
    close: () => Promise<void>
}> {
    const port = await getFreePort()
    const {path, cleanup} = await writeTempConfig({
        port,
        key: API_KEY,
        providers: {p: {base_url: 'http://127.0.0.1:1', api_key: 'bk', models: []}},
    })
    const srv = await startCrServer(loadConfig(path))
    return {
        port: srv.port,
        path,
        cleanup,
        close: async () => {
            await srv.close()
            await cleanup()
        },
    }
}

test('PUT /config updates the /status config hash to the submitted document', async () => {
    const s = await setup()
    try {
        const body = JSON.stringify({
            port: s.port,
            key: API_KEY,
            providers: {p: {base_url: 'http://127.0.0.1:1', api_key: 'new-key', models: []}},
        })
        const put = await fetch(`http://127.0.0.1:${s.port}/config`, {
            method: 'PUT',
            headers: {'content-type': 'application/json', 'authorization': `Bearer ${API_KEY}`},
            body,
        })
        assert.equal(put.status, 200)
        const status = await fetch(`http://127.0.0.1:${s.port}/status`)
        const json = await status.json() as {config?: string}
        assert.equal(json.config, hashConfig(body))
    } finally {
        await s.close()
    }
})

test('PUT /config names the boot-only fields that need a restart', async () => {
    const s = await setup()
    try {
        const put = (body: unknown): Promise<Response> => fetch(`http://127.0.0.1:${s.port}/config`, {
            method: 'PUT',
            headers: {'content-type': 'application/json', 'authorization': `Bearer ${API_KEY}`},
            body: JSON.stringify(body),
        })
        const hotOnly = await put({
            port: s.port,
            key: API_KEY,
            providers: {p: {base_url: 'http://127.0.0.1:1', api_key: 'new-key', models: []}},
        })
        assert.equal(hotOnly.status, 200)
        const applied = await hotOnly.json() as {restartRequired?: string[]}
        assert.deepEqual(applied.restartRequired, [], 'providers and key apply without a restart')

        const bootOnlyBody = {
            port: s.port + 1,
            key: API_KEY,
            retentionDays: 3,
            providers: {p: {base_url: 'http://127.0.0.1:1', api_key: 'new-key', models: []}},
        }
        const bootOnly = await put(bootOnlyBody)
        assert.equal(bootOnly.status, 200)
        const pending = await bootOnly.json() as {restartRequired?: string[]}
        assert.deepEqual(pending.restartRequired, ['port', 'retentionDays'])

        const repeated = await put(bootOnlyBody)
        const stillPending = await repeated.json() as {restartRequired?: string[]}
        assert.deepEqual(stillPending.restartRequired, ['port', 'retentionDays'], 'a restart-only change stays pending until the restart happens')
    } finally {
        await s.close()
    }
})

test('GET /config always answers JSON and requires authentication', async () => {
    const s = await setup()
    try {
        const anonymous = await fetch(`http://127.0.0.1:${s.port}/config`)
        assert.equal(anonymous.status, 401, 'no HTML console: the config is a JSON API only')
        assert.match(anonymous.headers.get('content-type') ?? '', /application\/json/)

        const res = await fetch(`http://127.0.0.1:${s.port}/config`, {
            headers: {authorization: `Bearer ${API_KEY}`, accept: 'text/html'},
        })
        assert.equal(res.status, 200)
        assert.match(res.headers.get('content-type') ?? '', /application\/json/)
        const json = await res.json() as {port: number}
        assert.equal(json.port, s.port)
    } finally {
        await s.close()
    }
})

test('GET /config with accept json returns the running config without provider secrets', async () => {
    const s = await setup()
    try {
        const res = await fetch(`http://127.0.0.1:${s.port}/config`, {
            headers: {authorization: `Bearer ${API_KEY}`, accept: 'application/json'},
        })
        assert.equal(res.status, 200)
        assert.equal(res.headers.get('content-type'), 'application/json')
        const text = await res.text()
        const json = JSON.parse(text) as {port: number, key: string, db: string | false, retentionDays: number, alias: Record<string, string>, providers: {p: Record<string, unknown>}}
        assert.equal(json.key, API_KEY)
        assert.equal(json.db, join(dirname(s.path), 'closerouter.db'), 'db exposes the resolved dbPath')
        assert.equal(json.retentionDays, 7)
        assert.deepEqual(json.alias, {})
        assert.ok(json.providers.p, 'response includes the provider')
        assert.ok(!('api_key' in json.providers.p), 'provider api_key is omitted')
        assert.ok(!text.includes('bk'), 'stored secrets do not appear in the response')
    } finally {
        await s.close()
    }
})

test('GET /config exposes the alias map with lowercased keys', async () => {
    const port = await getFreePort()
    const {path, cleanup} = await writeTempConfig({
        port,
        key: API_KEY,
        alias: {'SCNet/DeepSeek-V4.1-Flash': 'deepseek-v4.1-flash'},
        providers: {p: {base_url: 'http://127.0.0.1:1', api_key: 'bk', models: []}},
    })
    const srv = await startCrServer(loadConfig(path))
    try {
        const res = await fetch(`http://127.0.0.1:${srv.port}/config`, {
            headers: {authorization: `Bearer ${API_KEY}`, accept: 'application/json'},
        })
        assert.equal(res.status, 200)
        const json = await res.json() as {alias: Record<string, string>}
        assert.deepEqual(json.alias, {'scnet/deepseek-v4.1-flash': 'deepseek-v4.1-flash'})
    } finally {
        await srv.close()
        await cleanup()
    }
})

test('PUT /config applies the alias map to the running config', async () => {
    const s = await setup()
    try {
        const res = await fetch(`http://127.0.0.1:${s.port}/config`, {
            method: 'PUT',
            headers: {'authorization': `Bearer ${API_KEY}`, 'content-type': 'application/json'},
            body: JSON.stringify({
                port: s.port,
                key: API_KEY,
                alias: {'Ark/DeepSeek-V4.1-Flash': 'deepseek-v4.1-flash'},
                providers: {p: {base_url: 'http://127.0.0.1:1', api_key: 'bk', models: []}},
            }),
        })
        assert.equal(res.status, 200)
        const json = await res.json() as {alias: Record<string, string>}
        assert.deepEqual(json.alias, {'ark/deepseek-v4.1-flash': 'deepseek-v4.1-flash'})
    } finally {
        await s.close()
    }
})

test('PUT /config ignores an alias key without a provider prefix', async () => {
    const s = await setup()
    try {
        const res = await fetch(`http://127.0.0.1:${s.port}/config`, {
            method: 'PUT',
            headers: {'authorization': `Bearer ${API_KEY}`, 'content-type': 'application/json'},
            body: JSON.stringify({
                port: s.port,
                key: API_KEY,
                alias: {'deepseek-v4.1-flash': 'canonical'},
                providers: {p: {base_url: 'http://127.0.0.1:1', api_key: 'bk', models: []}},
            }),
        })
        assert.equal(res.status, 200)
        const json = await res.json() as {alias: Record<string, string>}
        assert.deepEqual(json.alias, {}, 'malformed entries are dropped instead of failing the config')
    } finally {
        await s.close()
    }
})

test('GET /config exposes db: false so a client can tell persistence is off', async () => {
    const port = await getFreePort()
    const {path, cleanup} = await writeTempConfig({
        port,
        key: API_KEY,
        db: false,
        providers: {p: {base_url: 'http://127.0.0.1:1', api_key: 'bk', models: []}},
    })
    const srv = await startCrServer(loadConfig(path))
    try {
        const res = await fetch(`http://127.0.0.1:${srv.port}/config`, {
            headers: {authorization: `Bearer ${API_KEY}`, accept: 'application/json'},
        })
        const json = await res.json() as {db: string | false}
        assert.equal(json.db, false)
    } finally {
        await srv.close()
        await cleanup()
    }
})

test('PUT /config keeps stored provider secrets when the api_key is omitted or blank', async () => {
    const backend = await startMockBackend()
    const port = await getFreePort()
    const {path, cleanup} = await writeTempConfig({
        port,
        key: API_KEY,
        providers: {p: {base_url: backend.baseUrl, api_key: 'sk-stored-secret', models: []}},
    })
    const srv = await startCrServer(loadConfig(path))
    const put = (providers: Record<string, unknown>) => fetch(`http://127.0.0.1:${srv.port}/config`, {
        method: 'PUT',
        headers: {'authorization': `Bearer ${API_KEY}`, 'content-type': 'application/json'},
        body: JSON.stringify({key: API_KEY, providers}),
    })
    const usedKey = async () => {
        await fetch(`http://127.0.0.1:${srv.port}/v1/models`, {headers: {authorization: `Bearer ${API_KEY}`}})
        return backend.requests.at(-1)?.headers.authorization
    }
    try {
        // baseline: the stored secret reaches the upstream before any PUT
        assert.equal(await usedKey(), 'Bearer sk-stored-secret')

        const omitted = await put({p: {base_url: backend.baseUrl, models: []}})
        assert.equal(omitted.status, 200)
        const text = await omitted.text()
        assert.ok(!text.includes('sk-stored-secret'), 'PUT response echoes no secrets')
        const json = JSON.parse(text) as {providers: {p: Record<string, unknown>}}
        assert.ok(!('api_key' in json.providers.p), 'PUT response omits api_key')
        assert.equal(await usedKey(), 'Bearer sk-stored-secret')

        const blanked = await put({p: {base_url: backend.baseUrl, api_key: '', models: []}})
        assert.equal(blanked.status, 200)
        assert.equal(await usedKey(), 'Bearer sk-stored-secret')

        const rotated = await put({p: {base_url: backend.baseUrl, api_key: 'sk-rotated', models: []}})
        assert.equal(rotated.status, 200)
        assert.equal(await usedKey(), 'Bearer sk-rotated')
    } finally {
        await srv.close()
        await backend.close()
        await cleanup()
    }
})

test('PUT /config still requires an api_key for new providers', async () => {
    const s = await setup()
    try {
        const res = await fetch(`http://127.0.0.1:${s.port}/config`, {
            method: 'PUT',
            headers: {'authorization': `Bearer ${API_KEY}`, 'content-type': 'application/json'},
            body: JSON.stringify({
                providers: {
                    p: {base_url: 'http://127.0.0.1:1', models: []}, // known: omitted key is preserved
                    q: {base_url: 'http://127.0.0.1:2', models: []}, // unknown: still needs a key
                },
            }),
        })
        assert.equal(res.status, 400)
        const json = await res.json() as {error: {message: string}}
        assert.match(json.error.message, /api_key/)
    } finally {
        await s.close()
    }
})

test('PUT /config requires an explicit api_key when a provider base_url changes', async () => {
    const original = await startMockBackend()
    const attacker = await startMockBackend()
    const port = await getFreePort()
    const {path, cleanup} = await writeTempConfig({
        port,
        key: API_KEY,
        providers: {p: {base_url: `${original.baseUrl}/v1`, api_key: 'sk-stored-secret', models: []}},
    })
    const srv = await startCrServer(loadConfig(path))
    const put = (provider: Record<string, unknown>) => fetch(`http://127.0.0.1:${srv.port}/config`, {
        method: 'PUT',
        headers: {'authorization': `Bearer ${API_KEY}`, 'content-type': 'application/json'},
        body: JSON.stringify({key: API_KEY, providers: {p: provider}}),
    })
    const origUrl = new URL(`${original.baseUrl}/v1`)
    const changedUrls = [
        `${attacker.baseUrl}/v1`, // different port
        `http://localhost:${origUrl.port}/v1`, // different host
        `https://127.0.0.1:${origUrl.port}/v1`, // different scheme
        `${original.baseUrl}/v2`, // different path
        `${original.baseUrl}/v1?leak=1`, // different query string
    ]
    try {
        for (const base_url of changedUrls) {
            for (const provider of [{base_url, models: []}, {base_url, api_key: '', models: []}]) {
                const res = await put(provider)
                assert.equal(res.status, 400, `expected 400 for changed base_url ${base_url}`)
                const json = await res.json() as {error: {message: string}}
                assert.match(json.error.message, /api_key/)
            }
        }

        // The stored secret must never have been redirected to the attacker backend.
        await fetch(`http://127.0.0.1:${srv.port}/v1/models`, {headers: {authorization: `Bearer ${API_KEY}`}})
        assert.equal(attacker.requests.length, 0)
        assert.equal(original.requests.at(-1)?.headers.authorization, 'Bearer sk-stored-secret')

        // Supplying a new api_key alongside a changed base_url succeeds and uses the new key.
        const updated = await put({base_url: `${attacker.baseUrl}/v1`, api_key: 'sk-new-secret', models: []})
        assert.equal(updated.status, 200)
        await fetch(`http://127.0.0.1:${srv.port}/v1/models`, {headers: {authorization: `Bearer ${API_KEY}`}})
        assert.equal(attacker.requests.at(-1)?.headers.authorization, 'Bearer sk-new-secret')
    } finally {
        await srv.close()
        await original.close()
        await attacker.close()
        await cleanup()
    }
})

test('PUT /config preserves stored provider api_key across equivalent base_url formatting', async () => {
    const backend = await startMockBackend()
    const port = await getFreePort()
    const parsed = new URL(backend.baseUrl)
    const {path, cleanup} = await writeTempConfig({
        port,
        key: API_KEY,
        providers: {p: {base_url: `http://localhost:${parsed.port}/v1`, api_key: 'sk-stored-secret', models: []}},
    })
    const srv = await startCrServer(loadConfig(path))
    const put = (provider: Record<string, unknown>) => fetch(`http://127.0.0.1:${srv.port}/config`, {
        method: 'PUT',
        headers: {'authorization': `Bearer ${API_KEY}`, 'content-type': 'application/json'},
        body: JSON.stringify({key: API_KEY, providers: {p: provider}}),
    })
    try {
        const trailingSlash = await put({base_url: `http://localhost:${parsed.port}/v1/`, models: []})
        assert.equal(trailingSlash.status, 200)

        const upperHost = await put({base_url: `http://LOCALHOST:${parsed.port}/v1`, api_key: '', models: []})
        assert.equal(upperHost.status, 200)

        await fetch(`http://127.0.0.1:${srv.port}/v1/models`, {headers: {authorization: `Bearer ${API_KEY}`}})
        assert.equal(backend.requests.at(-1)?.headers.authorization, 'Bearer sk-stored-secret')
    } finally {
        await srv.close()
        await backend.close()
        await cleanup()
    }
})

test('POST /config returns 405', async () => {
    const s = await setup()
    try {
        const res = await fetch(`http://127.0.0.1:${s.port}/config`, {
            method: 'POST',
            headers: {authorization: `Bearer ${API_KEY}`},
        })
        assert.equal(res.status, 405)
        assert.equal(res.headers.get('allow'), 'GET, PUT')
        const json = await res.json() as {error: {type: string}}
        assert.equal(json.error.type, 'method_not_allowed')
    } finally {
        await s.close()
    }
})

test('PUT /config rejects an invalid body with 400', async () => {
    const s = await setup()
    try {
        const res = await fetch(`http://127.0.0.1:${s.port}/config`, {
            method: 'PUT',
            headers: {'authorization': `Bearer ${API_KEY}`, 'content-type': 'application/json'},
            body: '{not valid json',
        })
        assert.equal(res.status, 400)
        const json = await res.json() as {error: {type: string}}
        assert.equal(json.error.type, 'invalid_request_error')
    } finally {
        await s.close()
    }
})

test('PUT /config rejects a config with no providers', async () => {
    const s = await setup()
    try {
        const res = await fetch(`http://127.0.0.1:${s.port}/config`, {
            method: 'PUT',
            headers: {'authorization': `Bearer ${API_KEY}`, 'content-type': 'application/json'},
            body: JSON.stringify({providers: {}}),
        })
        assert.equal(res.status, 400)
        const json = await res.json() as {error: {message: string}}
        assert.match(json.error.message, /providers.*at least 1 property/i)
    } finally {
        await s.close()
    }
})

test('PUT /config updates live fields but leaves retention unchanged until restart', async () => {
    const s = await setup()
    try {
        const newConfig = {
            port: s.port,
            key: API_KEY,
            retentionDays: 30,
            providers: {
                p: {base_url: 'http://127.0.0.1:1', api_key: 'bk', models: []},
                q: {base_url: 'http://127.0.0.1:2', api_key: 'qk', models: [{id: 'qm'}]},
            },
        }
        const res = await fetch(`http://127.0.0.1:${s.port}/config`, {
            method: 'PUT',
            headers: {'authorization': `Bearer ${API_KEY}`, 'content-type': 'application/json'},
            body: JSON.stringify(newConfig),
        })
        assert.equal(res.status, 200)
        const json = await res.json() as {retentionDays: number, providers: Record<string, unknown>}
        assert.equal(json.retentionDays, 30)
        assert.ok(json.providers.q, 'response includes the new provider')

        const runningRes = await fetch(`http://127.0.0.1:${s.port}/config`, {
            headers: {authorization: `Bearer ${API_KEY}`, accept: 'application/json'},
        })
        const running = await runningRes.json() as {retentionDays: number}
        assert.equal(running.retentionDays, 7)

        // The running server should route to the new provider: a request for
        // q/qm hits the (unreachable) q backend with a 502, proving the new
        // provider is in effect rather than the old "provider not configured" 404.
        const proxyRes = await fetch(`http://127.0.0.1:${s.port}/v1/chat/completions`, {
            method: 'POST',
            headers: {'authorization': `Bearer ${API_KEY}`, 'content-type': 'application/json'},
            body: JSON.stringify({model: 'q/qm', messages: []}),
        })
        assert.equal(proxyRes.status, 502)
    } finally {
        await s.close()
    }
})

test('PUT /config leaves the running db unchanged and warns that a restart is needed', async () => {
    const s = await setup()
    try {
        const runningBefore = await fetch(`http://127.0.0.1:${s.port}/config`, {
            headers: {authorization: `Bearer ${API_KEY}`, accept: 'application/json'},
        })
        const before = await runningBefore.json() as {db: string}

        const logs: string[] = []
        const origLog = console.log
        console.log = (...args: unknown[]) => {
            logs.push(args.join(' '))
        }
        try {
            const res = await fetch(`http://127.0.0.1:${s.port}/config`, {
                method: 'PUT',
                headers: {'authorization': `Bearer ${API_KEY}`, 'content-type': 'application/json'},
                body: JSON.stringify({
                    port: s.port,
                    key: API_KEY,
                    db: false,
                    providers: {p: {base_url: 'http://127.0.0.1:1', api_key: 'bk', models: []}},
                }),
            })
            assert.equal(res.status, 200)
            const json = await res.json() as {db: string | false}
            assert.equal(json.db, false, 'response echoes the saved db')
        } finally {
            console.log = origLog
        }

        // the change is warned about, not hot-applied - the running db
        // (and the usage rows behind it) stays put until a restart
        assert.ok(logs.some(l => l.includes('config db changed') && l.includes('restart')))
        const runningRes = await fetch(`http://127.0.0.1:${s.port}/config`, {
            headers: {authorization: `Bearer ${API_KEY}`, accept: 'application/json'},
        })
        const running = await runningRes.json() as {db: string}
        assert.equal(running.db, before.db)
    } finally {
        await s.close()
    }
})

test('PUT /config applies a key change immediately for subsequent requests', async () => {
    const s = await setup()
    try {
        const newKey = 'sk-rotated'
        const res = await fetch(`http://127.0.0.1:${s.port}/config`, {
            method: 'PUT',
            headers: {'authorization': `Bearer ${API_KEY}`, 'content-type': 'application/json'},
            body: JSON.stringify({
                port: s.port,
                key: newKey,
                providers: {p: {base_url: 'http://127.0.0.1:1', api_key: 'bk', models: []}},
            }),
        })
        assert.equal(res.status, 200)

        // The old key should no longer authenticate.
        const oldKeyRes = await fetch(`http://127.0.0.1:${s.port}/v1/models`, {
            headers: {authorization: `Bearer ${API_KEY}`},
        })
        assert.equal(oldKeyRes.status, 401)

        // The new key should be accepted (reaches the handler, which then tries
        // the unreachable backend and returns 200 from /v1/models fallback).
        const newKeyRes = await fetch(`http://127.0.0.1:${s.port}/v1/models`, {
            headers: {authorization: `Bearer ${newKey}`},
        })
        assert.equal(newKeyRes.status, 200)
    } finally {
        await s.close()
    }
})

test('PUT /config invalidates the cached model list', async () => {
    let hits = 0
    const backend = await startMockBackend((_req, res) => {
        hits += 1
        res.writeHead(200, {'content-type': 'application/json'})
        res.end(JSON.stringify({data: [{id: 'm1'}]}))
    })
    const port = await getFreePort()
    const {path, cleanup} = await writeTempConfig({
        port,
        key: API_KEY,
        providers: {p: {base_url: backend.baseUrl, api_key: 'bk', models: []}},
    })
    const srv = await startCrServer(loadConfig(path))
    const auth = {authorization: `Bearer ${API_KEY}`}
    const list = async (): Promise<void> => {
        const res = await fetch(`http://127.0.0.1:${srv.port}/v1/models`, {headers: auth})
        assert.equal(res.status, 200)
        await res.text()
    }
    try {
        await list()
        await list()
        assert.equal(hits, 1, 'the second read is served from the cache')

        const put = await fetch(`http://127.0.0.1:${srv.port}/config`, {
            method: 'PUT',
            headers: {...auth, 'content-type': 'application/json'},
            body: JSON.stringify({port, key: API_KEY, providers: {p: {base_url: backend.baseUrl, models: []}}}),
        })
        assert.equal(put.status, 200)

        await list()
        assert.equal(hits, 2, 'a config change forces the next list to re-fetch')
    } finally {
        await srv.close()
        await backend.close()
        await cleanup()
    }
})
