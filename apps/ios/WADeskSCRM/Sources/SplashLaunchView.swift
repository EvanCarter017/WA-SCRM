import SwiftUI

// MARK: - Splash Launch Policy (Testable)

public enum SplashLaunchPolicy {
    /// Total active duration of Proposal A ("双勾笔迹光效 · 商务精致"), in seconds.
    public static let totalDuration: TimeInterval = 1.75
    /// Shortened fade duration when iOS Reduce Motion accessibility setting is enabled.
    public static let reducedMotionDuration: TimeInterval = 0.45

    /// Skip the splash overlay when cold-launched from an APNs push tap so agents
    /// can reply to urgent customer chats/emails with zero delay.
    public static func shouldSkipImmediately(hasPendingPushDeepLink: Bool) -> Bool {
        hasPendingPushDeepLink
    }
}

// MARK: - Authentic AppIcon Vector Shapes (1:1 geometry from AppIcon-1024.png)

/// Crisp circular white speech bubble with sharp bottom-left tail (200×200 design grid).
public struct WADeskSplashBubbleShape: Shape {
    public init() {}

    public func path(in rect: CGRect) -> Path {
        let sx = rect.width / 200.0
        let sy = rect.height / 200.0
        let cx = rect.minX + 100.0 * sx
        let cy = rect.minY + 96.0 * sy
        let rx = 59.0 * sx
        let ry = 59.0 * sy

        // Sweep clockwise (increasing angle in UIKit/SwiftUI y-down space)
        // from 152° (lower-left) -> 180° (left) -> 270° (top) -> 360° (right) -> 450° (bottom) -> 484° (124°, lower-left-bottom).
        let startDeg = 152.0
        let endDeg = 484.0
        let steps = 72

        var p = Path()
        for i in 0 ... steps {
            let deg = startDeg + (endDeg - startDeg) * (Double(i) / Double(steps))
            let rad = deg * .pi / 180.0
            let pt = CGPoint(x: cx + CGFloat(cos(rad)) * rx, y: cy + CGFloat(sin(rad)) * ry)
            if i == 0 {
                p.move(to: pt)
            } else {
                p.addLine(to: pt)
            }
        }
        // Sharp bottom-left speech bubble tail tip
        p.addLine(to: CGPoint(x: rect.minX + 39.5 * sx, y: rect.minY + 158.0 * sy))
        p.closeSubpath()
        return p
    }
}

/// Left emerald-green checkmark stroke (200×200 design grid).
public struct WADeskSplashGreenTickShape: Shape {
    public init() {}

    public func path(in rect: CGRect) -> Path {
        let sx = rect.width / 200.0
        let sy = rect.height / 200.0
        var p = Path()
        p.move(to: CGPoint(x: rect.minX + 65.0 * sx, y: rect.minY + 98.5 * sy))
        p.addLine(to: CGPoint(x: rect.minX + 82.5 * sx, y: rect.minY + 115.5 * sy))
        p.addLine(to: CGPoint(x: rect.minX + 116.5 * sx, y: rect.minY + 75.5 * sy))
        return p
    }
}

/// Right overlapping royal-blue checkmark stroke (200×200 design grid).
public struct WADeskSplashBlueTickShape: Shape {
    public init() {}

    public func path(in rect: CGRect) -> Path {
        let sx = rect.width / 200.0
        let sy = rect.height / 200.0
        var p = Path()
        p.move(to: CGPoint(x: rect.minX + 96.0 * sx, y: rect.minY + 106.5 * sy))
        p.addLine(to: CGPoint(x: rect.minX + 106.5 * sx, y: rect.minY + 116.0 * sy))
        p.addLine(to: CGPoint(x: rect.minX + 139.0 * sx, y: rect.minY + 75.5 * sy))
        return p
    }
}

// MARK: - Proposal A: Signature Dual-Tick Stroke Draw & Seamless Reveal (1.15s)

struct SplashLaunchView: View {
    let onBeginDismiss: () -> Void
    let onFinish: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var tileScale: CGFloat = 0.78
    @State private var tileOffsetY: CGFloat = 12
    @State private var tileOpacity: Double = 0
    @State private var bubbleScale: CGFloat = 0.84
    @State private var bubbleOpacity: Double = 0
    @State private var greenTrim: CGFloat = 0
    @State private var blueTrim: CGFloat = 0
    @State private var goldScale: CGFloat = 0.01
    @State private var goldOpacity: Double = 0
    @State private var goldRingScale: CGFloat = 0.8
    @State private var goldRingOpacity: Double = 0
    @State private var sheenProgress: CGFloat = -1.1
    @State private var sheenOpacity: Double = 0
    @State private var glowScale: CGFloat = 0.72
    @State private var glowOpacity: Double = 0.2
    @State private var wordmarkOpacity: Double = 0
    @State private var wordmarkOffsetY: CGFloat = 10
    @State private var cueOpacity: Double = 0
    @State private var exitScale: CGFloat = 1.0
    @State private var exitOpacity: Double = 1.0

    private let iconSize: CGFloat = 116

    var body: some View {
        ZStack {
            // Adaptive background matching LaunchBackground.colorset with zero cold-start flash
            backgroundCanvas
                .ignoresSafeArea()

            // Soft emerald-to-blue ambient radial aura
            Circle()
                .fill(
                    RadialGradient(
                        colors: colorScheme == .dark
                            ? [
                                Color(red: 16 / 255, green: 185 / 255, blue: 129 / 255).opacity(0.32),
                                Color(red: 37 / 255, green: 99 / 255, blue: 235 / 255).opacity(0.24),
                                .clear,
                            ]
                            : [
                                Color(red: 16 / 255, green: 185 / 255, blue: 129 / 255).opacity(0.18),
                                Color(red: 37 / 255, green: 99 / 255, blue: 235 / 255).opacity(0.14),
                                .clear,
                            ],
                        center: .center,
                        startRadius: 8,
                        endRadius: 150
                    )
                )
                .frame(width: 300, height: 300)
                .blur(radius: 36)
                .scaleEffect(glowScale)
                .opacity(glowOpacity)
                .offset(y: -26)
                .allowsHitTesting(false)

            VStack(spacing: 22) {
                emblemView
                    .scaleEffect(tileScale)
                    .offset(y: tileOffsetY)
                    .opacity(tileOpacity)

                // Wordmark & SCRM pill
                VStack(spacing: 5) {
                    HStack(spacing: 8) {
                        Text("WA Desk")
                            .font(.system(size: 22, weight: .bold, design: .default))
                            .tracking(-0.3)
                            .foregroundStyle(colorScheme == .dark ? Color(red: 248 / 255, green: 250 / 255, blue: 252 / 255) : Color(red: 15 / 255, green: 23 / 255, blue: 42 / 255))

                        Text("SCRM")
                            .font(.system(size: 10.5, weight: .bold))
                            .tracking(0.8)
                            .foregroundStyle(.white)
                            .padding(.horizontal, 6.5)
                            .padding(.vertical, 2.5)
                            .background(
                                LinearGradient(
                                    colors: [
                                        Color(red: 16 / 255, green: 185 / 255, blue: 129 / 255),
                                        WADeskTheme.primaryBlue,
                                    ],
                                    startPoint: .topLeading,
                                    endPoint: .bottomTrailing
                                ),
                                in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                            )
                    }

                    Text("全渠道客户跟进工作台")
                        .font(.system(size: 12, weight: .medium))
                        .tracking(0.6)
                        .foregroundStyle(colorScheme == .dark ? Color(red: 148 / 255, green: 163 / 255, blue: 184 / 255) : Color(red: 71 / 255, green: 85 / 255, blue: 105 / 255))
                }
                .opacity(wordmarkOpacity)
                .offset(y: wordmarkOffsetY)
            }
            .offset(y: -14)

            // Bottom subtle live sync cue
            VStack {
                Spacer()
                HStack(spacing: 6) {
                    Circle()
                        .fill(Color(red: 16 / 255, green: 185 / 255, blue: 129 / 255))
                        .frame(width: 6, height: 6)
                        .shadow(color: Color(red: 16 / 255, green: 185 / 255, blue: 129 / 255).opacity(0.75), radius: 5)
                    Text("加密直连 · 实时同步")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(colorScheme == .dark ? Color(red: 203 / 255, green: 213 / 255, blue: 225 / 255).opacity(0.68) : Color(red: 51 / 255, green: 65 / 255, blue: 85 / 255).opacity(0.68))
                }
                .opacity(cueOpacity)
                .padding(.bottom, 34)
            }
        }
        .scaleEffect(exitScale)
        .opacity(exitOpacity)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("WA Desk SCRM 正在启动")
        .task {
            await runChoreography()
        }
    }

    private var backgroundCanvas: some View {
        ZStack {
            Color("LaunchBackground")
            RadialGradient(
                colors: colorScheme == .dark
                    ? [
                        Color(red: 16 / 255, green: 26 / 255, blue: 44 / 255).opacity(0.95),
                        Color(red: 9 / 255, green: 13 / 255, blue: 20 / 255).opacity(0.0),
                    ]
                    : [
                        Color.white.opacity(0.92),
                        Color(red: 241 / 255, green: 245 / 255, blue: 249 / 255).opacity(0.0),
                    ],
                center: UnitPoint(x: 0.5, y: 0.42),
                startRadius: 10,
                endRadius: 340
            )
        }
    }

    private var emblemView: some View {
        let cornerRadius = iconSize * (44.0 / 200.0)
        let strokeW = iconSize * (13.5 / 200.0)
        let dotDiameter = iconSize * (12.8 / 200.0)
        let dotCenterX = iconSize * (139.0 / 200.0)
        let dotCenterY = iconSize * (59.5 / 200.0)

        return ZStack {
            // AppIcon diagonal emerald -> teal -> royal blue squircle
            RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                .fill(
                    LinearGradient(
                        stops: [
                            .init(color: Color(red: 25 / 255, green: 195 / 255, blue: 137 / 255), location: 0.0),
                            .init(color: Color(red: 12 / 255, green: 143 / 255, blue: 150 / 255), location: 0.52),
                            .init(color: Color(red: 30 / 255, green: 78 / 255, blue: 216 / 255), location: 1.0),
                        ],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    )
                )
                .overlay(
                    RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                        .strokeBorder(.white.opacity(0.22), lineWidth: 1)
                )
                .shadow(
                    color: colorScheme == .dark
                        ? Color(red: 16 / 255, green: 185 / 255, blue: 129 / 255).opacity(0.18)
                        : Color(red: 30 / 255, green: 78 / 255, blue: 216 / 255).opacity(0.22),
                    radius: 20,
                    y: 10
                )

            // White speech bubble with sharp bottom-left tail
            WADeskSplashBubbleShape()
                .fill(.white)
                .shadow(color: Color(red: 9 / 255, green: 44 / 255, blue: 62 / 255).opacity(0.22), radius: 4, y: 3)
                .scaleEffect(bubbleScale)
                .opacity(bubbleOpacity)

            // Left emerald checkmark
            WADeskSplashGreenTickShape()
                .trim(from: 0, to: greenTrim)
                .stroke(
                    Color(red: 16 / 255, green: 185 / 255, blue: 129 / 255),
                    style: StrokeStyle(lineWidth: strokeW, lineCap: .round, lineJoin: .round)
                )

            // Right royal-blue checkmark
            WADeskSplashBlueTickShape()
                .trim(from: 0, to: blueTrim)
                .stroke(
                    WADeskTheme.primaryBlue,
                    style: StrokeStyle(lineWidth: strokeW, lineCap: .round, lineJoin: .round)
                )

            // Golden S-tier spark ring + orb above right checkmark tip
            ZStack {
                Circle()
                    .stroke(Color(red: 245 / 255, green: 158 / 255, blue: 11 / 255), lineWidth: 1.8)
                    .frame(width: dotDiameter * 1.15, height: dotDiameter * 1.15)
                    .scaleEffect(goldRingScale)
                    .opacity(goldRingOpacity)

                Circle()
                    .fill(Color(red: 245 / 255, green: 158 / 255, blue: 11 / 255))
                    .frame(width: dotDiameter, height: dotDiameter)
                    .scaleEffect(goldScale)
                    .opacity(goldOpacity)
            }
            .position(x: dotCenterX, y: dotCenterY)

            // Diagonal specular sheen clipped strictly to the 116x116 squircle bounds
            ZStack {
                Rectangle()
                    .fill(
                        LinearGradient(
                            colors: [.clear, .white.opacity(0.52), .clear],
                            startPoint: .leading,
                            endPoint: .trailing
                        )
                    )
                    .frame(width: iconSize * 0.42, height: iconSize * 1.75)
                    .rotationEffect(.degrees(24))
                    .offset(x: sheenProgress * iconSize * 1.35)
                    .opacity(sheenOpacity)
            }
            .frame(width: iconSize, height: iconSize)
            .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
            .allowsHitTesting(false)
        }
        .frame(width: iconSize, height: iconSize)
    }

    @MainActor
    private func runChoreography() async {
        if reduceMotion {
            tileScale = 1.0
            tileOffsetY = 0
            tileOpacity = 1.0
            bubbleScale = 1.0
            bubbleOpacity = 1.0
            greenTrim = 1.0
            blueTrim = 1.0
            goldScale = 1.0
            goldOpacity = 1.0
            glowScale = 1.0
            glowOpacity = 0.8
            wordmarkOpacity = 1.0
            wordmarkOffsetY = 0
            cueOpacity = 1.0

            try? await Task.sleep(for: .milliseconds(200))
            guard !Task.isCancelled else { return }
            onBeginDismiss()
            withAnimation(.easeOut(duration: 0.18)) {
                exitOpacity = 0
            }
            try? await Task.sleep(for: .milliseconds(190))
            guard !Task.isCancelled else { return }
            onFinish()
            return
        }

        // 0ms: Tile springs in & ambient glow expands
        withAnimation(.spring(response: 0.38, dampingFraction: 0.74)) {
            tileScale = 1.0
            tileOffsetY = 0
        }
        withAnimation(.easeOut(duration: 0.24)) {
            tileOpacity = 1.0
        }
        withAnimation(.easeOut(duration: 0.85)) {
            glowScale = 1.06
            glowOpacity = 1.0
        }

        // 90ms: White speech bubble pops into place
        try? await Task.sleep(for: .milliseconds(90))
        guard !Task.isCancelled else { return }
        withAnimation(.spring(response: 0.34, dampingFraction: 0.74)) {
            bubbleScale = 1.0
            bubbleOpacity = 1.0
        }

        // 260ms (+170ms): Left emerald checkmark draws smoothly
        try? await Task.sleep(for: .milliseconds(170))
        guard !Task.isCancelled else { return }
        withAnimation(.easeOut(duration: 0.42)) {
            greenTrim = 1.0
        }

        // 460ms (+200ms): Right royal-blue checkmark follows smoothly
        try? await Task.sleep(for: .milliseconds(200))
        guard !Task.isCancelled else { return }
        withAnimation(.easeOut(duration: 0.42)) {
            blueTrim = 1.0
        }

        // 660ms (+200ms): Brand wordmark glides up
        try? await Task.sleep(for: .milliseconds(200))
        guard !Task.isCancelled else { return }
        withAnimation(.easeOut(duration: 0.40)) {
            wordmarkOpacity = 1.0
            wordmarkOffsetY = 0
        }

        // 780ms (+120ms): Golden S-tier dot pops with spring overshoot + golden halo pulse + specular sheen pass
        try? await Task.sleep(for: .milliseconds(120))
        guard !Task.isCancelled else { return }
        withAnimation(.spring(response: 0.34, dampingFraction: 0.52)) {
            goldScale = 1.0
            goldOpacity = 1.0
        }
        goldRingOpacity = 0.72
        withAnimation(.easeOut(duration: 0.52)) {
            goldRingScale = 2.7
            goldRingOpacity = 0.0
        }
        sheenOpacity = 0.75
        withAnimation(.easeInOut(duration: 0.48)) {
            sheenProgress = 1.15
        }

        // 920ms (+140ms): Subtle bottom live-sync cue fades in
        try? await Task.sleep(for: .milliseconds(140))
        guard !Task.isCancelled else { return }
        withAnimation(.easeOut(duration: 0.32)) {
            cueOpacity = 1.0
        }

        // 1420ms (+500ms hold): Brief dignified pause after sheen finishes, then seamless dissolve into Chat Inbox
        try? await Task.sleep(for: .milliseconds(500))
        guard !Task.isCancelled else { return }
        sheenOpacity = 0
        onBeginDismiss()
        withAnimation(.easeInOut(duration: 0.33)) {
            exitScale = 1.06
            exitOpacity = 0.0
        }

        // 1750ms (+340ms): Remove splash overlay completely from hierarchy (0 residual cost)
        try? await Task.sleep(for: .milliseconds(340))
        guard !Task.isCancelled else { return }
        onFinish()
    }
}
