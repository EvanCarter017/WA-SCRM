import ActivityKit
import SwiftUI
import WidgetKit

struct SalesTickerLiveActivity: Widget {
    private static let cardBg = Color(red: 11 / 255, green: 15 / 255, blue: 23 / 255)
    private static let emerald = Color(red: 16 / 255, green: 185 / 255, blue: 129 / 255)
    private static let gold = Color(red: 245 / 255, green: 158 / 255, blue: 11 / 255)
    private static let footerTop = Color(red: 14 / 255, green: 47 / 255, blue: 34 / 255)
    private static let footerBottom = Color(red: 9 / 255, green: 34 / 255, blue: 25 / 255)

    var body: some WidgetConfiguration {
        ActivityConfiguration(for: SalesTickerAttributes.self) { context in
            lockScreenTallCard(context: context)
                .widgetURL(URL(string: "wadesk://notifications"))
                .activityBackgroundTint(Self.cardBg)
                .activitySystemActionForegroundColor(.white)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 4) {
                            Circle()
                                .fill(Self.emerald)
                                .frame(width: 6, height: 6)
                            Text("今日成交")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.white.opacity(0.72))
                        }
                        Text(SalesTickerAttributes.formatCurrency(context.state.todayRevenue))
                            .font(.title3.weight(.bold).monospacedDigit())
                            .foregroundStyle(.white)
                            .lineLimit(1)
                            .minimumScaleFactor(0.8)
                        Text("\(context.state.todayOrderCount) 单 · \(context.attributes.siteLabel)")
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(Self.emerald)
                    }
                    .padding(.leading, 4)
                }

                DynamicIslandExpandedRegion(.trailing) {
                    VStack(alignment: .trailing, spacing: 3) {
                        Text(context.state.latestTierBadge.isEmpty ? "S 级成交" : context.state.latestTierBadge)
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(Self.gold)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(Self.gold.opacity(0.18), in: Capsule())
                        Text(context.state.latestCustomerName.isEmpty ? "新成交客户" : context.state.latestCustomerName)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.white)
                            .lineLimit(1)
                        Text("+\(SalesTickerAttributes.formatCurrency(context.state.latestAmount))")
                            .font(.caption.weight(.bold).monospacedDigit())
                            .foregroundStyle(Self.emerald)
                    }
                    .padding(.trailing, 4)
                }

                DynamicIslandExpandedRegion(.bottom) {
                    HStack(spacing: 6) {
                        Image(systemName: "checkmark.seal.fill")
                            .font(.caption2)
                            .foregroundStyle(Self.emerald)
                        Text(context.state.latestOrderNo)
                            .font(.caption2.weight(.bold).monospaced())
                            .foregroundStyle(.white)
                            .lineLimit(1)
                        if !context.state.latestStoreDomain.isEmpty {
                            Text("· \(context.state.latestStoreDomain)")
                                .font(.caption2)
                                .foregroundStyle(.white.opacity(0.76))
                                .lineLimit(1)
                        }
                        Spacer(minLength: 4)
                        Text(updatedDate(from: context.state.updatedAtEpoch), style: .time)
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(.white.opacity(0.65))
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(
                        LinearGradient(colors: [Self.footerTop, Self.footerBottom], startPoint: .leading, endPoint: .trailing),
                        in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                    )
                }
            } compactLeading: {
                HStack(spacing: 4) {
                    Image(systemName: "crown.fill")
                        .font(.system(size: 11, weight: .bold))
                        .foregroundStyle(Self.gold)
                    Text("\(context.state.todayOrderCount)单")
                        .font(.caption2.weight(.bold).monospacedDigit())
                        .foregroundStyle(.white)
                }
            } compactTrailing: {
                Text(SalesTickerAttributes.compactCurrency(context.state.todayRevenue))
                    .font(.caption2.weight(.bold).monospacedDigit())
                    .foregroundStyle(Self.emerald)
            } minimal: {
                Text("\(context.state.todayOrderCount)")
                    .font(.caption2.weight(.bold).monospacedDigit())
                    .foregroundStyle(Self.emerald)
            }
            .widgetURL(URL(string: "wadesk://notifications"))
        }
    }

    @ViewBuilder
    private func lockScreenTallCard(context: ActivityViewContext<SalesTickerAttributes>) -> some View {
        let state = context.state
        VStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 11) {
                // Row 1: Brand + Live Pill + Time (aligned to Image 4 top bar)
                HStack(alignment: .center, spacing: 8) {
                    HStack(spacing: 6) {
                        ZStack {
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(
                                    LinearGradient(
                                        colors: [Self.emerald, Color(red: 37 / 255, green: 99 / 255, blue: 235 / 255)],
                                        startPoint: .topLeading,
                                        endPoint: .bottomTrailing
                                    )
                                )
                                .frame(width: 20, height: 20)
                            Image(systemName: "checkmark.message.fill")
                                .font(.system(size: 10.5, weight: .bold))
                                .foregroundStyle(.white)
                        }
                        Text("WA Desk · 今日实时成交")
                            .font(.caption.weight(.bold))
                            .foregroundStyle(.white.opacity(0.92))
                        if !context.attributes.siteLabel.isEmpty {
                            Text(context.attributes.siteLabel)
                                .font(.system(size: 10, weight: .semibold))
                                .foregroundStyle(.white.opacity(0.72))
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(Color.white.opacity(0.10), in: Capsule())
                        }
                    }

                    Spacer(minLength: 4)

                    HStack(spacing: 4) {
                        Circle()
                            .fill(Self.emerald)
                            .frame(width: 6, height: 6)
                        Text(updatedDate(from: state.updatedAtEpoch), style: .time)
                            .font(.caption2.weight(.semibold).monospacedDigit())
                            .foregroundStyle(.white.opacity(0.78))
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Color.white.opacity(0.08), in: Capsule())
                }

                // Row 2: Big Revenue + Order Count (Left) vs Latest S-tier Buyer + Amount (Right)
                HStack(alignment: .bottom, spacing: 10) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(SalesTickerAttributes.formatCurrency(state.todayRevenue))
                            .font(.system(size: 27, weight: .heavy, design: .rounded).monospacedDigit())
                            .foregroundStyle(.white)
                            .lineLimit(1)
                            .minimumScaleFactor(0.72)
                        HStack(spacing: 6) {
                            Text("今日累计 \(state.todayOrderCount) 单")
                                .font(.caption2.weight(.bold).monospacedDigit())
                                .foregroundStyle(Self.emerald)
                            if !context.attributes.dayKey.isEmpty {
                                Text("· \(context.attributes.dayKey)")
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(.white.opacity(0.50))
                            }
                        }
                    }

                    Spacer(minLength: 6)

                    VStack(alignment: .trailing, spacing: 4) {
                        Text("最新进账")
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(.white.opacity(0.55))
                        Text(state.latestCustomerName.isEmpty ? "新成交客户" : state.latestCustomerName)
                            .font(.subheadline.weight(.bold))
                            .foregroundStyle(.white)
                            .lineLimit(1)
                        Text("+\(SalesTickerAttributes.formatCurrency(state.latestAmount))")
                            .font(.caption.weight(.heavy).monospacedDigit())
                            .foregroundStyle(Self.emerald)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(Self.emerald.opacity(0.18), in: Capsule())
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 14)
            .padding(.bottom, 12)

            // Row 3: Signature Emerald Bottom Status Bar (matching Image 4's bottom green strip)
            HStack(spacing: 8) {
                Image(systemName: "crown.fill")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(Self.gold)
                Text(state.latestOrderNo.isEmpty ? "等待下一笔成交" : state.latestOrderNo)
                    .font(.caption2.weight(.bold).monospaced())
                    .foregroundStyle(.white)
                    .lineLimit(1)
                if !state.latestStoreDomain.isEmpty {
                    Text("· \(state.latestStoreDomain)")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(.white.opacity(0.80))
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                if !state.latestTierBadge.isEmpty {
                    Text(state.latestTierBadge)
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Self.emerald.opacity(0.32), in: Capsule())
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 9)
            .background(
                LinearGradient(
                    colors: [Self.footerTop, Self.footerBottom],
                    startPoint: .leading,
                    endPoint: .trailing
                )
            )
        }
        .background(Self.cardBg)
    }

    private func updatedDate(from epochSec: Int) -> Date {
        epochSec > 1_000_000_000 ? Date(timeIntervalSince1970: TimeInterval(epochSec)) : Date()
    }
}
