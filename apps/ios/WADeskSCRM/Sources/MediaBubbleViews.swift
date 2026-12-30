import AVFoundation
import SwiftUI
import UIKit

// MARK: - Optimistic Pending Outgoing Media Bubble Model

struct PendingOutgoingMediaItem: Identifiable {
    enum Payload {
        case photo(UIImage, fileName: String)
        case video(URL, poster: UIImage?, duration: Double, fileName: String)
        case document(URL, fileName: String, fileSize: Int64, mimeType: String)
        case material(MaterialAssetItem)
    }

    enum UploadState: Equatable {
        case uploading
        case failed(String)
    }

    let id: UUID
    let payload: Payload
    let caption: String
    let createdAtMs: Int64
    var state: UploadState = .uploading

    init(id: UUID = UUID(), payload: Payload, caption: String, createdAtMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) {
        self.id = id
        self.payload = payload
        self.caption = caption
        self.createdAtMs = createdAtMs
    }
}

// MARK: - Tap vs Long-Press Arbitration for Media Cards inside ScrollView

/// Arbitrates single-tap vs long-press on media bubbles without a child `Button` swallowing parent long-press gestures:
/// - Quick tap (<0.26s) triggers `onTap` immediately with zero delay.
/// - Holding >=0.26s (<=14pt drift) triggers `onLongPress` immediately and suppresses stray taps on finger lift.
/// - Dragging >14pt cancels cleanly so `ScrollView` scrolling and swipe-right reply never stutter.
private struct MediaTapAndLongPressModifier: ViewModifier {
    let onTap: (() -> Void)?
    let onLongPress: (() -> Void)?

    @State private var lastLongPressUptime: TimeInterval = 0

    func body(content: Content) -> some View {
        content
            .onTapGesture {
                guard let onTap else { return }
                let now = ProcessInfo.processInfo.systemUptime
                guard now - lastLongPressUptime > 0.45 else { return }
                onTap()
            }
            .simultaneousGesture(
                LongPressGesture(minimumDuration: 0.26, maximumDistance: 14)
                    .onEnded { _ in
                        lastLongPressUptime = ProcessInfo.processInfo.systemUptime
                        onLongPress?()
                    },
                including: onLongPress != nil ? .all : .none
            )
    }
}

// MARK: - WhatsApp-Aligned Photo / Sticker Media View (Full Card Width + Aspect Clamping + Disk Cache)

struct ChatMediaPhotoCard: View {
    @Environment(AppState.self) private var appState
    let message: ChatMessage
    let isSticker: Bool
    var isLegacy: Bool = false
    let showOverlayFooter: Bool
    let onTapOpenGallery: () -> Void
    var onLongPress: (() -> Void)? = nil

    @State private var displayImage: UIImage?
    @State private var pixelSize: CGSize?
    @State private var isLoading = false
    @State private var loadFailed = false
    @State private var retryNonce = 0

    private var isOutgoing: Bool { message.side == "out" }
    private var isRevoked: Bool { message.status == "revoked" }

    private var layoutSize: WhatsAppMediaLayout.BubbleMediaSize {
        if isSticker {
            return WhatsAppMediaLayout.BubbleMediaSize(width: 148, height: 148, isLongImage: false)
        }
        return WhatsAppMediaLayout.displaySize(for: pixelSize ?? displayImage?.size)
    }

    var body: some View {
        let size = layoutSize
        ZStack {
            if let img = displayImage {
                ZStack(alignment: .topTrailing) {
                    if isSticker {
                        Image(uiImage: img)
                            .resizable()
                            .scaledToFit()
                            .frame(maxWidth: 148, maxHeight: 148)
                    } else {
                        Image(uiImage: img)
                            .resizable()
                            .scaledToFill()
                            .frame(width: size.width, height: size.height)
                            .clipped()
                    }

                    if !isSticker && size.isLongImage {
                        Text("长图")
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(Color.black.opacity(0.56), in: Capsule())
                            .padding(8)
                    }
                }
                .clipShape(RoundedRectangle(cornerRadius: isSticker ? 8 : 13, style: .continuous))
            } else if loadFailed {
                VStack(spacing: 8) {
                    Image(systemName: "arrow.clockwise.circle.fill")
                        .font(.system(size: 28))
                        .foregroundStyle(.secondary)
                    Text("图片加载失败，轻点重试")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .frame(width: isSticker ? 136 : WhatsAppMediaLayout.cardWidth, height: isSticker ? 120 : 176)
                .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 13, style: .continuous))
            } else {
                ZStack {
                    RoundedRectangle(cornerRadius: 13, style: .continuous)
                        .fill(Color.primary.opacity(0.06))
                    VStack(spacing: 8) {
                        ProgressView()
                            .controlSize(.regular)
                        if !isSticker {
                            Text("加载图片…")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
                .frame(width: isSticker ? 136 : WhatsAppMediaLayout.cardWidth, height: isSticker ? 136 : WhatsAppMediaLayout.defaultPlaceholderHeight)
            }
        }
        .contentShape(RoundedRectangle(cornerRadius: isSticker ? 8 : 13, style: .continuous))
        .modifier(MediaTapAndLongPressModifier(
            onTap: {
                if displayImage != nil {
                    onTapOpenGallery()
                } else if loadFailed {
                    loadFailed = false
                    retryNonce &+= 1
                }
            },
            onLongPress: onLongPress
        ))
        .overlay(alignment: .bottomTrailing) {
            if showOverlayFooter && !isRevoked {
                MediaOverlayTimestampPill(message: message, isOutgoing: isOutgoing, isLegacy: isLegacy)
                    .padding(7)
                    .allowsHitTesting(false)
            }
        }
        .task(id: "\(message.id)_\(retryNonce)") {
            await loadMedia()
        }
    }

    private func loadMedia() async {
        if let local = LocalMediaResolver.loadMediaImage(relativePath: message.media?.filename, maxPixelSize: 960) {
            displayImage = local
            pixelSize = local.size
            return
        }
        let waMsgId = message.waId.isEmpty ? message.id : message.waId
        let mediaAcc = message.effectiveMediaAccount
        let mediaChat = message.effectiveMediaChatId
        guard !mediaAcc.isEmpty, !mediaChat.isEmpty, !waMsgId.isEmpty else {
            loadFailed = true
            return
        }
        let thumbKey = "\(message.mediaDiskKeyPrefix)_\(mediaAcc)_\(mediaChat)_\(waMsgId)@720"
        let diskKey = "\(message.mediaDiskKeyPrefix)_\(mediaAcc)_\(mediaChat)_\(waMsgId)"

        // 1. Instant memory hit
        if let mem = LocalMediaResolver.cachedImage(forKey: thumbKey) {
            displayImage = mem
            if let existing = await MediaDiskCache.shared.existingFile(cacheKey: diskKey, preferredFileName: message.media?.filename ?? "", preferredMime: message.media?.mime ?? "") {
                pixelSize = MediaPreviewHelper.imagePixelSize(at: existing.fileURL) ?? mem.size
            } else {
                pixelSize = mem.size
            }
            return
        }

        isLoading = true
        defer { isLoading = false }
        let api = appState.api
        do {
            let cached = try await MediaDiskCache.shared.fetchOrCache(
                cacheKey: diskKey,
                fallbackFileName: message.media?.filename ?? "",
                fallbackMime: message.media?.mime ?? ""
            ) {
                try await api.fetchChatMediaWithMeta(account: mediaAcc, chatId: mediaChat, messageId: waMsgId, site: message.site)
            }
            let decoded: (UIImage?, CGSize?) = await Task.detached(priority: .userInitiated) {
                let sz = MediaPreviewHelper.imagePixelSize(at: cached.fileURL)
                let maxPx: CGFloat = (sz != nil && sz!.height > sz!.width * 2.0) ? 1440 : 960
                let img = LocalMediaResolver.downsampleImage(at: cached.fileURL, maxPixelSize: maxPx)
                return (img, sz)
            }.value
            if let img = decoded.0 {
                if let data = try? Data(contentsOf: cached.fileURL), data.count < 8_000_000 {
                    _ = LocalMediaResolver.cacheDownsampledData(data, forKey: thumbKey, maxPixelSize: 960)
                }
                displayImage = img
                pixelSize = decoded.1 ?? img.size
            } else {
                loadFailed = true
            }
        } catch {
            loadFailed = true
        }
    }
}

// MARK: - WhatsApp-Aligned Video Bubble Card (Poster Frame + Duration + Native AVPlayer Tap)

struct ChatMediaVideoCard: View {
    @Environment(AppState.self) private var appState
    let message: ChatMessage
    var isLegacy: Bool = false
    let showOverlayFooter: Bool
    let onOpenVideo: (URL) -> Void
    var onLongPress: (() -> Void)? = nil

    @State private var posterImage: UIImage?
    @State private var durationSec: Double = 0
    @State private var cachedFile: CachedMediaFile?
    @State private var isDownloading = false
    @State private var loadError: String?

    private var isOutgoing: Bool { message.side == "out" }

    private var layoutSize: WhatsAppMediaLayout.BubbleMediaSize {
        WhatsAppMediaLayout.displaySize(for: posterImage?.size)
    }

    var body: some View {
        let size = layoutSize
        ZStack {
            if let poster = posterImage {
                Image(uiImage: poster)
                    .resizable()
                    .scaledToFill()
                    .frame(width: size.width, height: size.height)
                    .clipped()
            } else {
                LinearGradient(
                    colors: [Color(red: 22/255, green: 28/255, blue: 36/255), Color(red: 36/255, green: 45/255, blue: 58/255)],
                    startPoint: .topLeading,
                    endPoint: .bottomTrailing
                )
                .frame(width: size.width, height: 190)
            }

            // Subtle dark vignette for crisp icon contrast
            Color.black.opacity(posterImage == nil ? 0.12 : 0.20)

            // Center Play / Download ring
            VStack(spacing: 6) {
                ZStack {
                    Circle()
                        .fill(.ultraThinMaterial)
                        .frame(width: 54, height: 54)
                        .overlay(Circle().strokeBorder(.white.opacity(0.35), lineWidth: 1))
                    if isDownloading {
                        ProgressView()
                            .tint(.white)
                    } else {
                        Image(systemName: loadError != nil ? "arrow.clockwise" : "play.fill")
                            .font(.system(size: 22, weight: .semibold))
                            .foregroundStyle(.white)
                            .offset(x: loadError != nil ? 0 : 2)
                    }
                }
                .shadow(color: .black.opacity(0.28), radius: 8, y: 2)

                if let loadError {
                    Text(loadError)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Color.black.opacity(0.55), in: Capsule())
                }
            }
        }
        .frame(width: size.width, height: posterImage == nil ? 190 : size.height)
        .clipShape(RoundedRectangle(cornerRadius: 13, style: .continuous))
        .overlay(alignment: .bottomLeading) {
            HStack(spacing: 4) {
                Image(systemName: "video.fill")
                    .font(.system(size: 9, weight: .semibold))
                Text(durationSec > 0 ? WhatsAppMediaLayout.formatDuration(durationSec) : (cachedFile != nil ? WhatsAppMediaLayout.formatFileSize(cachedFile!.fileSize) : "视频"))
                    .font(.system(size: 10, weight: .semibold).monospacedDigit())
            }
            .foregroundStyle(.white)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(Color.black.opacity(0.52), in: Capsule())
            .padding(7)
            .allowsHitTesting(false)
        }
        .overlay(alignment: .bottomTrailing) {
            if showOverlayFooter && message.status != "revoked" {
                MediaOverlayTimestampPill(message: message, isOutgoing: isOutgoing, isLegacy: isLegacy)
                    .padding(7)
                    .allowsHitTesting(false)
            }
        }
        .contentShape(RoundedRectangle(cornerRadius: 13, style: .continuous))
        .modifier(MediaTapAndLongPressModifier(
            onTap: {
                Task { await handleTapPlay() }
            },
            onLongPress: onLongPress
        ))
        .task(id: message.id) {
            await hydrateIfCachedOrFetchPoster()
        }
    }

    private func hydrateIfCachedOrFetchPoster() async {
        let waId = message.waId.isEmpty ? message.id : message.waId
        let mediaAcc = message.effectiveMediaAccount
        let mediaChat = message.effectiveMediaChatId
        guard !mediaAcc.isEmpty, !mediaChat.isEmpty, !waId.isEmpty else { return }
        let diskKey = "wa_media_\(mediaAcc)_\(mediaChat)_\(waId)"
        let posterKey = "\(diskKey)_poster@720"
        if let cachedPoster = LocalMediaResolver.cachedImage(forKey: posterKey) {
            posterImage = cachedPoster
        }
        if let existing = await MediaDiskCache.shared.existingFile(
            cacheKey: diskKey,
            preferredFileName: message.media?.filename ?? "video.mp4",
            preferredMime: message.media?.mime ?? "video/mp4"
        ) {
            cachedFile = existing
            if posterImage == nil || durationSec <= 0 {
                let extracted = await MediaPreviewHelper.extractVideoPosterAndDuration(at: existing.fileURL)
                if let p = extracted.poster {
                    posterImage = p
                    if let jpeg = p.jpegData(compressionQuality: 0.78) {
                        _ = LocalMediaResolver.cacheDownsampledData(jpeg, forKey: posterKey, maxPixelSize: 720)
                    }
                }
                durationSec = extracted.duration
            }
        }
    }

    private func handleTapPlay() async {
        if let existing = cachedFile {
            onOpenVideo(existing.fileURL)
            return
        }
        guard !isDownloading else { return }
        loadError = nil
        isDownloading = true
        defer { isDownloading = false }

        let waId = message.waId.isEmpty ? message.id : message.waId
        let mediaAcc = message.effectiveMediaAccount
        let mediaChat = message.effectiveMediaChatId
        let diskKey = "\(message.mediaDiskKeyPrefix)_\(mediaAcc)_\(mediaChat)_\(waId)"
        let posterKey = "\(diskKey)_poster@720"
        let api = appState.api
        do {
            let cached = try await MediaDiskCache.shared.fetchOrCache(
                cacheKey: diskKey,
                fallbackFileName: message.media?.filename ?? "video.mp4",
                fallbackMime: message.media?.mime ?? "video/mp4"
            ) {
                try await api.fetchChatMediaWithMeta(account: mediaAcc, chatId: mediaChat, messageId: waId, site: message.site)
            }
            cachedFile = cached
            let extracted = await MediaPreviewHelper.extractVideoPosterAndDuration(at: cached.fileURL)
            if let p = extracted.poster {
                posterImage = p
                if let jpeg = p.jpegData(compressionQuality: 0.78) {
                    _ = LocalMediaResolver.cacheDownsampledData(jpeg, forKey: posterKey, maxPixelSize: 720)
                }
            }
            durationSec = extracted.duration
            onOpenVideo(cached.fileURL)
        } catch {
            loadError = "下载失败，轻点重试"
        }
    }
}

// MARK: - WhatsApp-Aligned Document / PDF Card (Page-1 Preview + Native QuickLook Tap)

struct ChatMediaDocumentCard: View {
    @Environment(AppState.self) private var appState
    let message: ChatMessage
    let onOpenDocument: (URL) -> Void
    var onLongPress: (() -> Void)? = nil

    @State private var cachedFile: CachedMediaFile?
    @State private var pdfPreview: UIImage?
    @State private var pdfPages: Int = 0
    @State private var isLoading = false
    @State private var failed = false

    private var displayFilename: String {
        let raw = message.media?.filename.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return raw.isEmpty ? "文档附件" : raw
    }

    private var fileExt: String {
        let ext = URL(fileURLWithPath: displayFilename).pathExtension.uppercased()
        if !ext.isEmpty { return String(ext.prefix(5)) }
        let mime = (message.media?.mime ?? "").lowercased()
        if mime.contains("pdf") { return "PDF" }
        if mime.contains("sheet") || mime.contains("excel") { return "XLSX" }
        if mime.contains("word") { return "DOCX" }
        return "FILE"
    }

    private var badgeColor: Color {
        switch fileExt {
        case "PDF": return WADeskTheme.dangerRed
        case "XLS", "XLSX", "CSV": return WADeskTheme.waGreen
        case "DOC", "DOCX": return WADeskTheme.primaryBlue
        case "ZIP", "RAR", "7Z": return WADeskTheme.warningAmber
        default: return Color(red: 100/255, green: 116/255, blue: 139/255)
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            if let pdfPreview {
                Image(uiImage: pdfPreview)
                    .resizable()
                    .scaledToFill()
                    .frame(width: WhatsAppMediaLayout.cardWidth, height: 104, alignment: .top)
                    .clipped()
                Divider().opacity(0.4)
            }

            HStack(spacing: 10) {
                ZStack {
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(badgeColor.opacity(0.14))
                        .frame(width: 40, height: 44)
                    VStack(spacing: 2) {
                        Image(systemName: fileExt == "PDF" ? "doc.richtext.fill" : "doc.fill")
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(badgeColor)
                        Text(fileExt)
                            .font(.system(size: 8.5, weight: .bold).monospaced())
                            .foregroundStyle(badgeColor)
                    }
                }

                VStack(alignment: .leading, spacing: 3) {
                    Text(displayFilename)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(.primary)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)

                    HStack(spacing: 5) {
                        Text(fileExt)
                        if pdfPages > 0 {
                            Text("· \(pdfPages) 页")
                        }
                        if let sz = cachedFile?.fileSize, sz > 0 {
                            Text("· \(WhatsAppMediaLayout.formatFileSize(sz))")
                        } else if failed {
                            Text("· 下载失败，轻点重试").foregroundStyle(WADeskTheme.dangerRed)
                        } else {
                            Text("· 轻点预览 / 保存")
                        }
                    }
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                }

                Spacer(minLength: 4)

                if isLoading {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: cachedFile != nil ? "eye.circle.fill" : "arrow.down.circle.fill")
                        .font(.title3)
                        .foregroundStyle(WADeskTheme.primaryBlue)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 9)
        }
        .frame(width: WhatsAppMediaLayout.cardWidth, alignment: .leading)
        .background(Color.primary.opacity(0.055), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .modifier(MediaTapAndLongPressModifier(
            onTap: {
                Task { await handleOpen() }
            },
            onLongPress: onLongPress
        ))
        .task(id: message.id) {
            await hydrateCachedPreview()
        }
    }

    private func hydrateCachedPreview() async {
        let waId = message.waId.isEmpty ? message.id : message.waId
        let mediaAcc = message.effectiveMediaAccount
        let mediaChat = message.effectiveMediaChatId
        guard !mediaAcc.isEmpty, !mediaChat.isEmpty, !waId.isEmpty else { return }
        let diskKey = "wa_media_\(mediaAcc)_\(mediaChat)_\(waId)"
        if let existing = await MediaDiskCache.shared.existingFile(
            cacheKey: diskKey,
            preferredFileName: displayFilename,
            preferredMime: message.media?.mime ?? ""
        ) {
            cachedFile = existing
            if existing.fileURL.pathExtension.lowercased() == "pdf" && pdfPreview == nil {
                let res = await Task.detached(priority: .utility) {
                    MediaPreviewHelper.renderPDFThumbnail(at: existing.fileURL)
                }.value
                pdfPreview = res.image
                pdfPages = res.pageCount
            }
        }
    }

    private func handleOpen() async {
        if let existing = cachedFile {
            let shareCopy = await MediaDiskCache.shared.exportShareableCopy(of: existing, displayName: displayFilename)
            onOpenDocument(shareCopy)
            return
        }
        guard !isLoading else { return }
        failed = false
        isLoading = true
        defer { isLoading = false }

        let waId = message.waId.isEmpty ? message.id : message.waId
        let mediaAcc = message.effectiveMediaAccount
        let mediaChat = message.effectiveMediaChatId
        let diskKey = "\(message.mediaDiskKeyPrefix)_\(mediaAcc)_\(mediaChat)_\(waId)"
        let api = appState.api
        do {
            let cached = try await MediaDiskCache.shared.fetchOrCache(
                cacheKey: diskKey,
                fallbackFileName: displayFilename,
                fallbackMime: message.media?.mime ?? ""
            ) {
                try await api.fetchChatMediaWithMeta(account: mediaAcc, chatId: mediaChat, messageId: waId, site: message.site)
            }
            cachedFile = cached
            if cached.fileURL.pathExtension.lowercased() == "pdf" {
                let res = await Task.detached(priority: .utility) {
                    MediaPreviewHelper.renderPDFThumbnail(at: cached.fileURL)
                }.value
                pdfPreview = res.image
                pdfPages = res.pageCount
            }
            let shareCopy = await MediaDiskCache.shared.exportShareableCopy(of: cached, displayName: displayFilename)
            onOpenDocument(shareCopy)
        } catch {
            failed = true
        }
    }
}

// MARK: - WhatsApp-Aligned Voice Message Player Card (Ogg-Opus Native Playback + Scrubbing + Speed + Transcribe)

struct ChatMediaVoiceCard: View {
    @Environment(AppState.self) private var appState
    let message: ChatMessage
    let onTranscribeVoice: () -> Void
    var onLongPress: (() -> Void)? = nil

    @State private var lastLongPressUptime: TimeInterval = 0

    private var voicePlayer: VoicePlaybackController { VoicePlaybackController.shared }
    private var isOutgoing: Bool { message.side == "out" }
    private var isThisActive: Bool { voicePlayer.activeMessageId == message.id }
    private var isThisPlaying: Bool { isThisActive && voicePlayer.isPlaying }
    private var isThisLoading: Bool { voicePlayer.loadingMessageId == message.id }

    private var progress: Double {
        guard isThisActive, voicePlayer.duration > 0 else { return 0 }
        return min(max(0, voicePlayer.currentTime / voicePlayer.duration), 1)
    }

    private var timeLabel: String {
        if isThisActive && voicePlayer.duration > 0 {
            return WhatsAppMediaLayout.formatDuration(isThisPlaying ? voicePlayer.currentTime : voicePlayer.duration)
        }
        if let dur = voicePlayer.cachedDurations[message.id], dur > 0 {
            return WhatsAppMediaLayout.formatDuration(dur)
        }
        return "语音消息"
    }

    // Deterministic pleasant waveform heights derived from message.id
    private var barHeights: [CGFloat] {
        let seed = message.id.unicodeScalars.reduce(17) { ($0 &* 31) &+ Int($1.value) }
        return (0 ..< 26).map { i in
            let v = abs((seed &+ i &* 97) ^ (i &* 53)) % 100
            return 6 + CGFloat(v % 18)
        }
    }

    var body: some View {
        let accent = isOutgoing ? WADeskTheme.waGreen : WADeskTheme.primaryBlue
        VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 10) {
                Button {
                    guard ProcessInfo.processInfo.systemUptime - lastLongPressUptime > 0.45 else { return }
                    Task {
                        await voicePlayer.togglePlay(message: message, api: appState.api)
                    }
                } label: {
                    ZStack {
                        Circle()
                            .fill(accent)
                            .frame(width: 38, height: 38)
                        if isThisLoading {
                            ProgressView()
                                .controlSize(.small)
                                .tint(.white)
                        } else {
                            Image(systemName: isThisPlaying ? "pause.fill" : "play.fill")
                                .font(.system(size: 15, weight: .bold))
                                .foregroundStyle(.white)
                                .offset(x: isThisPlaying ? 0 : 1.5)
                        }
                    }
                }
                .buttonStyle(.plain)

                VStack(alignment: .leading, spacing: 5) {
                    // Scrubbable waveform bar
                    GeometryReader { geo in
                        HStack(alignment: .center, spacing: 2.5) {
                            ForEach(Array(barHeights.enumerated()), id: \.offset) { idx, h in
                                let frac = Double(idx + 1) / Double(barHeights.count)
                                let filled = isThisActive && frac <= progress + 0.02
                                Capsule()
                                    .fill(filled ? accent : Color.primary.opacity(0.24))
                                    .frame(maxWidth: .infinity)
                                    .frame(height: h)
                            }
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .contentShape(Rectangle())
                        .gesture(
                            DragGesture(minimumDistance: 6)
                                .onChanged { val in
                                    guard isThisActive, geo.size.width > 1 else { return }
                                    voicePlayer.seek(to: Double(val.location.x / geo.size.width), for: message.id)
                                },
                            including: isThisActive ? .all : .none
                        )
                    }
                    .frame(height: 24)

                    HStack(spacing: 6) {
                        Text(timeLabel)
                            .font(.caption2.weight(.medium).monospacedDigit())
                            .foregroundStyle(.secondary)

                        if isThisActive {
                            Button {
                                voicePlayer.cycleRate()
                            } label: {
                                Text(voicePlayer.playbackRate == 1.5 ? "1.5×" : "\(Int(voicePlayer.playbackRate))×")
                                    .font(.system(size: 10, weight: .bold).monospacedDigit())
                                    .foregroundStyle(accent)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(accent.opacity(0.14), in: Capsule())
                            }
                            .buttonStyle(.plain)
                        }

                        Spacer()

                        Button {
                            guard ProcessInfo.processInfo.systemUptime - lastLongPressUptime > 0.45 else { return }
                            onTranscribeVoice()
                        } label: {
                            Label(message.text.isEmpty ? "转文字" : "重转", systemImage: "text.bubble")
                                .font(.system(size: 10.5, weight: .semibold))
                                .foregroundStyle(WADeskTheme.primaryBlue)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 3)
                                .background(WADeskTheme.primaryBlue.opacity(0.11), in: Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .frame(width: 238)

            if let err = voicePlayer.errorMessageById[message.id] {
                Text(err)
                    .font(.caption2)
                    .foregroundStyle(WADeskTheme.dangerRed)
            }
        }
        .contentShape(Rectangle())
        .simultaneousGesture(
            LongPressGesture(minimumDuration: 0.26, maximumDistance: 14)
                .onEnded { _ in
                    lastLongPressUptime = ProcessInfo.processInfo.systemUptime
                    onLongPress?()
                },
            including: onLongPress != nil ? .all : .none
        )
    }
}

// MARK: - Overlay Timestamp Pill (For Captionless Photo / Video Bubbles — 1:1 WhatsApp)

struct MediaOverlayTimestampPill: View {
    let message: ChatMessage
    let isOutgoing: Bool
    var isLegacy: Bool = false

    var body: some View {
        HStack(spacing: 4) {
            if isLegacy {
                Text("旧号")
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(.white.opacity(0.92))
                    .padding(.horizontal, 4)
                    .padding(.vertical, 1)
                    .background(Color.white.opacity(0.22), in: RoundedRectangle(cornerRadius: 3))
            }
            if message.starred {
                Image(systemName: "star.fill")
                    .font(.system(size: 9))
                    .foregroundStyle(WADeskTheme.warningAmber)
            }
            Text(WADeskTheme.formatBubbleTime(message.timestampMs))
                .font(.system(size: 10, weight: .medium).monospacedDigit())
                .foregroundStyle(.white)
            if isOutgoing {
                WhatsAppReceiptTickView(status: message.status, compact: false)
            }
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 3)
        .background(Color.black.opacity(0.46), in: Capsule())
    }
}

// MARK: - Optimistic Outgoing Media Upload Bubble (Live Progress + Failure Retry)

struct PendingOutgoingMediaBubble: View {
    let item: PendingOutgoingMediaItem
    let onRetry: () -> Void
    let onCancel: () -> Void

    @Environment(\.colorScheme) private var colorScheme

    private var bubbleBg: Color {
        colorScheme == .dark ? WADeskTheme.outBubbleDark : WADeskTheme.outBubbleLight
    }

    var body: some View {
        HStack(alignment: .bottom, spacing: 0) {
            Spacer(minLength: 56)

            VStack(alignment: .trailing, spacing: 0) {
                mediaPreviewContent
                    .padding(3.5)

                if !item.caption.isEmpty {
                    VStack(alignment: .trailing, spacing: 4) {
                        Text(item.caption)
                            .font(.body)
                            .foregroundStyle(.primary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        footerRow
                    }
                    .padding(.horizontal, 10)
                    .padding(.top, 5)
                    .padding(.bottom, 7)
                    .frame(width: WhatsAppMediaLayout.cardWidth + 7)
                }
            }
            .background(bubbleBg, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .strokeBorder(Color.primary.opacity(0.06), lineWidth: 0.5)
            )
        }
    }

    @ViewBuilder
    private var mediaPreviewContent: some View {
        switch item.payload {
        case let .photo(img, _):
            let size = WhatsAppMediaLayout.displaySize(for: img.size)
            ZStack {
                Image(uiImage: img)
                    .resizable()
                    .scaledToFill()
                    .frame(width: size.width, height: size.height)
                    .clipped()
                    .clipShape(RoundedRectangle(cornerRadius: 13, style: .continuous))
                uploadStateOverlay
            }
            .frame(width: size.width, height: size.height)

        case let .video(_, poster, duration, _):
            let size = WhatsAppMediaLayout.displaySize(for: poster?.size)
            ZStack {
                if let poster {
                    Image(uiImage: poster)
                        .resizable()
                        .scaledToFill()
                        .frame(width: size.width, height: size.height)
                        .clipped()
                } else {
                    Color.black.opacity(0.75)
                }
                uploadStateOverlay
            }
            .frame(width: size.width, height: poster == nil ? 190 : size.height)
            .clipShape(RoundedRectangle(cornerRadius: 13, style: .continuous))
            .overlay(alignment: .bottomLeading) {
                if duration > 0 {
                    Label(WhatsAppMediaLayout.formatDuration(duration), systemImage: "video.fill")
                        .font(.system(size: 10, weight: .semibold).monospacedDigit())
                        .foregroundStyle(.white)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(Color.black.opacity(0.55), in: Capsule())
                        .padding(7)
                }
            }

        case let .document(_, fileName, fileSize, _):
            HStack(spacing: 10) {
                Image(systemName: "doc.fill")
                    .font(.title2)
                    .foregroundStyle(WADeskTheme.primaryBlue)
                VStack(alignment: .leading, spacing: 2) {
                    Text(fileName).font(.subheadline.weight(.medium)).lineLimit(1)
                    Text(fileSize > 0 ? WhatsAppMediaLayout.formatFileSize(fileSize) : "文档上传中…")
                        .font(.caption2).foregroundStyle(.secondary)
                }
                Spacer()
                if item.state == .uploading {
                    ProgressView().controlSize(.small)
                } else {
                    Button("重试", action: onRetry)
                        .font(.caption2.weight(.bold))
                        .buttonStyle(.borderedProminent)
                        .tint(WADeskTheme.dangerRed)
                        .controlSize(.mini)
                }
            }
            .padding(10)
            .frame(width: WhatsAppMediaLayout.cardWidth)
            .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 12, style: .continuous))

        case let .material(mat):
            HStack(spacing: 10) {
                CachedMaterialThumbView(material: mat, size: 46)
                VStack(alignment: .leading, spacing: 2) {
                    Text(mat.title).font(.subheadline.weight(.medium)).lineLimit(1)
                    Text(item.state == .uploading ? "正在发送素材…" : "发送失败")
                        .font(.caption2)
                        .foregroundStyle(item.state == .uploading ? .secondary : WADeskTheme.dangerRed)
                }
                Spacer()
                if item.state == .uploading {
                    ProgressView().controlSize(.small)
                } else {
                    Button("重试", action: onRetry)
                        .font(.caption2.weight(.bold))
                        .buttonStyle(.borderedProminent)
                        .tint(WADeskTheme.dangerRed)
                        .controlSize(.mini)
                }
            }
            .padding(10)
            .frame(width: WhatsAppMediaLayout.cardWidth)
            .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
    }

    @ViewBuilder
    private var uploadStateOverlay: some View {
        switch item.state {
        case .uploading:
            ZStack {
                Color.black.opacity(0.28)
                HStack(spacing: 7) {
                    ProgressView().controlSize(.small).tint(.white)
                    Text("发送中…")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.white)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(Color.black.opacity(0.62), in: Capsule())
            }
            .clipShape(RoundedRectangle(cornerRadius: 13, style: .continuous))
        case let .failed(reason):
            ZStack {
                Color.black.opacity(0.45)
                VStack(spacing: 8) {
                    Text(reason)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(.white)
                        .lineLimit(2)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 10)
                    HStack(spacing: 8) {
                        Button("重发", action: onRetry)
                            .font(.caption.weight(.bold))
                            .buttonStyle(.borderedProminent)
                            .tint(WADeskTheme.waGreen)
                            .controlSize(.small)
                        Button("取消", role: .destructive, action: onCancel)
                            .font(.caption.weight(.semibold))
                            .buttonStyle(.bordered)
                            .tint(.white)
                            .controlSize(.small)
                    }
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 13, style: .continuous))
        }
    }

    private var footerRow: some View {
        HStack(spacing: 4) {
            Text(WADeskTheme.formatBubbleTime(item.createdAtMs))
                .font(.system(size: 10).monospacedDigit())
                .foregroundStyle(.secondary)
            WhatsAppReceiptTickView(status: item.state == .uploading ? "pending" : "failed", compact: false)
        }
    }
}

// MARK: - Reusable Disk-Cached Material Thumbnail View (Used in Chat Picker, Materials Manager & Pending Bubbles)

struct CachedMaterialThumbView: View {
    @Environment(AppState.self) private var appState
    let material: MaterialAssetItem
    var size: CGFloat = 56

    @State private var thumbImage: UIImage?

    private var iconName: String {
        switch material.kind {
        case "image": return "photo.fill"
        case "video": return "video.fill"
        default: return "doc.richtext.fill"
        }
    }

    private var iconColor: Color {
        switch material.kind {
        case "image": return WADeskTheme.waGreen
        case "video": return WADeskTheme.warningAmber
        default: return WADeskTheme.primaryBlue
        }
    }

    var body: some View {
        Group {
            if let img = thumbImage {
                Image(uiImage: img)
                    .resizable()
                    .scaledToFill()
                    .frame(width: size, height: size)
                    .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
            } else {
                ZStack {
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .fill(iconColor.opacity(0.14))
                        .frame(width: size, height: size)
                    Image(systemName: iconName)
                        .font(.system(size: size * 0.38, weight: .semibold))
                        .foregroundStyle(iconColor)
                }
            }
        }
        .task(id: material.id) {
            guard thumbImage == nil else { return }
            if let local = LocalMediaResolver.loadMediaImage(relativePath: material.localRelativePath, maxPixelSize: 220) {
                thumbImage = local
                return
            }
            guard material.kind == "image" else { return }
            let memKey = "mat_thumb_\(material.id)@360"
            if let mem = LocalMediaResolver.cachedImage(forKey: memKey) {
                thumbImage = mem
                return
            }
            let api = appState.api
            let cached = try? await MediaDiskCache.shared.fetchOrCache(
                cacheKey: "mat_thumb_\(material.id)",
                fallbackFileName: material.fileName,
                fallbackMime: "image/jpeg"
            ) {
                try await api.fetchMaterialFileWithMeta(materialId: material.id, thumb: true)
            }
            if let cached {
                let decoded = await Task.detached(priority: .utility) {
                    LocalMediaResolver.downsampleImage(at: cached.fileURL, maxPixelSize: 360)
                }.value
                if let decoded {
                    if let d = try? Data(contentsOf: cached.fileURL) {
                        _ = LocalMediaResolver.cacheDownsampledData(d, forKey: memKey, maxPixelSize: 360)
                    }
                    thumbImage = decoded
                }
            }
        }
    }
}
