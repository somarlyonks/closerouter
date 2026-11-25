import * as http from 'http'
import * as https from 'https'
import {ClientRequest, IncomingMessage, ServerResponse} from 'http'
import {appendResponseBody, feedStreamUsage, logResponse, safeLog} from './server/logs/helper'
import type {ResponseLog, UsageCounts} from './server/logs/helper'
import {errorBody, readRequestBody, respondError, type RequestContext} from './router'
import {resolveTarget, type UpstreamTracker} from './server/helper'
import type {ProviderConfig} from './config'

// Headers that are hop-by-hop (RFC 7230 §6.1) or owned by the proxy itself are
// never relayed in either direction. Content-Length and Authorization are
// replaced, Host is derived by Node from the target URL, and Transfer-Encoding
// is re-negotiated by Node's client/server stacks.
const HOP_BY_HOP = [
    'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]

// Client → provider: only headers that carry client intent are relayed. An
// allowlist keeps inbound proxy metadata (Tailscale Serve, X-Forwarded-*,
// cookies) off the third-party connection and leaves every header the proxy
// owns (Content-Type, Content-Length, Authorization, Accept-Encoding, Host) to
// be set or omitted explicitly.
const REQUEST_ALLOW = new Set([
    'accept',
    'user-agent',
    'openai-beta',
    'x-request-id',
    'x-client-request-id',
])

// Provider → client: everything else on the response is relayed verbatim.
// The proxy's own CORS headers are applied centrally (server/helper.ts), so
// provider-sent CORS is stripped to avoid duplicate, conflicting values.
const RESPONSE_STRIP = new Set([
    ...HOP_BY_HOP,
    'set-cookie', // don't let providers plant cookies on the caller
    'access-control-allow-origin',
    'access-control-allow-credentials',
    'access-control-expose-headers',
    'access-control-allow-headers',
    'access-control-allow-methods',
    'access-control-max-age',
])

type RelayHeaders = Record<string, string | string[] | undefined>

type RelayRule = (name: string) => boolean

/** How long an upstream may go without moving a byte before the proxy gives
 *  up: it spans the dial, the wait for response headers, and mid-stream gaps.
 *  Generous enough that a slow but live generation is never cut off, while a
 *  stalled provider is dropped instead of holding the request open. */
export const UPSTREAM_IDLE_TIMEOUT_MS = 180_000

function armUpstreamIdleTimeout (req: ClientRequest, ms: number, onTimeout: (message: string) => void): void {
    if (ms <= 0) return
    req.setTimeout(ms, () => onTimeout(`Upstream idle timeout after ${ms}ms`))
}

function firstHeader (value: string | string[] | undefined): string | undefined {
    return Array.isArray(value) ? value[0] : value
}

function isEventStream (contentType: string | undefined): boolean {
    return contentType !== undefined && contentType.toLowerCase().includes('text/event-stream')
}

function relayHeaders (source: RelayHeaders, isRelayed: RelayRule): Record<string, string> {
    const connectionHeaders = new Set<string>()
    const connection = source.connection
    // The Connection header names extra hop-by-hop headers (RFC 7230 §6.1);
    // normalize its string | string[] | undefined shape before reading it.
    const connectionValues: string[] = Array.isArray(connection)
        ? connection
        : typeof connection === 'string' ? [connection] : []
    for (const value of connectionValues) {
        for (const name of value.split(',')) {
            connectionHeaders.add(name.trim().toLowerCase())
        }
    }

    const headers: Record<string, string> = {}
    for (const name in source) {
        const value = source[name]
        if (value === undefined || !isRelayed(name.toLowerCase()) || connectionHeaders.has(name.toLowerCase())) continue
        if (Array.isArray(value)) {
            headers[name] = value.join(', ')
        } else {
            headers[name] = value
        }
    }
    return headers
}

function backendRequest (
    isHttps: boolean,
    hostname: string,
    port: number,
    path: string,
    method: string,
    headers: Record<string, string>,
    freshSocket: boolean = false,
): ClientRequest {
    // `agent: false` gives a retried attempt a connection of its own;
    // undefined falls back to the shared global agent like an omitted option.
    const agent: http.Agent | false | undefined = freshSocket ? false : undefined
    if (isHttps) return https.request({hostname, port, path, method, headers, agent})
    return http.request({hostname, port, path, method, headers, agent})
}

interface ClientState {
    readonly res: ServerResponse
    ended: boolean
    closed: boolean
}

function createClientState (res: ServerResponse): ClientState {
    const state: ClientState = {res, ended: false, closed: false}
    res.on('close', () => {
        state.closed = true
    })
    return state
}

function clientWritable (client: ClientState): boolean {
    return !client.closed && !client.ended
}

function safeWriteHead (client: ClientState, statusCode: number, headers: Record<string, string>): void {
    if (!clientWritable(client)) return
    try {
        client.res.writeHead(statusCode, headers)
    } catch (err) {
        console.error('Failed to write client response headers:', err)
    }
}

function safeWrite (client: ClientState, chunk: Buffer): void {
    if (!clientWritable(client)) return
    try {
        client.res.write(chunk)
    } catch (err) {
        console.error('Failed to write client response chunk:', err)
    }
}

function safeEnd (client: ClientState, body?: string): void {
    if (!clientWritable(client)) return
    client.ended = true
    try {
        if (body === undefined) client.res.end()
        else client.res.end(body)
    } catch (err) {
        console.error('Failed to end client response:', err)
    }
}

function forwardResponse (backendRes: IncomingMessage, client: ClientState, responseLog: ResponseLog | undefined, settleUpstream: () => void): void {
    const statusCode = backendRes.statusCode ?? 500
    // Explicit copies: scriptc rebuilds a foreign header record into the relay
    // layout, which Node does not do, and an explicit copy keeps both in step.
    const headers = relayHeaders({...backendRes.headers}, name => !RESPONSE_STRIP.has(name))

    safeWriteHead(client, statusCode, headers)
    safeLog('record response headers', () => logResponse(responseLog, {status: statusCode, headers}))

    safeLog('initialize response usage', () => {
        if (responseLog && !responseLog.usage) responseLog.usage = {}
    })
    const usage: UsageCounts | undefined = responseLog?.usage
    const usageState = {carry: ''}

    let firstChunkAt: number | undefined
    backendRes.on('data', (chunk: Buffer) => {
        safeLog('record response chunk', () => {
            if (firstChunkAt === undefined) {
                firstChunkAt = Date.now()
                if (responseLog) responseLog.firstTokenAt = firstChunkAt
            }
            if (usage) feedStreamUsage(usageState, usage, chunk)
            appendResponseBody(responseLog, chunk)
        })
        safeWrite(client, chunk)
    })
    backendRes.on('end', () => {
        safeLog('record response completion', () => {
            if (responseLog && firstChunkAt !== undefined) responseLog.lastTokenAt = Date.now()
        })
        safeEnd(client)
    })
    backendRes.on('error', () => {
        safeEnd(client)
    })
    // 'close' always fires - including for an aborted stream that emits neither
    // 'end' nor 'error' - so settling here can never leak a tracked upstream
    // request. Settling is idempotent, so 'end'/'error' need not repeat it.
    backendRes.on('close', settleUpstream)
}

function handleUpstreamTimeout (
    message: string,
    client: ClientState,
    responseLog: ResponseLog | undefined,
    upstreamContentType: string | undefined,
): void {
    console.error(message)
    const body = errorBody({
        type: 'upstream_timeout',
        message,
    })
    if (!client.res.headersSent) {
        safeWriteHead(client, 504, {'content-type': 'application/json'})
        safeLog('record upstream timeout', () => logResponse(responseLog, {status: 504, headers: {'content-type': 'application/json'}, body}))
        safeEnd(client, body)
        return
    }
    // The status is already committed to the client. An SSE client only
    // understands `data:`-framed events, so wrap the error to keep its parser
    // in sync; any other body type is appended as-is.
    const payload = isEventStream(upstreamContentType) ? `data: ${body}\n\n` : body
    safeLog('record upstream timeout body', () => appendResponseBody(responseLog, payload))
    safeEnd(client, payload)
}

function handleBackendError (err: Error, client: ClientState, responseLog: ResponseLog | undefined): void {
    console.error('Backend request error:', err)
    const body = errorBody({
        type: 'proxy_error',
        message: `Backend request failed: ${err.message}`,
    })
    if (!client.res.headersSent) {
        safeWriteHead(client, 502, {'content-type': 'application/json'})
        safeLog('record backend error', () => logResponse(responseLog, {status: 502, headers: {'content-type': 'application/json'}, body}))
    } else {
        safeLog('record backend error body', () => appendResponseBody(responseLog, body))
    }
    safeEnd(client, body)
}

const STALE_SOCKET_CODES = new Set(['ECONNRESET', 'EPIPE'])

/** A pooled keep-alive socket that the peer had already closed surfaces as
 *  ECONNRESET (on read/EOF) or EPIPE (on writing a large body) before any
 *  response byte arrives. Replaying once on a fresh socket recovers from the
 *  stale connection; a failure after response headers arrive, or on a fresh
 *  socket, is never replayed. */
export function isStalePooledSocketFailure (err: Error, req: ClientRequest, receivedResponse: boolean): boolean {
    if (receivedResponse) return false
    if (!req.reusedSocket) return false
    const code = (err as {code?: string}).code
    return code !== undefined && STALE_SOCKET_CODES.has(code)
}

export function proxyRequest (
    ctx: RequestContext,
    clientRes: ServerResponse,
    baseUrl: string,
    apiKey: string,
    path: string,
    rewriteBody?: (body: string) => string,
    idleTimeoutMs: number = UPSTREAM_IDLE_TIMEOUT_MS,
): void {
    const clientReq = ctx.req
    const responseLog = ctx.responseLog
    const upstream = ctx.env.upstream
    const {isHttps, hostname, port, path: urlPath} = resolveTarget(baseUrl, path)
    const method = clientReq.method || 'POST'
    const client = createClientState(clientRes)

    function sendToBackend (body: string) {
        if (client.closed) return
        const payload = rewriteBody ? rewriteBody(body) : body
        // Owned headers stay lowercase so scriptc never emits case-variant duplicates.
        const headers = relayHeaders({...clientReq.headers}, name => REQUEST_ALLOW.has(name))
        headers['content-type'] = 'application/json'
        headers['authorization'] = `Bearer ${apiKey}`
        headers['content-length'] = Buffer.byteLength(payload).toString()

        let retriedStaleSocket = false
        let clientDropped = false
        let activeRequest: ClientRequest | undefined

        // A dropped client socket must not keep pulling from the backend:
        // cancel whichever upstream attempt is in flight, whether or not the
        // backend has answered yet.
        clientRes.on('close', () => {
            if (client.ended) return
            clientDropped = true
            if (activeRequest !== undefined) activeRequest.destroy()
        })

        function attempt (freshSocket: boolean): void {
            const backendReq = backendRequest(isHttps, hostname, port, urlPath, method, headers, freshSocket)
            activeRequest = backendReq
            let aborted = false
            let timedOut = false
            let receivedResponse = false
            let responseContentType: string | undefined
            const abortAttempt = (): void => {
                aborted = true
                backendReq.destroy()
            }
            const tracked = upstream !== undefined ? upstream.track(abortAttempt) : undefined
            const settleUpstream = (): void => {
                if (tracked !== undefined) tracked()
            }
            armUpstreamIdleTimeout(backendReq, idleTimeoutMs, (message) => {
                timedOut = true
                handleUpstreamTimeout(message, client, responseLog, responseContentType)
                backendReq.destroy()
            })
            backendReq.on('response', (backendRes) => {
                receivedResponse = true
                responseContentType = firstHeader(backendRes.headers['content-type'])
                forwardResponse(backendRes, client, responseLog, settleUpstream)
            })

            backendReq.on('error', (err: Error) => {
                // Destroying the request after a client drop can surface the torn
                // -down socket as ECONNRESET; that is expected, not a backend
                // failure, so it must not be logged or answered as a 502.
                if (clientDropped || timedOut) {
                    settleUpstream()
                    return
                }
                if (!aborted && !retriedStaleSocket && isStalePooledSocketFailure(err, backendReq, receivedResponse)) {
                    retriedStaleSocket = true
                    console.error('Retrying upstream request after a stale pooled socket:', err.message)
                    // Track the retry before settling this attempt so upstream.whenIdle
                    // never sees an empty set between attempts.
                    try {
                        attempt(true)
                    } finally {
                        settleUpstream()
                    }
                    return
                }
                settleUpstream()
                handleBackendError(err, client, responseLog)
            })
            // 'close' fires after the response completes and on a destroy that
            // emits no 'error', so settling here keeps a tracked request from
            // leaking even when the error path is skipped.
            backendReq.on('close', settleUpstream)

            backendReq.write(payload)
            backendReq.end()
        }

        attempt(false)
    }

    readRequestBody(ctx).then(sendToBackend)
    clientReq.on('error', (err: Error) => {
        console.error('Client request error:', err)
        if (!client.res.headersSent) {
            const body = errorBody({
                type: 'client_error',
                message: `Bad request: ${err.message}`,
            })
            safeWriteHead(client, 400, {'content-type': 'application/json'})
            safeLog('record client error', () => logResponse(responseLog, {status: 400, headers: {'content-type': 'application/json'}, body}))
            safeEnd(client, body)
        }
    })
}

export function proxyGetRequest (
    baseUrl: string,
    apiKey: string,
    path: string,
    upstream?: UpstreamTracker,
    idleTimeoutMs: number = UPSTREAM_IDLE_TIMEOUT_MS,
): Promise<{statusCode: number, body: string}> {
    const {isHttps, hostname, port, path: urlPath} = resolveTarget(baseUrl, path)
    const headers: Record<string, string> = {Authorization: `Bearer ${apiKey}`}

    return new Promise((resolve, reject) => {
        let retriedStaleSocket = false

        function attempt (freshSocket: boolean): void {
            const req = backendRequest(isHttps, hostname, port, urlPath, 'GET', headers, freshSocket)
            let aborted = false
            let receivedResponse = false
            const abortAttempt = (): void => {
                aborted = true
                req.destroy()
            }
            const tracked = upstream !== undefined ? upstream.track(abortAttempt) : undefined
            const chunks: Buffer[] = []
            let settled = false
            // One settle path per attempt: resolving twice is harmless, but a
            // single guard keeps the tracker release exactly-once whatever order
            // 'end', 'error' and 'close' arrive in.
            const settle = (err: Error | undefined, statusCode?: number): void => {
                if (settled) return
                settled = true
                if (tracked !== undefined) tracked()
                if (err !== undefined) reject(err)
                else resolve({statusCode: statusCode ?? 500, body: Buffer.concat(chunks).toString('utf-8')})
            }
            armUpstreamIdleTimeout(req, idleTimeoutMs, (message) => {
                settle(new Error(message))
                req.destroy()
            })
            req.on('response', (res) => {
                receivedResponse = true
                res.on('data', (chunk: Buffer) => chunks.push(chunk))
                res.on('end', () => settle(undefined, res.statusCode ?? 500))
                res.on('error', (err: Error) => settle(err))
                // A response aborted mid-body can emit 'close' without 'end' or
                // 'error'; failing the pending promise there keeps model-list
                // fetches from hanging shutdown.
                res.on('close', () => settle(new Error('upstream response closed before completion')))
            })
            req.on('error', (err: Error) => {
                if (!settled && !aborted && !retriedStaleSocket && isStalePooledSocketFailure(err, req, receivedResponse)) {
                    retriedStaleSocket = true
                    settled = true
                    console.error('Retrying upstream GET after a stale pooled socket:', err.message)
                    // Track the retry before settling this attempt so upstream.whenIdle
                    // never sees an empty set between attempts.
                    try {
                        attempt(true)
                    } finally {
                        if (tracked !== undefined) tracked()
                    }
                    return
                }
                settle(err)
            })
            req.end()
        }

        attempt(false)
    })
}

export function proxyModelRequest (
    ctx: RequestContext,
    res: ServerResponse,
    endpoint: string,
): void {
    readRequestBody(ctx).then((bodyStr) => {
        let body: Record<string, unknown>
        try {
            body = JSON.parse(bodyStr) as Record<string, unknown>
        } catch {
            respondError(res, 400, 'invalid_request_error', 'Invalid JSON in request body')
            return
        }

        const model = body?.model
        if (typeof model !== 'string' || !model) {
            respondError(res, 400, 'invalid_request_error', 'Missing "model" field in request body')
            return
        }

        const slashIdx = model.indexOf('/')
        const providerName = model.slice(0, slashIdx)
        const realModel = model.slice(slashIdx + 1)
        if (slashIdx <= 0 || !providerName || !realModel) {
            respondError(res, 404, 'model_not_found', `Model "${model}" is unavailable`)
            return
        }

        if (!(providerName in ctx.env.config.providers)) {
            respondError(res, 404, 'model_not_found', `Provider "${providerName}" is not configured`)
            return
        }
        const provider = ctx.env.config.providers[providerName]
        if (ctx.responseLog) {
            ctx.responseLog.provider = providerName
            ctx.responseLog.model = realModel
        }

        if (isGoogleProvider(provider)) {
            injectGoogleThoughtSignature(body)
        }

        proxyRequest(ctx, res, provider.base_url, provider.api_key, endpoint, () => JSON.stringify({...body, model: realModel}))
    })

    ctx.req.on('error', (err) => {
        console.error('Error reading request body:', err)
        if (!res.headersSent) respondError(res, 400, 'client_error', `Failed to read request: ${err.message}`)
    })
}

export function isGoogleProvider ({base_url}: Pick<ProviderConfig, 'base_url'>): boolean {
    return base_url.includes('generativelanguage.googleapis.com')
        || base_url.includes('aiplatform.googleapis.com')
}

export function injectGoogleThoughtSignature (parsed: Record<string, unknown>): boolean {
    const sentinel = 'skip_thought_signature_validator'
    const messages = parsed.messages
    if (!Array.isArray(messages)) return false
    const msgs = messages as Array<Record<string, unknown>>
    let modified = false
    const newMessages: Array<Record<string, unknown>> = []
    for (let i = 0; i < msgs.length; i++) {
        const m = msgs[i]
        if (typeof m !== 'object' || m === null) {
            newMessages.push(m)
            continue
        }
        if (m.role !== 'assistant') {
            newMessages.push(m)
            continue
        }
        const tcs = m.tool_calls
        if (!Array.isArray(tcs)) {
            newMessages.push(m)
            continue
        }
        const tcArr = tcs as Array<Record<string, unknown>>
        const newTcs: Array<Record<string, unknown>> = []
        for (let j = 0; j < tcArr.length; j++) {
            const t = tcArr[j]
            if (typeof t !== 'object' || t === null) {
                newTcs.push(t)
                continue
            }
            const g = (t.extra_content as Record<string, unknown> | undefined)?.google as Record<string, unknown> | undefined
            if (typeof g?.thought_signature === 'string') {
                newTcs.push(t)
                continue
            }
            modified = true
            newTcs.push({...t, extra_content: {google: {thought_signature: sentinel}}})
        }
        newMessages.push({...m, tool_calls: newTcs})
    }
    if (modified) {
        parsed.messages = newMessages
    }
    return modified
}
