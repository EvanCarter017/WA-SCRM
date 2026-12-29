import ActivityKit
import Foundation

/// Shared Live Activity attributes compiled into both `WADeskSCRM` and `WADeskWidgets`.
/// Every `ContentState` field matches the JSON keys emitted by `apns-push.cjs` (`aps.content-state`).
public struct SalesTickerAttributes: ActivityAttributes, Sendable {
    public struct ContentState: Codable, Hashable, Sendable {
        public var todayRevenue: String
        public var todayOrderCount: Int
        public var latestCustomerName: String
        public var latestOrderNo: String
        public var latestAmount: String
        public var latestStoreDomain: String
        public var latestTierBadge: String
        public var updatedAtEpoch: Int

        public init(
            todayRevenue: String,
            todayOrderCount: Int,
            latestCustomerName: String,
            latestOrderNo: String,
            latestAmount: String,
            latestStoreDomain: String,
            latestTierBadge: String,
            updatedAtEpoch: Int
        ) {
            self.todayRevenue = todayRevenue
            self.todayOrderCount = todayOrderCount
            self.latestCustomerName = latestCustomerName
            self.latestOrderNo = latestOrderNo
            self.latestAmount = latestAmount
            self.latestStoreDomain = latestStoreDomain
            self.latestTierBadge = latestTierBadge
            self.updatedAtEpoch = updatedAtEpoch
        }
    }

    public var siteLabel: String
    public var dayKey: String

    public init(siteLabel: String, dayKey: String) {
        self.siteLabel = siteLabel
        self.dayKey = dayKey
    }

    public static func formatCurrency(_ raw: String) -> String {
        let num = Double(raw.trimmingCharacters(in: .whitespacesAndNewlines)) ?? 0
        let fmt = NumberFormatter()
        fmt.numberStyle = .decimal
        fmt.minimumFractionDigits = 2
        fmt.maximumFractionDigits = 2
        let body = fmt.string(from: NSNumber(value: max(0, num))) ?? String(format: "%.2f", max(0, num))
        return "$\(body)"
    }

    public static func compactCurrency(_ raw: String) -> String {
        let num = max(0, Double(raw.trimmingCharacters(in: .whitespacesAndNewlines)) ?? 0)
        if num >= 10_000 {
            return String(format: "$%.1fk", num / 1000.0)
        }
        if num >= 1_000 {
            return String(format: "$%.0f", num)
        }
        return String(format: "$%.0f", num)
    }
}
