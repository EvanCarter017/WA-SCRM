import PhotosUI
import SwiftUI
import UIKit

// MARK: - AI Rewrite 3-Strategy Sheet

struct AIRewriteSheet: View {
    @Environment(\.dismiss) private var dismiss
    let chatId: String
    let draft: String
    let options: [AIRewriteOption]
    let onSelect: (AIRewriteOption) -> Void

    @State private var selectedTone = "标准专业"
    private let toneChips = ["标准专业", "更温柔亲切", "促单催定金", "强调快交期"]

    var body: some View {
        NavigationStack {
            List {
                Section {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 6) {
                            Image(systemName: "shield.lefthalf.filled")
                                .foregroundStyle(WADeskTheme.brandTeal)
                            Text("点击任意方案只放入「发送预览核对栏」，绝不盲发。")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 7) {
                                ForEach(toneChips, id: \.self) { chip in
                                    let active = selectedTone == chip
                                    Button(chip) { selectedTone = chip }
                                        .font(.caption.weight(active ? .semibold : .regular))
                                        .foregroundStyle(active ? .white : .primary)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 5)
                                        .background(active ? .indigo : Color(.secondarySystemBackground), in: Capsule())
                                        .buttonStyle(.plain)
                                }
                            }
                        }
                    }
                    .padding(.vertical, 2)
                }

                Section("AI 改写候选（语气：\(selectedTone)）") {
                    ForEach(options) { option in
                        Button {
                            onSelect(option)
                        } label: {
                            VStack(alignment: .leading, spacing: 6) {
                                HStack {
                                    Text(option.strategy)
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(.primary)
                                    Text(option.badge)
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(WADeskTheme.brandTeal)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(WADeskTheme.brandTeal.opacity(0.14), in: Capsule())
                                    Spacer()
                                    Image(systemName: "arrow.up.right.circle.fill")
                                        .foregroundStyle(WADeskTheme.brandTeal)
                                }
                                Text(option.foreignText)
                                    .font(.subheadline)
                                    .foregroundStyle(.primary)
                                Text("中文核对：\(option.backTranslation)")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            .padding(.vertical, 4)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .navigationTitle("AI 改写助手")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("关闭") { dismiss() }
                }
            }
        }
    }
}

// MARK: - Searchable Quick Scripts Sheet

struct QuickScriptsSheet: View {
    @Environment(\.dismiss) private var dismiss
    let scripts: [QuickScriptItem]
    let onSelect: (QuickScriptItem) -> Void
    @State private var query = ""
    @State private var selectedCategory = "全部"

    private var categories: [String] {
        ["全部"] + Array(Set(scripts.map(\.category))).sorted()
    }

    private var filtered: [QuickScriptItem] {
        scripts.filter { item in
            let catOk = selectedCategory == "全部" || item.category == selectedCategory
            let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let qOk = q.isEmpty || item.title.lowercased().contains(q) || item.foreignText.lowercased().contains(q) || item.chineseHint.lowercased().contains(q)
            return catOk && qOk
        }.sorted { a, b in
            if a.pinned != b.pinned { return a.pinned }
            return a.title < b.title
        }
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(categories, id: \.self) { cat in
                            let active = selectedCategory == cat
                            Button(cat) { selectedCategory = cat }
                                .font(.caption.weight(active ? .semibold : .regular))
                                .foregroundStyle(active ? .white : .primary)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 6)
                                .background(active ? WADeskTheme.brandTeal : Color(.secondarySystemBackground), in: Capsule())
                                .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                }
                Divider()

                List(filtered) { item in
                    Button {
                        onSelect(item)
                    } label: {
                        VStack(alignment: .leading, spacing: 5) {
                            HStack {
                                if item.pinned {
                                    Image(systemName: "pin.fill")
                                        .font(.caption2)
                                        .foregroundStyle(WADeskTheme.brandTeal)
                                }
                                Text(item.category)
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 7)
                                    .padding(.vertical, 2)
                                    .background(WADeskTheme.brandTeal, in: Capsule())
                                Text(item.title)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(.primary)
                            }
                            Text(item.foreignText)
                                .font(.footnote)
                                .foregroundStyle(.primary)
                            Text(item.chineseHint)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        .padding(.vertical, 4)
                    }
                    .buttonStyle(.plain)
                }
                .listStyle(.plain)
            }
            .searchable(text: $query, prompt: "搜索话术标题或内容")
            .navigationTitle("快捷话术库")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("关闭") { dismiss() }
                }
            }
        }
    }
}

// MARK: - Native Quote Builder Sheet (Preview before send)

struct QuoteBuilderSheet: View {
    @Environment(\.dismiss) private var dismiss
    let catalog: [QuoteCatalogItem]
    let onInsertQuote: (OutboundTranslationPreview) -> Void

    @State private var quantities: [String: Int] = [:]
    @State private var searchText = ""

    private var filteredCatalog: [QuoteCatalogItem] {
        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return catalog }
        return catalog.filter { $0.name.lowercased().contains(q) || $0.sku.lowercased().contains(q) }
    }

    private var pickedItems: [(item: QuoteCatalogItem, qty: Int)] {
        catalog.compactMap { item in
            let q = quantities[item.id] ?? 0
            return q > 0 ? (item, q) : nil
        }
    }

    private var grandTotal: Double {
        pickedItems.reduce(0) { $0 + ($1.item.unitPrice * Double($1.qty)) }
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                List(filteredCatalog) { item in
                    let qty = quantities[item.id] ?? 0
                    HStack(spacing: 12) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(item.name)
                                .font(.subheadline.weight(.semibold))
                            HStack(spacing: 6) {
                                Text(item.sku)
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(.secondary)
                                Text("\(item.currency)\(String(format: "%.2f", item.unitPrice))/\(item.unit)")
                                    .font(.caption.weight(.bold))
                                    .foregroundStyle(WADeskTheme.brandTeal)
                                Text("起订 \(item.moq)")
                                    .font(.caption2)
                                    .foregroundStyle(.tertiary)
                            }
                        }
                        Spacer()
                        if qty == 0 {
                            Button("加入报价") {
                                quantities[item.id] = item.moq
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .tint(WADeskTheme.brandTeal)
                        } else {
                            HStack(spacing: 8) {
                                Button {
                                    let step = item.moq >= 100 ? 50 : 1
                                    let next = max(0, qty - step)
                                    quantities[item.id] = next
                                } label: {
                                    Image(systemName: "minus.circle.fill")
                                        .foregroundStyle(.secondary)
                                }
                                .buttonStyle(.plain)

                                Text("\(qty)")
                                    .font(.subheadline.bold().monospacedDigit())
                                    .frame(minWidth: 36)

                                Button {
                                    let step = item.moq >= 100 ? 50 : 1
                                    quantities[item.id] = qty + step
                                } label: {
                                    Image(systemName: "plus.circle.fill")
                                        .foregroundStyle(WADeskTheme.brandTeal)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    .padding(.vertical, 4)
                }
                .listStyle(.plain)

                if !pickedItems.isEmpty {
                    Divider()
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("已选 \(pickedItems.count) 项报价")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            Text("Total: $\(String(format: "%.2f", grandTotal))")
                                .font(.headline.monospacedDigit())
                                .foregroundStyle(WADeskTheme.brandTeal)
                        }
                        Spacer()
                        Button {
                            let lines = pickedItems.map { p in
                                let sub = p.item.unitPrice * Double(p.qty)
                                return "\(p.item.name) (\(p.item.sku)): \(p.item.currency)\(String(format: "%.2f", p.item.unitPrice)) x \(p.qty) = \(p.item.currency)\(String(format: "%.2f", sub))"
                            }
                            let foreign = (lines + ["Total: $\(String(format: "%.2f", grandTotal))"]).joined(separator: "\n")
                            let zh = "共 \(pickedItems.count) 项商品报价，合计 $\(String(format: "%.2f", grandTotal))（请核对单价和数量后再发）"
                            onInsertQuote(OutboundTranslationPreview(
                                sourceChinese: zh,
                                targetLanguage: "报价单",
                                foreignText: foreign,
                                backTranslation: zh,
                                originLabel: "阶梯报价预览（核对无误后再发送）"
                            ))
                            dismiss()
                        } label: {
                            Label("放入预览核对", systemImage: "checkmark.circle.fill")
                                .font(.subheadline.weight(.semibold))
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(WADeskTheme.brandTeal)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                    .background(.bar)
                }
            }
            .searchable(text: $searchText, prompt: "搜索产品名或 SKU")
            .navigationTitle("快速报价器")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("关闭") { dismiss() }
                }
            }
        }
    }
}

// MARK: - Native Album Photo Picker & Company Materials Library

struct MaterialsAndMediaSheet: View {
    @Environment(\.dismiss) private var dismiss
    let materials: [MaterialAssetItem]
    let onSendLocalPhoto: (UIImage, String) -> Void
    let onSendMaterial: (MaterialAssetItem) -> Void

    @State private var pickerItem: PhotosPickerItem?
    @State private var pickedImage: UIImage?
    @State private var caption = ""

    var body: some View {
        NavigationStack {
            List {
                Section("从手机相册选择实拍发送") {
                    PhotosPicker(selection: $pickerItem, matching: .images) {
                        Label("打开 iPhone 相册选图", systemImage: "photo.on.rectangle.angled")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(WADeskTheme.brandTeal)
                    }

                    if let img = pickedImage {
                        VStack(alignment: .leading, spacing: 10) {
                            Image(uiImage: img)
                                .resizable()
                                .scaledToFill()
                                .frame(height: 160)
                                .clipShape(RoundedRectangle(cornerRadius: 12))
                            TextField("给这张图片配一句说明（可选）", text: $caption)
                                .textFieldStyle(.roundedBorder)
                            Button {
                                onSendLocalPhoto(img, caption)
                                dismiss()
                            } label: {
                                Label("发送这张图片", systemImage: "paperplane.fill")
                                    .frame(maxWidth: .infinity)
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(WADeskTheme.brandTeal)
                        }
                        .padding(.vertical, 4)
                    }
                }

                Section("公司共享物料库（一键发送）") {
                    ForEach(materials) { mat in
                        Button {
                            onSendMaterial(mat)
                            dismiss()
                        } label: {
                            HStack(spacing: 12) {
                                Image(systemName: mat.kind == "image" ? "photo.fill" : (mat.kind == "video" ? "video.fill" : "doc.richtext.fill"))
                                    .font(.title3)
                                    .foregroundStyle(mat.kind == "pdf" ? .indigo : WADeskTheme.brandTeal)
                                    .frame(width: 34, height: 34)
                                    .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8))
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(mat.title)
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(.primary)
                                    Text("\(mat.group) · \(mat.sizeLabel)")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                                Spacer()
                                Image(systemName: "paperplane.circle.fill")
                                    .foregroundStyle(WADeskTheme.brandTeal)
                            }
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .onChange(of: pickerItem) { _, newItem in
                guard let newItem else { return }
                Task {
                    if let data = try? await newItem.loadTransferable(type: Data.self),
                       let img = UIImage(data: data) {
                        pickedImage = img
                    }
                }
            }
            .navigationTitle("图片与公司物料")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("关闭") { dismiss() }
                }
            }
        }
    }
}

// MARK: - Forward Message Multi-Picker Sheet

struct ForwardPickerSheet: View {
    @Environment(\.dismiss) private var dismiss
    let message: ChatMessage
    let chats: [ChatSummary]
    let onConfirmForward: ([String]) -> Void

    @State private var selectedIds: Set<String> = []
    @State private var query = ""

    private var filtered: [ChatSummary] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return chats }
        return chats.filter { $0.name.lowercased().contains(q) || $0.phone.lowercased().contains(q) }
    }

    var body: some View {
        NavigationStack {
            List(filtered) { chat in
                let checked = selectedIds.contains(chat.chatId)
                Button {
                    if checked { selectedIds.remove(chat.chatId) }
                    else { selectedIds.insert(chat.chatId) }
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: checked ? "checkmark.circle.fill" : "circle")
                            .foregroundStyle(checked ? WADeskTheme.brandTeal : .secondary)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(chat.name)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(.primary)
                            Text(chat.isGroup ? "WhatsApp 群聊" : (chat.phone.isEmpty ? "客户会话" : chat.phone))
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
                .buttonStyle(.plain)
            }
            .searchable(text: $query, prompt: "搜索转发目标客户或群聊")
            .navigationTitle("转发消息")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("转发 (\(selectedIds.count))") {
                        onConfirmForward(Array(selectedIds))
                        dismiss()
                    }
                    .fontWeight(.semibold)
                    .disabled(selectedIds.isEmpty)
                }
            }
        }
    }
}

// MARK: - Read-only Group Info & Members Sheet

struct GroupInfoSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss
    let chat: ChatSummary

    @State private var detail: GroupInfoDetail?
    @State private var searchText = ""
    @State private var refreshing = false

    private var filteredMembers: [GroupMemberItem] {
        let list = detail?.members ?? []
        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return list }
        return list.filter { $0.name.lowercased().contains(q) || $0.phone.lowercased().contains(q) }
    }

    var body: some View {
        NavigationStack {
            List {
                if let detail {
                    Section {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(detail.subject)
                                .font(.headline)
                            if !detail.description.isEmpty {
                                Text(detail.description)
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                            }
                            Text("共 \(detail.participantCount) 位成员 · 只读群信息")
                                .font(.caption)
                                .foregroundStyle(WADeskTheme.brandTeal)
                        }
                        .padding(.vertical, 4)
                    }

                    Section("群成员名单") {
                        ForEach(filteredMembers) { m in
                            HStack {
                                Circle()
                                    .fill(Color.blue.opacity(0.14))
                                    .frame(width: 36, height: 36)
                                    .overlay {
                                        Text(String(m.name.prefix(1)).uppercased())
                                            .font(.caption.bold())
                                            .foregroundStyle(.blue)
                                    }
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(m.name)
                                        .font(.subheadline.weight(.medium))
                                    Text(m.phone)
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                                Spacer()
                                if m.role == "superadmin" || m.role == "admin" {
                                    Text(m.role == "superadmin" ? "群主" : "管理员")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(WADeskTheme.brandTeal)
                                        .padding(.horizontal, 7)
                                        .padding(.vertical, 2)
                                        .background(WADeskTheme.brandTeal.opacity(0.14), in: Capsule())
                                }
                            }
                        }
                    }
                } else {
                    ProgressView("正在加载群成员…")
                }
            }
            .searchable(text: $searchText, prompt: "搜索群成员")
            .navigationTitle("群聊信息")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("关闭") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        Task { await load(refresh: true) }
                    } label: {
                        if refreshing { ProgressView().controlSize(.small) }
                        else { Image(systemName: "arrow.clockwise") }
                    }
                    .disabled(refreshing)
                }
            }
            .task { await load(refresh: false) }
        }
    }

    private func load(refresh: Bool) async {
        refreshing = true
        defer { refreshing = false }
        if appState.isDemoMode {
            detail = appState.mockStore.groupInfo(for: chat.chatId)
            return
        }
        detail = try? await appState.api.fetchGroupInfo(account: chat.account, chatId: chat.chatId, refresh: refresh)
    }
}

// MARK: - Zoomable Full-Screen Image Lightbox

struct ImageLightboxView: View {
    @Environment(\.dismiss) private var dismiss
    let message: ChatMessage
    let remoteImage: UIImage?
    @State private var scale: CGFloat = 1.0

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Color.black.ignoresSafeArea()
            VStack(spacing: 14) {
                Spacer()
                if let img = LocalMediaResolver.loadMediaImage(relativePath: message.media?.filename) ?? remoteImage {
                    Image(uiImage: img)
                        .resizable()
                        .scaledToFit()
                        .frame(maxWidth: .infinity, maxHeight: 540)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .padding(.horizontal, 12)
                        .scaleEffect(scale)
                        .onTapGesture(count: 2) {
                            withAnimation(.spring()) { scale = scale > 1.2 ? 1.0 : 2.2 }
                        }
                        .gesture(
                            MagnifyGesture()
                                .onChanged { val in scale = min(max(val.magnification, 1.0), 4.0) }
                                .onEnded { _ in if scale < 1.1 { withAnimation(.spring()) { scale = 1.0 } } }
                        )
                } else {
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .fill(
                            LinearGradient(
                                colors: [WADeskTheme.brandTeal, Color.blue],
                                startPoint: .topLeading,
                                endPoint: .bottomTrailing
                            )
                        )
                        .frame(maxWidth: 320, maxHeight: 320)
                        .overlay {
                            VStack(spacing: 10) {
                                Image(systemName: "photo.fill")
                                    .font(.system(size: 56))
                                    .foregroundStyle(.white)
                                Text(message.media?.filename ?? "图片原图预览")
                                    .font(.headline)
                                    .foregroundStyle(.white)
                                Text("双击或双指捏合放大")
                                    .font(.caption)
                                    .foregroundStyle(.white.opacity(0.8))
                            }
                        }
                        .scaleEffect(scale)
                }

                if !message.text.isEmpty {
                    Text(message.text)
                        .font(.subheadline)
                        .foregroundStyle(.white)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 24)
                }
                Spacer()
            }

            Button {
                dismiss()
            } label: {
                Image(systemName: "xmark.circle.fill")
                    .font(.title)
                    .foregroundStyle(.white.opacity(0.9))
                    .padding(20)
            }
        }
    }
}
