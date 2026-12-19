import Charts
import Combine
import Foundation
import SwiftUI

func bucketDate(_ ms: Int64) -> Date {
    Date(timeIntervalSince1970: Double(ms) / 1000)
}

/// X-axis geometry for the usage chart, computed once per load: the calendar
/// unit a bar occupies, each bucket's slot (centre and half width) and the
/// visible domain. Hover moves then only compare timestamps.
struct ChartGeometry {
    struct Slot {
        let center: Int64
        let halfWidth: Int64
    }

    let unit: Calendar.Component
    let stepMs: Int64
    let slots: [Int64: Slot]
    let domain: ClosedRange<Date>

    static let empty = ChartGeometry(
        unit: .day,
        stepMs: 86_400_000,
        slots: [:],
        domain: Date.distantPast...Date.distantPast)

    init(stats: APIClient.AnalyticsStats, pinsDay: Bool, from: Date, to: Date) {
        let buckets = stats.series.map(\.bucket)
        let step = Self.medianStep(buckets, fallback: pinsDay ? 3_600_000 : 86_400_000)
        let unit = Self.unit(forStepMs: step)
        stepMs = step
        self.unit = unit
        slots = Dictionary(uniqueKeysWithValues: buckets.map { ($0, Self.slot(for: $0, unit: unit)) })
        if pinsDay || buckets.isEmpty {
            domain = from...to
        } else {
            let lower = Self.shifted(bucketDate(buckets[0]), by: -1, unit: unit)
            let upper = Self.shifted(bucketDate(buckets[buckets.count - 1]), by: 1, unit: unit)
            domain = lower...upper
        }
    }

    private init(unit: Calendar.Component, stepMs: Int64, slots: [Int64: Slot], domain: ClosedRange<Date>) {
        self.unit = unit
        self.stepMs = stepMs
        self.slots = slots
        self.domain = domain
    }

    func center(of bucket: Int64) -> Date {
        bucketDate(slots[bucket]?.center ?? bucket)
    }

    func nearestBucket(to date: Date) -> Int64? {
        let t = Int64(date.timeIntervalSince1970 * 1000)
        guard let nearest = slots.min(by: { abs($0.value.center - t) < abs($1.value.center - t) }) else { return nil }
        return abs(nearest.value.center - t) <= nearest.value.halfWidth ? nearest.key : nil
    }

    /// The median gap: the server labels a merged group with its first present
    /// day, so one short gap next to long ones must not shrink every bar.
    private static func medianStep(_ buckets: [Int64], fallback: Int64) -> Int64 {
        guard buckets.count > 1 else { return fallback }
        let gaps = zip(buckets.dropFirst(), buckets).map { $0 - $1 }.filter { $0 > 0 }.sorted()
        return gaps.isEmpty ? fallback : gaps[gaps.count / 2]
    }

    /// The unit has to stay shorter than the gap, or neighbouring buckets land
    /// in one calendar bin and their bars draw on top of each other. Sparse
    /// ranges therefore keep narrow bars instead of wider, overlapping ones.
    private static func unit(forStepMs step: Int64) -> Calendar.Component {
        let day: Int64 = 86_400_000
        switch step {
        case ...(day - 1): return .hour
        case ...(day * 7 - 1): return .day
        case ...(day * 31 - 1): return .weekOfYear
        case ...(day * 366): return .month
        default: return .year
        }
    }

    /// Charts centres a bar inside the calendar unit that contains its bucket.
    private static func slot(for bucket: Int64, unit: Calendar.Component) -> Slot {
        let date = bucketDate(bucket)
        guard let interval = Calendar.current.dateInterval(of: unit, for: date) else {
            return Slot(center: bucket, halfWidth: 0)
        }
        let center = interval.start.addingTimeInterval(interval.duration / 2)
        return Slot(center: Int64(center.timeIntervalSince1970 * 1000), halfWidth: Int64(interval.duration * 500))
    }

    private static func shifted(_ date: Date, by units: Int, unit: Calendar.Component) -> Date {
        Calendar.current.date(byAdding: unit, value: units, to: date) ?? date
    }
}

/// Loads analytics stats from /usage with date-range and provider/model filters.
@MainActor
final class AnalyticsViewModel: ObservableObject {
    enum RangePreset: String, CaseIterable, Identifiable {
        case day = "Day"
        case week = "Week"
        case month = "Month"
        case year = "Year"
        var id: Self { self }
    }

    private let server = ServerManager.shared

    @Published private(set) var stats: APIClient.AnalyticsStats?
    /// Chart axis geometry for the published stats; rebuilt only on load.
    @Published private(set) var geometry = ChartGeometry.empty
    @Published private(set) var isLoading = false
    /// Message of the newest load if it failed; cleared when a new load starts.
    @Published private(set) var loadError: String?
    @Published private(set) var providers: [String] = []
    @Published private(set) var models: [String] = []
    @Published var preset: RangePreset = .week
    @Published var from: Date = Date().addingTimeInterval(-7 * 86_400)
    @Published var to: Date = Date()
    @Published var selectedProvider: String?
    @Published var selectedModel: String?

    private var pairs: [APIClient.ProviderModel] = []

    /// The single in-flight load; cancelled and replaced by every new load so
    /// a superseded request stops hitting the wire and only the newest query
    /// can commit.
    private var loadTask: Task<Void, Never>?
    /// Bumped on every load; a commit is only allowed while its generation is
    /// still the newest one, so a superseded response is discarded.
    private var loadGeneration = 0

    /// Immutable query captured when a load starts; the fetch and its commit
    /// read from this snapshot only, never from mutable view-model state.
    private struct LoadQuery {
        let port: Int
        let key: String
        let from: Date
        let to: Date
        let provider: String?
        let model: String?
        let includeHeatmap: Bool
        let pinsDay: Bool
    }

    /// Outcome of one load, published only by the generation that owns it.
    private enum LoadOutcome {
        case loaded(APIClient.AnalyticsStats, ChartGeometry)
        case failed(String)
    }

    init() {
        applyPreset(.week)
    }

    /// (Re)load stats for the current filters and the provider/model option lists.
    func load() {
        loadTask?.cancel()
        loadGeneration += 1
        let generation = loadGeneration
        guard server.state.isRunning else {
            stats = nil
            geometry = .empty
            loadError = nil
            isLoading = false
            return
        }
        let query = LoadQuery(
            port: server.port,
            key: server.key,
            from: from,
            to: to,
            provider: selectedProvider,
            model: selectedModel,
            includeHeatmap: preset == .year,
            pinsDay: preset == .day
        )
        isLoading = true
        loadError = nil
        loadTask = Task { [weak self] in
            guard let self else { return }
            self.commit(await Self.fetch(query), asOf: generation)
        }
    }

    /// Cancelling a superseded load surfaces as a thrown error here, so it
    /// lands in `.failed` and is then discarded by the generation guard.
    private static func fetch(_ query: LoadQuery) async -> LoadOutcome {
        do {
            let stats = try await APIClient.getAnalytics(
                port: query.port,
                key: query.key,
                from: query.from,
                to: query.to,
                provider: query.provider,
                model: query.model,
                includeHeatmap: query.includeHeatmap
            )
            return .loaded(stats, ChartGeometry(stats: stats, pinsDay: query.pinsDay, from: query.from, to: query.to))
        } catch {
            return .failed(error.localizedDescription)
        }
    }

    /// Publish the outcome unless a newer load has already superseded it.
    private func commit(_ outcome: LoadOutcome, asOf generation: Int) {
        guard loadGeneration == generation else { return }
        switch outcome {
        case .loaded(let loaded, let geometry):
            stats = loaded
            self.geometry = geometry
            applyPairs(loaded.providerModels)
        case .failed(let message):
            loadError = message
        }
        isLoading = false
    }

    func selectPreset(_ p: RangePreset) {
        preset = p
        applyPreset(p)
        load()
    }

    /// Shift the window by one period (−1 past, +1 future). Semantic: the
    /// target window is recomputed as the full aligned period containing
    /// `from ± period`, so month navigation always yields whole calendar
    /// months (Feb → Mar is a full 31-day March, not Mar 28).
    func navigate(_ direction: Int) {
        let component: Calendar.Component
        switch preset {
        case .day: component = .day
        case .week: component = .weekOfYear
        case .month: component = .month
        case .year: component = .year
        }
        guard let shifted = Calendar.current.date(byAdding: component, value: direction, to: from),
              let window = periodWindow(containing: shifted, preset: preset) else { return }
        from = window.0
        to = window.1
        load()
    }

    func selectProvider(_ p: String?) {
        selectedProvider = p
        models = providerModels(p)
        if let m = selectedModel, !models.contains(m) { selectedModel = nil }
        load()
    }

    func selectModel(_ m: String?) {
        selectedModel = m
        providers = providersOffering(m)
        if let p = selectedProvider, !providers.contains(p) { selectedProvider = nil }
        load()
    }

    /// Calendar-aligned ranges:
    ///     day = 00:00 to end of day,
    ///     week = Monday 00:00 to Sunday end,
    ///     month = 1st 00:00 to end of month,
    ///     year = Jan 1st 00:00 to end of year.
    /// `to` sits 1ms before the next period's start so the inclusive `time <= to` filter can't bleed into the next period.
    /// `applyPreset` anchors at now; `navigate` anchors at the shifted `from`.
    private func applyPreset(_ p: RangePreset) {
        let now = Date()
        if let window = periodWindow(containing: now, preset: p) {
            from = window.0
            to = window.1
        }
    }

    private func periodWindow(containing anchor: Date, preset: RangePreset) -> (Date, Date)? {
        let cal = Calendar.current
        switch preset {
        case .day:
            let start = cal.startOfDay(for: anchor)
            guard let next = cal.date(byAdding: .day, value: 1, to: start) else { return nil }
            return (start, next.addingTimeInterval(-0.001))
        case .week:
            var week = cal
            week.firstWeekday = 2 // Monday
            guard let interval = week.dateInterval(of: .weekOfYear, for: anchor) else { return nil }
            return (interval.start, interval.end.addingTimeInterval(-0.001))
        case .month:
            guard let interval = cal.dateInterval(of: .month, for: anchor) else { return nil }
            return (interval.start, interval.end.addingTimeInterval(-0.001))
        case .year:
            guard let interval = cal.dateInterval(of: .year, for: anchor) else { return nil }
            return (interval.start, interval.end.addingTimeInterval(-0.001))
        }
    }

    /// Models the provider has served, or every distinct model when no provider is selected.
    private func providerModels(_ provider: String?) -> [String] {
        let scoped = provider.map { p in pairs.filter { $0.provider == p } } ?? pairs
        return Array(Set(scoped.map(\.model))).sorted()
    }

    /// Providers that have served the model, or every provider when no model is selected.
    private func providersOffering(_ model: String?) -> [String] {
        let scoped = model.map { m in pairs.filter { $0.model == m } } ?? pairs
        return Array(Set(scoped.map(\.provider))).sorted()
    }

    /// Adopt the server's all-time provider/model pairs and refresh both menus
    /// against the current selection.
    private func applyPairs(_ newPairs: [APIClient.ProviderModel]) {
        pairs = newPairs
        providers = providersOffering(selectedModel)
        models = providerModels(selectedProvider)
    }
}

struct AnalyticsView: View {
    enum ChartMetric: String, CaseIterable, Identifiable {
        case requests = "Requests"
        case tokens = "Tokens"
        var id: Self { self }
    }

    @StateObject private var viewModel = AnalyticsViewModel()
    @State private var chartMetric: ChartMetric = .requests

    var body: some View {
        VStack(spacing: 0) {
            filtersBar
            Divider()
            content
        }
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button {
                    viewModel.load()
                } label: {
                    Label("Refresh", systemImage: "arrow.clockwise")
                }
                .disabled(viewModel.isLoading)
            }
        }
        .onAppear { viewModel.load() }
        .onReceive(ServerManager.shared.$state) { state in
            if state.isRunning { viewModel.load() }
        }
    }

    // MARK: Filters

    private var filtersBar: some View {
        GeometryReader { geo in
            HStack(spacing: 12) {
                rangePicker
                Spacer(minLength: 0)
                if geo.size.width >= compactWidth {
                    filterTrailing
                } else {
                    compactTrailing
                }
            }
        }
        .frame(height: 26)
        .padding(.horizontal, 20)
        .padding(.vertical, 12)
    }

    /// Below this detail-column width (window ≈ 950pt) the Model selector and
    /// the Provider label are dropped. Wrapping the bar in a GeometryReader
    /// keeps its minimum width at 0 even though the full layout is ~660pt, so
    /// the detail column can't impose a huge minimum on NavigationSplitView -
    /// otherwise its NSSplitView overflows when the window is narrow and
    /// shoves the sidebar off the window's left edge.
    private let compactWidth: CGFloat = 660

    private let rangePickerWidth: CGFloat = 300

    private var rangePicker: some View {
        Picker("Range", selection: Binding(
            get: { viewModel.preset },
            set: { viewModel.selectPreset($0) }
        )) {
            ForEach(AnalyticsViewModel.RangePreset.allCases) { p in
                Text(p.rawValue).tag(p)
            }
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        .frame(minWidth: 250, idealWidth: rangePickerWidth, maxWidth: rangePickerWidth, alignment: .leading)
    }

    private var filterTrailing: some View {
        HStack(spacing: 12) {
            progressSlot
            Text("Provider")
                .foregroundStyle(.secondary)
                .fixedSize()
            providerPicker
            Text("Model")
                .foregroundStyle(.secondary)
                .fixedSize()
            modelPicker
        }
    }

    private var compactTrailing: some View {
        HStack(spacing: 12) {
            progressSlot
            providerPicker
        }
    }

    private var progressSlot: some View {
        // Reserved slot: the layout width stays constant while loading,
        // so selecting a preset can't shift the bar or resize the split.
        ProgressView()
            .controlSize(.small)
            .frame(width: 16)
            .opacity(viewModel.isLoading && viewModel.stats != nil ? 1 : 0)
    }

    private var providerPicker: some View {
        Picker("Provider", selection: Binding(
            get: { viewModel.selectedProvider },
            set: { viewModel.selectProvider($0) }
        )) {
            Text("All providers").tag(String?.none)
            ForEach(viewModel.providers, id: \.self) { p in
                Text(p).tag(String?.some(p))
            }
        }
        .labelsHidden()
        .pickerStyle(.menu)
        .frame(width: 110)
    }

    private var modelPicker: some View {
        Picker("Model", selection: Binding(
            get: { viewModel.selectedModel },
            set: { viewModel.selectModel($0) }
        )) {
            Text("All models").tag(String?.none)
            ForEach(viewModel.models, id: \.self) { m in
                Text(m).tag(String?.some(m))
            }
        }
        .labelsHidden()
        .pickerStyle(.menu)
        .frame(width: 100)
    }

    // MARK: Content

    @ViewBuilder
    private var content: some View {
        if viewModel.isLoading && viewModel.stats == nil {
            ProgressView("Loading…")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if let stats = viewModel.stats {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    if let error = viewModel.loadError {
                        loadErrorBanner(error)
                    }
                    statCards(stats)
                    chartCard(stats)
                    if viewModel.preset == .year, !stats.heatmap.isEmpty {
                        heatmapCard(stats)
                    }
                    breakdownSection(stats)
                }
                .padding(20)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        } else if let error = viewModel.loadError {
            loadErrorState(error)
        } else if ServerManager.shared.state.isRunning {
            VStack(spacing: 8) {
                Image(systemName: "chart.bar.xaxis")
                    .font(.system(size: 36))
                    .foregroundStyle(.secondary)
                Text("No analytics yet.")
                    .font(.headline)
                Text("Requests logged by the proxy will appear here.")
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            VStack(spacing: 8) {
                Image(systemName: "power")
                    .font(.system(size: 36))
                    .foregroundStyle(.secondary)
                Text("The proxy server isn't running.")
                    .font(.headline)
                Text("Start it from the menu bar or the Overview panel.")
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    // MARK: Load failure

    /// Shown when a refresh failed but the previous stats are still on screen.
    private func loadErrorBanner(_ message: String) -> some View {
        HStack {
            Label(message, systemImage: "exclamationmark.triangle.fill")
                .foregroundStyle(.orange)
            Spacer()
            Button("Retry") { viewModel.load() }
                .controlSize(.small)
        }
        .font(.callout)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color(nsColor: .controlBackgroundColor)))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Color(nsColor: .separatorColor)))
    }

    /// Shown when the first load failed and there are no stats to keep.
    private func loadErrorState(_ message: String) -> some View {
        VStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle")
                .font(.system(size: 36))
                .foregroundStyle(.secondary)
            Text("Couldn't load analytics.")
                .font(.headline)
            Text(message)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: Card wrapper

    @ViewBuilder
    private func card(@ViewBuilder _ content: () -> some View) -> some View {
        content()
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 14)
    }

    // MARK: Stat cards

    private func statCards(_ stats: APIClient.AnalyticsStats) -> some View {
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 12), count: 4), spacing: 12) {
            StatCard(title: "Requests", value: Format.compact(stats.count), icon: "arrow.left.arrow.right")
            StatCard(title: "Error rate", value: Format.rate(stats.errorCount, of: stats.count), icon: "exclamationmark.triangle")
            StatCard(title: "Avg TTFT", value: Format.duration(stats.avgTtftMs), icon: "bolt")
            StatCard(title: "Avg duration", value: Format.duration(stats.avgDurationMs), icon: "timer")
            StatCard(title: "Input tokens", value: Format.compact(stats.inTokens), icon: "arrow.up.circle")
            StatCard(title: "Cache rate", value: Format.rate(stats.cachedTokens, of: stats.inTokens), icon: "percent")
            StatCard(title: "Output tokens", value: Format.compact(stats.outTokens), icon: "arrow.down.circle")
        }
    }

    // MARK: Chart

    private func chartCard(_ stats: APIClient.AnalyticsStats) -> some View {
        card {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text("Usage over time")
                        .font(.headline)
                    Spacer()
                    HStack(spacing: 6) {
                        Button {
                            viewModel.navigate(-1)
                        } label: {
                            Image(systemName: "chevron.left")
                        }
                        .buttonStyle(.borderless)
                        .help("Previous \(stepName)")

                        Button {
                            viewModel.navigate(1)
                        } label: {
                            Image(systemName: "chevron.right")
                        }
                        .buttonStyle(.borderless)
                        .disabled(!canNavigateForward)
                        .help("Next \(stepName)")
                    }
                    .font(.callout)
                    Picker("Metric", selection: $chartMetric) {
                        ForEach(ChartMetric.allCases) { m in
                            Text(m.rawValue).tag(m)
                        }
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                    .frame(width: 180, alignment: .trailing)
                }
                if stats.series.isEmpty {
                    Text("No usage in this range.")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .center)
                        .padding(.vertical, 40)
                } else {
                    let style = modelColors(stats)
                    let geometry = viewModel.geometry
                    Chart {
                        chartMarks(stats, style, geometry)
                    }
                    .chartForegroundStyleScale(domain: style.domain, range: style.range)
                    .chartLegend(chartMetric == .tokens ? .visible : .hidden)
                    .chartXScale(domain: geometry.domain)
                    .frame(height: 240)
                    .chartXAxis {
                        AxisMarks(values: .automatic) { _ in
                            AxisGridLine()
                            AxisValueLabel(format: axisFormat)
                        }
                    }
                    .chartYAxis {
                        AxisMarks(position: .trailing) { value in
                            AxisGridLine()
                            AxisValueLabel {
                                if let count = value.as(Int.self) {
                                    Text(Format.compact(count))
                                } else if let count = value.as(Double.self) {
                                    Text(Format.compact(Int(count)))
                                }
                            }
                        }
                    }
                    .chartOverlay { proxy in
                        GeometryReader { _ in
                            Rectangle()
                                .fill(Color.clear)
                                .contentShape(Rectangle())
                                .onContinuousHover { phase in
                                    guard chartMetric == .tokens else { return }
                                    switch phase {
                                    case .active(let location):
                                        if let (date, _) = proxy.value(at: location, as: (Date, Int).self) {
                                            hoveredBucket = viewModel.geometry.nearestBucket(to: date)
                                        }
                                    case .ended:
                                        hoveredBucket = nil
                                    }
                                }
                        }
                    }
                    .onChange(of: chartMetric) { hoveredBucket = nil }
                }
            }
        }
    }

    @ChartContentBuilder
    private func chartMarks(_ stats: APIClient.AnalyticsStats, _ style: ModelColors, _ geometry: ChartGeometry) -> some ChartContent {
        switch chartMetric {
        case .requests:
            ForEach(stats.series) { b in
                let d = bucketDate(b.bucket)
                AreaMark(
                    x: .value("Time", d),
                    y: .value("Requests", b.count)
                )
                .interpolationMethod(.monotone)
                .foregroundStyle(.linearGradient(colors: [Color.accentColor.opacity(0.22), Color.accentColor.opacity(0.02)], startPoint: .top, endPoint: .bottom))

                LineMark(
                    x: .value("Time", d),
                    y: .value("Requests", b.count)
                )
                .interpolationMethod(.monotone)
                .foregroundStyle(Color.accentColor)
                .lineStyle(StrokeStyle(lineWidth: 2))

                PointMark(
                    x: .value("Time", d),
                    y: .value("Requests", b.count)
                )
                .symbolSize(chartPointSymbolSize)
                .foregroundStyle(Color.accentColor)
            }
        case .tokens:
            if stats.seriesByModel.isEmpty {
                // Older server without a per-model series: fall back to total tokens per bucket.
                ForEach(stats.series) { b in
                    BarMark(
                        x: .value("Time", bucketDate(b.bucket), unit: geometry.unit),
                        y: .value("Tokens", b.inTokens + b.outTokens)
                    )
                    .foregroundStyle(Color.accentColor)
                    .cornerRadius(2)
                }
            } else {
                // Charts stacks bottom-up, so feed Z→A to put A–Z on top.
                ForEach(familyMajorSeries(stats).reversed()) { point in
                    BarMark(
                        x: .value("Time", bucketDate(point.bucket), unit: geometry.unit),
                        y: .value("Tokens", point.inTokens + point.outTokens)
                    )
                    .foregroundStyle(by: .value("Model", style.styleKeyByModel[point.model] ?? point.model))
                    .cornerRadius(2)
                }
                if let hovered = hoveredBucket,
                   stats.seriesByModel.contains(where: { $0.bucket == hovered }) {
                    hoverRule(hovered, stats, style, geometry)
                }
            }
        }
    }

    /// Swift Charts stacks marks in data order, so siblings go next to each
    /// other and a bar reads as a few family bands instead of the same color
    /// reappearing between unrelated segments. The legend and the hover card
    /// derive from `modelOrder` too, so all three list a family in one place.
    private func familyMajorSeries(_ stats: APIClient.AnalyticsStats) -> [APIClient.SeriesModelPoint] {
        stats.seriesByModel.sorted { lhs, rhs in
            lhs.bucket != rhs.bucket ? lhs.bucket < rhs.bucket : modelOrder(lhs.model, rhs.model)
        }
    }

    /// Hide point markers once buckets get dense - they read as noise.
    private var chartPointSymbolSize: CGFloat {
        guard let stats = viewModel.stats else { return 36 }
        return stats.series.count > 16 ? 0 : 36
    }

    // MARK: Period navigation

    private var stepName: String {
        switch viewModel.preset {
        case .day: "day"
        case .week: "week"
        case .month: "month"
        case .year: "year"
        }
    }

    /// Forward is off once the window already includes the present -
    /// there is no data in the future.
    private var canNavigateForward: Bool {
        viewModel.to < Date()
    }

    // MARK: Chart hover (tokens)

    @State private var hoveredBucket: Int64?

    private func hoverRule(
        _ bucket: Int64,
        _ stats: APIClient.AnalyticsStats,
        _ style: ModelColors,
        _ geometry: ChartGeometry
    ) -> some ChartContent {
        RuleMark(x: .value("Hover", geometry.center(of: bucket)))
            .foregroundStyle(Color(nsColor: .separatorColor))
            .lineStyle(StrokeStyle(lineWidth: 1, dash: [4, 3]))
            .annotation(position: .top, overflowResolution: .init(x: .fit(to: .chart), y: .disabled)) {
                tokensHoverCard(bucket, stats, style, geometry)
            }
    }

    /// Hover-card header. Single-day buckets show one date (with time when
    /// hourly); aggregated groups wider than a day show the covered range,
    /// e.g. "Jun 9 \u{2013} Jun 10, 2026".
    private func hoverHeader(_ bucket: Int64, _ stats: APIClient.AnalyticsStats, _ geometry: ChartGeometry) -> String {
        let step = geometry.stepMs
        let start = bucketDate(bucket)
        let nextStart = stats.series.first { $0.bucket > bucket }?.bucket
            ?? Int64(geometry.domain.upperBound.timeIntervalSince1970 * 1000)
        let end = bucketDate(max(bucket, min(bucket + step, nextStart) - 1))
        if step <= 86_400_000 {
            let time: Date.FormatStyle.TimeStyle = step <= 3_600_000 ? .shortened : .omitted
            return start.formatted(Date.FormatStyle(date: .abbreviated, time: time))
        }
        let sameYear = Calendar.current.isDate(start, equalTo: end, toGranularity: .year)
        let startText = sameYear
            ? start.formatted(.dateTime.month().day())
            : start.formatted(Date.FormatStyle(date: .abbreviated, time: .omitted))
        let endText = end.formatted(Date.FormatStyle(date: .abbreviated, time: .omitted))
        return "\(startText) \u{2013} \(endText)"
    }

    private func tokensHoverCard(
        _ bucket: Int64,
        _ stats: APIClient.AnalyticsStats,
        _ style: ModelColors,
        _ geometry: ChartGeometry
    ) -> some View {
        let points = familyMajorSeries(stats).filter { $0.bucket == bucket }
        let totalIn = points.reduce(0) { $0 + $1.inTokens }
        let totalOut = points.reduce(0) { $0 + $1.outTokens }
        let count = points.reduce(0) { $0 + $1.count }
        let header = hoverHeader(bucket, stats, geometry)
        return VStack(alignment: .leading, spacing: 4) {
            Text(header)
                .font(.caption2)
                .foregroundStyle(.secondary)
            ForEach(points) { p in
                HStack(spacing: 6) {
                    Circle()
                        .fill(style.colorByModel[p.model] ?? .accentColor)
                        .frame(width: 7, height: 7)
                    Text(p.model)
                        .font(.caption)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Spacer(minLength: 8)
                    Text("\u{2191}\(Format.compact(p.inTokens)) \u{2193}\(Format.compact(p.outTokens))")
                        .font(.caption)
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                }
            }
            Divider()
            HStack {
                Text("Total")
                    .font(.caption)
                    .fontWeight(.medium)
                Spacer(minLength: 0)
                Text("\u{2191}\(Format.compact(totalIn)) \u{2193}\(Format.compact(totalOut)) \u{00b7} \(count) req")
                    .font(.caption)
                    .monospacedDigit()
            }
        }
        .padding(8)
        .frame(width: 230)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color(nsColor: .controlBackgroundColor))
            .shadow(color: .black.opacity(0.18), radius: 5, y: 2))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Color(nsColor: .separatorColor)))
    }

    private var axisFormat: Date.FormatStyle {
        switch viewModel.preset {
            case .day: .dateTime.hour()
            default: .dateTime.month().day()
        }
    }

    private let modelPalette: [Color] = [
        .blue, .green, .orange, .purple, .teal, .pink, .indigo, .mint, .red, .yellow,
    ]

    private let preferredFamilyColors: [String: Color] = [
        "claude": .orange,
        "deepseek": .indigo,
        "gemini": .green,
        "kimi": .pink,
    ]

    private struct ModelColors {
        let styleKeyByModel: [String: String]
        let colorByModel: [String: Color]
        let domain: [String]
        let range: [Color]
    }

    /// One colour per legend entry: the family when several of its models share
    /// the chart, the model itself otherwise. Styling follows the same key, so
    /// the legend never shows two swatches of one colour.
    private func modelColors(_ stats: APIClient.AnalyticsStats) -> ModelColors {
        let models = Array(Set(stats.seriesByModel.map(\.model))).sorted(by: modelOrder)
        let families = Array(Set(models.map(modelFamily))).sorted()
        let groupsByFamily = families.count < models.count || models.count > modelPalette.count
        let keys = groupsByFamily ? families : models
        let colorByKey = keyColorMap(keys)
        let styleKeyByModel = Dictionary(uniqueKeysWithValues: models.map { model in
            (model, groupsByFamily ? modelFamily(model) : model)
        })
        let colorByModel = styleKeyByModel.mapValues { colorByKey[$0] ?? .accentColor }
        let range = keys.map { colorByKey[$0] ?? .accentColor }
        return ModelColors(
            styleKeyByModel: styleKeyByModel,
            colorByModel: colorByModel,
            domain: keys.isEmpty ? ["Tokens"] : keys,
            range: range.isEmpty ? [.accentColor] : range)
    }

    private func keyColorMap(_ keys: [String]) -> [String: Color] {
        let preferred = keys.compactMap { key in
            preferredFamilyColors[modelFamily(key)].map { (key, $0) }
        }
        let reservedColors = preferred.map(\.1)
        let sparePalette = modelPalette.filter { !reservedColors.contains($0) }
        let availablePalette = sparePalette.isEmpty ? modelPalette : sparePalette
        let fallback = keys
            .filter { preferredFamilyColors[modelFamily($0)] == nil }
            .enumerated()
            .map { ($0.element, availablePalette[$0.offset % availablePalette.count]) }
        return Dictionary(preferred + fallback, uniquingKeysWith: { first, _ in first })
    }

    private func modelFamily(_ model: String) -> String {
        let separators: Set<Character> = ["-", "_", ":", "/", "@", " "]
        guard let separator = model.firstIndex(where: separators.contains) else {
            return model.lowercased()
        }
        let family = model[..<separator]
        return family.isEmpty ? model.lowercased() : family.lowercased()
    }

    private func modelOrder(_ lhs: String, _ rhs: String) -> Bool {
        let (left, right) = (modelFamily(lhs), modelFamily(rhs))
        return left == right ? lhs < rhs : left < right
    }

    // MARK: Heatmap (Year only)

    private func heatmapCard(_ stats: APIClient.AnalyticsStats) -> some View {
        card {
            VStack(alignment: .leading, spacing: 12) {
                Text("Activity heatmap")
                    .font(.headline)
                UsageHeatmapView(days: stats.heatmap, from: viewModel.from, to: viewModel.to)
            }
        }
    }

    // MARK: Breakdown

    private func breakdownSection(_ stats: APIClient.AnalyticsStats) -> some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 340), spacing: 16, alignment: .top)], alignment: .leading, spacing: 20) {
            groupCard("By provider", stats.byProvider.sortedByTokens, totalTokens: stats.inTokens + stats.outTokens)
            groupCard("By model", stats.byModel.sortedByTokens, totalTokens: stats.inTokens + stats.outTokens)
        }
    }

    private func groupCard(_ title: String, _ groups: [APIClient.AnalyticsGroup], totalTokens: Int) -> some View {
        card {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text(title)
                        .font(.headline)
                    Spacer()
                    Text(groups.isEmpty ? "No data" : "\(groups.count) entries")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                ForEach(groups) { g in
                    groupRow(g, totalTokens: totalTokens)
                }
            }
        }
        .frame(maxHeight: .infinity, alignment: .top)
    }

    private func groupRow(_ g: APIClient.AnalyticsGroup, totalTokens: Int) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .firstTextBaseline) {
                Text(g.key)
                    .fontWeight(.medium)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer()
                Text("\(Format.rate(g.inTokens + g.outTokens, of: totalTokens)) · ↑\(Format.compact(g.inTokens)) ↓\(Format.compact(g.outTokens)) · \(g.count) req")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
            }
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule().fill(Color(nsColor: .quaternaryLabelColor))
                    Capsule().fill(Color.accentColor.gradient)
                        .frame(width: max(2, geo.size.width * groupProgress(g, totalTokens)))
                }
            }
            .frame(height: 6)
        }
        .padding(.vertical, 2)
        .help("\(g.key): \(g.count) requests, \(g.inTokens) in / \(g.outTokens) out tokens")
    }

    private func groupProgress(_ g: APIClient.AnalyticsGroup, _ total: Int) -> Double {
        total > 0 ? Double(g.inTokens + g.outTokens) / Double(total) : 0
    }
}

private extension Array where Element == APIClient.AnalyticsGroup {
    var sortedByTokens: [APIClient.AnalyticsGroup] {
        sorted { ($0.inTokens + $0.outTokens) > ($1.inTokens + $1.outTokens) }
    }
}
