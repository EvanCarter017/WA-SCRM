import PhotosUI
import SwiftUI
import UIKit

// MARK: - 1:1 Desktop AI 指令助手 (fidelity-ai.js:1238-1302)

struct AIAssistantCommandSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss
    let chat: ChatSummary
    let initialDraft: String
    let onGenerate: (_ instruction: String, _ personaId: String, _ repName: String) -> Void

    @State private var selectedPersonaId = ""
    @State private var repName = ""
    @State private var instruction = ""

    var body: some View {
        NavigationStack {
            Form {
                Section("AI 角色人设") {
                    Picker("人设", selection: $selectedPersonaId) {
                        ForEach(appState.mockStore.personas) { p in
                            Text(p.id == appState.mockStore.subsiteDefaultPersonaId ? "\(p.name)（默认）" : p.name).tag(p.id)
                        }
                        Text("不使用人设").tag("none")
                    }

                    if !appState.mockStore.personas.isEmpty {
                        HStack(spacing: 10) {
                            if !chat.account.isEmpty {
                                Button("设为本号默认") {
                                    appState.mockStore.accountDefaultPersonas[chat.account] = selectedPersonaId
                                    appState.showToast("已设为当前号码默认人设")
                                }
                                .font(.caption.weight(.semibold))
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                            }
                            Button("设为全站默认") {
                                appState.mockStore.subsiteDefaultPersonaId = selectedPersonaId
                                appState.showToast("已设为本子站兜底默认人设")
                            }
                            .font(.caption.weight(.semibold))
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                    }

                    TextField("对外英文名（如 Irene / Marcus，按号保存）", text: $repName)
                        .textInputAutocapitalization(.words)
                }

                Section("快捷业务指令") {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(DesktopBusinessCatalog.aiQuickCommands) { chip in
                                Button {
                                    instruction = chip.prompt
                                } label: {
                                    Text(chip.label)
                                        .font(.caption.weight(.semibold))
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 6)
                                        .background(WADeskTheme.primaryBlue.opacity(0.12), in: Capsule())
                                        .foregroundStyle(WADeskTheme.primaryBlue)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.vertical, 2)
                    }
                }

                Section {
                    TextEditor(text: $instruction)
                        .frame(minHeight: 96)
                } header: {
                    Text("给 AI 的指令（必填）")
                } footer: {
                    Text("提交后弹窗立即关闭，AI 将结合最近 20 条聊天记录与客户档案，在聊天流底部生成「局势分析 + 3 条带中文译文的候选气泡」（不遮挡聊天记录，也不会自动发送）。")
                }
            }
            .navigationTitle("AI 指令助手")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("生成候选回复") {
                        let cleanCmd = instruction.trimmingCharacters(in: .whitespacesAndNewlines)
                        let cleanRep = repName.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !chat.account.isEmpty {
                            appState.mockStore.repNamesByAccount[chat.account] = cleanRep
                        }
                        appState.mockStore.updateChatProfile(chatId: chat.chatId)
                        onGenerate(cleanCmd, selectedPersonaId, cleanRep)
                    }
                    .fontWeight(.semibold)
                    .disabled(instruction.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .onAppear {
                selectedPersonaId = appState.mockStore.resolvePersona(for: chat)?.id ?? "none"
                repName = appState.mockStore.repNamesByAccount[chat.account] ?? ""
                let cleanDraft = initialDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                if !cleanDraft.isEmpty && cleanDraft.count <= 300 {
                    instruction = cleanDraft
                } else if let prev = appState.ghostBatchesByChat[chat.chatId]?.instruction, !prev.isEmpty {
                    instruction = prev
                }
            }
        }
    }
}

// MARK: - Quick Scripts Sheet (1:1 Desktop: ALWAYS fills composer, NEVER auto-sends)

struct QuickScriptsSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss
    let onSelectScript: (QuickScriptItem) -> Void

    @State private var search = ""
    @State private var selectedCategory = "全部"

    private var categories: [String] {
        var set = ["全部"]
        for item in appState.mockStore.quickScripts where !set.contains(item.category) {
            set.append(item.category)
        }
        return set
    }

    private var filtered: [QuickScriptItem] {
        let q = search.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return appState.mockStore.quickScripts.filter { item in
            let catOk = selectedCategory == "全部" || item.category == selectedCategory
            let qOk = q.isEmpty
                || item.title.lowercased().contains(q)
                || item.foreignText.lowercased().contains(q)
                || item.chineseHint.lowercased().contains(q)
                || item.shortcut.lowercased().contains(q.replacingOccurrences(of: "/", with: ""))
            return catOk && qOk
        }.sorted { a, b in
            if a.pinned != b.pinned { return a.pinned }
            if a.useCount != b.useCount { return a.useCount > b.useCount }
            return a.id < b.id
        }
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(categories, id: \.self) { cat in
                            Button {
                                selectedCategory = cat
                            } label: {
                                Text(cat)
                                    .font(.caption.weight(selectedCategory == cat ? .semibold : .medium))
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 6)
                                    .background(selectedCategory == cat ? WADeskTheme.primaryBlue : Color(.secondarySystemBackground), in: Capsule())
                                    .foregroundStyle(selectedCategory == cat ? .white : .primary)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                }

                List(filtered) { item in
                    Button {
                        onSelectScript(item)
                    } label: {
                        VStack(alignment: .leading, spacing: 5) {
                            HStack(spacing: 6) {
                                if item.pinned {
                                    Image(systemName: "pin.fill").font(.caption2).foregroundStyle(WADeskTheme.waGreen)
                                }
                                Text(item.title)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(.primary)
                                if item.shared {
                                    Text("团队")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                        .padding(.horizontal, 5)
                                        .padding(.vertical, 1)
                                        .background(Color(.tertiarySystemFill), in: Capsule())
                                }
                                Spacer()
                                Text(item.category)
                                    .font(.caption2)
                                    .foregroundStyle(WADeskTheme.primaryBlue)
                            }
                            Text(item.foreignText)
                                .font(.footnote)
                                .foregroundStyle(.primary)
                                .lineLimit(3)
                            Text("中文：\(item.chineseHint)")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(2)
                        }
                        .padding(.vertical, 4)
                    }
                    .buttonStyle(.plain)
                }
                .listStyle(.plain)
            }
            .navigationTitle("话术库（点击填入输入框）")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $search, prompt: "搜索话术标题、英文或中文")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
            }
        }
    }
}

// MARK: - Price List / Quote Builder Sheet (1:1 fidelity-pricelist.js: populates composer only, NEVER auto-sends)

struct QuoteBuilderSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss
    let targetLanguage: String
    let onFillComposer: (String) -> Void

    @State private var quantities: [String: Int] = [:]
    @State private var includeFreeShipping = true
    @State private var extraNote = ""

    private var subtotal: Double {
        appState.mockStore.quoteCatalog.reduce(0) { sum, item in
            sum + Double(quantities[item.id] ?? 0) * item.unitPrice
        }
    }

    var body: some View {
        NavigationStack {
            List {
                Section("勾选产品与数量（确认后填入输入框）") {
                    ForEach(appState.mockStore.quoteCatalog) { item in
                        let qty = quantities[item.id] ?? 0
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(item.name).font(.subheadline.weight(.semibold))
                                Text("\(item.sku) · \(item.currency)\(String(format: "%.2f", item.unitPrice))/\(item.unit)")
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            HStack(spacing: 8) {
                                Button {
                                    quantities[item.id] = max(0, qty - 1)
                                } label: {
                                    Image(systemName: "minus.circle").font(.title3)
                                }
                                .buttonStyle(.plain)
                                .disabled(qty == 0)

                                Text("\(qty)")
                                    .font(.subheadline.weight(.bold).monospacedDigit())
                                    .frame(minWidth: 26)

                                Button {
                                    quantities[item.id] = qty + 1
                                } label: {
                                    Image(systemName: "plus.circle.fill")
                                        .font(.title3)
                                        .foregroundStyle(WADeskTheme.primaryBlue)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.vertical, 2)
                    }
                }

                Section("附加说明") {
                    Toggle("附带满 $380 免邮快递提示", isOn: $includeFreeShipping)
                    TextField("补充运费 / 赠品 / 优惠备注（选填）", text: $extraNote)
                }

                Section {
                    HStack {
                        Text("报价合计")
                            .font(.headline)
                        Spacer()
                        Text("$\(String(format: "%.2f", subtotal)) USD")
                            .font(.title3.bold().monospacedDigit())
                            .foregroundStyle(WADeskTheme.waGreen)
                    }
                }
            }
            .navigationTitle("价格表报价")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("填入输入框") {
                        onFillComposer(buildQuoteText())
                    }
                    .fontWeight(.semibold)
                    .disabled(subtotal <= 0)
                }
            }
        }
    }

    private func buildQuoteText() -> String {
        let lines = appState.mockStore.quoteCatalog.compactMap { item -> String? in
            let q = quantities[item.id] ?? 0
            guard q > 0 else { return nil }
            let lineTotal = Double(q) * item.unitPrice
            return "• \(item.sku) (\(item.name)) × \(q) = $\(String(format: "%.2f", lineTotal))"
        }
        var footer = "Total: $\(String(format: "%.2f", subtotal)) USD"
        if includeFreeShipping && subtotal >= 380 {
            footer += " (Complimentary Express Shipping Included)"
        }
        if !extraNote.trimmingCharacters(in: .whitespaces).isEmpty {
            footer += "\nNote: \(extraNote)"
        }
        return "Here is your quote summary:\n" + lines.joined(separator: "\n") + "\n" + footer
    }
}

// MARK: - Materials & Native Photo Picker

struct MaterialsAndMediaSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss
    let onSendMaterial: (MaterialAssetItem) -> Void
    let onSendPhoto: (UIImage, String) -> Void

    @State private var pickedItem: PhotosPickerItem?
    @State private var pickedImage: UIImage?
    @State private var caption = ""

    var body: some View {
        NavigationStack {
            List {
                Section("从手机相册选图发送") {
                    PhotosPicker(selection: $pickedItem, matching: .images) {
                        Label("选择相册图片", systemImage: "photo.on.rectangle.angled")
                            .foregroundStyle(WADeskTheme.primaryBlue)
                    }
                    if let img = pickedImage {
                        VStack(alignment: .leading, spacing: 8) {
                            Image(uiImage: img)
                                .resizable()
                                .scaledToFit()
                                .frame(maxHeight: 170)
                                .clipShape(RoundedRectangle(cornerRadius: 10))
                            TextField("添加图片说明（选填）", text: $caption)
                            Button {
                                onSendPhoto(img, caption)
                            } label: {
                                Label("立即发送图片", systemImage: "paperplane.fill")
                                    .frame(maxWidth: .infinity)
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(WADeskTheme.waGreen)
                        }
                    }
                }

                Section("公司与个人素材库") {
                    ForEach(appState.mockStore.materialAssets) { mat in
                        Button {
                            onSendMaterial(mat)
                        } label: {
                            HStack(spacing: 12) {
                                if let thumb = LocalMediaResolver.loadMediaImage(relativePath: mat.localRelativePath, maxPixelSize: 140) {
                                    Image(uiImage: thumb)
                                        .resizable()
                                        .scaledToFill()
                                        .frame(width: 38, height: 38)
                                        .clipShape(RoundedRectangle(cornerRadius: 7))
                                } else {
                                    Image(systemName: mat.kind == "image" ? "photo.fill" : (mat.kind == "video" ? "video.fill" : "doc.richtext.fill"))
                                        .font(.title3)
                                        .foregroundStyle(WADeskTheme.primaryBlue)
                                        .frame(width: 38)
                                }
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(mat.title).font(.subheadline.weight(.semibold)).foregroundStyle(.primary)
                                    Text("\(mat.zone == "public" ? "公共" : "个人") · \(mat.group) · \(mat.sizeLabel)").font(.caption).foregroundStyle(.secondary)
                                }
                                Spacer()
                                Image(systemName: "paperplane.circle.fill").foregroundStyle(WADeskTheme.waGreen)
                            }
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .navigationTitle("图片与素材")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
            }
            .onChange(of: pickedItem) { _, newItem in
                Task {
                    if let data = try? await newItem?.loadTransferable(type: Data.self),
                       let uiImg = UIImage(data: data) {
                        pickedImage = uiImg
                    }
                }
            }
        }
    }
}

// MARK: - Forward Picker, Group Info, Starred Messages, Archive Snapshot, Image Lightbox

struct ForwardPickerSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss
    let excludingChatId: String
    let onConfirm: ([String]) -> Void

    @State private var selectedIds: Set<String> = []
    @State private var query = ""

    private var candidates: [ChatSummary] {
        let all = (appState.directChats + appState.groupChats).filter { $0.chatId != excludingChatId }
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return all }
        return all.filter { $0.name.lowercased().contains(q) || $0.phone.lowercased().contains(q) }
    }

    var body: some View {
        NavigationStack {
            List(candidates) { item in
                let checked = selectedIds.contains(item.chatId)
                Button {
                    if checked { selectedIds.remove(item.chatId) } else { selectedIds.insert(item.chatId) }
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: checked ? "checkmark.circle.fill" : "circle")
                            .foregroundStyle(checked ? WADeskTheme.primaryBlue : .secondary)
                        ChatAvatarView(chat: item, size: 36)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(item.name).font(.subheadline.weight(.medium)).foregroundStyle(.primary)
                            Text(item.isGroup ? "群聊" : item.phone).font(.caption2).foregroundStyle(.secondary)
                        }
                    }
                }
                .buttonStyle(.plain)
            }
            .navigationTitle("选择转发对象")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $query, prompt: "搜索客户或群聊")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("发送 (\(selectedIds.count))") { onConfirm(Array(selectedIds)) }
                        .fontWeight(.semibold)
                        .disabled(selectedIds.isEmpty)
                }
            }
        }
    }
}

struct GroupInfoSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss
    let chat: ChatSummary

    @State private var info: GroupInfoDetail?
    @State private var search = ""
    @State private var isLoading = true
    @State private var editingName = false
    @State private var newName = ""

    private var members: [GroupMemberItem] {
        let list = info?.members ?? []
        let q = search.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return list }
        return list.filter { $0.name.lowercased().contains(q) || $0.phone.lowercased().contains(q) }
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    HStack(spacing: 12) {
                        ChatAvatarView(chat: chat, size: 52)
                        VStack(alignment: .leading, spacing: 4) {
                            Text(info?.subject ?? chat.name).font(.headline)
                            Text("\(info?.participantCount ?? 0) 位群成员 · 仅查看")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                        Button {
                            newName = chat.name
                            editingName = true
                        } label: {
                            Image(systemName: "pencil").foregroundStyle(WADeskTheme.primaryBlue)
                        }
                    }
                    if let desc = info?.description, !desc.isEmpty {
                        Text(desc).font(.footnote).foregroundStyle(.secondary)
                    }
                }

                Section("群成员 (\(members.count))") {
                    if isLoading {
                        ProgressView("正在同步群成员…")
                    } else {
                        ForEach(members) { m in
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(m.name).font(.subheadline.weight(.medium))
                                    if !m.phone.isEmpty {
                                        Text(m.phone).font(.caption2.monospacedDigit()).foregroundStyle(.secondary)
                                    }
                                }
                                Spacer()
                                if m.role == "superadmin" || m.role == "admin" {
                                    Text(m.role == "superadmin" ? "群主" : "管理员")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(WADeskTheme.primaryBlue)
                                        .padding(.horizontal, 7)
                                        .padding(.vertical, 2)
                                        .background(WADeskTheme.primaryBlue.opacity(0.12), in: Capsule())
                                }
                            }
                        }
                    }
                }
            }
            .navigationTitle("群聊信息")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $search, prompt: "搜索群成员")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
            }
            .alert("修改群聊备注名", isPresented: $editingName) {
                TextField("输入群聊备注名", text: $newName)
                Button("保存") {
                    appState.mockStore.updateChatProfile(chatId: chat.chatId, name: newName)
                    appState.syncFromMockStore()
                }
                Button("取消", role: .cancel) {}
            }
            .task {
                isLoading = true
                defer { isLoading = false }
                if appState.isDemoMode {
                    info = appState.mockStore.groupInfo(for: chat.chatId)
                } else {
                    info = try? await appState.api.fetchGroupInfo(account: chat.account, chatId: chat.chatId)
                }
            }
        }
    }
}

struct StarredMessagesSheet: View {
    @Environment(\.dismiss) private var dismiss
    let chatName: String
    let messages: [ChatMessage]

    var body: some View {
        NavigationStack {
            Group {
                if messages.isEmpty {
                    ContentUnavailableView("暂无星标消息", systemImage: "star", description: Text("长按任意消息气泡并点「添加星标」即可收藏关键沟通记录。"))
                } else {
                    List(messages) { m in
                        VStack(alignment: .leading, spacing: 4) {
                            HStack {
                                Text(m.side == "out" ? "我" : chatName)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(WADeskTheme.primaryBlue)
                                Spacer()
                                Text(WADeskTheme.formatRelativeTime(m.timestampMs))
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                            Text(m.text.isEmpty ? "[媒体消息]" : m.text)
                                .font(.subheadline)
                            if !m.translation.isEmpty {
                                Text(m.translation)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .padding(.vertical, 3)
                    }
                }
            }
            .navigationTitle("已加星标消息")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
            }
        }
    }
}

struct ArchiveChatSnapshotSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss
    let chat: ChatSummary
    let messageCount: Int

    @State private var reason = ""

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text("将「\(chat.name)」当前的 \(messageCount) 条实时消息保存为静态快照到「聊天记录」，用于绩效复盘与审核；实时会话不受影响。")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                Section("移入原因（必填）") {
                    TextField("例如：大单成交复盘 / 客诉核查留档", text: $reason)
                }
            }
            .navigationTitle("移入聊天记录")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("确认移入") {
                        appState.mockStore.archiveChatSnapshot(chatId: chat.chatId, reason: reason.trimmingCharacters(in: .whitespacesAndNewlines))
                        appState.syncFromMockStore()
                        appState.showToast("已保存快照至聊天记录")
                        dismiss()
                    }
                    .fontWeight(.semibold)
                    .disabled(reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
        .presentationDetents([.medium])
    }
}

struct ImageLightboxView: View {
    let image: UIImage
    let caption: String
    let onClose: () -> Void
    @State private var scale: CGFloat = 1.0

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Color.black.ignoresSafeArea()
            VStack {
                Spacer()
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
                    .scaleEffect(scale)
                    .gesture(MagnificationGesture().onChanged { val in scale = min(max(1.0, val), 4.0) })
                    .onTapGesture(count: 2) { withAnimation { scale = scale > 1.2 ? 1.0 : 2.2 } }
                if !caption.isEmpty {
                    Text(caption).font(.footnote).foregroundStyle(.white.opacity(0.9)).padding()
                }
                Spacer()
            }
            Button(action: onClose) {
                Image(systemName: "xmark.circle.fill")
                    .font(.title)
                    .foregroundStyle(.white.opacity(0.85))
                    .padding(18)
            }
        }
    }
}
