import SwiftUI
import UIKit

struct ChatDetailView: View {
    @Environment(AppState.self) private var appState
    @Environment(\.colorScheme) private var colorScheme
    let chat: ChatSummary

    @State private var messages: [ChatMessage] = []
    @State private var draft = ""
    @State private var isSending = false
    @State private var quotedMessage: ChatMessage?
    @State private var outboundPreview: OutboundTranslationPreview?
    @State private var showRewriteSheet = false
    @State private var showScriptsSheet = false
    @State private var showCustomerSheet = false
    @State private var previewImageMessage: ChatMessage?
    @State private var transcribingIds: Set<String> = []
    @State private var hiddenTranslations: Set<String> = []
    @State private var revokeTarget: ChatMessage?
    @State private var copiedToast = false

    private var currentChat: ChatSummary {
        appState.chatById(chat.chatId) ?? chat
    }

    private var canvasColor: Color {
        colorScheme == .dark ? WADeskTheme.chatCanvasDark : WADeskTheme.chatCanvasLight
    }

    var body: some View {
        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(spacing: 12) {
                        Text("今天")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 3)
                            .background(.ultraThinMaterial, in: Capsule())
                            .padding(.top, 6)

                        ForEach(messages) { msg in
                            ChatBubbleRow(
                                message: msg,
                                isGroup: currentChat.isGroup,
                                showTranslation: !hiddenTranslations.contains(msg.id),
                                isTranscribing: transcribingIds.contains(msg.id),
                                onTapImage: { previewImageMessage = msg },
                                onTranscribeVoice: { Task { await transcribeVoice(msg) } },
                                onReply: {
                                    quotedMessage = msg
                                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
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
                                    flashCopied()
                                },
                                onRequestRevoke: {
                                    revokeTarget = msg
                                }
                            )
                            .id(msg.id)
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.bottom, 14)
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
            if copiedToast {
                Text("已复制到剪贴板")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(.black.opacity(0.75), in: Capsule())
                    .padding(.top, 10)
                    .transition(.opacity)
            }
        }
        .navigationTitle(currentChat.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    showCustomerSheet = true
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
        .sheet(isPresented: $showRewriteSheet) {
            AIRewriteSheet(
                chatId: currentChat.chatId,
                draft: draft,
                options: appState.mockStore.rewriteOptions(draft: draft, chatId: currentChat.chatId)
            ) { option in
                outboundPreview = OutboundTranslationPreview(
                    sourceChinese: draft.isEmpty ? option.strategy : draft,
                    targetLanguage: appState.mockStore.customerDetail(for: currentChat.chatId)?.customerLanguage ?? "外文",
                    foreignText: option.foreignText,
                    backTranslation: option.backTranslation,
                    originLabel: "AI 改写预览 · \(option.strategy)（确认后再发送）"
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
                    originLabel: "快捷话术 · \(item.title)（确认后再发送）"
                )
                showScriptsSheet = false
            }
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .fullScreenCover(item: $previewImageMessage) { msg in
            ImageLightboxView(message: msg)
        }
        .confirmationDialog("撤回这条消息？撤回后对方将无法查看原内容。", isPresented: Binding(
            get: { revokeTarget != nil },
            set: { if !$0 { revokeTarget = nil } }
        ), titleVisibility: .visible) {
            Button("确认撤回", role: .destructive) {
                if let target = revokeTarget {
                    appState.mockStore.revokeMessage(chatId: currentChat.chatId, messageId: target.id)
                    messages = appState.mockStore.messages(for: currentChat.chatId)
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

    private var composerArea: some View {
        VStack(spacing: 0) {
            Divider()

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
                            Label("确认发送外文", systemImage: "paperplane.fill")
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

            // Compact one-handed utility bar above composer
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    Button {
                        let source = draft.trimmingCharacters(in: .whitespacesAndNewlines)
                        outboundPreview = appState.mockStore.translateDraft(
                            chinese: source.isEmpty ? "500件包税报价18.2美元" : source,
                            chatId: currentChat.chatId
                        )
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    } label: {
                        Label("中译外预览", systemImage: "character.bubble")
                            .font(.caption.weight(.medium))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .tint(WADeskTheme.brandTeal)

                    Button {
                        showRewriteSheet = true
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
                        showCustomerSheet = true
                    } label: {
                        Label("客户卡", systemImage: "person.text.rectangle")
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
                TextField("输入中文或外文，点上方「中译外」先核对…", text: $draft, axis: .vertical)
                    .lineLimit(1 ... 5)
                    .padding(.horizontal, 13)
                    .padding(.vertical, 9)
                    .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 20, style: .continuous))

                Button {
                    let clean = draft.trimmingCharacters(in: .whitespacesAndNewlines)
                    Task { await sendText(clean, chinesePreview: "") }
                } label: {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 16, weight: .bold))
                        .foregroundStyle(.white)
                        .frame(width: 36, height: 36)
                        .background(
                            draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isSending
                                ? Color.secondary.opacity(0.35)
                                : WADeskTheme.brandTeal,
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

    private func loadMessages() async {
        if appState.isDemoMode {
            messages = appState.mockStore.messages(for: currentChat.chatId)
            return
        }
        if let res = try? await appState.api.fetchMessages(chatId: currentChat.chatId) {
            messages = res.messages
        }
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
            try await appState.api.sendMessage(account: currentChat.account, to: currentChat.chatId, text: clean)
            draft = ""
            outboundPreview = nil
            quotedMessage = nil
            await loadMessages()
        } catch {}
    }

    private func transcribeVoice(_ msg: ChatMessage) async {
        guard !transcribingIds.contains(msg.id) else { return }
        transcribingIds.insert(msg.id)
        defer { transcribingIds.remove(msg.id) }
        try? await Task.sleep(for: .milliseconds(550))
        if appState.isDemoMode {
            _ = appState.mockStore.transcribeVoice(chatId: currentChat.chatId, messageId: msg.id)
            messages = appState.mockStore.messages(for: currentChat.chatId)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        }
    }

    private func flashCopied() {
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        withAnimation { copiedToast = true }
        Task {
            try? await Task.sleep(for: .seconds(1.5))
            withAnimation { copiedToast = false }
        }
    }
}

struct ChatBubbleRow: View {
    @Environment(\.colorScheme) private var colorScheme
    let message: ChatMessage
    let isGroup: Bool
    let showTranslation: Bool
    let isTranscribing: Bool
    let onTapImage: () -> Void
    let onTranscribeVoice: () -> Void
    let onReply: () -> Void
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
                        if let localImg = LocalMediaResolver.loadMediaImage(relativePath: message.media?.filename) {
                            Image(uiImage: localImg)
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

                if !message.text.isEmpty {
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
                }

                HStack(spacing: 4) {
                    Spacer(minLength: 0)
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
                    Button { onReply() } label: { Label("引用回复", systemImage: "arrowshape.turn.up.left") }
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

                if !message.text.isEmpty {
                        Button { onCopyText(message.text) } label: { Label("复制原文", systemImage: "doc.on.doc") }
                    }
                    if !message.translation.isEmpty {
                        Button { onCopyText(message.translation) } label: { Label("复制中文译文", systemImage: "doc.on.doc.fill") }
                        Button { onToggleTranslation() } label: {
                            Label(showTranslation ? "收起译文" : "展开译文", systemImage: "character.bubble")
                        }
                    }
                    if isOutgoing {
                        Divider()
                        Button(role: .destructive) { onRequestRevoke() } label: { Label("撤回消息", systemImage: "arrow.uturn.backward") }
                    }
                }
            }

            if !isOutgoing { Spacer(minLength: 48) }
        }
    }
}

struct AIRewriteSheet: View {
    @Environment(\.dismiss) private var dismiss
    let chatId: String
    let draft: String
    let options: [AIRewriteOption]
    let onSelect: (AIRewriteOption) -> Void

    var body: some View {
        NavigationStack {
            List {
                Section {
                    HStack(spacing: 8) {
                        Image(systemName: "info.circle")
                            .foregroundStyle(WADeskTheme.brandTeal)
                        Text("点击任一方案会先放入发送预览框核对中文意思，不会直接发出。")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                Section("AI 改写建议（3 种沟通策略）") {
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
                                Text("回译：\(option.backTranslation)")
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

struct QuickScriptsSheet: View {
    @Environment(\.dismiss) private var dismiss
    let scripts: [QuickScriptItem]
    let onSelect: (QuickScriptItem) -> Void

    var body: some View {
        NavigationStack {
            List(scripts) { item in
                Button {
                    onSelect(item)
                } label: {
                    VStack(alignment: .leading, spacing: 5) {
                        HStack {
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
            .navigationTitle("常用外贸话术")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("关闭") { dismiss() }
                }
            }
        }
    }
}

struct ImageLightboxView: View {
    @Environment(\.dismiss) private var dismiss
    let message: ChatMessage
    @State private var scale: CGFloat = 1.0

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Color.black.ignoresSafeArea()
            VStack(spacing: 14) {
                Spacer()
                if let localImg = LocalMediaResolver.loadMediaImage(relativePath: message.media?.filename) {
                    Image(uiImage: localImg)
                        .resizable()
                        .scaledToFit()
                        .frame(maxWidth: .infinity, maxHeight: 520)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .padding(.horizontal, 12)
                        .scaleEffect(scale)
                        .gesture(
                            MagnifyGesture()
                                .onChanged { val in scale = min(max(val.magnification, 1.0), 4.0) }
                                .onEnded { _ in withAnimation(.spring()) { scale = 1.0 } }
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
                                Text("双指捏合可放大，点右上角关闭")
                                    .font(.caption)
                                    .foregroundStyle(.white.opacity(0.8))
                            }
                        }
                        .scaleEffect(scale)
                        .gesture(
                            MagnifyGesture()
                                .onChanged { val in scale = min(max(val.magnification, 1.0), 3.0) }
                                .onEnded { _ in withAnimation(.spring()) { scale = 1.0 } }
                        )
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
                    .foregroundStyle(.white.opacity(0.88))
                    .padding(20)
            }
        }
    }
}
