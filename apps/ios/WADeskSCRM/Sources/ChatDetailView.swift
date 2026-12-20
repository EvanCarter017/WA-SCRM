import SwiftUI
import UIKit

struct ChatDetailView: View {
    @Environment(AppState.self) private var appState
    @Environment(\.colorScheme) private var colorScheme
    let chat: ChatSummary

    @State private var messages: [ChatMessage] = []
    @State private var draft = ""
    @State private var isSending = false
    @State private var isTranslatingOutbound = false
    @State private var quotedMessage: ChatMessage?
    @State private var editingMessage: ChatMessage?
    @State private var outboundPreview: OutboundTranslationPreview?

    // Sheets & overlays
    @State private var showRewriteSheet = false
    @State private var showScriptsSheet = false
    @State private var showQuoteSheet = false
    @State private var showMaterialsSheet = false
    @State private var showCustomerSheet = false
    @State private var showGroupInfoSheet = false
    @State private var forwardTargetMessage: ChatMessage?
    @State private var previewImageMessage: ChatMessage?
    @State private var remoteImageCache: [String: UIImage] = [:]

    // Per-message UI state
    @State private var transcribingIds: Set<String> = []
    @State private var translatingIds: Set<String> = []
    @State private var hiddenTranslations: Set<String> = []
    @State private var revokeTarget: ChatMessage?
    @State private var toastText: String?
    @State private var rewriteOptionsLoaded: [AIRewriteOption] = []

    private var currentChat: ChatSummary {
        appState.chatById(chat.chatId) ?? chat
    }

    private var canvasColor: Color {
        colorScheme == .dark ? WADeskTheme.chatCanvasDark : WADeskTheme.chatCanvasLight
    }

    private var customerSubtitle: String {
        if currentChat.isGroup {
            return "WhatsApp 群聊 · 点击查看成员"
        }
        let profile = appState.mockStore.customerDetail(for: currentChat.chatId)
        let parts = [
            currentChat.tier.isEmpty ? "" : "\(currentChat.tier)级",
            profile?.countryLabel ?? "",
            profile?.customerLanguage ?? "",
        ].filter { !$0.isEmpty }
        return parts.isEmpty ? (currentChat.phone.isEmpty ? "点击查看客户资料卡" : currentChat.phone) : parts.joined(separator: " · ")
    }

    var body: some View {
        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(spacing: 10) {
                        ForEach(Array(messages.enumerated()), id: \.element.id) { index, msg in
                            if shouldShowDateDivider(at: index) {
                                Text(WADeskTheme.formatDayDivider(msg.timestampMs))
                                    .font(.caption2.weight(.medium))
                                    .foregroundStyle(.secondary)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 3)
                                    .background(.ultraThinMaterial, in: Capsule())
                                    .padding(.vertical, 4)
                            }

                            ChatBubbleRow(
                                message: msg,
                                isGroup: currentChat.isGroup,
                                showTranslation: appState.autoShowTranslations && !hiddenTranslations.contains(msg.id),
                                isTranscribing: transcribingIds.contains(msg.id),
                                isTranslating: translatingIds.contains(msg.id),
                                remoteImage: remoteImageCache[msg.id],
                                onTapImage: { previewImageMessage = msg },
                                onTranscribeVoice: { Task { await transcribeVoice(msg) } },
                                onTranslateSingle: { Task { await translateSingle(msg) } },
                                onQuickReact: { emoji in Task { await react(msg, emoji: emoji) } },
                                onReply: {
                                    editingMessage = nil
                                    quotedMessage = msg
                                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                },
                                onForward: {
                                    forwardTargetMessage = msg
                                },
                                onEdit: {
                                    quotedMessage = nil
                                    editingMessage = msg
                                    draft = msg.text
                                },
                                onToggleTranslation: {
                                    if hiddenTranslations.contains(msg.id) {
                                        hiddenTranslations.remove(msg.id)
                                    } else {
                                        hiddenTranslations.insert(msg.id)
                                    }
                                },
                                onCopyText: { text in
                                    UIPasteboard.general.string = text
                                    flashToast("已复制到剪贴板")
                                },
                                onRequestRevoke: {
                                    revokeTarget = msg
                                }
                            )
                            .id(msg.id)
                            .task(id: msg.id) {
                                await loadRemoteMediaIfNeeded(msg)
                            }
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                }
                .background(canvasColor)
                .scrollDismissesKeyboard(.interactively)
                .onAppear {
                    if let last = messages.last {
                        proxy.scrollTo(last.id, anchor: .bottom)
                    }
                }
                .onChange(of: messages.count) { _, _ in
                    if let last = messages.last {
                        withAnimation(.easeOut(duration: 0.2)) {
                            proxy.scrollTo(last.id, anchor: .bottom)
                        }
                    }
                }
            }

            composerArea
        }
        .overlay(alignment: .top) {
            if let toast = toastText {
                Text(toast)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 7)
                    .background(.black.opacity(0.78), in: Capsule())
                    .padding(.top, 10)
                    .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                Button {
                    if currentChat.isGroup { showGroupInfoSheet = true }
                    else { showCustomerSheet = true }
                } label: {
                    VStack(spacing: 1) {
                        Text(currentChat.name)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        Text(customerSubtitle)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
                .buttonStyle(.plain)
            }

            ToolbarItemGroup(placement: .topBarTrailing) {
                Button {
                    appState.autoShowTranslations.toggle()
                    flashToast(appState.autoShowTranslations ? "已开启译文显示" : "已隐藏消息译文")
                } label: {
                    Image(systemName: appState.autoShowTranslations ? "character.bubble.fill" : "character.bubble")
                        .accessibilityLabel("切换译文显示")
                }

                Button {
                    if currentChat.isGroup { showGroupInfoSheet = true }
                    else { showCustomerSheet = true }
                } label: {
                    Image(systemName: currentChat.isGroup ? "person.3.sequence" : "person.text.rectangle")
                        .accessibilityLabel(currentChat.isGroup ? "群成员信息" : "客户资料卡")
                }
            }
        }
        .sheet(isPresented: $showCustomerSheet) {
            CustomerCardSheet(chatId: currentChat.chatId)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $showGroupInfoSheet) {
            GroupInfoSheet(chat: currentChat)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $showRewriteSheet) {
            AIRewriteSheet(
                chatId: currentChat.chatId,
                draft: draft,
                options: rewriteOptionsLoaded.isEmpty
                    ? appState.mockStore.rewriteOptions(draft: draft, chatId: currentChat.chatId)
                    : rewriteOptionsLoaded
            ) { option in
                outboundPreview = OutboundTranslationPreview(
                    sourceChinese: draft.isEmpty ? option.strategy : draft,
                    targetLanguage: appState.mockStore.customerDetail(for: currentChat.chatId)?.customerLanguage ?? "外文",
                    foreignText: option.foreignText,
                    backTranslation: option.backTranslation,
                    originLabel: "AI 改写预览 · \(option.strategy)（核对后再发）"
                )
                showRewriteSheet = false
                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            }
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $showScriptsSheet) {
            QuickScriptsSheet(scripts: appState.mockStore.quickScripts) { item in
                outboundPreview = OutboundTranslationPreview(
                    sourceChinese: item.chineseHint,
                    targetLanguage: "快捷话术",
                    foreignText: item.foreignText,
                    backTranslation: item.chineseHint,
                    originLabel: "快捷话术 · \(item.title)（核对后再发）"
                )
                showScriptsSheet = false
            }
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $showQuoteSheet) {
            QuoteBuilderSheet(catalog: appState.mockStore.quoteCatalog) { preview in
                outboundPreview = preview
            }
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $showMaterialsSheet) {
            MaterialsAndMediaSheet(
                materials: appState.mockStore.materialAssets,
                onSendLocalPhoto: { image, caption in
                    Task { await sendLocalPhoto(image, caption: caption) }
                },
                onSendMaterial: { asset in
                    Task { await sendMaterialAsset(asset) }
                }
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .sheet(item: $forwardTargetMessage) { msg in
            ForwardPickerSheet(
                message: msg,
                chats: appState.isDemoMode ? appState.mockStore.listAllChats() : (appState.directChats + appState.groupChats)
            ) { targetIds in
                Task { await forward(msg, toChatIds: targetIds) }
            }
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .fullScreenCover(item: $previewImageMessage) { msg in
            ImageLightboxView(message: msg, remoteImage: remoteImageCache[msg.id])
        }
        .confirmationDialog("撤回这条消息？撤回后对方将无法查看原内容。", isPresented: Binding(
            get: { revokeTarget != nil },
            set: { if !$0 { revokeTarget = nil } }
        ), titleVisibility: .visible) {
            Button("确认撤回", role: .destructive) {
                if let target = revokeTarget {
                    Task { await revoke(target) }
                }
                revokeTarget = nil
            }
            Button("取消", role: .cancel) { revokeTarget = nil }
        }
        .task {
            await loadMessages()
            appState.markChatRead(chatId: currentChat.chatId)
        }
    }

    private func shouldShowDateDivider(at index: Int) -> Bool {
        guard index < messages.count else { return false }
        if index == 0 { return true }
        let prev = messages[index - 1].timestampMs
        let curr = messages[index].timestampMs
        guard prev > 0, curr > 0 else { return false }
        let cal = Calendar.current
        return !cal.isDate(
            Date(timeIntervalSince1970: Double(prev) / 1000.0),
            inSameDayAs: Date(timeIntervalSince1970: Double(curr) / 1000.0)
        )
    }

    private var composerArea: some View {
        VStack(spacing: 0) {
            Divider()

            if let editing = editingMessage {
                HStack(spacing: 8) {
                    Image(systemName: "pencil.line")
                        .foregroundStyle(.indigo)
                    VStack(alignment: .leading, spacing: 1) {
                        Text("正在编辑已发消息")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.indigo)
                        Text(editing.text)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    Spacer()
                    Button {
                        editingMessage = nil
                        draft = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(.secondary)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(Color.indigo.opacity(0.08))
            }

            if let quoted = quotedMessage {
                HStack(spacing: 8) {
                    RoundedRectangle(cornerRadius: 2)
                        .fill(WADeskTheme.brandTeal)
                        .frame(width: 3, height: 28)
                    VStack(alignment: .leading, spacing: 1) {
                        Text("回复 \(quoted.side == "out" ? "我" : (quoted.senderName.isEmpty ? currentChat.name : quoted.senderName))")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(WADeskTheme.brandTeal)
                        Text(quoted.text.isEmpty ? "[媒体消息]" : quoted.text)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    Spacer()
                    Button {
                        quotedMessage = nil
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(.secondary)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(Color(.secondarySystemBackground))
            }

            if let preview = outboundPreview {
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Label(preview.originLabel, systemImage: "sparkles")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(WADeskTheme.brandTeal)
                        Spacer()
                        Button {
                            outboundPreview = nil
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .foregroundStyle(.secondary)
                        }
                    }
                    Text(preview.foreignText)
                        .font(.subheadline)
                        .foregroundStyle(.primary)
                    HStack(alignment: .top, spacing: 4) {
                        Text("中文核对")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Color(.tertiarySystemFill), in: RoundedRectangle(cornerRadius: 4))
                        Text(preview.backTranslation)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    HStack(spacing: 10) {
                        Button("填入输入框微调") {
                            draft = preview.foreignText
                            outboundPreview = nil
                        }
                        .font(.caption.weight(.medium))
                        .buttonStyle(.bordered)

                        Spacer()

                        Button {
                            Task { await sendText(preview.foreignText, chinesePreview: preview.backTranslation) }
                        } label: {
                            Label("确认发送", systemImage: "paperplane.fill")
                                .font(.caption.weight(.semibold))
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(WADeskTheme.brandTeal)
                    }
                }
                .padding(12)
                .background(WADeskTheme.brandTeal.opacity(0.08))
                .overlay(alignment: .bottom) { Divider() }
            }

            // One-handed sales copilot utility strip
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    Button {
                        Task { await prepareOutboundTranslation() }
                    } label: {
                        HStack(spacing: 4) {
                            if isTranslatingOutbound { ProgressView().controlSize(.mini) }
                            else { Image(systemName: "character.bubble") }
                            Text("中译外")
                        }
                        .font(.caption.weight(.medium))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .tint(WADeskTheme.brandTeal)
                    .disabled(isTranslatingOutbound)

                    Button {
                        Task { await openRewriteSheet() }
                    } label: {
                        Label("AI 改写", systemImage: "wand.and.stars")
                            .font(.caption.weight(.medium))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .tint(.indigo)

                    Button {
                        showScriptsSheet = true
                    } label: {
                        Label("话术", systemImage: "bolt.fill")
                            .font(.caption.weight(.medium))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .tint(.secondary)

                    Button {
                        showQuoteSheet = true
                    } label: {
                        Label("报价", systemImage: "dollarsign.circle")
                            .font(.caption.weight(.medium))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .tint(.orange)

                    Button {
                        showMaterialsSheet = true
                    } label: {
                        Label("图片/物料", systemImage: "photo.on.rectangle")
                            .font(.caption.weight(.medium))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .tint(.secondary)
                }
                .padding(.horizontal, 12)
                .padding(.top, 8)
                .padding(.bottom, 4)
            }
            .background(.bar)

            HStack(alignment: .bottom, spacing: 8) {
                Button {
                    showMaterialsSheet = true
                } label: {
                    Image(systemName: "plus.circle.fill")
                        .font(.system(size: 28))
                        .foregroundStyle(WADeskTheme.brandTeal)
                }
                .padding(.bottom, 4)

                TextField(
                    editingMessage != nil ? "修改消息内容…" : "输入回复（中文可点上方「中译外」核对）…",
                    text: $draft,
                    axis: .vertical
                )
                .lineLimit(1 ... 5)
                .padding(.horizontal, 13)
                .padding(.vertical, 9)
                .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 20, style: .continuous))

                Button {
                    let clean = draft.trimmingCharacters(in: .whitespacesAndNewlines)
                    Task {
                        if let editing = editingMessage {
                            await commitEdit(editing, newText: clean)
                        } else {
                            await sendText(clean, chinesePreview: "")
                        }
                    }
                } label: {
                    Image(systemName: editingMessage != nil ? "checkmark" : "arrow.up")
                        .font(.system(size: 16, weight: .bold))
                        .foregroundStyle(.white)
                        .frame(width: 36, height: 36)
                        .background(
                            draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isSending
                                ? Color.secondary.opacity(0.35)
                                : (editingMessage != nil ? Color.indigo : WADeskTheme.brandTeal),
                            in: Circle()
                        )
                }
                .disabled(isSending || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(.bar)
        }
    }

    // MARK: - Actions

    private func loadMessages() async {
        if appState.isDemoMode {
            messages = appState.mockStore.messages(for: currentChat.chatId)
            return
        }
        if let res = try? await appState.api.fetchMessages(chatId: currentChat.chatId) {
            messages = res.messages
        }
    }

    private func loadRemoteMediaIfNeeded(_ msg: ChatMessage) async {
        guard !appState.isDemoMode,
              msg.hasMedia,
              (msg.media?.kind == "image" || msg.media?.kind == "sticker" || msg.type == "image"),
              remoteImageCache[msg.id] == nil,
              !msg.account.isEmpty,
              !msg.waId.isEmpty else { return }
        let acc = msg.account.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? msg.account
        let ch = msg.chatId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? msg.chatId
        let mid = msg.waId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? msg.waId
        if let data = await appState.api.fetchBinary(relativePath: "/api/wa/media?account=\(acc)&chat=\(ch)&id=\(mid)"),
           let img = UIImage(data: data) {
            remoteImageCache[msg.id] = img
        }
    }

    private func prepareOutboundTranslation() async {
        let source = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let effective = source.isEmpty ? "您好，这是最新报价与发货安排，请查收" : source
        isTranslatingOutbound = true
        defer { isTranslatingOutbound = false }
        if appState.isDemoMode {
            outboundPreview = appState.mockStore.translateDraft(chinese: effective, chatId: currentChat.chatId)
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            return
        }
        let targetLang = appState.mockStore.customerDetail(for: currentChat.chatId)?.customerLanguage ?? "en"
        if let res = try? await appState.api.translateOutboundReply(chinese: effective, targetLanguage: targetLang) {
            outboundPreview = res
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
        } else {
            flashToast("翻译服务暂不可用，请直接编辑发送")
        }
    }

    private func openRewriteSheet() async {
        if appState.isDemoMode {
            rewriteOptionsLoaded = appState.mockStore.rewriteOptions(draft: draft, chatId: currentChat.chatId)
            showRewriteSheet = true
            return
        }
        let targetLang = appState.mockStore.customerDetail(for: currentChat.chatId)?.customerLanguage ?? "en"
        if let liveOpts = try? await appState.api.rewriteOptions(draft: draft, targetLanguage: targetLang), !liveOpts.isEmpty {
            rewriteOptionsLoaded = liveOpts
        } else {
            rewriteOptionsLoaded = appState.mockStore.rewriteOptions(draft: draft, chatId: currentChat.chatId)
        }
        showRewriteSheet = true
    }

    private func sendText(_ text: String, chinesePreview: String) async {
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        isSending = true
        defer { isSending = false }

        if appState.isDemoMode {
            let sent = appState.mockStore.appendOutgoing(
                chatId: currentChat.chatId,
                text: clean,
                chinesePreview: chinesePreview,
                quoted: quotedMessage
            )
            messages = appState.mockStore.messages(for: currentChat.chatId)
            appState.syncFromMockStore()
            draft = ""
            outboundPreview = nil
            quotedMessage = nil
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            Task {
                try? await Task.sleep(for: .milliseconds(900))
                appState.mockStore.markMessageDelivered(chatId: currentChat.chatId, messageId: sent.id)
                messages = appState.mockStore.messages(for: currentChat.chatId)
            }
            return
        }

        guard !currentChat.account.isEmpty else { return }
        do {
            try await appState.api.sendMessage(
                account: currentChat.account,
                to: currentChat.chatId,
                text: clean,
                quotedMessageId: quotedMessage?.waId
            )
            draft = ""
            outboundPreview = nil
            quotedMessage = nil
            await loadMessages()
        } catch {
            flashToast("发送失败，草稿已保留")
        }
    }

    private func sendLocalPhoto(_ image: UIImage, caption: String) async {
        let relPath = LocalMediaResolver.saveTemporaryPhoto(image) ?? "album-photo.jpg"
        if appState.isDemoMode {
            let media = ChatMediaInfo(mime: "image/jpeg", filename: relPath, kind: "image")
            _ = appState.mockStore.appendOutgoing(chatId: currentChat.chatId, text: caption, media: media, type: "image")
            messages = appState.mockStore.messages(for: currentChat.chatId)
            appState.syncFromMockStore()
            flashToast("图片已发送（沙盒模式）")
        }
    }

    private func sendMaterialAsset(_ asset: MaterialAssetItem) async {
        if appState.isDemoMode {
            let kind = asset.kind == "pdf" ? "document" : asset.kind
            let media = ChatMediaInfo(mime: kind == "image" ? "image/jpeg" : "application/pdf", filename: asset.title, kind: kind)
            _ = appState.mockStore.appendOutgoing(chatId: currentChat.chatId, text: asset.caption, media: media, type: kind)
            messages = appState.mockStore.messages(for: currentChat.chatId)
            appState.syncFromMockStore()
            flashToast("已发送物料「\(asset.title)」")
        }
    }

    private func commitEdit(_ target: ChatMessage, newText: String) async {
        guard !newText.isEmpty else { return }
        if appState.isDemoMode {
            appState.mockStore.editMessage(chatId: currentChat.chatId, messageId: target.id, newText: newText)
            messages = appState.mockStore.messages(for: currentChat.chatId)
            appState.syncFromMockStore()
            editingMessage = nil
            draft = ""
            flashToast("消息已编辑")
            return
        }
        try? await appState.api.editMessage(account: currentChat.account, chatId: currentChat.chatId, messageId: target.waId, text: newText)
        editingMessage = nil
        draft = ""
        await loadMessages()
    }

    private func react(_ target: ChatMessage, emoji: String) async {
        if appState.isDemoMode {
            appState.mockStore.toggleReaction(chatId: currentChat.chatId, messageId: target.id, emoji: emoji)
            messages = appState.mockStore.messages(for: currentChat.chatId)
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            return
        }
        try? await appState.api.sendReaction(account: currentChat.account, chatId: currentChat.chatId, messageId: target.waId, emoji: emoji)
    }

    private func forward(_ target: ChatMessage, toChatIds: [String]) async {
        if appState.isDemoMode {
            appState.mockStore.forwardMessage(target, toChatIds: toChatIds)
            appState.syncFromMockStore()
            flashToast("已转发至 \(toChatIds.count) 个会话")
            return
        }
        try? await appState.api.forwardMessage(account: currentChat.account, fromChat: currentChat.chatId, toChats: toChatIds, messageId: target.waId)
        flashToast("已转发至 \(toChatIds.count) 个会话")
    }

    private func revoke(_ target: ChatMessage) async {
        if appState.isDemoMode {
            appState.mockStore.revokeMessage(chatId: currentChat.chatId, messageId: target.id)
            messages = appState.mockStore.messages(for: currentChat.chatId)
            flashToast("已撤回消息")
            return
        }
        try? await appState.api.deleteMessage(account: currentChat.account, chatId: currentChat.chatId, messageId: target.waId)
        await loadMessages()
    }

    private func translateSingle(_ msg: ChatMessage) async {
        guard !translatingIds.contains(msg.id) else { return }
        translatingIds.insert(msg.id)
        defer { translatingIds.remove(msg.id) }
        if appState.isDemoMode {
            try? await Task.sleep(for: .milliseconds(300))
            _ = appState.mockStore.translateSingleMessage(chatId: currentChat.chatId, messageId: msg.id)
            messages = appState.mockStore.messages(for: currentChat.chatId)
            hiddenTranslations.remove(msg.id)
            return
        }
        if let tr = try? await appState.api.translateText(msg.text, to: "zh-CN"), !tr.isEmpty {
            if let idx = messages.firstIndex(where: { $0.id == msg.id }) {
                messages[idx].translation = tr
                hiddenTranslations.remove(msg.id)
            }
        }
    }

    private func transcribeVoice(_ msg: ChatMessage) async {
        guard !transcribingIds.contains(msg.id) else { return }
        transcribingIds.insert(msg.id)
        defer { transcribingIds.remove(msg.id) }
        if appState.isDemoMode {
            try? await Task.sleep(for: .milliseconds(450))
            _ = appState.mockStore.transcribeVoice(chatId: currentChat.chatId, messageId: msg.id)
            messages = appState.mockStore.messages(for: currentChat.chatId)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            return
        }
        if let text = try? await appState.api.transcribeVoice(account: currentChat.account, chatId: currentChat.chatId, messageId: msg.waId),
           let idx = messages.firstIndex(where: { $0.id == msg.id }) {
            messages[idx].text = text
        }
    }

    private func flashToast(_ text: String) {
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        withAnimation(.easeOut(duration: 0.2)) { toastText = text }
        Task {
            try? await Task.sleep(for: .seconds(1.8))
            if toastText == text {
                withAnimation(.easeIn(duration: 0.2)) { toastText = nil }
            }
        }
    }
}

struct ChatBubbleRow: View {
    @Environment(\.colorScheme) private var colorScheme
    let message: ChatMessage
    let isGroup: Bool
    let showTranslation: Bool
    let isTranscribing: Bool
    let isTranslating: Bool
    let remoteImage: UIImage?
    let onTapImage: () -> Void
    let onTranscribeVoice: () -> Void
    let onTranslateSingle: () -> Void
    let onQuickReact: (String) -> Void
    let onReply: () -> Void
    let onForward: () -> Void
    let onEdit: () -> Void
    let onToggleTranslation: () -> Void
    let onCopyText: (String) -> Void
    let onRequestRevoke: () -> Void

    private var isOutgoing: Bool { message.side == "out" }
    private var isRevoked: Bool { message.status == "revoked" }

    private var bubbleBackground: Color {
        if isRevoked { return Color(.tertiarySystemFill) }
        if isOutgoing {
            return colorScheme == .dark ? WADeskTheme.outBubbleDark : WADeskTheme.outBubbleLight
        }
        return Color(.systemBackground)
    }

    var body: some View {
        HStack(alignment: .bottom) {
            if isOutgoing { Spacer(minLength: 48) }

            VStack(alignment: isOutgoing ? .trailing : .leading, spacing: 4) {
                VStack(alignment: .leading, spacing: 6) {
                    if !isOutgoing && isGroup && !message.senderName.isEmpty {
                        Text(message.senderName)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(WADeskTheme.brandTeal)
                    }

                    if !message.quotedText.isEmpty && !isRevoked {
                        HStack(spacing: 6) {
                            RoundedRectangle(cornerRadius: 2)
                                .fill(WADeskTheme.brandTeal)
                                .frame(width: 2.5)
                            Text(message.quotedText)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(2)
                        }
                        .padding(.vertical, 4)
                        .padding(.horizontal, 8)
                        .background(.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 8))
                    }

                    if (message.media?.kind == "image" || message.media?.kind == "sticker" || message.type == "image" || message.type == "sticker") && !isRevoked {
                        Button(action: onTapImage) {
                            if let img = LocalMediaResolver.loadMediaImage(relativePath: message.media?.filename) ?? remoteImage {
                                Image(uiImage: img)
                                    .resizable()
                                    .scaledToFill()
                                    .frame(maxWidth: 230, minHeight: 120, maxHeight: 240)
                                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                            } else {
                                ZStack(alignment: .bottomLeading) {
                                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                                        .fill(
                                            LinearGradient(
                                                colors: [WADeskTheme.brandTeal.opacity(0.75), Color.blue.opacity(0.6)],
                                                startPoint: .topLeading,
                                                endPoint: .bottomTrailing
                                            )
                                        )
                                        .frame(width: 210, height: 136)
                                        .overlay {
                                            VStack(spacing: 6) {
                                                Image(systemName: "photo.fill")
                                                    .font(.system(size: 30))
                                                    .foregroundStyle(.white.opacity(0.9))
                                                Text(message.media?.filename ?? "实拍图片")
                                                    .font(.caption2.weight(.medium))
                                                    .foregroundStyle(.white.opacity(0.92))
                                                    .lineLimit(1)
                                                    .padding(.horizontal, 10)
                                            }
                                        }
                                    Text("点开大图预览")
                                        .font(.caption2.weight(.medium))
                                        .foregroundStyle(.white)
                                        .padding(.horizontal, 8)
                                        .padding(.vertical, 3)
                                        .background(.black.opacity(0.35), in: Capsule())
                                        .padding(8)
                                }
                            }
                        }
                        .buttonStyle(.plain)
                    }

                    if (message.media?.kind == "audio" || message.type == "voice" || message.type == "audio") && !isRevoked {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 10) {
                                Image(systemName: "play.circle.fill")
                                    .font(.title2)
                                    .foregroundStyle(WADeskTheme.brandTeal)
                                HStack(spacing: 3) {
                                    ForEach([8, 16, 12, 22, 14, 20, 10, 18, 13, 9, 15, 11], id: \.self) { h in
                                        Capsule()
                                            .fill(WADeskTheme.brandTeal.opacity(0.65))
                                            .frame(width: 3, height: CGFloat(h))
                                    }
                                }
                                Text("0:14")
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }

                            if message.text.isEmpty {
                                Button(action: onTranscribeVoice) {
                                    HStack(spacing: 5) {
                                        if isTranscribing {
                                            ProgressView().controlSize(.mini)
                                            Text("正在转文字…")
                                        } else {
                                            Image(systemName: "waveform.and.magnifyingglass")
                                            Text("一键语音转文字 + 翻译")
                                        }
                                    }
                                    .font(.caption.weight(.medium))
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.mini)
                                .tint(WADeskTheme.brandTeal)
                            }
                        }
                    }

                    if (message.type == "video" || message.media?.kind == "video") && !isRevoked {
                        HStack(spacing: 8) {
                            Image(systemName: "video.fill")
                                .foregroundStyle(WADeskTheme.brandTeal)
                            Text(message.media?.filename.isEmpty == false ? message.media!.filename : "视频消息")
                                .font(.subheadline.weight(.medium))
                                .lineLimit(1)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                        .background(.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 10))
                    }

                    if (message.type == "document" || message.media?.kind == "document") && !isRevoked {
                        HStack(spacing: 8) {
                            Image(systemName: "doc.fill")
                                .foregroundStyle(.indigo)
                            Text(message.media?.filename.isEmpty == false ? message.media!.filename : "文件附件")
                                .font(.subheadline.weight(.medium))
                                .lineLimit(1)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                        .background(.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 10))
                    }

                    if message.type == "call" && !isRevoked {
                        HStack(spacing: 6) {
                            Image(systemName: "phone.arrow.down.left")
                                .foregroundStyle(.secondary)
                            Text(message.text.isEmpty ? "WhatsApp 语音/视频通话记录" : message.text)
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                    } else if !message.text.isEmpty {
                        Text(message.text)
                            .font(isRevoked ? .footnote.italic() : .body)
                            .foregroundStyle(isRevoked ? .secondary : .primary)
                            .fixedSize(horizontal: false, vertical: true)
                    }

                    if !message.translation.isEmpty && showTranslation && !isRevoked {
                        Divider()
                        HStack(alignment: .top, spacing: 5) {
                            Text("译")
                                .font(.system(size: 10, weight: .bold))
                                .foregroundStyle(WADeskTheme.brandTeal)
                                .padding(.horizontal, 4)
                                .padding(.vertical, 1)
                                .background(WADeskTheme.brandTeal.opacity(0.14), in: RoundedRectangle(cornerRadius: 4))
                            Text(message.translation)
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    } else if !isOutgoing && !isRevoked && !message.text.isEmpty && message.translation.isEmpty && isTranslating {
                        HStack(spacing: 5) {
                            ProgressView().controlSize(.mini)
                            Text("正在翻译…")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                    }

                    HStack(spacing: 4) {
                        Spacer(minLength: 0)
                        if message.edited && !isRevoked {
                            Text("已编辑")
                                .font(.system(size: 10))
                                .foregroundStyle(.tertiary)
                        }
                        Text(WADeskTheme.formatBubbleTime(message.timestampMs))
                            .font(.system(size: 11))
                            .foregroundStyle(.secondary)
                        if isOutgoing && !isRevoked {
                            Image(systemName: message.status == "read" || message.status == "delivered" ? "checkmark.circle.fill" : "checkmark")
                                .font(.system(size: 11))
                                .foregroundStyle(message.status == "read" ? .blue : .secondary)
                        }
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .background(bubbleBackground, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .shadow(color: .black.opacity(0.04), radius: 2, y: 1)
                .contextMenu {
                    if !isRevoked {
                        Section {
                            Button { onQuickReact("👍") } label: { Label("点赞 👍", systemImage: "hand.thumbsup") }
                            Button { onQuickReact("❤️") } label: { Label("比心 ❤️", systemImage: "heart") }
                            Button { onQuickReact("🙏") } label: { Label("感谢 🙏", systemImage: "hands.sparkles") }
                        }
                        Button { onReply() } label: { Label("引用回复", systemImage: "arrowshape.turn.up.left") }
                        Button { onForward() } label: { Label("转发给其他会话", systemImage: "arrowshape.turn.up.right") }
                        if !message.text.isEmpty {
                            Button { onCopyText(message.text) } label: { Label("复制原文", systemImage: "doc.on.doc") }
                            if message.translation.isEmpty {
                                Button { onTranslateSingle() } label: { Label("翻译为中文", systemImage: "character.bubble") }
                            } else {
                                Button { onCopyText(message.translation) } label: { Label("复制中文译文", systemImage: "doc.on.doc.fill") }
                                Button { onToggleTranslation() } label: {
                                    Label(showTranslation ? "收起译文" : "展开译文", systemImage: "character.bubble")
                                }
                            }
                        }
                        if isOutgoing {
                            Divider()
                            if !message.text.isEmpty && !message.hasMedia {
                                Button { onEdit() } label: { Label("编辑消息", systemImage: "pencil") }
                            }
                            Button(role: .destructive) { onRequestRevoke() } label: { Label("撤回消息", systemImage: "arrow.uturn.backward") }
                        }
                    }
                }

                if !message.reactions.isEmpty && !isRevoked {
                    HStack(spacing: 4) {
                        ForEach(message.reactions, id: \.self) { emoji in
                            Text(emoji)
                                .font(.caption)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(Color(.systemBackground), in: Capsule())
                                .shadow(color: .black.opacity(0.08), radius: 2, y: 1)
                        }
                    }
                    .padding(.horizontal, 6)
                    .offset(y: -4)
                }
            }

            if !isOutgoing { Spacer(minLength: 48) }
        }
    }
}
