import SwiftUI
import UIKit

/// 1:1 Desktop Order Fulfillment Poster Sheet (`GET /api/crm/orders/poster` + `/api/crm/orders/poster/image`).
/// Supports order switching, language selector (`auto`/`en`/`es`/`zh`), PII privacy masking, fresh 17TRACK re-render,
/// full-width scrollable & pinch-zoomable preview, and one-tap delivery to WhatsApp / Email / Photos / System Share.
struct OrderPosterSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss

    let request: OrderPosterRequest
    var onAttachToWhatsApp: ((Data, String, String) -> Void)? = nil
    var onAttachToEmail: ((Data, String, String) -> Void)? = nil

    @State private var activeOmsOrderId: String
    @State private var activeOrderNo: String
    @State private var activeStoreId: String
    @State private var activeCustomerId: String
    @State private var selectedLang: String = "auto"
    @State private var maskPrivacy: Bool = false

    @State private var meta: OrderPosterMeta?
    @State private var posterImage: UIImage?
    @State private var posterData: Data?
    @State private var posterMimeType: String = "image/jpeg"
    @State private var isLoading: Bool = true
    @State private var loadingLabel: String = "正在重新生成履约图…"
    @State private var isFreshRefresh: Bool = false
    @State private var errorMessage: String?
    @State private var inlineBannerError: String?
    @State private var requestSeq: Int = 0

    @State private var isSavingPhoto: Bool = false
    @State private var showFullScreenZoom: Bool = false
    @State private var sharePresentation: MediaFilePresentation?

    init(
        request: OrderPosterRequest,
        onAttachToWhatsApp: ((Data, String, String) -> Void)? = nil,
        onAttachToEmail: ((Data, String, String) -> Void)? = nil
    ) {
        self.request = request
        self.onAttachToWhatsApp = onAttachToWhatsApp
        self.onAttachToEmail = onAttachToEmail
        _activeOmsOrderId = State(initialValue: request.omsOrderId)
        _activeOrderNo = State(initialValue: request.orderNo)
        _activeStoreId = State(initialValue: request.storeId)
        _activeCustomerId = State(initialValue: request.customerId)
    }

    private var lockedMask: Bool {
        meta?.maskPrivacyLocked == true
    }

    private var effectiveFilename: String {
        if let f = meta?.filename, !f.isEmpty { return f }
        let ord = meta?.orderNo.isEmpty == false ? meta!.orderNo : (activeOrderNo.isEmpty ? "Order" : activeOrderNo)
        return "VialCove_\(ord).jpg"
    }

    private var resolvedWhatsAppChatId: String {
        if !request.preferredChatId.isEmpty { return request.preferredChatId }
        if let found = appState.findChatForCRMCustomer(
            customerId: request.customerId,
            waChat: "",
            phone: request.phone
        ) {
            return found.chatId
        }
        return ""
    }

    private var canSendToWhatsApp: Bool {
        onAttachToWhatsApp != nil || !resolvedWhatsAppChatId.isEmpty
    }

    private var canAttachToEmail: Bool {
        if onAttachToEmail != nil || !request.preferredEmailThreadId.isEmpty { return true }
        let lowerEmail = request.email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return appState.emailThreads.contains {
            (!request.customerId.isEmpty && $0.customerId == request.customerId)
                || (!lowerEmail.isEmpty && $0.customerEmail.lowercased() == lowerEmail)
        }
    }

    private var readyToDeliver: Bool {
        posterData != nil && posterImage != nil && !isLoading
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                controlBar
                if let meta {
                    metaInfoStrip(meta)
                }
                if let bannerErr = inlineBannerError {
                    HStack(spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.caption)
                            .foregroundStyle(WADeskTheme.dangerRed)
                        Text(bannerErr)
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(WADeskTheme.dangerRed)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 4)
                        Button {
                            inlineBannerError = nil
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(WADeskTheme.dangerRed.opacity(0.10))
                }
                Divider().opacity(0.5)
                posterCanvas
                Divider().opacity(0.5)
                actionFooter
            }
            .background(Color(.systemGroupedBackground))
            .navigationTitle("订单履约出图")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    if posterImage != nil {
                        Button {
                            showFullScreenZoom = true
                        } label: {
                            Image(systemName: "arrow.up.left.and.arrow.down.right")
                        }
                        .accessibilityLabel("全屏放大查看")
                    }
                }
            }
            .task {
                await loadPoster(
                    targetOmsOrderId: activeOmsOrderId,
                    targetOrderNo: activeOrderNo,
                    targetStoreId: activeStoreId,
                    targetLang: selectedLang,
                    targetMask: maskPrivacy,
                    fresh: false,
                    statusLabel: "正在生成高清履约图…"
                )
            }
            .fullScreenCover(isPresented: $showFullScreenZoom) {
                if let img = posterImage {
                    PosterZoomLightboxView(
                        image: img,
                        title: meta?.orderNo.isEmpty == false ? "#\(meta!.orderNo)" : "订单履约图",
                        onClose: { showFullScreenZoom = false },
                        onSave: { Task { await savePosterToPhotos() } },
                        onShare: { openShareSheet() }
                    )
                }
            }
            .sheet(item: $sharePresentation) { pres in
                SystemShareSheet(items: [pres.url])
            }
        }
    }

    // MARK: - Controls & Metadata

    private var controlBar: some View {
        VStack(spacing: 8) {
            // Order switcher & cache badge row
            HStack(spacing: 8) {
                if let recent = meta?.recentOrders, recent.count > 1 {
                    Menu {
                        ForEach(recent) { ro in
                            Button {
                                guard ro.orderNo.caseInsensitiveCompare(activeOrderNo) != .orderedSame else { return }
                                Task {
                                    await loadPoster(
                                        targetOmsOrderId: "",
                                        targetOrderNo: ro.orderNo,
                                        targetStoreId: ro.storeId,
                                        targetLang: selectedLang,
                                        targetMask: maskPrivacy,
                                        fresh: false,
                                        statusLabel: "正在切换订单 #\(ro.orderNo)…"
                                    )
                                }
                            } label: {
                                Label(
                                    ro.pickerLabel,
                                    systemImage: ro.orderNo.caseInsensitiveCompare(activeOrderNo) == .orderedSame ? "checkmark" : "doc.text"
                                )
                            }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Text(activeOrderNo.isEmpty ? "选择订单" : "#\(activeOrderNo)")
                                .font(.caption.weight(.bold).monospaced())
                                .lineLimit(1)
                            Image(systemName: "chevron.down")
                                .font(.system(size: 9, weight: .bold))
                        }
                        .foregroundStyle(.primary)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(Color(.secondarySystemBackground), in: Capsule())
                    }
                    .disabled(isLoading)
                } else if !activeOrderNo.isEmpty {
                    Text("#\(activeOrderNo)")
                        .font(.caption.weight(.bold).monospaced())
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(Color(.secondarySystemBackground), in: Capsule())
                }

                if let meta, !meta.storeDomain.isEmpty {
                    Text(meta.storeDomain)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }

                Spacer(minLength: 4)

                if let meta {
                    Text(meta.cacheHit ? "缓存秒出" : "实时渲染\(meta.renderMs > 0 ? " \(meta.renderMs)ms" : "")")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(meta.cacheHit ? WADeskTheme.waGreen : WADeskTheme.primaryBlue)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background((meta.cacheHit ? WADeskTheme.waGreen : WADeskTheme.primaryBlue).opacity(0.12), in: Capsule())
                }
            }

            // Language picker + Privacy mask + Fresh re-render
            HStack(spacing: 8) {
                Picker("出图语言", selection: Binding(
                    get: { selectedLang },
                    set: { nextLang in
                        guard nextLang != selectedLang, !isLoading else { return }
                        Task {
                            await loadPoster(
                                targetOmsOrderId: activeOmsOrderId,
                                targetOrderNo: activeOrderNo,
                                targetStoreId: activeStoreId,
                                targetLang: nextLang,
                                targetMask: maskPrivacy,
                                fresh: false,
                                statusLabel: "正在切换出图语言…"
                            )
                        }
                    }
                )) {
                    Text(selectedLang == "auto" && !(meta?.lang.isEmpty ?? true) && meta?.lang.lowercased() != "auto"
                         ? "自动(\(meta!.lang.uppercased()))"
                         : "自动").tag("auto")
                    Text("EN").tag("en")
                    Text("ES").tag("es")
                    Text("中文").tag("zh")
                }
                .pickerStyle(.segmented)
                .disabled(isLoading)
            }

            HStack(spacing: 8) {
                Button {
                    guard !lockedMask, !isLoading else { return }
                    let nextMask = !maskPrivacy
                    Task {
                        await loadPoster(
                            targetOmsOrderId: activeOmsOrderId,
                            targetOrderNo: activeOrderNo,
                            targetStoreId: activeStoreId,
                            targetLang: selectedLang,
                            targetMask: nextMask,
                            fresh: false,
                            statusLabel: nextMask ? "正在生成隐私打码版…" : "正在切换为原图版…"
                        )
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: (lockedMask || maskPrivacy) ? "lock.shield.fill" : "shield")
                            .font(.caption2)
                        Text(lockedMask ? "隐私打码（已强锁）" : (maskPrivacy ? "隐私打码：已开启" : "隐私打码：关"))
                            .font(.caption2.weight(.semibold))
                    }
                    .foregroundStyle((lockedMask || maskPrivacy) ? WADeskTheme.warningAmber : .secondary)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(
                        ((lockedMask || maskPrivacy) ? WADeskTheme.warningAmber.opacity(0.14) : Color(.secondarySystemBackground)),
                        in: Capsule()
                    )
                }
                .buttonStyle(.plain)
                .disabled(lockedMask || isLoading)

                Spacer()

                Button {
                    Task {
                        await loadPoster(
                            targetOmsOrderId: activeOmsOrderId,
                            targetOrderNo: activeOrderNo,
                            targetStoreId: activeStoreId,
                            targetLang: selectedLang,
                            targetMask: maskPrivacy,
                            fresh: true,
                            statusLabel: "正在同步最新轨迹并重渲染…"
                        )
                    }
                } label: {
                    HStack(spacing: 4) {
                        if isLoading && isFreshRefresh {
                            ProgressView().controlSize(.mini)
                        } else {
                            Image(systemName: "arrow.triangle.2.circlepath")
                                .font(.caption2.weight(.semibold))
                        }
                        Text(isLoading && isFreshRefresh ? "刷新中…" : "刷新轨迹重出图")
                            .font(.caption2.weight(.semibold))
                    }
                    .foregroundStyle(WADeskTheme.primaryBlue)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(WADeskTheme.primaryBlue.opacity(0.12), in: Capsule())
                }
                .buttonStyle(.plain)
                .disabled(isLoading)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(Color(.systemBackground))
    }

    private func metaInfoStrip(_ m: OrderPosterMeta) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 10) {
                if !m.trackingNumber.isEmpty {
                    Label(
                        "\(m.trackingNumber)\(m.trackingStateLabel.isEmpty ? "" : " · \(m.trackingStateLabel)")",
                        systemImage: "shippingbox.fill"
                    )
                    .font(.caption2.monospaced())
                    .foregroundStyle(.primary)
                } else {
                    Label("暂未绑定运单号", systemImage: "shippingbox")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }

                Text("实拍：仓库 \(m.photoCounts.supplier) · 货代 \(m.photoCounts.forwarder)")
                    .font(.caption2)
                    .foregroundStyle(.secondary)

                if !m.dimensionsAndSizeLabel.isEmpty {
                    Text(m.dimensionsAndSizeLabel)
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 6)
        }
        .background(Color(.secondarySystemBackground).opacity(0.6))
    }

    // MARK: - Scrollable Poster Preview Stage

    private var posterCanvas: some View {
        ZStack {
            if let err = errorMessage, posterImage == nil {
                ContentUnavailableView {
                    Label("生成履约图失败", systemImage: "exclamationmark.triangle.fill")
                } description: {
                    Text(err)
                } actions: {
                    Button("重新生成") {
                        Task {
                            await loadPoster(
                                targetOmsOrderId: activeOmsOrderId,
                                targetOrderNo: activeOrderNo,
                                targetStoreId: activeStoreId,
                                targetLang: selectedLang,
                                targetMask: maskPrivacy,
                                fresh: false,
                                statusLabel: "正在重新生成履约图…"
                            )
                        }
                    }
                    .buttonStyle(.borderedProminent)
                }
                .padding()
            } else if let img = posterImage {
                ScrollView {
                    VStack(spacing: 10) {
                        Image(uiImage: img)
                            .resizable()
                            .scaledToFit()
                            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                            .shadow(color: .black.opacity(0.12), radius: 10, y: 4)
                            .onTapGesture {
                                showFullScreenZoom = true
                            }

                        Text("轻点海报可全屏双指放大查看清晰细节")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    .padding(14)
                }
                .overlay {
                    if isLoading {
                        ZStack {
                            Color.black.opacity(0.28)
                            VStack(spacing: 10) {
                                ProgressView()
                                    .controlSize(.regular)
                                    .tint(.white)
                                Text(loadingLabel)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.white)
                            }
                            .padding(.horizontal, 20)
                            .padding(.vertical, 14)
                            .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                        }
                    }
                }
            } else {
                VStack(spacing: 14) {
                    ProgressView()
                        .controlSize(.large)
                    Text("正在向 HQ 履约引擎生成高清海报…")
                        .font(.subheadline.weight(.semibold))
                    Text("自动合成商品缩略图、仓库/货代实拍图与 17TRACK 实时轨迹")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 28)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - Bottom Delivery Dock

    private var actionFooter: some View {
        VStack(spacing: 8) {
            HStack(spacing: 10) {
                if canSendToWhatsApp {
                    Button {
                        deliverToWhatsApp()
                    } label: {
                        Label("发送至 WhatsApp", systemImage: "paperplane.fill")
                            .font(.subheadline.weight(.semibold))
                            .frame(maxWidth: .infinity)
                            .frame(height: 44)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(WADeskTheme.waGreen)
                    .disabled(!readyToDeliver)
                }

                if canAttachToEmail {
                    Button {
                        deliverToEmail()
                    } label: {
                        Label("作为邮件附件", systemImage: "envelope.badge.fill")
                            .font(.subheadline.weight(.semibold))
                            .frame(maxWidth: .infinity)
                            .frame(height: 44)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(WADeskTheme.primaryBlue)
                    .disabled(!readyToDeliver)
                }
            }

            HStack(spacing: 10) {
                Button {
                    Task { await savePosterToPhotos() }
                } label: {
                    HStack(spacing: 5) {
                        if isSavingPhoto {
                            ProgressView().controlSize(.mini)
                        } else {
                            Image(systemName: "square.and.arrow.down")
                        }
                        Text(isSavingPhoto ? "保存中…" : "保存到相册")
                    }
                    .font(.caption.weight(.semibold))
                    .frame(maxWidth: .infinity)
                    .frame(height: 36)
                }
                .buttonStyle(.bordered)
                .disabled(!readyToDeliver || isSavingPhoto)

                Button {
                    openShareSheet()
                } label: {
                    Label("转发 / 分享原图", systemImage: "square.and.arrow.up")
                        .font(.caption.weight(.semibold))
                        .frame(maxWidth: .infinity)
                        .frame(height: 36)
                }
                .buttonStyle(.bordered)
                .disabled(!readyToDeliver)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(Color(.systemBackground))
    }

    // MARK: - Network & Delivery Actions

    private func loadPoster(
        targetOmsOrderId: String,
        targetOrderNo: String,
        targetStoreId: String,
        targetLang: String,
        targetMask: Bool,
        fresh: Bool,
        statusLabel: String
    ) async {
        requestSeq += 1
        let seq = requestSeq
        isLoading = true
        isFreshRefresh = fresh
        loadingLabel = statusLabel
        errorMessage = nil
        inlineBannerError = nil

        do {
            // Ensure canonical customerId is resolved when opened directly from a chat before 360° dossier loaded
            var cid = activeCustomerId
            if cid.isEmpty && (!request.preferredChatId.isEmpty || !request.phone.isEmpty || !request.email.isEmpty) {
                if let looked = try? await appState.api.lookupCRMCustomer(
                    waChat: request.preferredChatId,
                    phone: request.phone,
                    email: request.email
                ), !looked.id.isEmpty {
                    cid = looked.id
                    if seq == requestSeq {
                        activeCustomerId = cid
                    }
                }
            }
            guard seq == requestSeq else { return }

            let effectiveMaskReq = lockedMask ? true : targetMask
            let fetchedMeta = try await appState.api.fetchOrderPoster(
                omsOrderId: targetOmsOrderId,
                orderNo: targetOrderNo,
                customerId: cid,
                storeId: targetStoreId,
                phone: request.phone,
                email: request.email,
                lang: targetLang,
                maskPrivacy: effectiveMaskReq,
                fresh: fresh,
                showPartners: true
            )
            guard seq == requestSeq else { return }
            let payload = try await appState.api.fetchOrderPosterImage(posterToken: fetchedMeta.posterToken)
            guard seq == requestSeq else { return }
            guard let uiImage = UIImage(data: payload.data) else {
                throw MobileAPIError.decodingFailed
            }

            // Commit ALL displayed control states atomically ONLY AFTER the new poster image succeeds!
            meta = fetchedMeta
            if !fetchedMeta.customerId.isEmpty { activeCustomerId = fetchedMeta.customerId }
            activeOmsOrderId = targetOmsOrderId
            activeOrderNo = fetchedMeta.orderNo.isEmpty ? targetOrderNo : fetchedMeta.orderNo
            activeStoreId = fetchedMeta.storeId.isEmpty ? targetStoreId : fetchedMeta.storeId
            selectedLang = targetLang
            maskPrivacy = fetchedMeta.maskPrivacyLocked ? true : fetchedMeta.maskPrivacy
            posterData = payload.data
            posterMimeType = payload.contentType.isEmpty ? fetchedMeta.mimeType : payload.contentType
            posterImage = uiImage
            isLoading = false
            isFreshRefresh = false
        } catch {
            guard seq == requestSeq else { return }
            isLoading = false
            isFreshRefresh = false
            if posterImage != nil {
                // Keep controls synced to the actually displayed poster (never fake-toggle on failure!)
                if let currentMeta = meta {
                    maskPrivacy = currentMeta.maskPrivacyLocked ? true : currentMeta.maskPrivacy
                }
                inlineBannerError = "重出图失败：\(error.localizedDescription)"
            } else {
                errorMessage = error.localizedDescription
            }
        }
    }

    private func deliverToWhatsApp() {
        guard let data = posterData else { return }
        let filename = effectiveFilename
        let mime = posterMimeType
        if let onAttachToWhatsApp {
            dismiss()
            Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(160))
                onAttachToWhatsApp(data, filename, mime)
            }
            return
        }
        let targetChatId = resolvedWhatsAppChatId
        let targetSite = appState.chatById(targetChatId)?.site ?? ""
        guard !targetChatId.isEmpty else {
            appState.showToast("未找到该客户的 WhatsApp 会话，可先保存原图手动发送")
            return
        }
        dismiss()
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(160))
            appState.stageOrderPosterForWhatsApp(
                chatId: targetChatId,
                site: targetSite,
                data: data,
                filename: filename,
                mimeType: mime,
                navigate: true
            )
        }
    }

    private func deliverToEmail() {
        guard let data = posterData else { return }
        let filename = effectiveFilename
        let mime = posterMimeType
        if let onAttachToEmail {
            dismiss()
            Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(160))
                onAttachToEmail(data, filename, mime)
            }
            return
        }
        dismiss()
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(160))
            let ok = appState.stageOrderPosterForEmail(
                threadId: request.preferredEmailThreadId,
                customerId: request.customerId,
                email: request.email,
                data: data,
                filename: filename,
                mimeType: mime
            )
            if !ok {
                appState.showToast("未找到该客户的邮件会话，可先保存到相册后再附带发送")
            }
        }
    }

    private func writeTempPosterURL() -> URL? {
        guard let data = posterData else { return nil }
        let safeName = effectiveFilename.replacingOccurrences(of: "/", with: "_")
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(safeName)
        do {
            try data.write(to: url, options: .atomic)
            return url
        } catch {
            return nil
        }
    }

    private func savePosterToPhotos() async {
        guard !isSavingPhoto else { return }
        isSavingPhoto = true
        defer { isSavingPhoto = false }
        let tempURL = writeTempPosterURL()
        let result = await PhotoLibrarySaver.saveImage(fileURL: tempURL, fallbackImage: posterImage)
        switch result {
        case .saved:
            appState.showToast("履约图已保存到系统相册")
        case .denied:
            appState.showToast("请在系统设置中开启相册保存权限")
        case let .failed(msg):
            appState.showToast("保存失败：\(msg)")
        }
    }

    private func openShareSheet() {
        guard let url = writeTempPosterURL() else {
            appState.showToast("无法生成临时分享文件")
            return
        }
        sharePresentation = MediaFilePresentation(url: url)
    }
}

/// Full-screen pinch-to-zoom lightbox for inspecting fine details on long fulfillment posters.
private struct PosterZoomLightboxView: View {
    let image: UIImage
    let title: String
    let onClose: () -> Void
    let onSave: () -> Void
    let onShare: () -> Void

    @State private var scale: CGFloat = 1.0
    @State private var lastScale: CGFloat = 1.0

    var body: some View {
        NavigationStack {
            GeometryReader { geo in
                ScrollView([.horizontal, .vertical], showsIndicators: true) {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFit()
                        .frame(width: geo.size.width * scale)
                        .onTapGesture(count: 2) {
                            withAnimation(.spring(response: 0.25, dampingFraction: 0.85)) {
                                scale = scale > 1.2 ? 1.0 : 2.2
                                lastScale = scale
                            }
                        }
                        .gesture(
                            MagnifyGesture()
                                .onChanged { value in
                                    scale = min(4.0, max(1.0, lastScale * value.magnification))
                                }
                                .onEnded { _ in
                                    lastScale = scale
                                }
                        )
                }
                .background(Color.black)
            }
            .ignoresSafeArea(edges: .bottom)
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(.visible, for: .navigationBar)
            .toolbarColorScheme(.dark, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭", action: onClose)
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button(action: onSave) { Image(systemName: "square.and.arrow.down") }
                    Button(action: onShare) { Image(systemName: "square.and.arrow.up") }
                }
            }
        }
    }
}
