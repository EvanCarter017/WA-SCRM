@preconcurrency import AVFoundation
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

// MARK: - Staged Media Item (Preview-Before-Send Staging Model)

struct StagedSendMedia: Identifiable {
    enum Source {
        case photo(UIImage, fileName: String, byteHint: Int)
        case video(URL, poster: UIImage?, duration: Double, fileName: String, byteHint: Int)
        case document(URL, fileName: String, fileSize: Int64, mimeType: String)
        case material(MaterialAssetItem)
    }

    let id = UUID()
    let source: Source
    var caption: String

    var badgeText: String {
        switch source {
        case let .photo(_, _, bytes):
            return bytes > 0 ? "图片 · \(WhatsAppMediaLayout.formatFileSize(Int64(bytes)))" : "图片"
        case let .video(_, _, dur, _, bytes):
            let durStr = dur > 0 ? WhatsAppMediaLayout.formatDuration(dur) : "视频"
            let sz = bytes > 0 ? " · \(WhatsAppMediaLayout.formatFileSize(Int64(bytes)))" : ""
            return "MP4 · \(durStr)\(sz)"
        case let .document(_, _, size, _):
            return size > 0 ? "文件 · \(WhatsAppMediaLayout.formatFileSize(size))" : "文件"
        case let .material(mat):
            return "素材库 · \(mat.sizeLabel)"
        }
    }
}

/// Transferable helper for loading videos from SwiftUI PhotosPicker cleanly onto disk without holding multi-MB blobs twice.
struct PickedMovieFile: Transferable {
    let url: URL

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(contentType: .movie) { movie in
            SentTransferredFile(movie.url)
        } importing: { received in
            let ext = received.file.pathExtension.isEmpty ? "mov" : received.file.pathExtension
            let dest = FileManager.default.temporaryDirectory
                .appendingPathComponent("picked_vid_\(UUID().uuidString.prefix(8)).\(ext)")
            try? FileManager.default.removeItem(at: dest)
            try FileManager.default.copyItem(at: received.file, to: dest)
            return PickedMovieFile(url: dest)
        }
    }
}

// MARK: - WhatsApp-Style `+` Attachment Action Sheet

struct AttachmentActionSheet: View {
    let onPickPhotos: () -> Void
    let onOpenCamera: () -> Void
    let onPickFiles: () -> Void
    let onOpenMaterials: () -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(spacing: 18) {
            Capsule()
                .fill(Color.secondary.opacity(0.32))
                .frame(width: 38, height: 4.5)
                .padding(.top, 10)

            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 14), count: 4), spacing: 14) {
                tile(
                    title: "相册",
                    subtitle: "图片/视频",
                    icon: "photo.on.rectangle.angled",
                    color: WADeskTheme.primaryBlue
                ) {
                    dismiss()
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.28) { onPickPhotos() }
                }

                tile(
                    title: "拍摄",
                    subtitle: "拍照/录像",
                    icon: "camera.fill",
                    color: Color(red: 234/255, green: 88/255, blue: 12/255)
                ) {
                    dismiss()
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.28) { onOpenCamera() }
                }

                tile(
                    title: "文件",
                    subtitle: "PDF/文档",
                    icon: "doc.fill",
                    color: Color(red: 124/255, green: 58/255, blue: 237/255)
                ) {
                    dismiss()
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.28) { onPickFiles() }
                }

                tile(
                    title: "素材库",
                    subtitle: "公共/个人",
                    icon: "tray.full.fill",
                    color: WADeskTheme.waGreen
                ) {
                    dismiss()
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.28) { onOpenMaterials() }
                }
            }
            .padding(.horizontal, 18)

            Text("支持多选相册图片或视频（最多 9 项），选定后先进入大图预览确认配文再发出")
                .font(.caption2)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 22)

            Spacer(minLength: 8)
        }
        .presentationDetents([.height(230)])
        .presentationDragIndicator(.hidden)
    }

    private func tile(title: String, subtitle: String, icon: String, color: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 7) {
                ZStack {
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .fill(color.opacity(0.14))
                        .frame(width: 58, height: 58)
                    Image(systemName: icon)
                        .font(.system(size: 24, weight: .semibold))
                        .foregroundStyle(color)
                }
                VStack(spacing: 1) {
                    Text(title)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.primary)
                    Text(subtitle)
                        .font(.system(size: 10))
                        .foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Upgraded In-Chat Material Picker (Remote Thumbnails + Filter + Multi-Select -> Preview Before Send)

struct MaterialLibraryPickerSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss
    let onConfirmSelection: ([MaterialAssetItem]) -> Void

    @State private var selectedZone = "all"
    @State private var selectedGroupId = "all"
    @State private var kindFilter = "all"
    @State private var searchText = ""
    @State private var selectedIds: [String] = []

    private var visibleGroups: [LibraryGroupItem] {
        let _ = appState.storeRevision
        if selectedZone == "all" { return appState.mockStore.materialGroups }
        return appState.mockStore.materialGroups.filter { $0.zone == selectedZone }
    }

    private var filtered: [MaterialAssetItem] {
        let _ = appState.storeRevision
        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return appState.mockStore.materialAssets.filter { item in
            let zoneOk = selectedZone == "all" || item.zone == selectedZone
            let grpOk = selectedGroupId == "all" || item.groupId == selectedGroupId
            let kindOk: Bool
            switch kindFilter {
            case "image": kindOk = item.kind == "image"
            case "video": kindOk = item.kind == "video"
            case "doc": kindOk = (item.kind == "pdf" || item.kind == "document")
            default: kindOk = true
            }
            let qOk = q.isEmpty
                || item.title.lowercased().contains(q)
                || item.caption.lowercased().contains(q)
                || item.group.lowercased().contains(q)
                || item.fileName.lowercased().contains(q)
            return zoneOk && grpOk && kindOk && qOk
        }
    }

    private var selectedMaterials: [MaterialAssetItem] {
        selectedIds.compactMap { id in appState.mockStore.materialAssets.first(where: { $0.id == id }) }
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Picker("分区", selection: $selectedZone) {
                    Text("全部").tag("all")
                    Text("公共素材").tag("public")
                    Text("我的文件夹").tag(appState.mockStore.myZoneId)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 14)
                .padding(.top, 8)
                .padding(.bottom, 6)
                .onChange(of: selectedZone) { _, _ in selectedGroupId = "all" }

                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 7) {
                        ForEach([("all", "全部类型"), ("image", "图片"), ("video", "视频"), ("doc", "文档")], id: \.0) { code, lbl in
                            let active = kindFilter == code
                            Button { kindFilter = code } label: {
                                Text(lbl)
                                    .font(.caption.weight(active ? .semibold : .medium))
                                    .padding(.horizontal, 9)
                                    .padding(.vertical, 5)
                                    .background(active ? WADeskTheme.waGreen : Color(.secondarySystemBackground), in: Capsule())
                                    .foregroundStyle(active ? .white : .primary)
                            }
                            .buttonStyle(.plain)
                        }

                        if !visibleGroups.isEmpty {
                            Divider().frame(height: 15)
                            groupChip(id: "all", name: "全部分组")
                            ForEach(visibleGroups) { g in
                                groupChip(id: g.id, name: g.name)
                            }
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.bottom, 8)
                }

                Divider().opacity(0.45)

                if filtered.isEmpty {
                    ContentUnavailableView(
                        "暂无可用素材",
                        systemImage: "photo.on.rectangle.angled",
                        description: Text("可在「工作台 → 素材管理」上传产品实拍图、视频或 PDF。")
                    )
                } else {
                    List(filtered) { mat in
                        let idx = selectedIds.firstIndex(of: mat.id)
                        Button {
                            toggleSelection(mat.id)
                        } label: {
                            HStack(spacing: 12) {
                                CachedMaterialThumbView(material: mat, size: 54)

                                VStack(alignment: .leading, spacing: 3) {
                                    Text(mat.title)
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(.primary)
                                        .lineLimit(2)
                                    Text("\(mat.zone == "public" ? "公共" : "个人") · \(mat.group) · \(mat.sizeLabel)")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                    if !mat.caption.isEmpty {
                                        Text(mat.caption)
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                            .lineLimit(1)
                                    }
                                }

                                Spacer(minLength: 6)

                                ZStack {
                                    Circle()
                                        .fill(idx != nil ? WADeskTheme.waGreen : Color.clear)
                                        .frame(width: 24, height: 24)
                                        .overlay(
                                            Circle().strokeBorder(idx != nil ? WADeskTheme.waGreen : Color.secondary.opacity(0.45), lineWidth: 1.5)
                                        )
                                    if let idx {
                                        Text("\(idx + 1)")
                                            .font(.caption2.bold().monospacedDigit())
                                            .foregroundStyle(.white)
                                    }
                                }
                            }
                            .padding(.vertical, 3)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                    .listStyle(.plain)
                }

                // Sticky bottom confirm bar -> enters full preview before sending (zero accidental blind send!)
                VStack(spacing: 0) {
                    Divider()
                    HStack {
                        Text(selectedIds.isEmpty ? "点选素材（可多选，最多 9 项）" : "已选 \(selectedIds.count) 项素材")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.secondary)
                        Spacer()
                        Button {
                            let picked = selectedMaterials
                            dismiss()
                            if !picked.isEmpty {
                                DispatchQueue.main.asyncAfter(deadline: .now() + 0.28) {
                                    onConfirmSelection(picked)
                                }
                            }
                        } label: {
                            Label(selectedIds.isEmpty ? "预览发送" : "预览发送 (\(selectedIds.count))", systemImage: "eye.fill")
                                .font(.subheadline.weight(.semibold))
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(WADeskTheme.waGreen)
                        .disabled(selectedIds.isEmpty)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(.bar)
                }
            }
            .navigationTitle("选择素材")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $searchText, prompt: "搜索素材标题、文件名或配文")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
            }
        }
    }

    private func toggleSelection(_ id: String) {
        if let i = selectedIds.firstIndex(of: id) {
            selectedIds.remove(at: i)
        } else if selectedIds.count < 9 {
            selectedIds.append(id)
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
        }
    }

    private func groupChip(id: String, name: String) -> some View {
        let active = selectedGroupId == id
        return Button { selectedGroupId = id } label: {
            Text(name)
                .font(.caption.weight(active ? .semibold : .medium))
                .padding(.horizontal, 9)
                .padding(.vertical, 5)
                .background(active ? WADeskTheme.primaryBlue : Color(.secondarySystemBackground), in: Capsule())
                .foregroundStyle(active ? .white : .primary)
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Full-Screen WhatsApp-Style Preview-Before-Send Staging View

struct MediaSendPreviewSheet: View {
    @Environment(AppState.self) private var appState
    let recipientName: String
    let targetLanguage: String?
    @Binding var stagedItems: [StagedSendMedia]
    let onSend: ([StagedSendMedia]) -> Void
    let onCancel: () -> Void

    @State private var currentIndex: Int = 0
    @State private var materialPreviewImages: [String: UIImage] = [:]
    @State private var isTranslatingCaption = false
    @State private var previewVideoURL: URL?
    @State private var previewQuickLookURL: URL?

    private var safeIndex: Int {
        guard !stagedItems.isEmpty else { return 0 }
        return min(max(0, currentIndex), stagedItems.count - 1)
    }

    private var activeCaptionBinding: Binding<String> {
        Binding(
            get: {
                guard !stagedItems.isEmpty else { return "" }
                return stagedItems[safeIndex].caption
            },
            set: { newVal in
                guard !stagedItems.isEmpty else { return }
                stagedItems[safeIndex].caption = newVal
            }
        )
    }

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()

            VStack(spacing: 0) {
                // Top bar
                HStack(spacing: 10) {
                    Button(action: onCancel) {
                        Image(systemName: "xmark")
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(.white)
                            .frame(width: 36, height: 36)
                            .background(Color.white.opacity(0.16), in: Circle())
                    }
                    .buttonStyle(.plain)

                    VStack(alignment: .leading, spacing: 1) {
                        Text("发送给 \(recipientName)")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.white)
                            .lineLimit(1)
                        if !stagedItems.isEmpty {
                            Text(stagedItems[safeIndex].badgeText)
                                .font(.caption2)
                                .foregroundStyle(.white.opacity(0.72))
                                .lineLimit(1)
                        }
                    }

                    Spacer()

                    if stagedItems.count > 1 {
                        Text("\(safeIndex + 1) / \(stagedItems.count)")
                            .font(.caption.weight(.semibold).monospacedDigit())
                            .foregroundStyle(.white)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(Color.white.opacity(0.16), in: Capsule())
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)

                // Main full-bleed preview pager
                if !stagedItems.isEmpty {
                    TabView(selection: $currentIndex) {
                        ForEach(Array(stagedItems.enumerated()), id: \.element.id) { idx, item in
                            stagedStageView(for: item)
                                .tag(idx)
                        }
                    }
                    .tabViewStyle(.page(indexDisplayMode: .never))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }

                // Multi-item filmstrip selector
                if stagedItems.count > 1 {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(Array(stagedItems.enumerated()), id: \.element.id) { idx, item in
                                let selected = idx == safeIndex
                                ZStack(alignment: .topTrailing) {
                                    filmstripThumb(for: item)
                                        .frame(width: 54, height: 54)
                                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                                        .overlay(
                                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                                .strokeBorder(selected ? WADeskTheme.waGreen : Color.white.opacity(0.22), lineWidth: selected ? 2.5 : 1)
                                        )
                                        .onTapGesture {
                                            withAnimation(.easeInOut(duration: 0.16)) { currentIndex = idx }
                                        }

                                    Button {
                                        removeItem(at: idx)
                                    } label: {
                                        Image(systemName: "xmark.circle.fill")
                                            .font(.system(size: 16))
                                            .foregroundStyle(.white, Color.black.opacity(0.75))
                                    }
                                    .buttonStyle(.plain)
                                    .offset(x: 4, y: -4)
                                }
                                .padding(.top, 4)
                                .padding(.trailing, 4)
                            }
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 6)
                    }
                }

                // Bottom caption + optional quick translate + green send button
                VStack(spacing: 8) {
                    HStack(alignment: .bottom, spacing: 8) {
                        HStack(spacing: 6) {
                            TextField("添加配文（选填）…", text: activeCaptionBinding, axis: .vertical)
                                .lineLimit(1 ... 4)
                                .font(.subheadline)
                                .foregroundStyle(.white)
                                .tint(WADeskTheme.waGreen)

                            if let lang = targetLanguage,
                               !activeCaptionBinding.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                Button {
                                    Task { await translateActiveCaption(to: lang) }
                                } label: {
                                    if isTranslatingCaption {
                                        ProgressView().controlSize(.mini).tint(.white)
                                    } else {
                                        Text("译为\(shortLang(lang))")
                                            .font(.caption2.weight(.semibold))
                                            .foregroundStyle(.white)
                                            .padding(.horizontal, 8)
                                            .padding(.vertical, 4)
                                            .background(WADeskTheme.primaryBlue, in: Capsule())
                                    }
                                }
                                .buttonStyle(.plain)
                                .disabled(isTranslatingCaption)
                            }
                        }
                        .padding(.horizontal, 13)
                        .padding(.vertical, 9)
                        .background(Color.white.opacity(0.14), in: RoundedRectangle(cornerRadius: 20, style: .continuous))

                        Button {
                            guard !stagedItems.isEmpty else { return }
                            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                            onSend(stagedItems)
                        } label: {
                            HStack(spacing: 5) {
                                Image(systemName: "paperplane.fill")
                                    .font(.system(size: 15, weight: .bold))
                                if stagedItems.count > 1 {
                                    Text("\(stagedItems.count)")
                                        .font(.caption.bold().monospacedDigit())
                                }
                            }
                            .foregroundStyle(.white)
                            .padding(.horizontal, stagedItems.count > 1 ? 14 : 0)
                            .frame(minWidth: 42, minHeight: 42)
                            .background(WADeskTheme.waGreen, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(stagedItems.isEmpty)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.top, 8)
                .padding(.bottom, 12)
                .background(Color.black.opacity(0.75))
            }
        }
        .fullScreenCover(isPresented: Binding(get: { previewVideoURL != nil }, set: { if !$0 { previewVideoURL = nil } })) {
            if let u = previewVideoURL {
                NativeVideoPlayerSheet(videoURL: u) { previewVideoURL = nil }
            }
        }
        .sheet(isPresented: Binding(get: { previewQuickLookURL != nil }, set: { if !$0 { previewQuickLookURL = nil } })) {
            if let u = previewQuickLookURL {
                NativeQuickLookPreview(fileURL: u) { previewQuickLookURL = nil }
                    .ignoresSafeArea()
            }
        }
    }

    @ViewBuilder
    private func stagedStageView(for item: StagedSendMedia) -> some View {
        switch item.source {
        case let .photo(img, _, _):
            Image(uiImage: img)
                .resizable()
                .scaledToFit()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(.horizontal, 8)

        case let .video(url, poster, duration, fileName, _):
            ZStack {
                if let poster {
                    Image(uiImage: poster)
                        .resizable()
                        .scaledToFit()
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
                Button {
                    previewVideoURL = url
                } label: {
                    VStack(spacing: 10) {
                        ZStack {
                            Circle()
                                .fill(.ultraThinMaterial)
                                .frame(width: 68, height: 68)
                            Image(systemName: "play.fill")
                                .font(.system(size: 28, weight: .semibold))
                                .foregroundStyle(.white)
                                .offset(x: 2)
                        }
                        Text("\(fileName) · \(WhatsAppMediaLayout.formatDuration(duration))")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 5)
                            .background(Color.black.opacity(0.55), in: Capsule())
                    }
                }
                .buttonStyle(.plain)
            }

        case let .document(url, fileName, fileSize, _):
            VStack(spacing: 14) {
                ZStack {
                    RoundedRectangle(cornerRadius: 20, style: .continuous)
                        .fill(Color.white.opacity(0.12))
                        .frame(width: 96, height: 112)
                    Image(systemName: fileName.lowercased().hasSuffix(".pdf") ? "doc.richtext.fill" : "doc.fill")
                        .font(.system(size: 42))
                        .foregroundStyle(WADeskTheme.primaryBlue)
                }
                Text(fileName)
                    .font(.headline)
                    .foregroundStyle(.white)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 28)
                if fileSize > 0 {
                    Text(WhatsAppMediaLayout.formatFileSize(fileSize))
                        .font(.subheadline)
                        .foregroundStyle(.white.opacity(0.7))
                }
                Button {
                    previewQuickLookURL = url
                } label: {
                    Label("点此预览文件内容", systemImage: "eye.fill")
                        .font(.subheadline.weight(.semibold))
                }
                .buttonStyle(.borderedProminent)
                .tint(WADeskTheme.primaryBlue)
            }

        case let .material(mat):
            ZStack {
                if mat.kind == "image", let img = materialPreviewImages[mat.id] {
                    Image(uiImage: img)
                        .resizable()
                        .scaledToFit()
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .padding(.horizontal, 8)
                } else {
                    VStack(spacing: 12) {
                        CachedMaterialThumbView(material: mat, size: 110)
                        Text(mat.title)
                            .font(.headline)
                            .foregroundStyle(.white)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 24)
                        Text("\(mat.group) · \(mat.fileName) · \(mat.sizeLabel)")
                            .font(.caption)
                            .foregroundStyle(.white.opacity(0.75))
                    }
                }
            }
            .task(id: mat.id) {
                guard mat.kind == "image", materialPreviewImages[mat.id] == nil else { return }
                let api = appState.api
                let cached = try? await MediaDiskCache.shared.fetchOrCache(
                    cacheKey: "mat_full_\(mat.id)",
                    fallbackFileName: mat.fileName,
                    fallbackMime: "image/jpeg"
                ) {
                    try await api.fetchMaterialFileWithMeta(materialId: mat.id, thumb: false)
                }
                if let cached {
                    let img = await Task.detached(priority: .userInitiated) {
                        MediaPreviewHelper.loadFullResolutionImage(at: cached.fileURL)
                    }.value
                    if let img { materialPreviewImages[mat.id] = img }
                }
            }
        }
    }

    @ViewBuilder
    private func filmstripThumb(for item: StagedSendMedia) -> some View {
        switch item.source {
        case let .photo(img, _, _):
            Image(uiImage: img).resizable().scaledToFill()
        case let .video(_, poster, _, _, _):
            ZStack {
                if let poster {
                    Image(uiImage: poster).resizable().scaledToFill()
                } else {
                    Color.gray.opacity(0.35)
                }
                Image(systemName: "video.fill")
                    .font(.caption)
                    .foregroundStyle(.white)
                    .shadow(radius: 2)
            }
        case .document:
            ZStack {
                Color.white.opacity(0.14)
                Image(systemName: "doc.fill").foregroundStyle(.white)
            }
        case let .material(mat):
            CachedMaterialThumbView(material: mat, size: 54)
        }
    }

    private func removeItem(at idx: Int) {
        guard idx < stagedItems.count else { return }
        stagedItems.remove(at: idx)
        if stagedItems.isEmpty {
            onCancel()
        } else if currentIndex >= stagedItems.count {
            currentIndex = stagedItems.count - 1
        }
    }

    private func translateActiveCaption(to lang: String) async {
        let raw = activeCaptionBinding.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty else { return }
        isTranslatingCaption = true
        defer { isTranslatingCaption = false }
        if let translated = try? await appState.api.translateOutboundReply(raw, to: lang) {
            activeCaptionBinding.wrappedValue = translated
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
        }
    }

    private func shortLang(_ lang: String) -> String {
        if lang.contains("西") { return "西语" }
        return lang
    }
}

// MARK: - PhotosPicker & FileImporter -> StagedSendMedia Loaders

enum StagedMediaLoader {
    static func loadFromPhotosPicker(_ items: [PhotosPickerItem]) async -> [StagedSendMedia] {
        var out: [StagedSendMedia] = []
        for (idx, item) in items.enumerated() {
            let isMovie = item.supportedContentTypes.contains(where: { $0.conforms(to: .movie) || $0.conforms(to: .video) })
            if isMovie, let movie = try? await item.loadTransferable(type: PickedMovieFile.self) {
                let meta = await MediaPreviewHelper.extractVideoPosterAndDuration(at: movie.url)
                let attrs = try? FileManager.default.attributesOfItem(atPath: movie.url.path)
                let sz = (attrs?[.size] as? NSNumber)?.intValue ?? 0
                out.append(StagedSendMedia(
                    source: .video(
                        movie.url,
                        poster: meta.poster,
                        duration: meta.duration,
                        fileName: "video_\(Int(Date().timeIntervalSince1970))_\(idx + 1).mp4",
                        byteHint: sz
                    ),
                    caption: ""
                ))
            } else if let data = try? await item.loadTransferable(type: Data.self),
                      let uiImg = UIImage(data: data) {
                out.append(StagedSendMedia(
                    source: .photo(
                        uiImg,
                        fileName: "photo_\(Int(Date().timeIntervalSince1970))_\(idx + 1).jpg",
                        byteHint: data.count
                    ),
                    caption: ""
                ))
            }
        }
        return out
    }

    static func loadFromImportedFiles(_ urls: [URL]) async -> [StagedSendMedia] {
        var out: [StagedSendMedia] = []
        let fm = FileManager.default
        for url in urls.prefix(9) {
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            let ext = url.pathExtension.lowercased()
            let dest = fm.temporaryDirectory.appendingPathComponent("imp_\(UUID().uuidString.prefix(8))_\(url.lastPathComponent)")
            try? fm.removeItem(at: dest)
            guard (try? fm.copyItem(at: url, to: dest)) != nil else { continue }
            let attrs = try? fm.attributesOfItem(atPath: dest.path)
            let sz = (attrs?[.size] as? NSNumber)?.int64Value ?? 0

            if ["jpg", "jpeg", "png", "webp", "heic"].contains(ext),
               let img = UIImage(contentsOfFile: dest.path) {
                out.append(StagedSendMedia(source: .photo(img, fileName: url.lastPathComponent, byteHint: Int(sz)), caption: ""))
            } else if ["mp4", "mov", "m4v"].contains(ext) {
                let meta = await MediaPreviewHelper.extractVideoPosterAndDuration(at: dest)
                out.append(StagedSendMedia(source: .video(dest, poster: meta.poster, duration: meta.duration, fileName: url.lastPathComponent, byteHint: Int(sz)), caption: ""))
            } else {
                let mime = MediaDiskCache.mimeType(forExtension: ext)
                out.append(StagedSendMedia(source: .document(dest, fileName: url.lastPathComponent, fileSize: sz, mimeType: mime), caption: ""))
            }
        }
        return out
    }
}
