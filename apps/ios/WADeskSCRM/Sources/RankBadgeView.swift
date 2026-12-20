import SwiftUI

/// 1:1 native SwiftUI port of desktop WA-SCRM's commercial 3D metallic faceted rank emblems
/// (`WA_RANK_BADGE` in `fidelity-crm-v2.js`, Racing Sans One vector geometry, viewBox 0 0 47.9 48).
public enum CustomerRankStyle {
    public enum Size {
        case xs // 20pt: chat row, nav bar
        case sm // 24pt: customer list, filter chips
        case md // 30pt: customer dossier header
        case lg // 46pt: hero showcase

        var dimension: CGFloat {
            switch self {
            case .xs: return 20
            case .sm: return 24
            case .md: return 30
            case .lg: return 46
            }
        }

        var rimWidth: CGFloat {
            switch self {
            case .xs: return 2.2
            case .sm: return 1.9
            case .md: return 1.65
            case .lg: return 1.35
            }
        }
    }

    public static let svgPaths: [String: String] = [
        "S": "M29.7 16.3Q29.9 15.4 29.9 13.9Q29.9 13 29.8 12.2Q29.7 11.3 29.4 10.7Q29.1 10 28.5 9.6Q27.9 9.2 27 9.2Q25.9 9.2 25.1 9.7Q24.2 10.2 23.5 10.9Q22.8 11.6 22.5 12.6Q22.1 13.6 22.1 14.6Q22.1 16.1 22.9 16.9Q23.7 17.7 24.9 18.3Q26.2 18.8 27.8 19.1Q29.5 19.5 31.2 20Q32.7 20.4 34.1 21Q35.6 21.6 36.7 22.7Q37.9 23.8 38.6 25.5Q39.3 27.2 39.3 29.8Q39.3 33.5 37.8 36Q36.3 38.5 33.8 40Q31.2 41.6 27.7 42.3Q24.2 43 20.1 43Q15.9 43 13.2 42.4Q10.6 41.9 9.1 41.3Q7.2 40.5 6.4 39.5L8.4 31.5H18.6Q18.5 32.1 18.5 33Q18.4 33.9 18.4 34.4Q18.4 35.1 18.6 35.8Q18.8 36.6 19.1 37.2Q19.5 37.9 20.2 38.3Q20.9 38.7 22 38.7Q23.1 38.7 24 38.2Q24.9 37.6 25.6 36.9Q26.2 36.1 26.5 35.1Q26.8 34.2 26.8 33.2Q26.8 31.9 26.2 31.1Q25.6 30.2 24.5 29.6Q23.5 29 22.1 28.5Q20.7 28.1 19.3 27.6Q17.9 27.2 16.4 26.6Q14.8 26.1 13.5 25Q12.3 24 11.4 22.4Q10.6 20.8 10.6 18.3Q10.6 14.5 12.5 12Q14.3 9.5 17.2 7.9Q20.1 6.3 23.5 5.7Q27 5 30.1 5Q34.1 5 37.1 6Q40 6.9 41.5 8.2L39.4 16.3Z",
        "A": "M41.4 42.5H27.8L27 33.3H16.2L12.1 42.5H6.5L23.6 5.6H37.4ZM18.2 29H26.6L25.3 13.2Z",
        "B": "M41.8 14Q41.8 15.7 41.3 17Q40.8 18.4 39.9 19.4Q39.1 20.5 37.9 21.3Q36.7 22.1 35.3 22.8Q36 23 36.8 23.5Q37.7 24 38.5 24.9Q39.3 25.8 39.9 27.1Q40.4 28.5 40.4 30.5Q40.4 33.1 39.3 35.3Q38.2 37.5 36.1 39.1Q33.9 40.7 30.7 41.6Q27.5 42.5 23.4 42.5H6.1L14 5.6H29.3Q31.5 5.6 33.8 5.9Q36 6.2 37.8 7.2Q39.6 8.1 40.7 9.7Q41.8 11.4 41.8 14ZM26 21.1Q27.2 21.1 28.1 20.3Q29 19.5 29.6 18.4Q30.2 17.3 30.5 16Q30.8 14.7 30.8 13.6Q30.8 11.9 30 10.7Q29.2 9.5 27.5 9.5H25.8L23.3 21.1ZM21.8 38.9Q23.5 38.9 24.7 37.9Q25.8 36.9 26.6 35.4Q27.4 34 27.7 32.4Q28 30.8 28 29.6Q28 27.5 27.2 26.3Q26.3 25.1 24.4 25.1H22.3L19.4 38.9Z",
        "C": "M36.5 39.4Q35.1 40.1 33.6 40.8Q32 41.4 30.3 41.9Q28.5 42.4 26.5 42.7Q24.4 43 21.9 43Q14.1 43 9.9 39.5Q5.7 36 5.7 27.9Q5.7 23.2 7.2 19Q8.6 14.8 11.5 11.7Q14.3 8.6 18.5 6.8Q22.7 5 28.1 5Q30.7 5 32.8 5.3Q34.9 5.7 36.6 6.3Q38.4 6.8 39.7 7.4Q41.1 8.1 42.2 8.7L40.1 19.5H29.6Q29.7 18.9 29.8 18Q29.9 17 29.9 16.1Q30 15.1 30 14.2Q30.1 13.3 30.1 12.6Q30.1 12.2 30 11.5Q30 10.9 29.7 10.4Q29.5 9.8 29 9.4Q28.5 9 27.7 9Q26.2 9 24.9 10.3Q23.7 11.5 22.7 13.6Q21.7 15.6 21 18.3Q20.2 20.9 19.7 23.6Q19.2 26.3 18.9 28.9Q18.7 31.5 18.7 33.5Q18.7 34.1 18.7 35Q18.8 35.8 19.1 36.7Q19.4 37.5 20 38.1Q20.6 38.6 21.7 38.6Q23.5 38.6 25.1 36.4Q26.8 34.2 28.1 28.4H38.9Z",
        "D": "M5 42.5 12.9 5.6H28.5Q32.1 5.6 34.8 6.3Q37.5 7 39.3 8.7Q41.1 10.4 42 13.1Q42.9 15.9 42.9 19.8Q42.9 24.1 41.8 28.2Q40.7 32.2 38.2 35.4Q35.7 38.6 31.7 40.6Q27.6 42.5 21.7 42.5ZM21 38.5Q22.9 38.5 24.4 36.9Q25.8 35.3 26.9 32.8Q28 30.3 28.7 27.3Q29.4 24.3 29.9 21.5Q30.3 18.7 30.5 16.5Q30.7 14.3 30.7 13.4Q30.7 11.6 30 10.6Q29.3 9.5 27.5 9.5H24.7L18.5 38.5Z",
    ]

    public static func parseSVGPath(_ d: String) -> Path {
        var path = Path()
        let chars = Array(d)
        var i = 0
        var cmd: Character = " "
        var current = CGPoint.zero

        func skipSeparators() {
            while i < chars.count && (chars[i] == " " || chars[i] == "," || chars[i] == "\n" || chars[i] == "\t") {
                i += 1
            }
        }

        func hasNumberNext() -> Bool {
            skipSeparators()
            guard i < chars.count else { return false }
            let ch = chars[i]
            return ch.isNumber || ch == "-" || ch == "+" || ch == "."
        }

        func readNumber() -> CGFloat {
            skipSeparators()
            var start = i
            if i < chars.count && (chars[i] == "-" || chars[i] == "+") { i += 1 }
            var seenDot = false
            while i < chars.count {
                let ch = chars[i]
                if ch.isNumber {
                    i += 1
                } else if ch == "." && !seenDot {
                    seenDot = true
                    i += 1
                } else {
                    break
                }
            }
            let token = String(chars[start..<i])
            return CGFloat(Double(token) ?? 0)
        }

        while i < chars.count {
            skipSeparators()
            guard i < chars.count else { break }
            let ch = chars[i]
            if ch.isLetter {
                cmd = ch
                i += 1
            }
            switch cmd {
            case "M":
                let x = readNumber()
                let y = readNumber()
                current = CGPoint(x: x, y: y)
                path.move(to: current)
                // Per SVG spec, extra coordinate pairs after M are implicit L commands
                cmd = "L"
            case "L":
                while hasNumberNext() {
                    let x = readNumber()
                    let y = readNumber()
                    current = CGPoint(x: x, y: y)
                    path.addLine(to: current)
                }
            case "H":
                while hasNumberNext() {
                    let x = readNumber()
                    current = CGPoint(x: x, y: current.y)
                    path.addLine(to: current)
                }
            case "V":
                while hasNumberNext() {
                    let y = readNumber()
                    current = CGPoint(x: current.x, y: y)
                    path.addLine(to: current)
                }
            case "Q":
                while hasNumberNext() {
                    let cx = readNumber()
                    let cy = readNumber()
                    let x = readNumber()
                    let y = readNumber()
                    current = CGPoint(x: x, y: y)
                    path.addQuadCurve(to: current, control: CGPoint(x: cx, y: cy))
                }
            case "Z", "z":
                path.closeSubpath()
                cmd = " "
            default:
                i += 1
            }
        }
        return path
    }

    static func gradientStops(for tier: String) -> [Gradient.Stop] {
        switch tier {
        case "S": // Molten 24K Gold
            return [
                .init(color: hex(0xFFFEF5), location: 0.00),
                .init(color: hex(0xFDE68A), location: 0.18),
                .init(color: hex(0xF59E0B), location: 0.42),
                .init(color: hex(0xB45309), location: 0.58),
                .init(color: hex(0xFBBF24), location: 0.78),
                .init(color: hex(0x78350F), location: 1.00),
            ]
        case "A": // Ruby Crimson
            return [
                .init(color: hex(0xFFF1F2), location: 0.00),
                .init(color: hex(0xFB7185), location: 0.18),
                .init(color: hex(0xEF4444), location: 0.46),
                .init(color: hex(0xDC2626), location: 0.76),
                .init(color: hex(0x881337), location: 1.00),
            ]
        case "B": // Royal Amethyst
            return [
                .init(color: hex(0xFAF5FF), location: 0.00),
                .init(color: hex(0xE9D5FF), location: 0.20),
                .init(color: hex(0xA855F7), location: 0.48),
                .init(color: hex(0x7E22CE), location: 0.76),
                .init(color: hex(0x4C1D95), location: 1.00),
            ]
        case "C": // Emerald Jade
            return [
                .init(color: hex(0xECFDF5), location: 0.00),
                .init(color: hex(0x6EE7B7), location: 0.20),
                .init(color: hex(0x10B981), location: 0.48),
                .init(color: hex(0x059669), location: 0.76),
                .init(color: hex(0x065F46), location: 1.00),
            ]
        default: // D: Brushed Chrome Steel
            return [
                .init(color: hex(0xFFFFFF), location: 0.00),
                .init(color: hex(0xF1F5F9), location: 0.22),
                .init(color: hex(0xCBD5E1), location: 0.43),
                .init(color: hex(0x64748B), location: 0.60),
                .init(color: hex(0xE2E8F0), location: 0.80),
                .init(color: hex(0x475569), location: 1.00),
            ]
        }
    }

    static func colors(for tier: String) -> (depth: Color, rim: Color, lip: Color, lipOpacity: Double, glow: Color) {
        switch tier {
        case "S": return (hex(0x5C3105), hex(0x3D1E02), hex(0xFFFEF0), 0.82, hex(0xF59E0B).opacity(0.45))
        case "A": return (hex(0x5E081C), hex(0x3F0412), hex(0xFFE4E6), 0.72, hex(0xEF4444).opacity(0.35))
        case "B": return (hex(0x2E1065), hex(0x1B073E), hex(0xF3E8FF), 0.72, hex(0xA855F7).opacity(0.35))
        case "C": return (hex(0x064E3B), hex(0x02291F), hex(0xD1FAE5), 0.72, hex(0x10B981).opacity(0.30))
        default:  return (hex(0x334155), hex(0x0F172A), hex(0xFFFFFF), 0.85, Color.black.opacity(0.16))
        }
    }

    private static func hex(_ value: UInt32) -> Color {
        Color(
            red: Double((value >> 16) & 0xFF) / 255.0,
            green: Double((value >> 8) & 0xFF) / 255.0,
            blue: Double(value & 0xFF) / 255.0
        )
    }
}

struct CustomerRankBadgeView: View {
    let tier: String
    var size: CustomerRankStyle.Size = .xs

    private var normalizedTier: String {
        let k = tier.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        return ["S", "A", "B", "C", "D"].contains(k) ? k : "D"
    }

    var body: some View {
        let k = normalizedTier
        let dim = (k == "S" && (size == .md || size == .lg)) ? size.dimension + 2 : size.dimension
        let palette = CustomerRankStyle.colors(for: k)
        let stops = CustomerRankStyle.gradientStops(for: k)
        let rawPath = CustomerRankStyle.parseSVGPath(CustomerRankStyle.svgPaths[k] ?? CustomerRankStyle.svgPaths["D"]!)

        Canvas { ctx, canvasSize in
            let scaleX = canvasSize.width / 47.9
            let scaleY = canvasSize.height / 48.0
            let scale = min(scaleX, scaleY)
            let tx = (canvasSize.width - 47.9 * scale) / 2
            let ty = (canvasSize.height - 48.0 * scale) / 2

            ctx.translateBy(x: tx, y: ty)
            ctx.scaleBy(x: scale, y: scale)

            let fillStyle = FillStyle(eoFill: true)

            // 1. 3D Extruded Depth Shadow (translate 1.3, 1.9)
            var depthCtx = ctx
            depthCtx.translateBy(x: 1.35, y: 1.95)
            depthCtx.fill(rawPath, with: .color(palette.depth), style: fillStyle)

            // 2. Dark Outer Rim Stroke (simulates SVG paint-order: stroke fill)
            ctx.stroke(
                rawPath,
                with: .color(palette.rim),
                style: StrokeStyle(lineWidth: size.rimWidth * 2.0, lineJoin: .round)
            )

            // 3. Multi-Stop Metallic Gradient Fill
            let grad = Gradient(stops: stops)
            let startPt = (k == "S" || k == "D") ? CGPoint(x: 16, y: 5) : CGPoint(x: 18, y: 5)
            let endPt = (k == "S" || k == "D") ? CGPoint(x: 32, y: 43) : CGPoint(x: 30, y: 43)
            ctx.fill(
                rawPath,
                with: .linearGradient(grad, startPoint: startPt, endPoint: endPt),
                style: fillStyle
            )

            // 4. Clipped Top-Left Glossy Bevel Facet + Inner Specular Lip
            ctx.drawLayer { clipped in
                clipped.clip(to: rawPath, style: fillStyle)

                var facet = Path()
                facet.move(to: CGPoint(x: 0, y: 0))
                facet.addLine(to: CGPoint(x: 47.9, y: 0))
                facet.addLine(to: CGPoint(x: 47.9, y: 18))
                facet.addLine(to: CGPoint(x: 0, y: 25))
                facet.closeSubpath()

                let facetGrad = Gradient(stops: [
                    .init(color: .white.opacity(0.48), location: 0.0),
                    .init(color: .white.opacity(0.12), location: 0.55),
                    .init(color: .white.opacity(0.0), location: 1.0),
                ])
                clipped.fill(
                    facet,
                    with: .linearGradient(facetGrad, startPoint: CGPoint(x: 20, y: 4), endPoint: CGPoint(x: 26, y: 25))
                )

                if size == .md || size == .lg {
                    clipped.stroke(
                        rawPath,
                        with: .color(palette.lip.opacity(palette.lipOpacity)),
                        style: StrokeStyle(lineWidth: 1.0, lineJoin: .round)
                    )
                }
            }

            // 5. Four-point Diamond Sparkle on S-tier (exact desktop coordinates)
            if k == "S" && size != .xs {
                var spark = Path()
                spark.move(to: CGPoint(x: 40.6, y: 3.8))
                spark.addLine(to: CGPoint(x: 41.4, y: 6.2))
                spark.addLine(to: CGPoint(x: 43.8, y: 7.0))
                spark.addLine(to: CGPoint(x: 41.4, y: 7.8))
                spark.addLine(to: CGPoint(x: 40.6, y: 10.2))
                spark.addLine(to: CGPoint(x: 39.8, y: 7.8))
                spark.addLine(to: CGPoint(x: 37.4, y: 7.0))
                spark.addLine(to: CGPoint(x: 39.8, y: 6.2))
                spark.closeSubpath()
                ctx.fill(spark, with: .color(Color(red: 1.0, green: 0.99, blue: 0.92)))
            }
        }
        .frame(width: dim, height: dim)
        .shadow(color: palette.glow, radius: k == "S" ? 3 : 1.5, y: 1)
        .accessibilityLabel("客户等级 \(k) 级")
    }
}
