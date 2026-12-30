@preconcurrency import AVFoundation
@preconcurrency import AVKit
import Photos
import QuickLook
import SwiftUI
import UIKit
import UniformTypeIdentifiers

// MARK: - Identifiable Modal Presentation Payloads (Prevents SwiftUI First-Open Stale-Capture Black Screen)

public struct MediaFilePresentation: Identifiable, Sendable, Equatable {
    public let id = UUID()
    public let url: URL

    public init(url: URL) {
        self.url = url
    }
}

struct MediaGalleryPresentation: Identifiable {
    let id = UUID()
    let items: [GalleryMediaItem]
    let initialIndex: Int

    init(items: [GalleryMediaItem], initialIndex: Int) {
        self.items = items
        self.initialIndex = Self.clampedIndex(initialIndex, count: items.count)
    }

    static func clampedIndex(_ index: Int, count: Int) -> Int {
        guard count > 0 else { return 0 }
        return min(max(0, index), count - 1)
    }
}

// MARK: - Gallery Media Item Model (Chat Images/Videos + Materials + Email Attachments + Local Images)

struct GalleryMediaItem: Identifiable {
    enum Source {
        case chatMessage(ChatMessage)
        case material(MaterialAssetItem)
        case emailAttachment(EmailAttachmentItem)
        case localFile(URL, isVideo: Bool)
    }

    let id: String
    let source: Source
    let title: String
    let subtitle: String
    let caption: String
    let translation: String
    let isVideo: Bool
    let isLegacy: Bool

    static func fromChatMessage(_ msg: ChatMessage, chatName: String, activeAccount: String = "") -> GalleryMediaItem {
        let kind = msg.media?.kind.lowercased() ?? msg.type.lowercased()
        let sender = msg.side == "out" ? "我" : (msg.senderName.isEmpty ? chatName : msg.senderName)
        let legacy = !msg.legacyAccount.isEmpty && (activeAccount.isEmpty || msg.legacyAccount != activeAccount)
        return GalleryMediaItem(
            id: msg.id,
            source: .chatMessage(msg),
            title: legacy ? "\(sender) · 旧号历史" : sender,
            subtitle: WADeskTheme.formatDayDivider(msg.timestampMs) + " " + WADeskTheme.formatBubbleTime(msg.timestampMs),
            caption: msg.text,
            translation: msg.translation,
            isVideo: kind == "video",
            isLegacy: legacy
        )
    }

    static func fromMaterial(_ mat: MaterialAssetItem) -> GalleryMediaItem {
        GalleryMediaItem(
            id: "mat_\(mat.id)",
            source: .material(mat),
            title: mat.title,
            subtitle: "\(mat.zone == "public" ? "公共素材" : "我的素材") · \(mat.group)",
            caption: mat.caption,
            translation: "",
            isVideo: mat.kind == "video",
            isLegacy: false
        )
    }

    static func fromEmailAttachment(_ att: EmailAttachmentItem, senderTitle: String) -> GalleryMediaItem {
        GalleryMediaItem(
            id: "ematt_\(att.id)",
            source: .emailAttachment(att),
            title: att.filename,
            subtitle: "\(senderTitle) · \(att.formattedSize)",
            caption: "",
            translation: "",
            isVideo: false,
            isLegacy: false
        )
    }
}

// MARK: - Photos Library Saver (Image & Video with Native Permission Handling)

enum PhotoLibrarySaver {
    enum SaveResult: Sendable {
        case saved
        case denied
        case failed(String)
    }

    static func saveImage(fileURL: URL?, fallbackImage: UIImage?) async -> SaveResult {
        let status = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
        guard status == .authorized || status == .limited else {
            return .denied
        }
        do {
            try await PHPhotoLibrary.shared().performChanges {
                if let url = fileURL, FileManager.default.fileExists(atPath: url.path),
                   ["jpg", "jpeg", "png", "heic", "gif"].contains(url.pathExtension.lowercased()) {
                    PHAssetChangeRequest.creationRequestForAssetFromImage(atFileURL: url)
                } else if let img = fallbackImage {
                    PHAssetChangeRequest.creationRequestForAsset(from: img)
                }
            }
            return .saved
        } catch {
            return .failed(error.localizedDescription)
        }
    }

    static func saveVideo(fileURL: URL) async -> SaveResult {
        let status = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
        guard status == .authorized || status == .limited else {
            return .denied
        }
        do {
            try await PHPhotoLibrary.shared().performChanges {
                PHAssetChangeRequest.creationRequestForAssetFromVideo(atFileURL: fileURL)
            }
            return .saved
        } catch {
            return .failed(error.localizedDescription)
        }
    }
}

// MARK: - Native UIKit UIScrollView Zoom + Pan + Smart Long-Image Double-Tap + Swipe-Down Dismiss

final class ZoomableImageContainerView: UIView, UIScrollViewDelegate, UIGestureRecognizerDelegate {
    private let scrollView = UIScrollView()
    private let imageView = UIImageView()

    var onSingleTap: (() -> Void)?
    var onDismissProgress: ((CGFloat) -> Void)?
    var onDismiss: (() -> Void)?

    private var currentImage: UIImage?
    private var lastLayoutSize: CGSize = .zero
    private var needsImageLayout: Bool = false
    private var dragPanGesture: UIPanGestureRecognizer!

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear

        scrollView.delegate = self
        scrollView.showsHorizontalScrollIndicator = false
        scrollView.showsVerticalScrollIndicator = false
        scrollView.bouncesZoom = true
        scrollView.decelerationRate = .fast
        scrollView.contentInsetAdjustmentBehavior = .never
        scrollView.backgroundColor = .clear
        scrollView.minimumZoomScale = 1.0
        scrollView.maximumZoomScale = 6.0
        addSubview(scrollView)

        imageView.contentMode = .scaleAspectFit
        imageView.isUserInteractionEnabled = true
        scrollView.addSubview(imageView)

        let doubleTap = UITapGestureRecognizer(target: self, action: #selector(handleDoubleTap(_:)))
        doubleTap.numberOfTapsRequired = 2
        scrollView.addGestureRecognizer(doubleTap)

        let singleTap = UITapGestureRecognizer(target: self, action: #selector(handleSingleTap))
        singleTap.numberOfTapsRequired = 1
        singleTap.require(toFail: doubleTap)
        scrollView.addGestureRecognizer(singleTap)

        dragPanGesture = UIPanGestureRecognizer(target: self, action: #selector(handleVerticalDismissPan(_:)))
        dragPanGesture.delegate = self
        addGestureRecognizer(dragPanGesture)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func setImage(_ image: UIImage?) {
        if currentImage === image { return }
        let hadImage = currentImage != nil
        currentImage = image
        imageView.image = image
        if bounds.width <= 0 || bounds.height <= 0 {
            needsImageLayout = true
            setNeedsLayout()
            return
        }
        if !hadImage || scrollView.zoomScale <= 1.01 {
            resetLayout(animated: false)
        } else {
            // Seamlessly upgrade thumbnail to full-res without disturbing user's current zoom!
            imageView.image = image
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        scrollView.frame = bounds
        if bounds.width > 0 && bounds.height > 0 && (bounds.size != lastLayoutSize || needsImageLayout) {
            lastLayoutSize = bounds.size
            needsImageLayout = false
            resetLayout(animated: false)
        }
    }

    private func resetLayout(animated: Bool) {
        guard bounds.width > 0, bounds.height > 0 else { return }
        scrollView.setZoomScale(1.0, animated: animated)
        guard let img = currentImage, img.size.width > 0, img.size.height > 0 else {
            imageView.frame = bounds
            scrollView.contentSize = bounds.size
            scrollView.contentInset = .zero
            return
        }

        let widthRatio = bounds.width / img.size.width
        let heightRatio = bounds.height / img.size.height
        let fitScale = min(widthRatio, heightRatio)
        let fittedW = (img.size.width * fitScale).rounded()
        let fittedH = (img.size.height * fitScale).rounded()

        imageView.frame = CGRect(x: 0, y: 0, width: fittedW, height: fittedH)
        scrollView.contentSize = CGSize(width: fittedW, height: fittedH)
        // Allow extra zoom on ultra-long vertical screenshots (e.g. warehouse packing sheets) so small text is crystal clear!
        let fillWidthScale = fittedW > 1 ? max(2.4, bounds.width / fittedW) : 3.0
        scrollView.maximumZoomScale = min(max(6.0, fillWidthScale * 2.2), 12.0)
        centerContent()
    }

    private func centerContent() {
        let offsetX = max((bounds.width - scrollView.contentSize.width) * 0.5, 0)
        let offsetY = max((bounds.height - scrollView.contentSize.height) * 0.5, 0)
        scrollView.contentInset = UIEdgeInsets(top: offsetY, left: offsetX, bottom: offsetY, right: offsetX)
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? {
        imageView
    }

    func scrollViewDidZoom(_ scrollView: UIScrollView) {
        centerContent()
    }

    @objc private func handleSingleTap() {
        onSingleTap?()
    }

    @objc private func handleDoubleTap(_ gesture: UITapGestureRecognizer) {
        if scrollView.zoomScale > 1.05 {
            scrollView.setZoomScale(1.0, animated: true)
            return
        }
        let fittedW = max(1, imageView.bounds.width)
        let fillWidthScale = bounds.width / fittedW
        // For tall long images, 1st double-tap smoothly fills full screen width so vertical scrolling is immediate!
        let targetScale = fillWidthScale > 1.35 ? min(fillWidthScale * 1.02, scrollView.maximumZoomScale) : 2.6
        let point = gesture.location(in: imageView)
        let w = bounds.width / targetScale
        let h = bounds.height / targetScale
        let zoomRect = CGRect(x: point.x - w * 0.5, y: point.y - h * 0.5, width: w, height: h)
        scrollView.zoom(to: zoomRect, animated: true)
    }

    override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        guard gestureRecognizer === dragPanGesture else { return true }
        guard scrollView.zoomScale <= 1.02 else { return false }
        let velocity = dragPanGesture.velocity(in: self)
        // Strictly vertical dominance so horizontal swipes go straight to TabView paging with zero friction!
        return abs(velocity.y) > abs(velocity.x) * 1.25
    }

    @objc private func handleVerticalDismissPan(_ gesture: UIPanGestureRecognizer) {
        let trans = gesture.translation(in: self)
        let vel = gesture.velocity(in: self)
        switch gesture.state {
        case .changed:
            let progress = min(1.0, abs(trans.y) / 260.0)
            let scale = max(0.76, 1.0 - progress * 0.22)
            scrollView.transform = CGAffineTransform(translationX: trans.x * 0.35, y: trans.y).scaledBy(x: scale, y: scale)
            onDismissProgress?(progress)
        case .ended, .cancelled:
            if abs(trans.y) > 105 || abs(vel.y) > 650 {
                let targetY: CGFloat = trans.y >= 0 ? bounds.height * 0.65 : -bounds.height * 0.65
                UIView.animate(withDuration: 0.22, delay: 0, options: [.curveEaseOut]) {
                    self.scrollView.transform = CGAffineTransform(translationX: trans.x * 0.5, y: targetY).scaledBy(x: 0.72, y: 0.72)
                    self.scrollView.alpha = 0
                } completion: { _ in
                    self.onDismiss?()
                }
            } else {
                UIView.animate(withDuration: 0.28, delay: 0, usingSpringWithDamping: 0.82, initialSpringVelocity: 0.4) {
                    self.scrollView.transform = .identity
                }
                onDismissProgress?(0)
            }
        default:
            break
        }
    }
}

struct ZoomablePhotoCanvas: UIViewRepresentable {
    let image: UIImage?
    let onSingleTap: () -> Void
    let onDismissProgress: (CGFloat) -> Void
    let onDismiss: () -> Void

    func makeUIView(context: Context) -> ZoomableImageContainerView {
        let view = ZoomableImageContainerView()
        view.onSingleTap = onSingleTap
        view.onDismissProgress = onDismissProgress
        view.onDismiss = onDismiss
        view.setImage(image)
        return view
    }

    func updateUIView(_ uiView: ZoomableImageContainerView, context: Context) {
        uiView.onSingleTap = onSingleTap
        uiView.onDismissProgress = onDismissProgress
        uiView.onDismiss = onDismiss
        uiView.setImage(image)
    }
}

// MARK: - WhatsApp-Grade Full-Screen Media Gallery Viewer

struct MediaGalleryViewer: View {
    @Environment(AppState.self) private var appState
    let items: [GalleryMediaItem]
    let initialIndex: Int
    var onForwardChatMessage: ((ChatMessage) -> Void)? = nil
    let onClose: () -> Void

    @State private var currentIndex: Int
    @State private var showChrome = true
    @State private var dismissProgress: CGFloat = 0
    @State private var loadedFilesById: [String: CachedMediaFile] = [:]
    @State private var loadedImagesById: [String: UIImage] = [:]
    @State private var loadingIds: Set<String> = []
    @State private var failedIds: Set<String> = []
    @State private var sharePresentation: MediaFilePresentation?
    @State private var videoPresentation: MediaFilePresentation?
    @State private var localBanner: String?
    @State private var isSaving = false

    init(
        items: [GalleryMediaItem],
        initialIndex: Int,
        onForwardChatMessage: ((ChatMessage) -> Void)? = nil,
        onClose: @escaping () -> Void
    ) {
        self.items = items
        self.initialIndex = MediaGalleryPresentation.clampedIndex(initialIndex, count: items.count)
        self.onForwardChatMessage = onForwardChatMessage
        self.onClose = onClose
        _currentIndex = State(initialValue: MediaGalleryPresentation.clampedIndex(initialIndex, count: items.count))
    }

    private var currentItem: GalleryMediaItem? {
        guard !items.isEmpty else { return nil }
        let safe = min(max(0, currentIndex), items.count - 1)
        return items[safe]
    }

    var body: some View {
        ZStack {
            Color.black
                .opacity(max(0.0, 1.0 - Double(dismissProgress) * 0.92))
                .ignoresSafeArea()

            if !items.isEmpty {
                TabView(selection: $currentIndex) {
                    ForEach(Array(items.enumerated()), id: \.element.id) { idx, item in
                        galleryPage(for: item)
                            .tag(idx)
                    }
                }
                .tabViewStyle(.page(indexDisplayMode: .never))
                .ignoresSafeArea()
            }

            // Top & bottom WhatsApp translucent chrome
            if showChrome && dismissProgress < 0.08 {
                VStack(spacing: 0) {
                    topBar
                    Spacer()
                    bottomBar
                }
                .transition(.opacity)
            }

            if let localBanner {
                VStack {
                    Spacer()
                    Text(localBanner)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 9)
                        .background(Color.black.opacity(0.84), in: Capsule())
                        .padding(.bottom, 108)
                }
                .allowsHitTesting(false)
                .transition(.opacity)
            }
        }
        .statusBarHidden(!showChrome)
        .onAppear {
            prefetchAround(index: currentIndex)
        }
        .onChange(of: currentIndex) { _, newIdx in
            prefetchAround(index: newIdx)
        }
        .sheet(item: $sharePresentation) { pres in
            SystemShareSheet(items: [pres.url])
        }
        .fullScreenCover(item: $videoPresentation) { pres in
            NativeVideoPlayerSheet(videoURL: pres.url) {
                videoPresentation = nil
            }
        }
    }

    @ViewBuilder
    private func galleryPage(for item: GalleryMediaItem) -> some View {
        ZStack {
            if item.isVideo {
                videoGalleryPage(for: item)
            } else if let img = loadedImagesById[item.id] {
                ZoomablePhotoCanvas(
                    image: img,
                    onSingleTap: {
                        withAnimation(.easeInOut(duration: 0.18)) { showChrome.toggle() }
                    },
                    onDismissProgress: { progress in
                        dismissProgress = progress
                    },
                    onDismiss: onClose
                )
                .ignoresSafeArea()
            } else if failedIds.contains(item.id) {
                VStack(spacing: 12) {
                    Image(systemName: "photo.badge.exclamationmark")
                        .font(.system(size: 40))
                        .foregroundStyle(.white.opacity(0.7))
                    Text("原图加载失败")
                        .font(.subheadline)
                        .foregroundStyle(.white.opacity(0.85))
                    Button("重新加载") {
                        failedIds.remove(item.id)
                        Task { await loadItem(item) }
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(WADeskTheme.primaryBlue)
                }
            } else {
                ProgressView("正在加载原图…")
                    .tint(.white)
                    .foregroundStyle(.white.opacity(0.85))
            }

            if loadingIds.contains(item.id) && loadedImagesById[item.id] != nil && !item.isVideo {
                VStack {
                    Spacer()
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.mini).tint(.white)
                        Text("加载高清原图…")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(.white)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(Color.black.opacity(0.55), in: Capsule())
                    .padding(.bottom, 120)
                }
                .allowsHitTesting(false)
            }
        }
        .task(id: item.id) {
            await loadItem(item)
        }
    }

    @ViewBuilder
    private func videoGalleryPage(for item: GalleryMediaItem) -> some View {
        ZStack {
            if let poster = loadedImagesById[item.id] {
                Image(uiImage: poster)
                    .resizable()
                    .scaledToFit()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .onTapGesture {
                        withAnimation(.easeInOut(duration: 0.18)) { showChrome.toggle() }
                    }
            }
            Button {
                if let cached = loadedFilesById[item.id] {
                    videoPresentation = MediaFilePresentation(url: cached.fileURL)
                } else {
                    Task {
                        await loadItem(item)
                        if let cached = loadedFilesById[item.id] {
                            videoPresentation = MediaFilePresentation(url: cached.fileURL)
                        }
                    }
                }
            } label: {
                ZStack {
                    Circle()
                        .fill(.ultraThinMaterial)
                        .frame(width: 74, height: 74)
                        .overlay(Circle().strokeBorder(.white.opacity(0.35), lineWidth: 1))
                    if loadingIds.contains(item.id) {
                        ProgressView().tint(.white)
                    } else {
                        Image(systemName: "play.fill")
                            .font(.system(size: 30, weight: .semibold))
                            .foregroundStyle(.white)
                            .offset(x: 3)
                    }
                }
                .shadow(color: .black.opacity(0.35), radius: 12, y: 4)
            }
            .buttonStyle(.plain)
        }
    }

    private var topBar: some View {
        HStack(spacing: 12) {
            Button(action: onClose) {
                Image(systemName: "xmark")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 36, height: 36)
                    .background(Color.white.opacity(0.16), in: Circle())
            }
            .buttonStyle(.plain)

            VStack(alignment: .leading, spacing: 1) {
                Text(currentItem?.title ?? "媒体预览")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.white)
                    .lineLimit(1)
                if let sub = currentItem?.subtitle, !sub.isEmpty {
                    Text(sub)
                        .font(.caption2)
                        .foregroundStyle(.white.opacity(0.75))
                        .lineLimit(1)
                }
            }

            Spacer()

            if items.count > 1 {
                Text("\(currentIndex + 1) / \(items.count)")
                    .font(.caption.weight(.semibold).monospacedDigit())
                    .foregroundStyle(.white)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(Color.white.opacity(0.16), in: Capsule())
            }
        }
        .padding(.horizontal, 14)
        .padding(.top, 8)
        .padding(.bottom, 12)
        .background(
            LinearGradient(colors: [Color.black.opacity(0.72), Color.black.opacity(0)], startPoint: .top, endPoint: .bottom)
                .ignoresSafeArea(edges: .top)
        )
    }

    private var bottomBar: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let item = currentItem, !item.caption.isEmpty {
                ScrollView(.vertical, showsIndicators: false) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(item.caption)
                            .font(.subheadline)
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        if !item.translation.isEmpty {
                            Text(item.translation)
                                .font(.caption)
                                .foregroundStyle(.white.opacity(0.78))
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                }
                .frame(maxHeight: 96)
                .padding(.horizontal, 16)
            }

            HStack(spacing: 0) {
                // Save to Photos
                Button {
                    Task { await saveCurrentToPhotos() }
                } label: {
                    VStack(spacing: 4) {
                        if isSaving {
                            ProgressView().controlSize(.small).tint(.white).frame(height: 20)
                        } else {
                            Image(systemName: "square.and.arrow.down")
                                .font(.system(size: 19, weight: .medium))
                        }
                        Text("存相册").font(.caption2)
                    }
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(.plain)
                .disabled(isSaving)

                // System Share / Save to Files / AirDrop
                Button {
                    Task { await shareCurrent() }
                } label: {
                    VStack(spacing: 4) {
                        Image(systemName: "square.and.arrow.up")
                            .font(.system(size: 19, weight: .medium))
                        Text("分享/存文件").font(.caption2)
                    }
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(.plain)

                // Forward to another customer (only for live current-account messages; legacy history is local-only)
                if let item = currentItem, !item.isLegacy, case let .chatMessage(msg) = item.source, let onForward = onForwardChatMessage {
                    Button {
                        onClose()
                        Task { @MainActor in
                            try? await Task.sleep(for: .milliseconds(160))
                            onForward(msg)
                        }
                    } label: {
                        VStack(spacing: 4) {
                            Image(systemName: "arrowshape.turn.up.right")
                                .font(.system(size: 19, weight: .medium))
                            Text("转发").font(.caption2)
                        }
                        .foregroundStyle(.white)
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 12)
            .padding(.top, 4)
            .padding(.bottom, 10)
        }
        .padding(.top, 14)
        .background(
            LinearGradient(colors: [Color.black.opacity(0), Color.black.opacity(0.82)], startPoint: .top, endPoint: .bottom)
                .ignoresSafeArea(edges: .bottom)
        )
    }

    private func prefetchAround(index: Int) {
        let targets = [index, index - 1, index + 1].filter { $0 >= 0 && $0 < items.count }
        for idx in targets {
            let item = items[idx]
            if loadedFilesById[item.id] == nil && !loadingIds.contains(item.id) {
                Task { await loadItem(item) }
            }
        }
    }

    private func loadItem(_ item: GalleryMediaItem) async {
        if loadedFilesById[item.id] != nil && loadedImagesById[item.id] != nil { return }
        if loadingIds.contains(item.id) { return }
        loadingIds.insert(item.id)
        defer { loadingIds.remove(item.id) }

        switch item.source {
        case let .localFile(url, isVideo):
            let ext = url.pathExtension.lowercased()
            let cached = CachedMediaFile(
                fileURL: url,
                contentType: MediaDiskCache.mimeType(forExtension: ext),
                fileName: url.lastPathComponent,
                fileSize: 0
            )
            loadedFilesById[item.id] = cached
            if isVideo {
                let res = await MediaPreviewHelper.extractVideoPosterAndDuration(at: url)
                if let p = res.poster { loadedImagesById[item.id] = p }
            } else if let img = MediaPreviewHelper.loadFullResolutionImage(at: url) {
                loadedImagesById[item.id] = img
            }

        case let .chatMessage(msg):
            let waId = msg.waId.isEmpty ? msg.id : msg.waId
            let mediaAcc = msg.effectiveMediaAccount
            let mediaChat = msg.effectiveMediaChatId
            let thumbKey = "\(msg.mediaDiskKeyPrefix)_\(mediaAcc)_\(mediaChat)_\(waId)@720"
            if loadedImagesById[item.id] == nil, let cachedThumb = LocalMediaResolver.cachedImage(forKey: thumbKey) {
                loadedImagesById[item.id] = cachedThumb
            }
            let diskKey = "\(msg.mediaDiskKeyPrefix)_\(mediaAcc)_\(mediaChat)_\(waId)"
            let api = appState.api
            do {
                let cached = try await MediaDiskCache.shared.fetchOrCache(
                    cacheKey: diskKey,
                    fallbackFileName: msg.media?.filename ?? "",
                    fallbackMime: msg.media?.mime ?? ""
                ) {
                    try await api.fetchChatMediaWithMeta(account: mediaAcc, chatId: mediaChat, messageId: waId, site: msg.site)
                }
                loadedFilesById[item.id] = cached
                if item.isVideo {
                    let res = await MediaPreviewHelper.extractVideoPosterAndDuration(at: cached.fileURL)
                    if let p = res.poster { loadedImagesById[item.id] = p }
                } else {
                    let fullImg = await Task.detached(priority: .userInitiated) {
                        MediaPreviewHelper.loadFullResolutionImage(at: cached.fileURL)
                    }.value
                    if let fullImg {
                        loadedImagesById[item.id] = fullImg
                    } else if loadedImagesById[item.id] == nil {
                        failedIds.insert(item.id)
                    }
                }
            } catch {
                if loadedImagesById[item.id] == nil {
                    failedIds.insert(item.id)
                }
            }

        case let .emailAttachment(att):
            let diskKey = "em_att_\(att.id)"
            let api = appState.api
            do {
                let cached = try await MediaDiskCache.shared.fetchOrCache(
                    cacheKey: diskKey,
                    fallbackFileName: att.filename,
                    fallbackMime: att.contentType
                ) {
                    try await api.fetchEmailAttachmentWithMeta(attachmentId: att.id, inline: true)
                }
                loadedFilesById[item.id] = cached
                let fullImg = await Task.detached(priority: .userInitiated) {
                    MediaPreviewHelper.loadFullResolutionImage(at: cached.fileURL)
                }.value
                if let fullImg {
                    loadedImagesById[item.id] = fullImg
                } else if loadedImagesById[item.id] == nil {
                    failedIds.insert(item.id)
                }
            } catch {
                if loadedImagesById[item.id] == nil {
                    failedIds.insert(item.id)
                }
            }

        case let .material(mat):
            if loadedImagesById[item.id] == nil,
               let thumb = LocalMediaResolver.cachedImage(forKey: "mat_thumb_\(mat.id)@360") {
                loadedImagesById[item.id] = thumb
            }
            let diskKey = "mat_full_\(mat.id)"
            let api = appState.api
            do {
                let cached = try await MediaDiskCache.shared.fetchOrCache(
                    cacheKey: diskKey,
                    fallbackFileName: mat.fileName,
                    fallbackMime: ""
                ) {
                    try await api.fetchMaterialFileWithMeta(materialId: mat.id, thumb: false)
                }
                loadedFilesById[item.id] = cached
                if item.isVideo {
                    let res = await MediaPreviewHelper.extractVideoPosterAndDuration(at: cached.fileURL)
                    if let p = res.poster { loadedImagesById[item.id] = p }
                } else {
                    let fullImg = await Task.detached(priority: .userInitiated) {
                        MediaPreviewHelper.loadFullResolutionImage(at: cached.fileURL)
                    }.value
                    if let fullImg {
                        loadedImagesById[item.id] = fullImg
                    } else if loadedImagesById[item.id] == nil {
                        failedIds.insert(item.id)
                    }
                }
            } catch {
                if loadedImagesById[item.id] == nil {
                    failedIds.insert(item.id)
                }
            }
        }
    }

    private func saveCurrentToPhotos() async {
        guard let item = currentItem else { return }
        isSaving = true
        defer { isSaving = false }
        if loadedFilesById[item.id] == nil {
            await loadItem(item)
        }
        let result: PhotoLibrarySaver.SaveResult
        if item.isVideo {
            guard let url = loadedFilesById[item.id]?.fileURL else {
                showBanner("视频尚未下载完成")
                return
            }
            result = await PhotoLibrarySaver.saveVideo(fileURL: url)
        } else {
            result = await PhotoLibrarySaver.saveImage(
                fileURL: loadedFilesById[item.id]?.fileURL,
                fallbackImage: loadedImagesById[item.id]
            )
        }
        switch result {
        case .saved:
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            showBanner(item.isVideo ? "视频已保存到相册" : "图片已保存到相册")
        case .denied:
            showBanner("请在系统设置中开启相册写入权限")
        case let .failed(msg):
            showBanner("保存失败：\(msg)")
        }
    }

    private func shareCurrent() async {
        guard let item = currentItem else { return }
        if loadedFilesById[item.id] == nil {
            await loadItem(item)
        }
        if let cached = loadedFilesById[item.id] {
            let export = await MediaDiskCache.shared.exportShareableCopy(of: cached, displayName: cached.fileName)
            sharePresentation = MediaFilePresentation(url: export)
        } else {
            showBanner("文件尚未加载完成")
        }
    }

    private func showBanner(_ text: String) {
        withAnimation(.easeInOut(duration: 0.18)) {
            localBanner = text
        }
        Task {
            try? await Task.sleep(for: .seconds(2.2))
            if localBanner == text {
                withAnimation(.easeInOut(duration: 0.18)) {
                    localBanner = nil
                }
            }
        }
    }
}

// MARK: - Native AVPlayerViewController Sheet (With Save to Photos + Share Toolbar)

struct NativeVideoPlayerSheet: View {
    let videoURL: URL
    var title: String = "视频播放"
    let onClose: () -> Void

    @State private var sharePresentation: MediaFilePresentation?
    @State private var banner: String?

    var body: some View {
        ZStack(alignment: .top) {
            AVPlayerViewControllerWrapper(url: videoURL)
                .ignoresSafeArea()

            HStack {
                Button(action: onClose) {
                    Image(systemName: "xmark")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(.white)
                        .frame(width: 34, height: 34)
                        .background(Color.black.opacity(0.55), in: Circle())
                }
                .buttonStyle(.plain)

                Spacer()

                HStack(spacing: 10) {
                    Button {
                        Task {
                            let res = await PhotoLibrarySaver.saveVideo(fileURL: videoURL)
                            switch res {
                            case .saved:
                                UINotificationFeedbackGenerator().notificationOccurred(.success)
                                showLocalToast("视频已保存到相册")
                            case .denied:
                                showLocalToast("请先开启相册写入权限")
                            case let .failed(err):
                                showLocalToast("保存失败：\(err)")
                            }
                        }
                    } label: {
                        Image(systemName: "square.and.arrow.down")
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(.white)
                            .frame(width: 34, height: 34)
                            .background(Color.black.opacity(0.55), in: Circle())
                    }
                    .buttonStyle(.plain)

                    Button {
                        sharePresentation = MediaFilePresentation(url: videoURL)
                    } label: {
                        Image(systemName: "square.and.arrow.up")
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(.white)
                            .frame(width: 34, height: 34)
                            .background(Color.black.opacity(0.55), in: Circle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 14)
            .padding(.top, 10)

            if let banner {
                Text(banner)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(Color.black.opacity(0.84), in: Capsule())
                    .padding(.top, 56)
            }
        }
        .sheet(item: $sharePresentation) { pres in
            SystemShareSheet(items: [pres.url])
        }
    }

    private func showLocalToast(_ msg: String) {
        banner = msg
        Task {
            try? await Task.sleep(for: .seconds(2.0))
            if banner == msg { banner = nil }
        }
    }
}

private struct AVPlayerViewControllerWrapper: UIViewControllerRepresentable {
    let url: URL

    final class Coordinator {
        var player: AVPlayer?
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIViewController(context: Context) -> AVPlayerViewController {
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
        try? AVAudioSession.sharedInstance().setActive(true)
        let vc = AVPlayerViewController()
        let player = AVPlayer(url: url)
        context.coordinator.player = player
        vc.player = player
        vc.entersFullScreenWhenPlaybackBegins = false
        vc.allowsPictureInPicturePlayback = true
        player.play()
        return vc
    }

    func updateUIViewController(_ uiViewController: AVPlayerViewController, context: Context) {}

    static func dismantleUIViewController(_ uiViewController: AVPlayerViewController, coordinator: Coordinator) {
        coordinator.player?.pause()
        uiViewController.player = nil
    }
}

// MARK: - Native QuickLook Document Preview (PDF / Word / Excel / CSV / TXT / ZIP)

struct NativeQuickLookPreview: UIViewControllerRepresentable {
    let fileURL: URL
    let onDismiss: () -> Void

    final class Coordinator: NSObject, QLPreviewControllerDataSource {
        let fileURL: URL
        let onDismiss: () -> Void

        init(fileURL: URL, onDismiss: @escaping () -> Void) {
            self.fileURL = fileURL
            self.onDismiss = onDismiss
        }

        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }

        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> any QLPreviewItem {
            fileURL as NSURL
        }

        @objc func closeTapped() {
            onDismiss()
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(fileURL: fileURL, onDismiss: onDismiss)
    }

    func makeUIViewController(context: Context) -> UINavigationController {
        let ql = QLPreviewController()
        ql.dataSource = context.coordinator
        ql.navigationItem.leftBarButtonItem = UIBarButtonItem(
            title: "关闭",
            style: .plain,
            target: context.coordinator,
            action: #selector(Coordinator.closeTapped)
        )
        return UINavigationController(rootViewController: ql)
    }

    func updateUIViewController(_ uiViewController: UINavigationController, context: Context) {}
}

// MARK: - Native System Share Sheet (UIActivityViewController)

struct SystemShareSheet: UIViewControllerRepresentable {
    let items: [Any]

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: items, applicationActivities: nil)
    }

    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}

// MARK: - Native iOS Camera Picker (Supports Photo & Video Capture)

struct NativeCameraPicker: UIViewControllerRepresentable {
    enum CaptureResult {
        case photo(UIImage)
        case video(URL)
    }

    let allowVideo: Bool
    let onCapture: (CaptureResult) -> Void
    let onCancel: () -> Void

    final class Coordinator: NSObject, UINavigationControllerDelegate, UIImagePickerControllerDelegate {
        let onCapture: (CaptureResult) -> Void
        let onCancel: () -> Void

        init(onCapture: @escaping (CaptureResult) -> Void, onCancel: @escaping () -> Void) {
            self.onCapture = onCapture
            self.onCancel = onCancel
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            onCancel()
        }

        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let mediaType = info[.mediaType] as? String, mediaType == UTType.movie.identifier,
               let url = info[.mediaURL] as? URL {
                let dest = FileManager.default.temporaryDirectory.appendingPathComponent("cam_\(UUID().uuidString.prefix(8)).mov")
                try? FileManager.default.removeItem(at: dest)
                if (try? FileManager.default.copyItem(at: url, to: dest)) != nil {
                    onCapture(.video(dest))
                } else {
                    onCapture(.video(url))
                }
            } else if let img = (info[.editedImage] as? UIImage) ?? (info[.originalImage] as? UIImage) {
                onCapture(.photo(img))
            } else {
                onCancel()
            }
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(onCapture: onCapture, onCancel: onCancel)
    }

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = UIImagePickerController.isSourceTypeAvailable(.camera) ? .camera : .photoLibrary
        picker.mediaTypes = allowVideo ? [UTType.image.identifier, UTType.movie.identifier] : [UTType.image.identifier]
        picker.videoQuality = .typeMedium
        picker.videoMaximumDuration = 90
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}
}
