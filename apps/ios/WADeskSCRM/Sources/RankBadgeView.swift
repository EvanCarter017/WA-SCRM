import SwiftUI

/// Mobile-native commercial certification shield badges for S / A / B / C / D customer tiers.
/// Dual-coded by BOTH geometric silhouette AND commercial color hierarchy for instant 0.2s mobile scanning:
/// - S: Black-Gold Hexagonal Crown Shield (黑金皇冠六边形盾牌)
/// - A: Crimson-Gold Double-Rim Diamond Shield (红金双层菱形盾)
/// - B: Enterprise Cobalt Verified Shield (商务蓝认证盾)
/// - C: Emerald Commercial Seal Circle (翡翠极简圆章)
/// - D: Minimalist Slate Ring (极简雾灰细环 — visually recedes so S/A/B pop)
public enum CustomerRankStyle {
    public enum Size {
        case xs // 21pt: chat row & nav bar
        case sm // 25pt: customer list & filter pills
        case md // 32pt: customer profile header
        case lg // 48pt: hero display

        public var dimension: CGFloat {
            switch self {
            case .xs: return 21
            case .sm: return 25
            case .md: return 32
            case .lg: return 48
            }
        }

        var fontSize: CGFloat {
            switch self {
            case .xs: return 10.5
            case .sm: return 12
            case .md: return 15
            case .lg: return 22
            }
        }

        var strokeWidth: CGFloat {
            switch self {
            case .xs: return 1.15
            case .sm: return 1.3
            case .md: return 1.5
            case .lg: return 2.0
            }
        }
    }

    public static func normalize(_ raw: String) -> String {
        let k = raw.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        return ["S", "A", "B", "C", "D"].contains(k) ? k : "D"
    }

    public static func commercialTitle(for tier: String) -> String {
        switch normalize(tier) {
        case "S": return "S 级 · 黑金核心大客"
        case "A": return "A 级 · 高价值重点客"
        case "B": return "B 级 · 认证潜力客户"
        case "C": return "C 级 · 常规跟进客户"
        default:  return "D 级 · 新进线索"
        }
    }
}

// MARK: - Custom Commercial Shield Shapes

/// S-Tier: Vertical Hexagonal Shield with subtle rounded corners
public struct HexShieldShape: Shape {
    public init() {}

    public func path(in rect: CGRect) -> Path {
        let w = rect.width
        let h = rect.height
        let cx = rect.midX
        let insetX = w * 0.08
        let pts: [CGPoint] = [
            CGPoint(x: cx, y: rect.minY + h * 0.03),
            CGPoint(x: rect.maxX - insetX, y: rect.minY + h * 0.25),
            CGPoint(x: rect.maxX - insetX, y: rect.minY + h * 0.72),
            CGPoint(x: cx, y: rect.maxY - h * 0.03),
            CGPoint(x: rect.minX + insetX, y: rect.minY + h * 0.72),
            CGPoint(x: rect.minX + insetX, y: rect.minY + h * 0.25),
        ]
        return roundedPolygonPath(points: pts, cornerRadius: min(w, h) * 0.11)
    }
}

/// S-Tier Top Crest: Crisp 3-Peak Miniature Gold Crown
public struct MiniCrownShape: Shape {
    public init() {}

    public func path(in rect: CGRect) -> Path {
        let w = rect.width
        let h = rect.height
        var p = Path()
        p.move(to: CGPoint(x: rect.minX + w * 0.12, y: rect.maxY))
        p.addLine(to: CGPoint(x: rect.minX, y: rect.minY + h * 0.28))
        p.addLine(to: CGPoint(x: rect.minX + w * 0.30, y: rect.minY + h * 0.56))
        p.addLine(to: CGPoint(x: rect.midX, y: rect.minY))
        p.addLine(to: CGPoint(x: rect.maxX - w * 0.30, y: rect.minY + h * 0.56))
        p.addLine(to: CGPoint(x: rect.maxX, y: rect.minY + h * 0.28))
        p.addLine(to: CGPoint(x: rect.maxX - w * 0.12, y: rect.maxY))
        p.closeSubpath()
        return p
    }
}

/// A-Tier: Rounded Commercial Diamond / Lozenge Shield
public struct DiamondShieldShape: Shape {
    public init() {}

    public func path(in rect: CGRect) -> Path {
        let pad = min(rect.width, rect.height) * 0.04
        let pts: [CGPoint] = [
            CGPoint(x: rect.midX, y: rect.minY + pad),
            CGPoint(x: rect.maxX - pad, y: rect.midY),
            CGPoint(x: rect.midX, y: rect.maxY - pad),
            CGPoint(x: rect.minX + pad, y: rect.midY),
        ]
        return roundedPolygonPath(points: pts, cornerRadius: min(rect.width, rect.height) * 0.14)
    }
}

/// B-Tier: Enterprise Verified Curved Crest Shield (Salesforce / WeCom aesthetic)
public struct EnterpriseShieldShape: Shape {
    public init() {}

    public func path(in rect: CGRect) -> Path {
        let w = rect.width
        let h = rect.height
        let x0 = rect.minX + w * 0.10
        let x1 = rect.maxX - w * 0.10
        let yTop = rect.minY + h * 0.13
        let yMid = rect.minY + h * 0.55

        var p = Path()
        p.move(to: CGPoint(x: rect.midX, y: rect.minY + h * 0.04))
        p.addQuadCurve(to: CGPoint(x: x1, y: yTop), control: CGPoint(x: rect.midX + w * 0.25, y: rect.minY + h * 0.05))
        p.addLine(to: CGPoint(x: x1, y: yMid))
        p.addCurve(
            to: CGPoint(x: rect.midX, y: rect.maxY - h * 0.04),
            control1: CGPoint(x: x1, y: rect.minY + h * 0.78),
            control2: CGPoint(x: rect.midX + w * 0.18, y: rect.minY + h * 0.90)
        )
        p.addCurve(
            to: CGPoint(x: x0, y: yMid),
            control1: CGPoint(x: rect.midX - w * 0.18, y: rect.minY + h * 0.90),
            control2: CGPoint(x: x0, y: rect.minY + h * 0.78)
        )
        p.addLine(to: CGPoint(x: x0, y: yTop))
        p.addQuadCurve(to: CGPoint(x: rect.midX, y: rect.minY + h * 0.04), control: CGPoint(x: rect.midX - w * 0.25, y: rect.minY + h * 0.05))
        p.closeSubpath()
        return p
    }
}

private func roundedPolygonPath(points: [CGPoint], cornerRadius: CGFloat) -> Path {
    guard points.count >= 3 else { return Path() }
    var path = Path()
    let count = points.count
    for i in 0..<count {
        let prev = points[(i - 1 + count) % count]
        let curr = points[i]
        let next = points[(i + 1) % count]

        let v1 = CGVector(dx: prev.x - curr.x, dy: prev.y - curr.y)
        let v2 = CGVector(dx: next.x - curr.x, dy: next.y - curr.y)
        let len1 = max(0.001, hypot(v1.dx, v1.dy))
        let len2 = max(0.001, hypot(v2.dx, v2.dy))
        let r = min(cornerRadius, len1 * 0.35, len2 * 0.35)

        let pStart = CGPoint(x: curr.x + v1.dx / len1 * r, y: curr.y + v1.dy / len1 * r)
        let pEnd = CGPoint(x: curr.x + v2.dx / len2 * r, y: curr.y + v2.dy / len2 * r)

        if i == 0 {
            path.move(to: pStart)
        } else {
            path.addLine(to: pStart)
        }
        path.addQuadCurve(to: pEnd, control: curr)
    }
    path.closeSubpath()
    return path
}

// MARK: - Main Mobile Commercial Rank Emblem View

struct CustomerRankBadgeView: View {
    let tier: String
    var size: CustomerRankStyle.Size = .xs

    @Environment(\.colorScheme) private var colorScheme

    private var k: String { CustomerRankStyle.normalize(tier) }

    var body: some View {
        Group {
            switch k {
            case "S":
                sBlackGoldHexShield
            case "A":
                aCrimsonGoldDiamondShield
            case "B":
                bEnterpriseCobaltShield
            case "C":
                cEmeraldSeal
            default:
                dMinimalSlateRing
            }
        }
        .accessibilityLabel(CustomerRankStyle.commercialTitle(for: k))
    }

    // S: 黑金皇冠六边形盾牌
    private var sBlackGoldHexShield: some View {
        let dim = size.dimension + (size == .xs ? 1 : 2)
        let goldGrad = LinearGradient(
            colors: [
                Color(red: 254 / 255, green: 243 / 255, blue: 199 / 255), // #FEF3C7
                Color(red: 245 / 255, green: 158 / 255, blue: 11 / 255),  // #F59E0B
                Color(red: 217 / 255, green: 119 / 255, blue: 6 / 255),   // #D97706
                Color(red: 253 / 255, green: 230 / 255, blue: 138 / 255), // #FDE68A
            ],
            startPoint: .topLeading,
            endPoint: .bottomTrailing
        )
        let obsidianGrad = LinearGradient(
            colors: [
                Color(red: 48 / 255, green: 45 / 255, blue: 40 / 255),
                Color(red: 24 / 255, green: 24 / 255, blue: 27 / 255),
                Color(red: 12 / 255, green: 12 / 255, blue: 14 / 255),
            ],
            startPoint: .topLeading,
            endPoint: .bottomTrailing
        )

        return ZStack(alignment: .top) {
            HexShieldShape()
                .fill(obsidianGrad)
                .overlay(
                    HexShieldShape()
                        .stroke(goldGrad, lineWidth: size.strokeWidth + 0.3)
                )
                .overlay(
                    HexShieldShape()
                        .inset(by: size.strokeWidth + 1.0)
                        .stroke(Color(red: 253 / 255, green: 230 / 255, blue: 138 / 255).opacity(0.32), lineWidth: 0.6)
                )
                .overlay {
                    Text("S")
                        .font(.system(size: size.fontSize, weight: .heavy, design: .rounded))
                        .foregroundStyle(goldGrad)
                        .offset(y: size == .xs ? 1.0 : 1.4)
                }
                .padding(.top, size == .xs ? 2.5 : 3.5)

            // Crisp miniature gold crown seated at top crest
            MiniCrownShape()
                .fill(goldGrad)
                .frame(width: dim * 0.44, height: dim * 0.24)
                .shadow(color: Color.black.opacity(0.35), radius: 0.8, y: 0.5)
        }
        .frame(width: dim, height: dim + (size == .xs ? 2.5 : 3.5))
        .shadow(color: Color(red: 217 / 255, green: 119 / 255, blue: 6 / 255).opacity(0.34), radius: 2.5, y: 1)
    }

    // A: 红金双层菱形盾
    private var aCrimsonGoldDiamondShield: some View {
        let dim = size.dimension + 1
        let crimsonGrad = LinearGradient(
            colors: [
                Color(red: 244 / 255, green: 63 / 255, blue: 94 / 255),  // #F43F5E
                Color(red: 225 / 255, green: 29 / 255, blue: 72 / 255),  // #E11D48
                Color(red: 159 / 255, green: 18 / 255, blue: 57 / 255),  // #9F1239
            ],
            startPoint: .topLeading,
            endPoint: .bottomTrailing
        )
        let champagneRim = LinearGradient(
            colors: [
                Color(red: 254 / 255, green: 243 / 255, blue: 199 / 255),
                Color(red: 245 / 255, green: 158 / 255, blue: 11 / 255),
            ],
            startPoint: .top,
            endPoint: .bottom
        )

        return ZStack {
            DiamondShieldShape()
                .fill(crimsonGrad)
                .overlay(
                    DiamondShieldShape()
                        .stroke(champagneRim, lineWidth: size.strokeWidth + 0.15)
                )
                .overlay(
                    DiamondShieldShape()
                        .scale(0.80)
                        .stroke(Color.white.opacity(0.35), lineWidth: 0.6)
                )

            Text("A")
                .font(.system(size: size.fontSize - 0.5, weight: .heavy, design: .rounded))
                .foregroundStyle(.white)
        }
        .frame(width: dim, height: dim)
        .shadow(color: Color(red: 225 / 255, green: 29 / 255, blue: 72 / 255).opacity(0.28), radius: 2, y: 1)
    }

    // B: 商务蓝认证盾
    private var bEnterpriseCobaltShield: some View {
        let dim = size.dimension
        let cobaltGrad = LinearGradient(
            colors: [
                Color(red: 59 / 255, green: 130 / 255, blue: 246 / 255), // #3B82F6
                Color(red: 37 / 255, green: 99 / 255, blue: 235 / 255),  // #2563EB
                Color(red: 29 / 255, green: 78 / 255, blue: 216 / 255),  // #1D4ED8
            ],
            startPoint: .top,
            endPoint: .bottom
        )

        return ZStack {
            EnterpriseShieldShape()
                .fill(cobaltGrad)
                .overlay(
                    EnterpriseShieldShape()
                        .stroke(Color(red: 191 / 255, green: 219 / 255, blue: 254 / 255).opacity(0.85), lineWidth: size.strokeWidth * 0.85)
                )

            Text("B")
                .font(.system(size: size.fontSize - 0.5, weight: .bold, design: .rounded))
                .foregroundStyle(.white)
                .offset(y: -0.5)
        }
        .frame(width: dim, height: dim)
        .shadow(color: Color(red: 37 / 255, green: 99 / 255, blue: 235 / 255).opacity(0.22), radius: 1.8, y: 0.8)
    }

    // C: 翡翠极简圆章
    private var cEmeraldSeal: some View {
        let dim = size.dimension - 1
        let emeraldGrad = LinearGradient(
            colors: [
                Color(red: 16 / 255, green: 185 / 255, blue: 129 / 255), // #10B981
                Color(red: 5 / 255, green: 150 / 255, blue: 105 / 255),  // #059669
            ],
            startPoint: .topLeading,
            endPoint: .bottomTrailing
        )

        return ZStack {
            Circle()
                .fill(emeraldGrad)
                .overlay(
                    Circle()
                        .inset(by: 1.8)
                        .stroke(Color.white.opacity(0.45), lineWidth: 0.7)
                )

            Text("C")
                .font(.system(size: size.fontSize - 0.5, weight: .bold, design: .rounded))
                .foregroundStyle(.white)
        }
        .frame(width: dim, height: dim)
    }

    // D: 极简雾灰细环（视觉自动退后，不抢 S/A/B 的风头）
    private var dMinimalSlateRing: some View {
        let dim = size.dimension - 2
        let bg = colorScheme == .dark
            ? Color(red: 30 / 255, green: 41 / 255, blue: 59 / 255)
            : Color(red: 241 / 255, green: 245 / 255, blue: 249 / 255)
        let ring = colorScheme == .dark
            ? Color(red: 100 / 255, green: 116 / 255, blue: 139 / 255)
            : Color(red: 148 / 255, green: 163 / 255, blue: 184 / 255)
        let ink = colorScheme == .dark
            ? Color(red: 203 / 255, green: 213 / 255, blue: 225 / 255)
            : Color(red: 100 / 255, green: 116 / 255, blue: 139 / 255)

        return ZStack {
            Circle()
                .fill(bg)
                .overlay(
                    Circle()
                        .strokeBorder(ring, lineWidth: size.strokeWidth * 0.9)
                )

            Text("D")
                .font(.system(size: size.fontSize - 1, weight: .semibold, design: .rounded))
                .foregroundStyle(ink)
        }
        .frame(width: dim, height: dim)
    }
}

private extension HexShieldShape {
    func inset(by amount: CGFloat) -> some Shape {
        InsetHexShieldShape(inset: amount)
    }
}

private struct InsetHexShieldShape: Shape {
    let inset: CGFloat
    func path(in rect: CGRect) -> Path {
        HexShieldShape().path(in: rect.insetBy(dx: inset, dy: inset))
    }
}
