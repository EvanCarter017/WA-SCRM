@preconcurrency import ActivityKit
import Foundation
import Observation

public struct TodaySalesLatestOrder: Codable, Sendable, Equatable {
    public let customerId: String
    public let customerName: String
    public let orderNo: String
    public let amount: String
    public let storeDomain: String
    public let tierBadge: String
    public let paidAt: String

    enum CodingKeys: String, CodingKey {
        case customerId, customerName, orderNo, amount, storeDomain, tierBadge, paidAt
    }

    public init(
        customerId: String = "",
        customerName: String = "",
        orderNo: String = "",
        amount: String = "0.00",
        storeDomain: String = "",
        tierBadge: String = "",
        paidAt: String = ""
    ) {
        self.customerId = customerId
        self.customerName = customerName
        self.orderNo = orderNo
        self.amount = amount
        self.storeDomain = storeDomain
        self.tierBadge = tierBadge
        self.paidAt = paidAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        customerId = (try? c.decodeIfPresent(String.self, forKey: .customerId)) ?? ""
        customerName = (try? c.decodeIfPresent(String.self, forKey: .customerName)) ?? ""
        orderNo = (try? c.decodeIfPresent(String.self, forKey: .orderNo)) ?? ""
        if let s = try? c.decodeIfPresent(String.self, forKey: .amount) {
            amount = s
        } else if let d = try? c.decodeIfPresent(Double.self, forKey: .amount) {
            amount = String(format: "%.2f", d)
        } else {
            amount = "0.00"
        }
        storeDomain = (try? c.decodeIfPresent(String.self, forKey: .storeDomain)) ?? ""
        tierBadge = (try? c.decodeIfPresent(String.self, forKey: .tierBadge)) ?? ""
        paidAt = (try? c.decodeIfPresent(String.self, forKey: .paidAt)) ?? ""
    }
}

public struct TodaySalesSummaryResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let dayKey: String
    public let todayOrderCount: Int
    public let todayRevenue: String
    public let currency: String
    public let latest: TodaySalesLatestOrder?
    public let updatedAtEpoch: Int

    enum CodingKeys: String, CodingKey {
        case ok, dayKey, todayOrderCount, todayRevenue, currency, latest, updatedAtEpoch
    }

    public init(
        ok: Bool = true,
        dayKey: String = "",
        todayOrderCount: Int = 0,
        todayRevenue: String = "0.00",
        currency: String = "USD",
        latest: TodaySalesLatestOrder? = nil,
        updatedAtEpoch: Int = Int(Date().timeIntervalSince1970)
    ) {
        self.ok = ok
        self.dayKey = dayKey
        self.todayOrderCount = todayOrderCount
        self.todayRevenue = todayRevenue
        self.currency = currency
        self.latest = latest
        self.updatedAtEpoch = updatedAtEpoch
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? true
        dayKey = (try? c.decodeIfPresent(String.self, forKey: .dayKey)) ?? ""
        todayOrderCount = (try? c.decodeIfPresent(Int.self, forKey: .todayOrderCount)) ?? 0
        if let s = try? c.decodeIfPresent(String.self, forKey: .todayRevenue) {
            todayRevenue = s
        } else if let d = try? c.decodeIfPresent(Double.self, forKey: .todayRevenue) {
            todayRevenue = String(format: "%.2f", d)
        } else {
            todayRevenue = "0.00"
        }
        currency = (try? c.decodeIfPresent(String.self, forKey: .currency)) ?? "USD"
        latest = try? c.decodeIfPresent(TodaySalesLatestOrder.self, forKey: .latest)
        updatedAtEpoch = (try? c.decodeIfPresent(Int.self, forKey: .updatedAtEpoch)) ?? Int(Date().timeIntervalSince1970)
    }

    public func toContentState() -> SalesTickerAttributes.ContentState {
        SalesTickerAttributes.ContentState(
            todayRevenue: todayRevenue,
            todayOrderCount: todayOrderCount,
            latestCustomerName: latest?.customerName ?? "等待今日首单",
            latestOrderNo: latest?.orderNo ?? "今日实时播报中",
            latestAmount: latest?.amount ?? "0.00",
            latestStoreDomain: latest?.storeDomain ?? "",
            latestTierBadge: latest?.tierBadge ?? (todayOrderCount > 0 ? "S 级成交" : "实时监控"),
            updatedAtEpoch: updatedAtEpoch > 0 ? updatedAtEpoch : Int(Date().timeIntervalSince1970)
        )
    }
}

@MainActor
@Observable
final class LiveActivityManager {
    private var pushToStartTask: Task<Void, Never>?
    private var activityUpdatesTask: Task<Void, Never>?
    private var perActivityTokenTasks: [String: Task<Void, Never>] = [:]
    private weak var boundAPI: MobileAPIClient?

    var hasActiveActivity: Bool {
        !Activity<SalesTickerAttributes>.activities.isEmpty
    }

    var areActivitiesEnabled: Bool {
        ActivityAuthorizationInfo().areActivitiesEnabled
    }

    private var apnsEnv: String {
        #if DEBUG
        return "sandbox"
        #else
        return "production"
        #endif
    }

    func startObservingTokens(api: MobileAPIClient) {
        boundAPI = api
        guard areActivitiesEnabled else { return }

        // 1. iOS 17.2+ Push-to-Start token: lets server pop up the Lock Screen tall card on first deal even when App is closed
        if #available(iOS 17.2, *) {
            pushToStartTask?.cancel()
            pushToStartTask = Task { [weak self] in
                for await tokenData in Activity<SalesTickerAttributes>.pushToStartTokenUpdates {
                    guard !Task.isCancelled else { break }
                    let hex = PushPayloadParser.hexToken(from: tokenData)
                    await self?.uploadToken(hex, kind: "push_to_start", activityId: "")
                }
            }
        }

        // 2. Observe existing & newly started activities' update push tokens
        for act in Activity<SalesTickerAttributes>.activities {
            observeUpdateToken(for: act)
        }
        activityUpdatesTask?.cancel()
        activityUpdatesTask = Task { [weak self] in
            for await act in Activity<SalesTickerAttributes>.activityUpdates {
                guard !Task.isCancelled else { break }
                self?.observeUpdateToken(for: act)
            }
        }
    }

    func stopObserving() {
        pushToStartTask?.cancel()
        pushToStartTask = nil
        activityUpdatesTask?.cancel()
        activityUpdatesTask = nil
        for t in perActivityTokenTasks.values { t.cancel() }
        perActivityTokenTasks.removeAll()
    }

    private func observeUpdateToken(for activity: Activity<SalesTickerAttributes>) {
        let actId = activity.id
        perActivityTokenTasks[actId]?.cancel()
        nonisolated(unsafe) let act = activity
        perActivityTokenTasks[actId] = Task { [weak self] in
            for await tokenData in act.pushTokenUpdates {
                guard !Task.isCancelled else { break }
                let hex = PushPayloadParser.hexToken(from: tokenData)
                await self?.uploadToken(hex, kind: "activity_update", activityId: actId)
            }
        }
    }

    private func uploadToken(_ hex: String, kind: String, activityId: String) async {
        guard !hex.isEmpty, let api = boundAPI else { return }
        try? await api.registerLiveActivityToken(
            token: hex,
            tokenKind: kind,
            activityId: activityId,
            environment: apnsEnv
        )
    }

    @discardableResult
    func sync(summary: TodaySalesSummaryResponse, siteLabel: String, forceStart: Bool = false) async -> Bool {
        guard areActivitiesEnabled else { return false }
        let state = summary.toContentState()
        let content = ActivityContent(state: state, staleDate: Date().addingTimeInterval(8 * 3600))

        // If an activity already exists for the same dayKey, update it cleanly in-place; if stale day, replace it.
        let existing = Activity<SalesTickerAttributes>.activities
        if let current = existing.first(where: { $0.attributes.dayKey == summary.dayKey }) {
            nonisolated(unsafe) let actToUpdate = current
            await actToUpdate.update(content)
            observeUpdateToken(for: actToUpdate)
            return true
        }
        for stale in existing {
            nonisolated(unsafe) let actToEnd = stale
            await actToEnd.end(nil, dismissalPolicy: .immediate)
        }

        guard forceStart || summary.todayOrderCount > 0 else { return false }
        let attrs = SalesTickerAttributes(
            siteLabel: siteLabel.isEmpty ? "WA Desk" : siteLabel,
            dayKey: summary.dayKey
        )
        do {
            let act = try Activity.request(attributes: attrs, content: content, pushType: .token)
            observeUpdateToken(for: act)
            return true
        } catch {
            return false
        }
    }

    func endAll() async {
        let existing = Activity<SalesTickerAttributes>.activities
        for act in existing {
            let actId = act.id
            nonisolated(unsafe) let actToEnd = act
            await actToEnd.end(nil, dismissalPolicy: .immediate)
            perActivityTokenTasks[actId]?.cancel()
            perActivityTokenTasks.removeValue(forKey: actId)
            if let api = boundAPI {
                await api.unregisterLiveActivityToken(activityId: actId)
            }
        }
    }
}
