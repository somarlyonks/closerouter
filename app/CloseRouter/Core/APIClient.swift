import Foundation

enum APIClientError: LocalizedError {
    case badResponse
    case server(status: Int, message: String)

    var errorDescription: String? {
        switch self {
        case .badResponse:
            return "Invalid response from the server"
        case .server(_, let message):
            return message
        }
    }
}

/// Minimal HTTP client for the closerouter server's local API.
enum APIClient {
    struct LogEntriesResponse: Decodable {
        let entries: [LogGroup]
        let total: Int?
    }

    struct LogBodyDetail: Decodable {
        let requestBody: String?
        let responseBody: String?
    }

    // MARK: Overview DTOs

    struct UsageTotals: Decodable {
        let count: Int
        let inTokens: Int
        let outTokens: Int
        let cachedTokens: Int?
    }

    struct ConfigInfo: Decodable {
        let port: Int
        let key: String
        let retentionDays: Int?
        let providers: [String: ProviderInfo]
    }

    struct ProviderInfo: Decodable {
        let base_url: String
        let models: [ModelEntry]?
    }

    /// The PUT /config echo: the applied document plus the boot-only fields
    /// that need a restart to take effect.
    private struct ConfigUpdateDocument: Decodable {
        let restartRequired: [String]?
    }

    /// A config model entry - either a bare id string or an object with an `id`.
    struct ModelEntry: Decodable {
        let id: String?

        init(from decoder: Decoder) throws {
            let c = try decoder.singleValueContainer()
            if let s = try? c.decode(String.self) {
                id = s
            } else if let d = try? c.decode([String: String].self) {
                id = d["id"]
            } else {
                id = nil
            }
        }
    }

    // MARK: Analytics DTOs

    struct AnalyticsBucket: Decodable, Identifiable {
        let bucket: Int64
        var id: Int64 { bucket }
        let count: Int
        let inTokens: Int
        let outTokens: Int
        let cachedTokens: Int
    }

    struct AnalyticsGroup: Decodable, Identifiable {
        let key: String
        var id: String { key }
        let count: Int
        let inTokens: Int
        let outTokens: Int
        let cachedTokens: Int
    }

    /// An all-time provider/model pair, used to build the analytics filter menus.
    struct ProviderModel: Decodable, Hashable {
        let provider: String
        let model: String
    }

    struct SeriesModelPoint: Decodable, Identifiable {
        let bucket: Int64
        let model: String
        let count: Int
        let inTokens: Int
        let outTokens: Int
        var id: String { "\(bucket)-\(model)" }
    }

    struct AnalyticsStats: Decodable {
        let count: Int
        let inTokens: Int
        let outTokens: Int
        let cachedTokens: Int
        let avgDurationMs: Int
        let avgTtftMs: Int
        let errorCount: Int
        let series: [AnalyticsBucket]
        let byProvider: [AnalyticsGroup]
        let byModel: [AnalyticsGroup]
        var seriesByModel: [SeriesModelPoint] { _seriesByModel ?? [] }
        private let _seriesByModel: [SeriesModelPoint]?
        /// All-time provider/model pairs for the filter menus. Absent on older servers.
        var providerModels: [ProviderModel] { _providerModels ?? [] }
        private let _providerModels: [ProviderModel]?
        /// Present only when the server supports /usage ?heatmap=1.
        var heatmap: [AnalyticsBucket] { _heatmap ?? [] }
        private let _heatmap: [AnalyticsBucket]?

        enum CodingKeys: String, CodingKey {
            case count, inTokens, outTokens, cachedTokens, avgDurationMs, avgTtftMs, errorCount
            case series, byProvider, byModel
            case _seriesByModel = "seriesByModel"
            case _providerModels = "providerModels"
            case _heatmap = "heatmap"
        }
    }

    static func url(port: Int, path: String) -> URL {
        URL(string: "http://127.0.0.1:\(port)/\(path)")!
    }

    /// Push a config document to the running server and return the boot-only
    /// fields it says need a restart. The server names them itself, so a change
    /// invisible in the echoed `db` value (a rotated remote db key) is still
    /// reported.
    @discardableResult
    static func putConfig(_ raw: String, port: Int, key: String) async throws -> [String] {
        let doc: ConfigUpdateDocument = try await send(
            method: "PUT",
            path: "config",
            body: Data(raw.utf8),
            port: port,
            key: key,
            errorPrefix: "Server rejected the config"
        )
        return doc.restartRequired ?? []
    }

    static func getLogEntries(port: Int, key: String, limit: Int, offset: Int, search: String?) async throws -> LogPage {
        var items = [
            URLQueryItem(name: "limit", value: String(limit)),
            URLQueryItem(name: "offset", value: String(offset)),
        ]
        if let search, !search.isEmpty {
            items.append(URLQueryItem(name: "q", value: search))
        }
        let payload: LogEntriesResponse = try await send(
            path: "logs",
            queryItems: items,
            port: port,
            key: key,
            errorPrefix: "Failed to load logs"
        )
        return LogPage(groups: payload.entries, total: payload.total ?? payload.entries.count)
    }

    static func getLogDetail(port: Int, key: String, id: Int) async throws -> LogBodyDetail {
        try await send(path: "logs/\(id)", port: port, key: key, errorPrefix: "Failed to load log body")
    }

    static func getUsage(port: Int, key: String) async throws -> UsageTotals {
        try await send(path: "usage", port: port, key: key)
    }

    /// GET /usage with analytics filters as query params (from/to as Date, optional provider/model).
    static func getAnalytics(
        port: Int,
        key: String,
        from: Date?,
        to: Date?,
        provider: String?,
        model: String?,
        includeHeatmap: Bool = false
    ) async throws -> AnalyticsStats {
        var items: [URLQueryItem] = []
        if let from { items.append(URLQueryItem(name: "from", value: String(Int64(from.timeIntervalSince1970 * 1000)))) }
        if let to { items.append(URLQueryItem(name: "to", value: String(Int64(to.timeIntervalSince1970 * 1000)))) }
        if let provider { items.append(URLQueryItem(name: "provider", value: provider)) }
        if let model { items.append(URLQueryItem(name: "model", value: model)) }
        if includeHeatmap { items.append(URLQueryItem(name: "heatmap", value: "1")) }
        return try await send(path: "usage", queryItems: items, port: port, key: key, errorPrefix: "Failed to load analytics")
    }

    static func getConfig(port: Int, key: String) async throws -> ConfigInfo {
        try await send(path: "config", port: port, key: key)
    }

    private static func send<T: Decodable>(
        method: String = "GET",
        path: String,
        queryItems: [URLQueryItem] = [],
        body: Data? = nil,
        port: Int,
        key: String,
        errorPrefix: String = "Request failed"
    ) async throws -> T {
        var requestURL = url(port: port, path: path)
        if !queryItems.isEmpty {
            var components = URLComponents(url: requestURL, resolvingAgainstBaseURL: false)!
            components.queryItems = queryItems
            requestURL = components.url!
        }
        var req = URLRequest(url: requestURL)
        req.httpMethod = method
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = body
        }
        req.timeoutInterval = 10
        let (data, response) = try await URLSession.shared.data(for: req)
        guard let http = response as? HTTPURLResponse else { throw APIClientError.badResponse }
        guard http.statusCode == 200 else {
            let message = extractError(data) ?? "\(errorPrefix) (HTTP \(http.statusCode))"
            throw APIClientError.server(status: http.statusCode, message: message)
        }
        return try JSONDecoder().decode(T.self, from: data)
    }

    private static func extractError(_ data: Data) -> String? {
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let error = obj["error"] as? [String: Any],
              let message = error["message"] as? String else {
            return nil
        }
        return message
    }
}
