import SwiftUI

/// Shared number and duration formatters across Overview, Logs, Analytics, and Heatmap views.
enum Format {
    static func compact(_ n: Int) -> String {
        n.formatted(.number.notation(.compactName))
    }

    static func duration(_ ms: Int) -> String {
        if ms >= 1000 { return String(format: "%.2fs", Double(ms) / 1000) }
        return "\(ms) ms"
    }

    static func rate(_ part: Int, of total: Int) -> String {
        guard total > 0 else { return "-" }
        return String(format: "%.1f%%", Double(part) / Double(total) * 100)
    }
}

/// Metric card shared by Overview and Analytics.
struct StatCard: View {
    let title: String
    let value: String
    let icon: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Image(systemName: icon)
                .foregroundStyle(.tint)
            Text(value)
                .font(.system(.title2, design: .rounded, weight: .semibold))
                .monospacedDigit()
                .lineLimit(1)
            Text(title)
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 14)
    }
}

extension ServerManager.State {
    /// Lowercase status line shown in the Config editor and Logs footers.
    func footerLabel(port: Int) -> String {
        switch self {
        case .running(let version):
            let v = version.map { " · v\($0)" } ?? ""
            return "server running\(v) on port \(port)"
        case .stopped:
            return "server stopped"
        case .starting:
            return "server starting…"
        case .stopping:
            return "server stopping…"
        }
    }

    /// Capitalized status line shown in Settings and the menu bar.
    func titleLabel(port: Int) -> String {
        switch self {
        case .running(let version):
            let v = version.map { " · v\($0)" } ?? ""
            return "Running\(v) on port \(port)"
        case .stopped:
            return "Stopped"
        case .starting:
            return "Starting…"
        case .stopping:
            return "Stopping…"
        }
    }
}
