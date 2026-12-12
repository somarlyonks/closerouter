import SwiftUI

/// GitHub-style year heatmap: one square per calendar day, colored by request
/// count. Rendered only for the Year preset. `days` is the server's sparse
/// per-day list; the grid expands every calendar day in `from...to`, treating
/// absent days as zero.
struct UsageHeatmapView: View {
    struct Cell {
        let date: Date
        let count: Int
        let inTokens: Int
        let outTokens: Int
        let cachedTokens: Int
    }

    /// Precomputed 2D calendar grid (`[weekCol][weekdayRow]`, Monday = 0) so
    /// redraws and hover hit-testing do O(1) lookups without touching Calendar.
    private struct GridData {
        let columns: [[Cell?]]
        let monthLabels: [(col: Int, text: String)]
        let sqrtMax: Double

        var weekCount: Int { max(1, columns.count) }

        init(days: [APIClient.AnalyticsBucket], from: Date, to: Date) {
            var cal = Calendar.current
            cal.firstWeekday = 2 // Monday
            let start = cal.startOfDay(for: from)
            let end = cal.startOfDay(for: to)
            guard start <= end,
                  let gridStart = cal.dateInterval(of: .weekOfYear, for: start)?.start else {
                columns = []
                monthLabels = []
                sqrtMax = 1
                return
            }

            let lookup = Dictionary(uniqueKeysWithValues: days.map { ($0.bucket, $0) })
            let totalDays = (cal.dateComponents([.day], from: gridStart, to: end).day ?? 0) + 1
            let weeks = max(1, (totalDays + 6) / 7)
            var cols = Array(repeating: Array<Cell?>(repeating: nil, count: 7), count: weeks)
            var months: [(col: Int, text: String)] = []
            var seenMonth = -1
            var peak = 0

            var cursor = start
            while cursor <= end {
                let offset = cal.dateComponents([.day], from: gridStart, to: cursor).day ?? 0
                let col = offset / 7
                let row = offset % 7
                if col >= 0, col < weeks, row >= 0, row < 7 {
                    let ms = Int64(cursor.timeIntervalSince1970 * 1000)
                    let day = lookup[ms]
                    let count = day?.count ?? 0
                    peak = max(peak, count)
                    cols[col][row] = Cell(
                        date: cursor,
                        count: count,
                        inTokens: day?.inTokens ?? 0,
                        outTokens: day?.outTokens ?? 0,
                        cachedTokens: day?.cachedTokens ?? 0
                    )
                    let month = cal.component(.month, from: cursor)
                    if month != seenMonth {
                        seenMonth = month
                        if months.last?.col != col {
                            months.append((col, cursor.formatted(.dateTime.month(.abbreviated))))
                        }
                    }
                }
                guard let next = cal.date(byAdding: .day, value: 1, to: cursor), next > cursor else { break }
                cursor = next
            }

            columns = cols
            monthLabels = months
            sqrtMax = Double(max(peak, 1)).squareRoot()
        }
    }

    private let gridData: GridData
    @State private var hovered: (cell: Cell, point: CGPoint)?

    private let weekdayColumnWidth: CGFloat = 28
    private let monthRowHeight: CGFloat = 18
    private let cellGap: CGFloat = 2

    init(days: [APIClient.AnalyticsBucket], from: Date, to: Date) {
        self.gridData = GridData(days: days, from: from, to: to)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            heatmapGrid
            legend
        }
    }

    /// Cell fill: light gray for zero, accent ramped by sqrt(count) so bursty
    /// traffic doesn't flatten the whole year into one level.
    private func levelColor(_ count: Int) -> Color {
        guard count > 0 else { return Color(nsColor: .quaternaryLabelColor).opacity(0.45) }
        let t = min(1, Double(count).squareRoot() / gridData.sqrtMax)
        return Color.accentColor.opacity(0.2 + 0.8 * t)
    }

    // MARK: Grid

    private var heatmapGrid: some View {
        let weeks = gridData.weekCount
        return Canvas { context, size in
            let pitch = size.width / CGFloat(weeks)
            let cellSize = max(1, pitch - cellGap)
            let radius = min(2, cellSize * 0.25)
            for col in 0..<gridData.columns.count {
                for row in 0..<7 {
                    guard let cell = gridData.columns[col][row] else { continue }
                    let rect = CGRect(
                        x: CGFloat(col) * pitch,
                        y: CGFloat(row) * pitch,
                        width: cellSize,
                        height: cellSize
                    )
                    context.fill(
                        Path(roundedRect: rect, cornerRadius: radius),
                        with: .color(levelColor(cell.count))
                    )
                }
            }
        }
        .aspectRatio(CGFloat(weeks) / 7.0, contentMode: .fit)
        .padding(.leading, weekdayColumnWidth)
        .padding(.top, monthRowHeight)
        .overlay {
            GeometryReader { geo in
                let plotWidth = max(0, geo.size.width - weekdayColumnWidth)
                let pitch = plotWidth / CGFloat(weeks)
                ZStack(alignment: .topLeading) {
                    // Month headers along the top edge.
                    ForEach(gridData.monthLabels, id: \.col) { item in
                        Text(item.text)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .fixedSize()
                            .offset(x: weekdayColumnWidth + CGFloat(item.col) * pitch)
                    }
                    // Mon / Wed / Fri labels along the left edge.
                    ForEach([(0, "Mon"), (2, "Wed"), (4, "Fri")], id: \.0) { row, name in
                        Text(name)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .frame(width: weekdayColumnWidth - 4, height: pitch, alignment: .trailing)
                            .offset(y: monthRowHeight + CGFloat(row) * pitch)
                    }
                    // Hover hit-testing over the plot area.
                    Color.clear
                        .contentShape(Rectangle())
                        .frame(width: plotWidth, height: max(0, geo.size.height - monthRowHeight))
                        .offset(x: weekdayColumnWidth, y: monthRowHeight)
                        .onContinuousHover { phase in
                            switch phase {
                            case .active(let location):
                                hovered = hitTest(at: location, pitch: pitch)
                            case .ended:
                                hovered = nil
                            }
                        }
                    if let hovered {
                        let w = geo.size.width
                        HeatmapTooltip(cell: hovered.cell)
                            .position(
                                x: min(max(weekdayColumnWidth + hovered.point.x, 84), max(84, w - 84)),
                                y: max(18, monthRowHeight + hovered.point.y - 24)
                            )
                            .allowsHitTesting(false)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity)
    }

    private func hitTest(at location: CGPoint, pitch: CGFloat) -> (cell: Cell, point: CGPoint)? {
        guard pitch > 0, !gridData.columns.isEmpty else { return nil }
        let col = Int(location.x / pitch)
        let row = Int(location.y / pitch)
        guard col >= 0, col < gridData.columns.count,
              row >= 0, row < 7,
              let cell = gridData.columns[col][row] else { return nil }
        let point = CGPoint(
            x: (CGFloat(col) + 0.5) * pitch,
            y: (CGFloat(row) + 0.5) * pitch
        )
        return (cell, point)
    }

    // MARK: Legend

    private let heatmapGradient: [Color] = [
        Color(nsColor: .quaternaryLabelColor),
        Color.accentColor.opacity(0.35),
        Color.accentColor.opacity(0.7),
        Color.accentColor,
    ]

    private var legend: some View {
        HStack(spacing: 6) {
            Text("Less")
                .font(.caption2)
                .foregroundStyle(.secondary)
            RoundedRectangle(cornerRadius: 2)
                .fill(LinearGradient(colors: heatmapGradient, startPoint: .leading, endPoint: .trailing))
                .frame(width: 90, height: 10)
            Text("More")
                .font(.caption2)
                .foregroundStyle(.secondary)
            Spacer()
        }
    }
}

// MARK: Tooltip

private extension UsageHeatmapView {
    struct HeatmapTooltip: View {
        let cell: Cell

        var body: some View {
            VStack(alignment: .leading, spacing: 3) {
                Text(cell.date.formatted(date: .abbreviated, time: .omitted))
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                HStack(spacing: 6) {
                    Text("\(cell.count) req")
                        .font(.caption)
                        .fontWeight(.medium)
                    if cell.inTokens > 0 || cell.outTokens > 0 {
                        Text("\u{2191}\(Format.compact(cell.inTokens)) \u{2193}\(Format.compact(cell.outTokens))")
                            .font(.caption)
                            .monospacedDigit()
                            .foregroundStyle(.secondary)
                    }
                }
            }
            .padding(8)
            .background(
                RoundedRectangle(cornerRadius: 8)
                    .fill(Color(nsColor: .controlBackgroundColor))
                    .shadow(color: .black.opacity(0.18), radius: 5, y: 2)
            )
            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Color(nsColor: .separatorColor)))
        }
    }
}
