import {needsAuth, withMethod} from '../router'
import {parseQueryInt} from './helper'
import {loadUsageHeatmap, loadUsageStats} from './logs/db'
import {forwardToRemoteDb} from './logs/helper'

export const handleUsage = withMethod('GET')(needsAuth(forwardToRemoteDb((ctx, res) => {
    const url = new URL('http://localhost' + (ctx.req.url ?? '/'))
    const filters = {
        from: parseQueryInt(url, 'from'),
        to: parseQueryInt(url, 'to'),
        provider: url.searchParams.get('provider') ?? undefined,
        model: url.searchParams.get('model') ?? undefined,
    }
    const stats = loadUsageStats(filters)
    const heatmap = url.searchParams.get('heatmap') === '1' ? loadUsageHeatmap(filters) : undefined
    res.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'no-cache',
    })
    res.end(JSON.stringify({...stats, heatmap}))
})))
