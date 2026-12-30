import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

public enum ChatScrollAnchorPolicy {
    /// Prevents top-edge older-history auto-pagination from firing while the chat view is still
    /// performing its initial bottom landing, which otherwise prepends 60 older messages and yanks
    /// the scroll viewport into the middle of the conversation.
    public static func shouldAutoLoadOlder(
        hasMoreHistory: Bool,
        didInitialScroll: Bool,
        allowAutoLoadOlder: Bool,
        isLoadingOlder: Bool,
        hasPendingRestore: Bool
    ) -> Bool {
        hasMoreHistory && didInitialScroll && allowAutoLoadOlder && !isLoadingOlder && !hasPendingRestore
    }
}

struct ChatDetailView: View {
    @Environment(AppState.self) private var appState
    let chat: ChatSummary

    @State private var messages: [ChatMessage] = []
    @State private var isLoading = false
    @State private var isLoadingOlder = false
    @State private var hasMoreHistory = false
    @State private var olderCursor: Int64?
    @State private var didInitialScroll = false
    @State private var allowAutoLoadOlder = false
    @State private var userDidScrollAway = false
    @State private var lastTailMessageId: String?
    @State private var pendingScrollRestoreId: String?
    @State private var draftText = ""
    @State private var isSending = false
    @State private var isTranslating = false
    @State private var errorText: String?

    // Desktop-aligned states
    @State private var showCRMStripExpanded = false
    @State private var showInChatSearch = false
    @State private var inChatSearchQuery = ""
    @State private var inChatSearchIndex = 0
    @State private var isMsgSelectMode = false
    @State private var selectedMsgIds: Set<String> = []

    // Active sheets & modals
    @State private var showCustomerSheet = false
    @State private var showGroupInfoSheet = false
    @State private var showAssignGroups = false
    @State private var showAssignTags = false
    @State private var showAIAssistantSheet = false
    @State private var showScriptsSheet = false
    @State private var showQuoteSheet = false
    @State private var posterRequest: OrderPosterRequest?
    @State private var showAttachmentSheet = false
    @State private var showMaterialPicker = false
    @State private var showPhotosPicker = false
    @State private var pickedPhotoItems: [PhotosPickerItem] = []
    @State private var showCameraPicker = false
    @State private var showFileImporter = false
    @State private var stagedMediaItems: [StagedSendMedia] = []
    @State private var showMediaSendPreview = false
    @State private var pendingOutgoingMedia: [PendingOutgoingMediaItem] = []
    @State private var showStarredSheet = false
    @State private var showArchiveSnapshotSheet = false

    // Follow-up quick schedule & closed-loop completion from chat strip
    @State private var snoozePresetDate: Date?
    @State private var showSnoozeSheet = false
    @State private var completeLoopTask: FollowupTask?

    // Composer helpers
    @State private var quotedMessage: ChatMessage?
    @State private var outboundPreview: OutboundTranslationPreview?
    @State private var forwardMessageIds: [String] = []
    @State private var showForwardSheet = false
    @State private var editingMessage: ChatMessage?
    @State private var editDraftText = ""
    @State private var pendingDeleteIds: [String] = []
    @State private var showDeleteDialog = false
    @State private var galleryPresentation: MediaGalleryPresentation?
    @State private var videoPresentation: MediaFilePresentation?
    @State private var quickLookPresentation: MediaFilePresentation?
    @State private var sharePresentation: MediaFilePresentation?
    @State private var focusedActionMessage: ChatMessage?
    @State private var showMoreEmojisInOverlay = false

    @Environment(\.colorScheme) private var colorScheme

    private var currentChat: ChatSummary {
        let _ = appState.storeRevision
        return appState.chatById(chat.compositeKey) ?? chat
    }

    private var currentHealth: EngagementHealth {
        let _ = appState.storeRevision
        return appState.mockStore.health(for: currentChat)
    }

    private var targetLanguage: String? {
        currentChat.effectiveTargetLanguage
    }

    private var sendGuardActiveForChat: Bool {
        appState.sendGuardEnabled && targetLanguage != nil
    }

    private var showTranslationsInStream: Bool {
        appState.autoShowTranslations
    }

    private var searchMatchIds: [String] {
        let q = inChatSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard showInChatSearch, !q.isEmpty else { return [] }
        return messages
            .filter { !$0.isHandoffDivider && $0.status != "revoked" && ($0.text.lowercased().contains(q) || $0.translation.lowercased().contains(q)) }
            .map(\.id)
    }

    private var activeSearchHitId: String? {
        guard !searchMatchIds.isEmpty else { return nil }
        let safe = min(max(0, inChatSearchIndex), searchMatchIds.count - 1)
        return searchMatchIds[safe]
    }

    private var sendButtonLabel: String {
        if isTranslating { return "译" }
        if let p = outboundPreview, p.sourceText == draftText.trimmingCharacters(in: .whitespacesAndNewlines) {
            return "发译文"
        }
        return ""
    }

    var body: some View {
        ZStack {
        VStack(spacing: 0) {
            if showInChatSearch {
                inChatSearchBar
                Divider().opacity(0.45)
            }

            if !currentChat.isGroup {
                desktopCRMCollabStrip
                Divider().opacity(0.4)
            }

            if currentChat.blocked && !currentChat.isGroup {
                HStack(spacing: 8) {
                    Image(systemName: "hand.raised.fill")
                    Text("已拉黑此联系人，不再接收或发送消息")
                        .font(.caption.weight(.medium))
                    Spacer()
                    Button("取消拉黑") {
                        let chatId = currentChat.chatId
                        let chatKey = currentChat.compositeKey
                        let targetSite = currentChat.site
                        appState.mockStore.toggleBlocked(chatId: chatKey)
                        appState.syncFromMockStore()
                        appState.runOnlineSync("取消拉黑") {
                            try await appState.api.patchCustomer(chatId: chatId, blocked: false, site: targetSite)
                        }
                    }
                    .font(.caption.weight(.semibold))
                }
                .foregroundStyle(WADeskTheme.dangerRed)
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(WADeskTheme.dangerRed.opacity(0.1))
            }

            if let errorText {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                    Text(errorText)
                    Spacer()
                    Button("关闭") { self.errorText = nil }
                        .font(.caption2.bold())
                }
                .font(.caption)
                .foregroundStyle(.white)
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(WADeskTheme.dangerRed)
            }

            // Messages + Inline Desktop AI Ghost Bubbles
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(spacing: 10) {
                        if isLoading && messages.isEmpty {
                            ProgressView("正在同步消息…")
                                .padding(.top, 48)
                        } else if messages.isEmpty {
                            ContentUnavailableView(
                                "还没有会话消息",
                                systemImage: "bubble.left",
                                description: Text("发送第一条消息开始沟通，发送保护会自动帮你先译后发。")
                            )
                            .padding(.top, 40)
                        } else {
                            if hasMoreHistory {
                                HStack(spacing: 8) {
                                    if isLoadingOlder {
                                        ProgressView()
                                            .controlSize(.small)
                                        Text("正在懒加载更早记录…")
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                    } else {
                                        Button {
                                            Task { await loadOlderMessages() }
                                        } label: {
                                            Label("上滑或点击加载更早消息", systemImage: "arrow.up.circle")
                                                .font(.caption.weight(.medium))
                                                .foregroundStyle(.secondary)
                                        }
                                        .buttonStyle(.plain)
                                    }
                                }
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 8)
                                .id("load_older_trigger")
                                .onAppear {
                                    if ChatScrollAnchorPolicy.shouldAutoLoadOlder(
                                        hasMoreHistory: hasMoreHistory,
                                        didInitialScroll: didInitialScroll,
                                        allowAutoLoadOlder: allowAutoLoadOlder,
                                        isLoadingOlder: isLoadingOlder,
                                        hasPendingRestore: pendingScrollRestoreId != nil
                                    ) {
                                        Task { await loadOlderMessages() }
                                    }
                                }
                            }

                            ForEach(Array(messages.enumerated()), id: \.element.id) { idx, msg in
                                if shouldShowDayDivider(at: idx) {
                                    Text(WADeskTheme.formatDayDivider(msg.timestampMs))
                                        .font(.caption2.weight(.medium))
                                        .foregroundStyle(.secondary)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 4)
                                        .background(.thinMaterial, in: Capsule())
                                        .padding(.vertical, 4)
                                }

                                if msg.isHandoffDivider {
                                    HandoffDividerView(message: msg)
                                        .id(msg.id)
                                } else {
                                    let isHit = searchMatchIds.contains(msg.id)
                                    let isActiveHit = activeSearchHitId == msg.id
                                    let isLegacyMsg = msg.isLegacy(in: currentChat)
                                    HStack(alignment: .center, spacing: 8) {
                                        if isMsgSelectMode {
                                            Button {
                                                toggleMsgSelected(msg)
                                            } label: {
                                                Image(systemName: selectedMsgIds.contains(msg.id) ? "checkmark.circle.fill" : "circle")
                                                    .font(.title3)
                                                    .foregroundStyle(msg.status == "revoked" ? Color.gray.opacity(0.35) : (selectedMsgIds.contains(msg.id) ? WADeskTheme.primaryBlue : .secondary))
                                            }
                                            .disabled(msg.status == "revoked")
                                        }

                                        MessageBubbleRow(
                                            message: msg,
                                            isGroup: currentChat.isGroup,
                                            isLegacy: isLegacyMsg,
                                            showTranslation: showTranslationsInStream,
                                            isSearchHit: isHit,
                                            isActiveSearchHit: isActiveHit,
                                            isMultiSelectMode: isMsgSelectMode,
                                            onOpenMediaGallery: {
                                                openMediaGallery(startingAt: msg)
                                            },
                                            onOpenVideo: { url in
                                                videoPresentation = MediaFilePresentation(url: url)
                                            },
                                            onOpenDocument: { url in
                                                quickLookPresentation = MediaFilePresentation(url: url)
                                            },
                                            onTranscribeVoice: { transcribe(msg) },
                                            onReply: {
                                                if isLegacyMsg {
                                                    appState.showToast("迁移前的旧号历史消息不支持引用回复")
                                                } else {
                                                    quotedMessage = msg
                                                }
                                            },
                                            onOpenActionOverlay: {
                                                guard !isMsgSelectMode, msg.status != "revoked", focusedActionMessage == nil else { return }
                                                UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
                                                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                                                showMoreEmojisInOverlay = false
                                                var tx = Transaction()
                                                tx.disablesAnimations = true
                                                withTransaction(tx) {
                                                    focusedActionMessage = msg
                                                }
                                            }
                                        )
                                    }
                                    .id(msg.id)
                                    .contentShape(Rectangle())
                                    .onTapGesture {
                                        if isMsgSelectMode {
                                            toggleMsgSelected(msg)
                                        }
                                    }
                                }
                            }
                        }

                        // Optimistic Outgoing Media Bubbles (Live Upload Progress + Retry)
                        ForEach(pendingOutgoingMedia) { pending in
                            PendingOutgoingMediaBubble(
                                item: pending,
                                onRetry: { retryPendingMedia(pending.id) },
                                onCancel: { pendingOutgoingMedia.removeAll { $0.id == pending.id } }
                            )
                            .id("pending_\(pending.id.uuidString)")
                        }

                        // 1:1 Desktop Inline AI Ghost Candidate Bubbles (fidelity-ai.js:1368-1465)
                        if let batch = appState.ghostBatchesByChat[currentChat.compositeKey] {
                            AIGhostCandidatesView(
                                batch: batch,
                                personas: appState.mockStore.personas,
                                onSelectOption: { idx in updateGhostBatch { $0.selectedIndex = idx; $0.editing = false } },
                                onSwitchPersona: { newPersonaId in regenerateGhost(personaId: newPersonaId) },
                                onEditInstruction: { showAIAssistantSheet = true },
                                onRegenerate: { regenerateGhost(personaId: batch.personaId) },
                                onToggleEdit: { updateGhostBatch { $0.editing.toggle() } },
                                onUpdateOptionText: { idx, newText in
                                    updateGhostBatch { b in
                                        guard idx < b.options.count else { return }
                                        b.options[idx].text = newText
                                        if newText != b.options[idx].aiText {
                                            b.options[idx].zhStale = true
                                        }
                                    }
                                },
                                onUpdateEditHow: { idx, how in
                                    updateGhostBatch { b in
                                        guard idx < b.options.count else { return }
                                        b.options[idx].editHow = how
                                    }
                                },
                                onAIQuickEdit: { idx in runAIGhostQuickEdit(index: idx) },
                                onSendSelected: { sendSelectedGhostOption() },
                                onCancel: { appState.ghostBatchesByChat.removeValue(forKey: currentChat.compositeKey) }
                            )
                            .id("ai_ghost_anchor")
                            .padding(.top, 6)
                        }

                        Color.clear
                            .frame(height: 6)
                            .id("bottom_anchor")
                            .onAppear {
                                userDidScrollAway = false
                            }
                            .onDisappear {
                                if didInitialScroll {
                                    userDidScrollAway = true
                                }
                            }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                }
                .defaultScrollAnchor(.bottom)
                .scrollDismissesKeyboard(.interactively)
                .background(colorScheme == .dark ? WADeskTheme.chatCanvasDark : WADeskTheme.chatCanvasLight)
                .onChange(of: "\(messages.count)|\(messages.last?.id ?? "")") { _, _ in
                    if let anchorId = pendingScrollRestoreId {
                        pendingScrollRestoreId = nil
                        var tx = Transaction()
                        tx.disablesAnimations = true
                        withTransaction(tx) {
                            proxy.scrollTo(anchorId, anchor: .top)
                        }
                        return
                    }
                    let newTailId = messages.last?.id
                    if !didInitialScroll && !messages.isEmpty {
                        didInitialScroll = true
                        lastTailMessageId = newTailId
                        pinToBottomAfterInitialLoad(proxy: proxy)
                    } else if let newTailId, newTailId != lastTailMessageId {
                        lastTailMessageId = newTailId
                        withAnimation(.easeOut(duration: 0.2)) {
                            proxy.scrollTo("bottom_anchor", anchor: .bottom)
                        }
                    }
                }
                .onAppear {
                    if messages.isEmpty, let cached = appState.cachedMessagesState(for: currentChat.compositeKey, site: currentChat.site), !cached.messages.isEmpty {
                        allowAutoLoadOlder = false
                        userDidScrollAway = false
                        messages = cached.messages
                        hasMoreHistory = cached.hasMore
                        olderCursor = cached.nextCursor ?? cached.messages.first?.timestampMs
                        isLoading = false
                        didInitialScroll = true
                        lastTailMessageId = cached.messages.last?.id
                        pinToBottomAfterInitialLoad(proxy: proxy)
                    }
                }
                .onChange(of: pendingOutgoingMedia.count) { _, _ in
                    withAnimation(.easeOut(duration: 0.2)) {
                        proxy.scrollTo("bottom_anchor", anchor: .bottom)
                    }
                }
                .onChange(of: appState.ghostBatchesByChat[currentChat.compositeKey]?.id) { _, newId in
                    if newId != nil {
                        withAnimation(.easeOut(duration: 0.25)) {
                            proxy.scrollTo("ai_ghost_anchor", anchor: .bottom)
                        }
                    }
                }
                .onChange(of: activeSearchHitId) { _, hitId in
                    if let hitId {
                        withAnimation(.easeInOut(duration: 0.2)) {
                            proxy.scrollTo(hitId, anchor: .center)
                        }
                    }
                }
            }

            // Bottom area: either Multi-Select Action Bar OR Desktop-aligned Composer
            if isMsgSelectMode {
                multiSelectBottomBar
            } else {
                composerStack
            }
        }
        }
        .background(
            Color.clear
                .fullScreenCover(item: $focusedActionMessage) { activeMsg in
                    let resolvedMsg = messages.first(where: { $0.id == activeMsg.id }) ?? activeMsg
                    WhatsAppMessageActionOverlay(
                        message: resolvedMsg,
                        isGroup: currentChat.isGroup,
                        isLegacy: resolvedMsg.isLegacy(in: currentChat),
                        showTranslation: showTranslationsInStream,
                        showMoreEmojis: $showMoreEmojisInOverlay,
                        onDismiss: {
                            dismissActionOverlay()
                        },
                        onReact: { emoji in
                            react(to: resolvedMsg, emoji: emoji)
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            dismissActionOverlay()
                        },
                        onReply: {
                            dismissActionOverlay {
                                quotedMessage = resolvedMsg
                            }
                        },
                        onForward: {
                            dismissActionOverlay(delayForModal: true) {
                                forwardMessageIds = [resolvedMsg.id]
                                showForwardSheet = true
                            }
                        },
                        onCopyOriginal: {
                            UIPasteboard.general.string = resolvedMsg.text
                            dismissActionOverlay {
                                appState.showToast("已复制原文")
                            }
                        },
                        onCopyTranslation: {
                            UIPasteboard.general.string = resolvedMsg.translation
                            dismissActionOverlay {
                                appState.showToast("已复制译文")
                            }
                        },
                        onAddToNotes: {
                            dismissActionOverlay {
                                addMessageToCustomerNotes(resolvedMsg)
                            }
                        },
                        onTranslateSingle: {
                            dismissActionOverlay {
                                translateSingle(resolvedMsg)
                            }
                        },
                        onToggleStar: {
                            dismissActionOverlay {
                                toggleStarMessages([resolvedMsg.id])
                            }
                        },
                        onEnterMultiSelect: {
                            dismissActionOverlay {
                                isMsgSelectMode = true
                                selectedMsgIds = [resolvedMsg.id]
                            }
                        },
                        onEdit: {
                            dismissActionOverlay(delayForModal: true) {
                                editingMessage = resolvedMsg
                                editDraftText = resolvedMsg.text
                            }
                        },
                        onSaveMediaToPhotos: {
                            dismissActionOverlay {
                                saveMessageMediaToPhotos(resolvedMsg)
                            }
                        },
                        onShareMedia: {
                            dismissActionOverlay(delayForModal: true) {
                                shareMessageMedia(resolvedMsg)
                            }
                        },
                        onDelete: {
                            dismissActionOverlay(delayForModal: true) {
                                pendingDeleteIds = [resolvedMsg.id]
                                showDeleteDialog = true
                            }
                        }
                    )
                    .presentationBackground(.clear)
                }
        )
        .onDisappear {
            VoicePlaybackController.shared.stop()
        }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .toolbar {
            ToolbarItem(placement: .principal) {
                Button {
                    if currentChat.isGroup {
                        showGroupInfoSheet = true
                    } else {
                        showCustomerSheet = true
                    }
                } label: {
                    HStack(spacing: 8) {
                        ChatAvatarView(chat: currentChat, size: 32)
                        VStack(alignment: .leading, spacing: 1) {
                            HStack(spacing: 4) {
                                Text(currentChat.name)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(.primary)
                                    .lineLimit(1)
                                if !currentChat.tier.isEmpty && !currentChat.isGroup {
                                    CustomerRankBadgeView(tier: currentChat.tier, size: .xs)
                                }
                            }
                            Text(currentChat.isGroup ? "WhatsApp 群聊 · 点此查看成员与简介" : subtitleLine)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                    }
                }
                .buttonStyle(.plain)
            }

            ToolbarItemGroup(placement: .topBarTrailing) {
                // 1:1 Desktop: In-chat search
                Button {
                    withAnimation(.easeInOut(duration: 0.2)) {
                        showInChatSearch.toggle()
                        if !showInChatSearch {
                            inChatSearchQuery = ""
                            inChatSearchIndex = 0
                        }
                    }
                } label: {
                    Image(systemName: "magnifyingglass")
                        .foregroundStyle(showInChatSearch ? WADeskTheme.primaryBlue : .primary)
                }

                // Contact / Group Info + Tools menu
                Menu {
                    if currentChat.isGroup {
                        Button { showGroupInfoSheet = true } label: { Label("群信息与群成员", systemImage: "person.3") }
                    } else {
                        Button { showCustomerSheet = true } label: { Label("客户档案 / 信息 / 订单", systemImage: "person.text.rectangle") }
                        Button { showAssignGroups = true } label: { Label("客户分组", systemImage: "square.stack.3d.up") }
                        Button { showAssignTags = true } label: { Label("客户标签", systemImage: "tag") }
                    }
                    Button { showStarredSheet = true } label: {
                        let cnt = messages.filter { $0.starred && $0.status != "revoked" }.count
                        Label(cnt > 0 ? "星标消息 (\(cnt))" : "星标消息", systemImage: "star")
                    }
                    Button {
                        isMsgSelectMode.toggle()
                        selectedMsgIds.removeAll()
                    } label: {
                        Label(isMsgSelectMode ? "退出多选消息" : "多选消息", systemImage: "checkmark.circle")
                    }
                    if !currentChat.isGroup {
                        Divider()
                        Button { showArchiveSnapshotSheet = true } label: { Label("移入聊天记录", systemImage: "tray.and.arrow.down") }
                        Button {
                            appState.toggleStar(chatId: currentChat.compositeKey)
                        } label: {
                            Label(currentChat.star ? "取消特别关注" : "设为特别关注", systemImage: currentChat.star ? "heart.slash" : "heart")
                        }
                        Button {
                            appState.toggleArchived(chatId: currentChat.compositeKey)
                            appState.showToast(currentChat.archived ? "已归档聊天" : "已取消归档")
                        } label: {
                            Label(currentChat.archived ? "取消归档" : "归档聊天", systemImage: "archivebox")
                        }
                        Button(role: .destructive) {
                            let chatId = currentChat.chatId
                            let chatKey = currentChat.compositeKey
                            let targetSite = currentChat.site
                            let nextBlocked = !currentChat.blocked
                            appState.mockStore.toggleBlocked(chatId: chatKey)
                            appState.syncFromMockStore()
                            appState.runOnlineSync("拉黑状态") {
                                try await appState.api.patchCustomer(chatId: chatId, blocked: nextBlocked, site: targetSite)
                            }
                        } label: {
                            Label(currentChat.blocked ? "取消拉黑" : "拉黑联系人", systemImage: "hand.raised")
                        }
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                        .foregroundStyle(.primary)
                }
                .tint(.primary)
            }
        }
        .task {
            await loadMessages(force: false)
            appState.markChatRead(chatId: currentChat.compositeKey)
            if let prefill = appState.pendingComposerDraftByChat.removeValue(forKey: currentChat.compositeKey)
                ?? appState.pendingComposerDraftByChat.removeValue(forKey: currentChat.chatId),
               !prefill.isEmpty {
                draftText = prefill
                outboundPreview = nil
                appState.showToast("已带入内容至输入框，确认后发送")
            }
            consumePendingPosterMediaIfNeeded()
        }
        .onChange(of: appState.pendingPosterPhotoByChat[currentChat.compositeKey]?.id ?? appState.pendingPosterPhotoByChat[currentChat.chatId]?.id) { _, _ in
            consumePendingPosterMediaIfNeeded()
        }
        .onChange(of: appState.chatSyncSignal(for: currentChat.compositeKey)) { _, _ in
            Task {
                await loadMessages(force: true)
                if currentChat.unread > 0 {
                    appState.markChatRead(chatId: currentChat.compositeKey)
                }
            }
        }
        .onChange(of: appState.foregroundResumeNonce) { _, _ in
            Task {
                await loadMessages(force: true)
                if currentChat.unread > 0 {
                    appState.markChatRead(chatId: currentChat.compositeKey)
                }
            }
        }
        .onChange(of: "\(currentChat.lastMessageAt)|\(currentChat.lastMessageStatus)") { _, _ in
            Task {
                await loadMessages(force: true)
                if currentChat.unread > 0 {
                    appState.markChatRead(chatId: currentChat.chatId)
                }
            }
        }
        .onChange(of: draftText) { _, newVal in
            let trimmed = newVal.trimmingCharacters(in: .whitespacesAndNewlines)
            if let preview = outboundPreview, preview.sourceText != trimmed {
                outboundPreview = nil
            }
        }
        .sheet(isPresented: $showCustomerSheet) {
            CustomerCardSheet(chat: currentChat)
        }
        .sheet(isPresented: $showGroupInfoSheet) {
            GroupInfoSheet(chat: currentChat)
        }
        .sheet(isPresented: $showAssignGroups) {
            AssignCustomerGroupsSheet(chatIds: [currentChat.compositeKey], isManageOnly: false)
        }
        .sheet(isPresented: $showAssignTags) {
            AssignCustomerTagsSheet(chatIds: [currentChat.compositeKey])
        }
        .sheet(isPresented: $showAIAssistantSheet) {
            AIAssistantCommandSheet(
                chat: currentChat,
                initialDraft: draftText,
                onGenerate: { instruction, personaId, repName in
                    showAIAssistantSheet = false
                    // Mirror desktop: if draft was short (<300 chars) and used as instruction, clear composer!
                    if draftText.trimmingCharacters(in: .whitespacesAndNewlines).count <= 300 {
                        draftText = ""
                        outboundPreview = nil
                    }
                    launchAIGhostGeneration(instruction: instruction, personaId: personaId, repName: repName)
                }
            )
        }
        .sheet(isPresented: $showScriptsSheet) {
            // 1:1 Desktop: Scripts ALWAYS fill composer & bump useCount, NEVER auto-send!
            QuickScriptsSheet { script in
                let scriptId = script.id
                appState.mockStore.recordScriptUse(id: scriptId)
                appState.syncFromMockStore()
                appState.runOnlineSync("记录话术使用") {
                    try await appState.api.recordScriptUse(id: scriptId)
                }
                draftText = script.foreignText
                outboundPreview = nil
                showScriptsSheet = false
                appState.showToast("已填入输入框，请确认后发送")
            }
        }
        .sheet(isPresented: $showQuoteSheet) {
            // 1:1 Desktop fidelity-pricelist.js: Confirmed quotes ONLY populate composer (never send).
            CatalogQuoteFlowSheet(
                customer: currentChat,
                actionMode: .fillComposer { quoteText in
                    let trimmedBefore = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
                    draftText = trimmedBefore.isEmpty ? quoteText : "\(trimmedBefore)\n\(quoteText)"
                    outboundPreview = nil
                    showQuoteSheet = false
                    appState.showToast("报价已放入消息框，确认后再发送")
                }
            )
        }
        .sheet(item: $posterRequest) { req in
            OrderPosterSheet(
                request: req,
                onAttachToWhatsApp: { data, filename, _ in
                    stagePosterPhotoIntoPreview(data: data, filename: filename)
                }
            )
        }
        .sheet(isPresented: $showAttachmentSheet) {
            AttachmentActionSheet(
                onPickPhotos: { showPhotosPicker = true },
                onOpenCamera: { showCameraPicker = true },
                onPickFiles: { showFileImporter = true },
                onOpenMaterials: { showMaterialPicker = true }
            )
        }
        .sheet(isPresented: $showMaterialPicker) {
            MaterialLibraryPickerSheet { pickedMaterials in
                stagedMediaItems = pickedMaterials.map { mat in
                    StagedSendMedia(source: .material(mat), caption: mat.caption)
                }
                if !stagedMediaItems.isEmpty {
                    showMediaSendPreview = true
                }
            }
        }
        .photosPicker(
            isPresented: $showPhotosPicker,
            selection: $pickedPhotoItems,
            maxSelectionCount: 9,
            matching: .any(of: [.images, .videos])
        )
        .onChange(of: pickedPhotoItems) { _, newItems in
            guard !newItems.isEmpty else { return }
            let snapshot = newItems
            pickedPhotoItems = []
            Task {
                let loaded = await StagedMediaLoader.loadFromPhotosPicker(snapshot)
                if !loaded.isEmpty {
                    stagedMediaItems = loaded
                    showMediaSendPreview = true
                } else {
                    appState.showToast("未能读取所选相册媒体")
                }
            }
        }
        .fullScreenCover(isPresented: $showCameraPicker) {
            NativeCameraPicker(allowVideo: true) { result in
                showCameraPicker = false
                Task { @MainActor in
                    try? await Task.sleep(for: .milliseconds(220))
                    switch result {
                    case let .photo(img):
                        let sz = img.jpegData(compressionQuality: 0.8)?.count ?? 0
                        stagedMediaItems = [StagedSendMedia(source: .photo(img, fileName: "camera_\(Int(Date().timeIntervalSince1970)).jpg", byteHint: sz), caption: "")]
                        showMediaSendPreview = true
                    case let .video(url):
                        let meta = await MediaPreviewHelper.extractVideoPosterAndDuration(at: url)
                        let attrs = try? FileManager.default.attributesOfItem(atPath: url.path)
                        let sz = (attrs?[.size] as? NSNumber)?.intValue ?? 0
                        stagedMediaItems = [StagedSendMedia(source: .video(url, poster: meta.poster, duration: meta.duration, fileName: "camera_\(Int(Date().timeIntervalSince1970)).mp4", byteHint: sz), caption: "")]
                        showMediaSendPreview = true
                    }
                }
            } onCancel: {
                showCameraPicker = false
            }
            .ignoresSafeArea()
        }
        .fileImporter(
            isPresented: $showFileImporter,
            allowedContentTypes: [.pdf, .image, .movie, .data, .plainText, .commaSeparatedText, .zip],
            allowsMultipleSelection: true
        ) { result in
            if case let .success(urls) = result, !urls.isEmpty {
                Task {
                    let loaded = await StagedMediaLoader.loadFromImportedFiles(urls)
                    if !loaded.isEmpty {
                        stagedMediaItems = loaded
                        showMediaSendPreview = true
                    } else {
                        appState.showToast("未能读取所选文件")
                    }
                }
            }
        }
        .fullScreenCover(isPresented: $showMediaSendPreview) {
            MediaSendPreviewSheet(
                recipientName: currentChat.name,
                targetLanguage: targetLanguage,
                stagedItems: $stagedMediaItems,
                onSend: { items in
                    showMediaSendPreview = false
                    stagedMediaItems = []
                    dispatchStagedMedia(items)
                },
                onCancel: {
                    showMediaSendPreview = false
                    stagedMediaItems = []
                }
            )
        }
        .sheet(isPresented: $showForwardSheet) {
            ForwardPickerSheet(excludingChatId: currentChat.chatId) { targetIds in
                forwardSelectedMessages(ids: forwardMessageIds, to: targetIds)
                showForwardSheet = false
                isMsgSelectMode = false
                selectedMsgIds.removeAll()
            }
        }
        .sheet(isPresented: $showStarredSheet) {
            StarredMessagesSheet(
                chatName: currentChat.name,
                messages: messages.filter { $0.starred && $0.status != "revoked" }
            )
        }
        .sheet(isPresented: $showArchiveSnapshotSheet) {
            ArchiveChatSnapshotSheet(chat: currentChat, messageCount: messages.count)
        }
        .sheet(isPresented: $showSnoozeSheet) {
            SnoozeFollowupSheet(chat: currentChat, initialDate: snoozePresetDate ?? Date().addingTimeInterval(86400))
        }
        .sheet(item: $completeLoopTask) { task in
            CompleteFollowupLoopSheet(chat: currentChat, task: task)
        }
        .sheet(item: $editingMessage) { msg in
            NavigationStack {
                Form {
                    Section("编辑已发送消息") {
                        TextEditor(text: $editDraftText)
                            .frame(minHeight: 100)
                    }
                }
                .navigationTitle("编辑消息")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("取消") { editingMessage = nil } }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("保存") {
                            let clean = editDraftText.trimmingCharacters(in: .whitespacesAndNewlines)
                            if !clean.isEmpty { saveEditedMessage(msg, newText: clean) }
                            editingMessage = nil
                        }
                        .fontWeight(.semibold)
                    }
                }
            }
            .presentationDetents([.medium])
        }
        .confirmationDialog(
            deleteDialogTitle,
            isPresented: $showDeleteDialog,
            titleVisibility: .visible
        ) {
            let targets = pendingDeleteIds.compactMap { id in messages.first(where: { $0.id == id }) }
            let allLegacy = !targets.isEmpty && targets.allSatisfy { $0.isLegacy(in: currentChat) }
            let canRevokeAll = !targets.isEmpty && targets.allSatisfy { m in
                m.side == "out" && !m.isLegacy(in: currentChat) && !m.isHandoffDivider && m.status != "revoked"
            }
            if canRevokeAll {
                Button("为所有人删除（撤回）", role: .destructive) {
                    executeDelete(ids: pendingDeleteIds, everyone: true)
                }
            }
            Button(allLegacy ? "仅删除本地历史记录" : "为我删除", role: .destructive) {
                executeDelete(ids: pendingDeleteIds, everyone: false)
            }
            Button("取消", role: .cancel) { pendingDeleteIds = [] }
        } message: {
            let targets = pendingDeleteIds.compactMap { id in messages.first(where: { $0.id == id }) }
            if !targets.isEmpty && targets.allSatisfy({ $0.isLegacy(in: currentChat) }) {
                Text("旧号历史记录仅支持本地删除，不会影响 WhatsApp 服务器或对方聊天记录。")
            }
        }
        .fullScreenCover(item: $galleryPresentation) { pres in
            MediaGalleryViewer(
                items: pres.items,
                initialIndex: pres.initialIndex,
                onForwardChatMessage: { msg in
                    forwardMessageIds = [msg.id]
                    showForwardSheet = true
                }
            ) {
                galleryPresentation = nil
            }
        }
        .fullScreenCover(item: $videoPresentation) { pres in
            NativeVideoPlayerSheet(videoURL: pres.url) {
                videoPresentation = nil
            }
        }
        .sheet(item: $quickLookPresentation) { pres in
            NativeQuickLookPreview(fileURL: pres.url) {
                quickLookPresentation = nil
            }
            .ignoresSafeArea()
        }
        .sheet(item: $sharePresentation) { pres in
            SystemShareSheet(items: [pres.url])
        }
    }

    private var deleteDialogTitle: String {
        let targets = pendingDeleteIds.compactMap { id in messages.first(where: { $0.id == id }) }
        if !targets.isEmpty && targets.allSatisfy({ $0.isLegacy(in: currentChat) }) {
            return targets.count == 1 ? "删除旧号本地记录？" : "删除 \(targets.count) 条旧号本地记录？"
        }
        return "删除 \(pendingDeleteIds.count) 条消息？"
    }

    private func dismissActionOverlay(delayForModal: Bool = false, then action: (() -> Void)? = nil) {
        var tx = Transaction()
        tx.disablesAnimations = true
        withTransaction(tx) {
            focusedActionMessage = nil
            showMoreEmojisInOverlay = false
        }
        guard let action else { return }
        if delayForModal {
            Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(70))
                action()
            }
        } else {
            action()
        }
    }

    private var subtitleLine: String {
        let accPrefix: String? = {
            guard appState.isMultiSiteSession || appState.waAccounts.count > 1 else { return nil }
            if let acc = appState.waAccounts.first(where: { $0.accountKey == currentChat.accountKey }) {
                return appState.isMultiSiteSession && !currentChat.site.isEmpty
                    ? "[\(currentChat.site)] \(acc.displayLabel)"
                    : acc.displayLabel
            }
            return appState.isMultiSiteSession && !currentChat.site.isEmpty ? "[\(currentChat.site)]" : nil
        }()
        let parts = [
            accPrefix,
            currentChat.phone,
            currentChat.source.isEmpty ? nil : currentChat.source,
            targetLanguage.map { "译为\($0)" } ?? "发原文",
        ].compactMap { $0 }.filter { !$0.isEmpty }
        return parts.joined(separator: " · ")
    }

    // MARK: - 1:1 Desktop CRM Collaboration Strip (Mobile-Adapted)

    private var desktopCRMCollabStrip: some View {
        let h = currentHealth
        let isUrgent = h.overdue || h.recontact
        return VStack(spacing: 0) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 7) {
                    // Primary status pill (only shown when human created follow-up or closed — PRODUCT.md #1)
                    if let primary = h.primary {
                        Button {
                            appState.jumpToFollowupCenter(customerId: currentChat.customerId)
                        } label: {
                            HStack(spacing: 4) {
                                Circle()
                                    .fill(primaryColor(primary))
                                    .frame(width: 6, height: 6)
                                Text(primary.label)
                                    .font(.caption2.weight(.bold))
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 5)
                            .background(primaryColor(primary).opacity(0.14), in: Capsule())
                            .foregroundStyle(primaryColor(primary))
                        }
                        .buttonStyle(.plain)
                    }

                    // Snooze / Next Task actions (1:1 fidelity-lifecycle.js:2128-2142)
                    if let next = h.nextTask {
                        Button {
                            appState.jumpToFollowupCenter(customerId: currentChat.customerId)
                        } label: {
                            Text("\(h.overdue ? "已逾期：" : "跟进：")\(DesktopDateHelper.shortDueLabel(next.due))")
                                .font(.caption2.weight(.semibold))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 5)
                                .background((h.overdue ? WADeskTheme.dangerRed : WADeskTheme.primaryBlue).opacity(0.12), in: Capsule())
                                .foregroundStyle(h.overdue ? WADeskTheme.dangerRed : WADeskTheme.primaryBlue)
                        }
                        .buttonStyle(.plain)

                        Button {
                            let tmr = Calendar.current.date(byAdding: .day, value: 1, to: Date()) ?? Date().addingTimeInterval(86400)
                            let dueIso = DesktopDateHelper.isoString(tmr)
                            let chatId = currentChat.chatId
                            let chatKey = currentChat.compositeKey
                            let targetSite = currentChat.site
                            let taskId = next.id
                            appState.mockStore.snoozeFollowup(chatId: chatKey, dueIso: dueIso, title: next.title)
                            appState.syncFromMockStore()
                            appState.runOnlineSync("顺延跟进", refreshWorkspace: true) {
                                try await appState.api.patchCustomer(chatId: chatId, postponeTaskId: taskId, postponeDue: dueIso, site: targetSite)
                            }
                            appState.showToast("已顺延至明天")
                        } label: {
                            Text("顺延明天")
                                .font(.caption2.weight(.medium))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 5)
                                .background(Color(.secondarySystemBackground), in: Capsule())
                                .foregroundStyle(.primary)
                        }
                        .buttonStyle(.plain)

                        Button {
                            completeLoopTask = next
                        } label: {
                            Text("完成/结案")
                                .font(.caption2.weight(.semibold))
                                .padding(.horizontal, 9)
                                .padding(.vertical, 5)
                                .background(WADeskTheme.primaryBlue, in: Capsule())
                                .foregroundStyle(.white)
                        }
                        .buttonStyle(.plain)
                    } else if !h.closed {
                        Text("跟进:")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(.secondary)
                        quickSnoozeChip("明天", date: Date().addingTimeInterval(24 * 3600))
                        quickSnoozeChip("3天后", date: Date().addingTimeInterval(72 * 3600))
                        quickSnoozeChip("下周一", date: DesktopDateHelper.nextMonday())
                        quickSnoozeChip("选日期", date: Date().addingTimeInterval(24 * 3600), muted: true)
                    } else {
                        Button {
                            snoozePresetDate = Date().addingTimeInterval(24 * 3600)
                            showSnoozeSheet = true
                        } label: {
                            Label("重新跟进", systemImage: "arrow.counterclockwise")
                                .font(.caption2.weight(.semibold))
                                .padding(.horizontal, 9)
                                .padding(.vertical, 5)
                                .background(WADeskTheme.primaryBlue, in: Capsule())
                                .foregroundStyle(.white)
                        }
                        .buttonStyle(.plain)
                    }

                    // Desktop `无需回复` button when awaiting reply or recontact
                    if h.awaitingReply || h.recontact {
                        Button {
                            let chatId = currentChat.chatId
                            let chatKey = currentChat.compositeKey
                            let targetSite = currentChat.site
                            appState.mockStore.acknowledgeNoReplyNeeded(chatId: chatKey)
                            appState.syncFromMockStore()
                            appState.runOnlineSync("标记无需回复", refreshWorkspace: true) {
                                try await appState.api.patchCustomer(chatId: chatId, ackRecontact: true, site: targetSite)
                            }
                            appState.showToast("已标为「无需回复」，客户下次来信自动恢复提醒")
                        } label: {
                            Label("无需回复", systemImage: "checkmark")
                                .font(.caption2.weight(.semibold))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 5)
                                .background(WADeskTheme.warningAmber.opacity(0.16), in: Capsule())
                                .foregroundStyle(WADeskTheme.warningAmber)
                        }
                        .buttonStyle(.plain)
                    }

                    // Quick Group & Tag pills
                    Button {
                        showAssignGroups = true
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "square.stack.3d.up")
                                .font(.system(size: 10))
                            if let firstG = currentChat.groups.first.flatMap({ appState.mockStore.chatGroupDef(for: $0) }) {
                                Text(firstG.name)
                            } else {
                                Text("分组")
                            }
                        }
                        .font(.caption2.weight(.medium))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(Color(.secondarySystemBackground), in: Capsule())
                        .foregroundStyle(.primary)
                    }
                    .buttonStyle(.plain)

                    ForEach(currentChat.tags.prefix(3), id: \.self) { tid in
                        Button {
                            showAssignTags = true
                        } label: {
                            CustomerTagPillView(tagId: tid, compact: true)
                        }
                        .buttonStyle(.plain)
                    }

                    Button {
                        showAssignTags = true
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "tag")
                                .font(.system(size: 10))
                            Text(currentChat.tags.isEmpty ? "标签" : (currentChat.tags.count > 3 ? "+\(currentChat.tags.count - 3)" : "改标签"))
                        }
                        .font(.caption2.weight(.medium))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(Color(.secondarySystemBackground), in: Capsule())
                        .foregroundStyle(.primary)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
            }
            .background(isUrgent ? WADeskTheme.dangerRed.opacity(0.06) : Color(.systemBackground))
        }
    }

    private func quickSnoozeChip(_ label: String, date: Date, muted: Bool = false) -> some View {
        Button {
            snoozePresetDate = date
            showSnoozeSheet = true
        } label: {
            Text(label)
                .font(.caption2.weight(.medium))
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .background(muted ? Color(.tertiarySystemFill) : Color(.secondarySystemBackground), in: Capsule())
                .foregroundStyle(muted ? .secondary : .primary)
        }
        .buttonStyle(.plain)
    }

    private func primaryColor(_ key: EngagementPrimaryKey) -> Color {
        switch key {
        case .recontact, .overdue: return WADeskTheme.dangerRed
        case .reply: return WADeskTheme.warningAmber
        case .healthy: return WADeskTheme.waGreen
        case .closed: return .secondary
        }
    }

    // MARK: - In-Chat Search Bar

    private var inChatSearchBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.caption)
                .foregroundStyle(.secondary)
            TextField("在当前会话中搜索消息…", text: $inChatSearchQuery)
                .font(.subheadline)
                .textInputAutocapitalization(.never)
                .onChange(of: inChatSearchQuery) { _, _ in inChatSearchIndex = 0 }
            if !searchMatchIds.isEmpty {
                Text("\(min(inChatSearchIndex + 1, searchMatchIds.count)) / \(searchMatchIds.count)")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(.secondary)
                Button {
                    inChatSearchIndex = (inChatSearchIndex - 1 + searchMatchIds.count) % searchMatchIds.count
                } label: { Image(systemName: "chevron.up").font(.caption.bold()) }
                Button {
                    inChatSearchIndex = (inChatSearchIndex + 1) % searchMatchIds.count
                } label: { Image(systemName: "chevron.down").font(.caption.bold()) }
            }
            Button {
                showInChatSearch = false
                inChatSearchQuery = ""
            } label: {
                Image(systemName: "xmark.circle.fill")
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(Color(.secondarySystemBackground))
    }

    // MARK: - Multi-Select Message Bottom Bar (1:1 Desktop openwaMsgSelectBarHTML)

    private var multiSelectBottomBar: some View {
        HStack(spacing: 12) {
            Button {
                isMsgSelectMode = false
                selectedMsgIds.removeAll()
            } label: {
                Image(systemName: "xmark")
                    .font(.body.weight(.semibold))
            }
            Text("已选 \(selectedMsgIds.count) 项")
                .font(.subheadline.weight(.semibold).monospacedDigit())
            Spacer()
            Button {
                toggleStarMessages(Array(selectedMsgIds))
                isMsgSelectMode = false
                selectedMsgIds.removeAll()
            } label: {
                Image(systemName: "star")
            }
            .disabled(selectedMsgIds.isEmpty)

            Button {
                let text = messages
                    .filter { selectedMsgIds.contains($0.id) && !$0.text.isEmpty }
                    .map(\.text)
                    .joined(separator: "\n\n")
                if !text.isEmpty {
                    UIPasteboard.general.string = text
                    appState.showToast("已复制 \(selectedMsgIds.count) 条消息")
                }
                isMsgSelectMode = false
                selectedMsgIds.removeAll()
            } label: {
                Image(systemName: "doc.on.doc")
            }
            .disabled(selectedMsgIds.isEmpty)

            Button(role: .destructive) {
                pendingDeleteIds = Array(selectedMsgIds)
                showDeleteDialog = true
            } label: {
                Image(systemName: "trash")
            }
            .disabled(selectedMsgIds.isEmpty)

            Button {
                forwardMessageIds = Array(selectedMsgIds)
                showForwardSheet = true
            } label: {
                Label("转发", systemImage: "arrowshape.turn.up.right.fill")
                    .font(.caption.weight(.semibold))
            }
            .buttonStyle(.borderedProminent)
            .tint(WADeskTheme.primaryBlue)
            .controlSize(.small)
            .disabled(selectedMsgIds.isEmpty)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(.bar)
    }

    // MARK: - Two-Stage Send Guard Composer (1:1 fidelity-ai.js)

    private var composerStack: some View {
        VStack(spacing: 0) {
            Divider().opacity(0.5)

            if let quoted = quotedMessage {
                HStack(spacing: 8) {
                    RoundedRectangle(cornerRadius: 2)
                        .fill(WADeskTheme.waGreen)
                        .frame(width: 3, height: 28)
                    VStack(alignment: .leading, spacing: 1) {
                        Text("回复 \(quoted.side == "out" ? "我" : (quoted.senderName.isEmpty ? currentChat.name : quoted.senderName))")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(WADeskTheme.waGreen)
                        Text(quoted.text.isEmpty ? "[媒体消息]" : quoted.text)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    Spacer()
                    Button { quotedMessage = nil } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(.secondary)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(Color(.secondarySystemBackground))
            }

            // 1:1 Desktop Translation Preview Banner (above composer!)
            if let preview = outboundPreview {
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Label(preview.originLabel, systemImage: "shield.checkered")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(WADeskTheme.primaryBlue)
                        Spacer()
                        Button("改发原文") {
                            let raw = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
                            outboundPreview = nil
                            if !raw.isEmpty {
                                Task { await dispatchOutgoing(text: raw, chineseBackTranslation: "") }
                            }
                        }
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)

                        Button { outboundPreview = nil } label: {
                            Image(systemName: "xmark.circle.fill")
                                .foregroundStyle(.secondary)
                        }
                    }

                    Text(preview.foreignText)
                        .font(.subheadline)
                        .foregroundStyle(.primary)
                        .frame(maxWidth: .infinity, alignment: .leading)

                    HStack {
                        Text("原文：\(preview.backTranslation)")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                        Spacer()
                        Text("再点右侧「发译文」发出")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(WADeskTheme.waGreen)
                    }
                }
                .padding(10)
                .background(WADeskTheme.primaryBlue.opacity(0.08))
                .overlay(alignment: .leading) {
                    Rectangle().fill(WADeskTheme.primaryBlue).frame(width: 3)
                }
            }

            // Compact Desktop-Aligned Copilot & Language Strip
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 7) {
                    // Per-customer target language selector
                    Menu {
                        ForEach(DesktopBusinessCatalog.customerLanguages, id: \.id) { lang in
                            Button {
                                let chatId = currentChat.chatId
                                let chatKey = currentChat.compositeKey
                                let targetSite = currentChat.site
                                let langId = lang.id
                                appState.mockStore.updateChatProfile(chatId: chatKey, language: langId)
                                appState.syncFromMockStore()
                                outboundPreview = nil
                                appState.runOnlineSync("客户翻译语种") {
                                    try await appState.api.patchCustomer(chatId: chatId, language: langId, site: targetSite)
                                }
                            } label: {
                                Label(lang.label, systemImage: currentChat.language == lang.id ? "checkmark" : "globe")
                            }
                        }
                    } label: {
                        HStack(spacing: 3) {
                            Image(systemName: "globe")
                                .font(.caption2)
                            Text(shortLanguageBadge)
                                .font(.caption2.weight(.semibold))
                            Image(systemName: "chevron.down")
                                .font(.system(size: 8))
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(Color(.tertiarySystemFill), in: Capsule())
                        .foregroundStyle(.primary)
                    }

                    // Send Guard toggle pill (1:1 desktop aiGuardHTML)
                    if targetLanguage != nil {
                        Button {
                            appState.sendGuardEnabled.toggle()
                            outboundPreview = nil
                            appState.showToast(appState.sendGuardEnabled ? "发送保护已开启：中文将先译后发" : "发送保护已关闭：按原文直接发送")
                        } label: {
                            HStack(spacing: 3) {
                                Image(systemName: appState.sendGuardEnabled ? "checkmark.shield.fill" : "shield.slash")
                                    .font(.caption2)
                                Text(appState.sendGuardEnabled ? "保护开" : "保护关")
                                    .font(.caption2.weight(.semibold))
                            }
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .background(appState.sendGuardEnabled ? WADeskTheme.waGreen.opacity(0.15) : Color(.tertiarySystemFill), in: Capsule())
                            .foregroundStyle(appState.sendGuardEnabled ? WADeskTheme.waGreen : .secondary)
                        }
                        .buttonStyle(.plain)
                    }

                    // AI Assistant (1:1 Desktop aiRewriteButton -> opens command modal -> renders inline ghost bubbles)
                    Button {
                        showAIAssistantSheet = true
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "sparkles")
                                .font(.caption2.weight(.semibold))
                            Text("AI 助手")
                                .font(.caption2.weight(.semibold))
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(WADeskTheme.primaryBlue.opacity(0.12), in: Capsule())
                        .foregroundStyle(WADeskTheme.primaryBlue)
                    }
                    .buttonStyle(.plain)

                    // Explicit Translate Draft button
                    if targetLanguage != nil {
                        Button {
                            Task { await translateCurrentDraftToPreview() }
                        } label: {
                            HStack(spacing: 3) {
                                if isTranslating {
                                    ProgressView().controlSize(.mini)
                                } else {
                                    Image(systemName: "character.bubble")
                                        .font(.caption2)
                                }
                                Text(isTranslating ? "翻译中" : "翻译")
                                    .font(.caption2.weight(.semibold))
                            }
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .background(Color(.tertiarySystemFill), in: Capsule())
                            .foregroundStyle(.primary)
                        }
                        .buttonStyle(.plain)
                        .disabled(draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isTranslating)
                    }

                    composerToolChip(icon: "text.bubble", title: "话术") { showScriptsSheet = true }
                    composerToolChip(icon: "doc.plaintext", title: "价格表") { showQuoteSheet = true }
                    composerToolChip(icon: "photo.on.rectangle", title: "素材") { showMaterialPicker = true }
                    if !currentChat.isGroup {
                        composerToolChip(icon: "doc.richtext", title: "履约图") {
                            openOrderPosterFromChat()
                        }
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
            }
            .background(Color(.systemBackground))

            // Main input bar
            HStack(alignment: .bottom, spacing: 8) {
                Button {
                    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
                    showAttachmentSheet = true
                } label: {
                    Image(systemName: "plus.circle.fill")
                        .font(.system(size: 28))
                        .foregroundStyle(.secondary)
                }
                .padding(.bottom, 3)

                TextField(composerPlaceholder, text: $draftText, axis: .vertical)
                    .lineLimit(1 ... 5)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                    .onSubmit {
                        Task { await handlePrimarySendTap() }
                    }

                Button {
                    Task { await handlePrimarySendTap() }
                } label: {
                    if isSending || isTranslating {
                        ProgressView()
                            .tint(.white)
                            .frame(width: 36, height: 36)
                            .background(WADeskTheme.waGreen, in: Circle())
                    } else if !sendButtonLabel.isEmpty {
                        Text(sendButtonLabel)
                            .font(.caption.weight(.bold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 12)
                            .frame(height: 36)
                            .background(WADeskTheme.primaryBlue, in: Capsule())
                    } else {
                        Image(systemName: "arrow.up.circle.fill")
                            .font(.system(size: 34))
                            .foregroundStyle(canTapSend ? WADeskTheme.waGreen : Color.gray.opacity(0.4))
                    }
                }
                .disabled(!canTapSend || isSending || isTranslating || currentChat.blocked)
                .padding(.bottom, 1)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(.bar)
        }
    }

    private var shortLanguageBadge: String {
        guard let lang = targetLanguage else { return "发原文" }
        if lang.contains("波多黎各") { return "西语(PR)" }
        if lang.contains("墨西哥") { return "西语(MX)" }
        if lang.contains("西") { return "西语" }
        return lang
    }

    private var composerPlaceholder: String {
        if sendGuardActiveForChat {
            return "输入中文，点发送先译为\(shortLanguageBadge)…"
        }
        return "输入消息…"
    }

    private var canTapSend: Bool {
        !draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || outboundPreview != nil
    }

    private func composerToolChip(icon: String, title: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 3) {
                Image(systemName: icon).font(.caption2)
                Text(title).font(.caption2.weight(.medium))
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .background(Color(.tertiarySystemFill), in: Capsule())
            .foregroundStyle(.primary)
        }
        .buttonStyle(.plain)
    }

    // MARK: - Core Two-Stage Send Guard Logic (1:1 fidelity-ai.js:594-603)

    private func handlePrimarySendTap() async {
        let trimmed = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || outboundPreview != nil else { return }

        // Stage 2: Preview already exists for current draft -> SEND TRANSLATION NOW!
        if let preview = outboundPreview, preview.sourceText == trimmed || trimmed.isEmpty {
            await dispatchOutgoing(text: preview.foreignText, chineseBackTranslation: preview.backTranslation)
            return
        }

        // Stage 1: Send Guard intercept check -> DO NOT SEND raw Chinese; translate into preview first!
        if SendGuardRules.requiresTranslationBeforeSend(
            text: trimmed,
            sendGuardEnabled: appState.sendGuardEnabled,
            targetLanguage: targetLanguage,
            existingPreviewSource: outboundPreview?.sourceText
        ) {
            await translateCurrentDraftToPreview()
            return
        }

        // Neutral or already in target language or sendGuard OFF -> send directly
        await dispatchOutgoing(text: trimmed, chineseBackTranslation: "")
    }

    private func translateCurrentDraftToPreview() async {
        let trimmed = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let lang = targetLanguage else { return }
        isTranslating = true
        defer { isTranslating = false }

        do {
            let ctx = messages
                .filter { !$0.isHandoffDivider && $0.status != "revoked" }
                .suffix(6)
                .map { ["from": $0.side == "out" ? "me" : "customer", "text": String($0.text.prefix(300))] }
            let translated = try await appState.api.translateOutboundReply(trimmed, to: lang, context: ctx)
            outboundPreview = OutboundTranslationPreview(
                sourceText: trimmed,
                targetLanguage: lang,
                foreignText: translated,
                backTranslation: trimmed,
                originLabel: "发送保护 · 译为\(lang)"
            )
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            appState.showToast("已译为\(lang)，确认后再点「发译文」发出")
        } catch {
            errorText = "未能取得译文，消息未发送：\(error.localizedDescription)"
        }
    }

    private func dispatchOutgoing(text: String, chineseBackTranslation: String) async {
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        isSending = true
        errorText = nil
        let replyTarget = quotedMessage
        // Desktop rule: any active send auto-cancels open AI ghost candidates!
        appState.ghostBatchesByChat.removeValue(forKey: currentChat.compositeKey)
        appState.ghostBatchesByChat.removeValue(forKey: currentChat.chatId)
        defer { isSending = false }

        do {
            try await appState.api.sendMessage(
                account: currentChat.account,
                to: currentChat.chatId,
                text: clean,
                quotedMessageId: replyTarget?.waId.isEmpty == false ? replyTarget?.waId : replyTarget?.id,
                site: currentChat.site
            )
            draftText = ""
            outboundPreview = nil
            quotedMessage = nil
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            await loadMessages()
            await appState.refreshAllChats()
        } catch {
            errorText = error.localizedDescription
        }
    }

    // MARK: - AI Ghost Candidate Actions (1:1 fidelity-ai.js:1304-1500)

    private func launchAIGhostGeneration(instruction: String, personaId: String, repName: String) {
        let lang = targetLanguage ?? "英语"
        let pName = personaId == "none" ? "" : (appState.mockStore.personas.first(where: { $0.id == personaId })?.name ?? "")
        let loadingBatch = AIGhostBatch(
            id: UUID(),
            chatId: currentChat.chatId,
            loading: true,
            error: "",
            personaId: personaId,
            personaName: pName,
            targetLang: lang,
            instruction: instruction,
            analysis: "",
            options: [],
            selectedIndex: 0,
            editing: false,
            editPending: false,
            sending: false,
            hasNewInbound: false
        )
        let chatKey = currentChat.compositeKey
        appState.ghostBatchesByChat[chatKey] = loadingBatch

        Task {
            do {
                let rawPersonaText = appState.mockStore.personas.first(where: { $0.id == personaId })?.text ?? ""
                let personaText = repName.isEmpty ? rawPersonaText : "\(rawPersonaText)\n对外英文名：\(repName)"
                let ctx = messages
                    .filter { !$0.isHandoffDivider && $0.status != "revoked" }
                    .suffix(20)
                    .map { ["from": $0.side == "out" ? "me" : "customer", "text": String($0.text.prefix(500))] }
                let res = try await appState.api.generateAICandidates(
                    text: "",
                    instruction: instruction,
                    targetLanguage: lang,
                    persona: personaText,
                    context: ctx,
                    notes: appState.mockStore.customerProfile(for: chatKey)?.notes ?? ""
                )
                appState.ghostBatchesByChat[chatKey] = AIGhostBatch(
                    id: UUID(),
                    chatId: currentChat.chatId,
                    loading: false,
                    error: res.options.isEmpty ? "未能生成候选回复，请重试。" : "",
                    personaId: personaId,
                    personaName: pName,
                    targetLang: lang,
                    instruction: instruction,
                    analysis: res.analysis,
                    options: res.options,
                    selectedIndex: 0,
                    editing: false,
                    editPending: false,
                    sending: false,
                    hasNewInbound: false
                )
            } catch {
                updateGhostBatch {
                    $0.loading = false
                    $0.error = error.localizedDescription
                }
            }
        }
    }

    private func regenerateGhost(personaId: String) {
        guard let batch = appState.ghostBatchesByChat[currentChat.compositeKey] else { return }
        let rep = appState.mockStore.repNamesByAccount[currentChat.accountKey]
            ?? appState.mockStore.repNamesByAccount[currentChat.account]
            ?? ""
        launchAIGhostGeneration(instruction: batch.instruction, personaId: personaId, repName: rep)
    }

    private func runAIGhostQuickEdit(index: Int) {
        guard let batch = appState.ghostBatchesByChat[currentChat.compositeKey], index < batch.options.count else { return }
        let currentOpt = batch.options[index]
        let how = currentOpt.editHow.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !how.isEmpty else { return }
        let lang = batch.targetLang
        let personaText = appState.mockStore.personas.first(where: { $0.id == batch.personaId })?.text ?? ""
        let ctx = messages
            .filter { !$0.isHandoffDivider && $0.status != "revoked" }
            .suffix(12)
            .map { ["from": $0.side == "out" ? "me" : "customer", "text": String($0.text.prefix(300))] }
        let notes = appState.mockStore.customerProfile(for: currentChat.compositeKey)?.notes ?? ""
        updateGhostBatch { $0.editPending = true }
        Task {
            do {
                let res = try await appState.api.generateAICandidates(
                    text: currentOpt.text,
                    instruction: how,
                    targetLanguage: lang,
                    persona: personaText,
                    context: ctx,
                    notes: notes
                )
                updateGhostBatch { b in
                    b.editPending = false
                    if let first = res.options.first, index < b.options.count {
                        var next = b.options[index]
                        next.text = first.text
                        next.preview = first.preview
                        next.zhStale = false
                        next.editHow = ""
                        b.options[index] = next
                    }
                }
            } catch {
                updateGhostBatch { $0.editPending = false }
                appState.showToast("AI 微调失败：\(error.localizedDescription)")
            }
        }
    }

    private func sendSelectedGhostOption() {
        guard let batch = appState.ghostBatchesByChat[currentChat.compositeKey],
              batch.selectedIndex < batch.options.count else { return }
        let chosen = batch.options[batch.selectedIndex]
        Task {
            await dispatchOutgoing(
                text: chosen.text,
                chineseBackTranslation: chosen.zhStale ? "" : chosen.preview
            )
        }
    }

    private func updateGhostBatch(_ mutate: (inout AIGhostBatch) -> Void) {
        guard var batch = appState.ghostBatchesByChat[currentChat.compositeKey] else { return }
        mutate(&batch)
        appState.ghostBatchesByChat[currentChat.compositeKey] = batch
    }

    // MARK: - Other Message Actions

    private func shouldShowDayDivider(at index: Int) -> Bool {
        guard index > 0 else { return true }
        let prev = Date(timeIntervalSince1970: Double(messages[index - 1].timestampMs) / 1000.0)
        let curr = Date(timeIntervalSince1970: Double(messages[index].timestampMs) / 1000.0)
        return !Calendar.current.isDate(prev, inSameDayAs: curr)
    }

    private func toggleMsgSelected(_ msg: ChatMessage) {
        guard !msg.isHandoffDivider, msg.status != "revoked" else { return }
        if selectedMsgIds.contains(msg.id) {
            selectedMsgIds.remove(msg.id)
        } else if selectedMsgIds.count < 30 {
            selectedMsgIds.insert(msg.id)
        }
    }

    private func pinToBottomAfterInitialLoad(proxy: ScrollViewProxy) {
        allowAutoLoadOlder = false
        let jumpInstant: @MainActor () -> Void = {
            var tx = Transaction()
            tx.disablesAnimations = true
            withTransaction(tx) {
                proxy.scrollTo("bottom_anchor", anchor: .bottom)
            }
        }
        jumpInstant()
        Task { @MainActor in
            // Re-anchor once after LazyVStack finishes measuring bottom bubbles/thumbnails
            try? await Task.sleep(for: .milliseconds(80))
            if !userDidScrollAway && pendingScrollRestoreId == nil {
                jumpInstant()
            }
            try? await Task.sleep(for: .milliseconds(220))
            if !userDidScrollAway && pendingScrollRestoreId == nil {
                jumpInstant()
            }
            // Arm top-edge older history auto-loader ONLY after bottom position has fully settled
            try? await Task.sleep(for: .milliseconds(350))
            allowAutoLoadOlder = true
        }
    }

    private func loadMessages(force: Bool = true) async {
        let chatId = currentChat.chatId
        let chatKey = currentChat.compositeKey
        let targetSite = currentChat.site
        let cached = appState.cachedMessagesState(for: chatKey, site: targetSite)

        // 1. Instant 0ms L1/L2 cache display (never blank out or show spinner if cached messages exist!)
        if messages.isEmpty, let cached, !cached.messages.isEmpty {
            messages = cached.messages
            hasMoreHistory = cached.hasMore
            olderCursor = cached.nextCursor ?? cached.messages.first?.timestampMs
            isLoading = false
        }

        // 2. Freshness guard: skip network completely when cache is already synced with latest seq & timestamp
        if !force && !appState.shouldRevalidateChat(currentChat, cached: cached) {
            isLoading = false
            return
        }

        // 3. Only display loading spinner on true cold cache miss (empty screen)
        if messages.isEmpty {
            isLoading = true
        }
        defer { isLoading = false }
        do {
            let res = try await appState.api.fetchMessages(chatId: chatId, limit: 60, site: targetSite)
            let merged = WorkspaceSnapshotCache.mergeLatestMessages(
                cached: messages.isEmpty ? (cached?.messages ?? []) : messages,
                freshLatest: res.messages
            )
            let mergedHasMore = hasMoreHistory || (cached?.hasMore ?? false) || res.hasMore
            let earliestTs = merged.first(where: { $0.timestampMs > 0 })?.timestampMs
            let nextCur = mergedHasMore ? (earliestTs ?? res.nextCursor) : nil

            messages = merged
            hasMoreHistory = mergedHasMore
            olderCursor = nextCur
            errorText = nil

            appState.storeChatMessages(
                chatId: chatKey,
                site: targetSite,
                messages: merged,
                hasMore: mergedHasMore,
                nextCursor: nextCur,
                syncedEventSeq: max(appState.cursorsBySite[targetSite] ?? appState.lastEventSeq, res.lastEventSeq),
                lastKnownMessageAt: max(currentChat.lastMessageAt, res.chat.lastMessageAt)
            )
        } catch {
            if messages.isEmpty {
                errorText = error.localizedDescription
            }
        }
    }

    private func loadOlderMessages() async {
        guard hasMoreHistory, !isLoadingOlder else { return }
        let cursor = olderCursor ?? messages.first(where: { $0.timestampMs > 0 })?.timestampMs
        guard let beforeTs = cursor, beforeTs > 0 else {
            hasMoreHistory = false
            return
        }
        isLoadingOlder = true
        defer { isLoadingOlder = false }
        let anchorId = messages.first?.id
        let targetSite = currentChat.site
        do {
            let res = try await appState.api.fetchMessages(chatId: currentChat.chatId, limit: 60, before: beforeTs, site: targetSite)
            guard !res.messages.isEmpty else {
                hasMoreHistory = false
                olderCursor = nil
                return
            }
            let merged = WorkspaceSnapshotCache.mergeOlderMessages(existing: messages, olderPage: res.messages)
            pendingScrollRestoreId = anchorId
            messages = merged
            hasMoreHistory = res.hasMore
            olderCursor = res.hasMore ? (res.nextCursor ?? res.messages.first(where: { $0.timestampMs > 0 })?.timestampMs) : nil

            appState.storeChatMessages(
                chatId: currentChat.compositeKey,
                site: targetSite,
                messages: merged,
                hasMore: hasMoreHistory,
                nextCursor: olderCursor,
                syncedEventSeq: max(appState.cursorsBySite[targetSite] ?? appState.lastEventSeq, res.lastEventSeq),
                lastKnownMessageAt: currentChat.lastMessageAt
            )
        } catch {
            appState.showToast("加载更早消息失败：\(error.localizedDescription)")
        }
    }

    private func openMediaGallery(startingAt target: ChatMessage) {
        let visualMsgs = messages.filter { m in
            guard !m.isHandoffDivider, m.status != "revoked" else { return false }
            let kind = (m.media?.kind.lowercased() ?? m.type.lowercased())
            return kind == "image" || kind == "sticker" || kind == "video"
        }
        let items = visualMsgs.map { GalleryMediaItem.fromChatMessage($0, chatName: currentChat.name, activeAccount: currentChat.account) }
        guard !items.isEmpty else { return }
        let startIdx = items.firstIndex(where: { $0.id == target.id }) ?? 0
        galleryPresentation = MediaGalleryPresentation(items: items, initialIndex: startIdx)
    }

    private func openOrderPosterFromChat() {
        let key = appState.customer360CacheKey(chat: currentChat)
        let cached360 = appState.cachedCustomer360(key: key)
        let latestOrd = cached360?.orders.first(where: \.supportsFulfillmentPoster)
        let resolvedCid = appState.findCRMCustomerId(forChat: currentChat)
        posterRequest = OrderPosterRequest(
            omsOrderId: latestOrd?.omsOrderId ?? "",
            orderNo: latestOrd?.orderNumber ?? "",
            customerId: resolvedCid,
            storeId: latestOrd?.storeId ?? "",
            phone: cached360?.primaryPhone ?? currentChat.phone,
            email: cached360?.primaryEmail ?? "",
            customerName: currentChat.name,
            preferredChatId: currentChat.chatId
        )
    }

    private func consumePendingPosterMediaIfNeeded() {
        guard let pending = appState.pendingPosterPhotoByChat.removeValue(forKey: currentChat.compositeKey)
            ?? appState.pendingPosterPhotoByChat.removeValue(forKey: currentChat.chatId) else { return }
        stagePosterPhotoIntoPreview(data: pending.data, filename: pending.filename)
    }

    private func stagePosterPhotoIntoPreview(data: Data, filename: String) {
        guard let img = UIImage(data: data) else {
            appState.showToast("履约图解码失败")
            return
        }
        stagedMediaItems = [StagedSendMedia(source: .photo(img, fileName: filename, byteHint: data.count), caption: "")]
        showMediaSendPreview = true
    }

    private func dispatchStagedMedia(_ items: [StagedSendMedia]) {
        guard !items.isEmpty else { return }
        var created: [PendingOutgoingMediaItem] = []
        for item in items {
            let cap = item.caption.trimmingCharacters(in: .whitespacesAndNewlines)
            let payload: PendingOutgoingMediaItem.Payload
            switch item.source {
            case let .photo(img, fileName, _):
                payload = .photo(img, fileName: fileName)
            case let .video(url, poster, duration, fileName, _):
                payload = .video(url, poster: poster, duration: duration, fileName: fileName)
            case let .document(url, fileName, fileSize, mimeType):
                payload = .document(url, fileName: fileName, fileSize: fileSize, mimeType: mimeType)
            case let .material(mat):
                payload = .material(mat)
            }
            created.append(PendingOutgoingMediaItem(payload: payload, caption: cap))
        }
        pendingOutgoingMedia.append(contentsOf: created)
        Task {
            for item in created {
                await uploadPendingMediaItem(item)
            }
            await loadMessages()
            await appState.refreshAllChats()
        }
    }

    private func retryPendingMedia(_ id: UUID) {
        guard let idx = pendingOutgoingMedia.firstIndex(where: { $0.id == id }) else { return }
        pendingOutgoingMedia[idx].state = .uploading
        let target = pendingOutgoingMedia[idx]
        Task {
            await uploadPendingMediaItem(target)
            await loadMessages()
            await appState.refreshAllChats()
        }
    }

    private func uploadPendingMediaItem(_ item: PendingOutgoingMediaItem) async {
        let acc = currentChat.account
        let cid = currentChat.chatId
        let targetSite = currentChat.site
        let api = appState.api
        do {
            switch item.payload {
            case let .photo(image, fileName):
                let prepared = await Task.detached(priority: .userInitiated) {
                    MediaTranscoder.prepareImage(image, preferredName: fileName)
                }.value
                guard let prepared else {
                    throw MobileAPIError.httpStatus(400, "图片编码失败")
                }
                try await api.sendFile(
                    account: acc,
                    to: cid,
                    fileName: prepared.fileName,
                    mimeType: prepared.mimeType,
                    bytes: prepared.data,
                    caption: item.caption,
                    site: targetSite
                )

            case let .video(url, _, _, fileName):
                let prepared = try await MediaTranscoder.prepareVideo(sourceURL: url, preferredName: fileName)
                try await api.sendFile(
                    account: acc,
                    to: cid,
                    fileName: prepared.fileName,
                    mimeType: prepared.mimeType,
                    bytes: prepared.data,
                    caption: item.caption,
                    site: targetSite
                )

            case let .document(url, fileName, _, mimeType):
                let data = try Data(contentsOf: url)
                guard !data.isEmpty else { throw MobileAPIError.httpStatus(400, "文件为空") }
                guard data.count <= MediaTranscoder.maxUploadBytes + 1024 * 1024 else {
                    throw MobileAPIError.httpStatus(413, "文件超过 16 MB 上限")
                }
                try await api.sendFile(
                    account: acc,
                    to: cid,
                    fileName: fileName,
                    mimeType: mimeType,
                    bytes: data,
                    caption: item.caption,
                    site: targetSite
                )

            case let .material(mat):
                try await api.sendMaterial(account: acc, to: cid, materialId: mat.id, caption: item.caption, site: targetSite)
            }
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            pendingOutgoingMedia.removeAll { $0.id == item.id }
        } catch {
            if let idx = pendingOutgoingMedia.firstIndex(where: { $0.id == item.id }) {
                pendingOutgoingMedia[idx].state = .failed(error.localizedDescription)
            }
            appState.showToast("媒体发送失败：\(error.localizedDescription)")
        }
    }

    private func saveMessageMediaToPhotos(_ msg: ChatMessage) {
        let kind = (msg.media?.kind.lowercased() ?? msg.type.lowercased())
        let waId = msg.waId.isEmpty ? msg.id : msg.waId
        let mediaAcc = msg.effectiveMediaAccount
        let mediaChat = msg.effectiveMediaChatId
        let msgSite = msg.site.isEmpty ? currentChat.site : msg.site
        let diskKey = "\(msg.mediaDiskKeyPrefix)_\(mediaAcc)_\(mediaChat)_\(waId)"
        let api = appState.api
        Task {
            do {
                let cached = try await MediaDiskCache.shared.fetchOrCache(
                    cacheKey: diskKey,
                    fallbackFileName: msg.media?.filename ?? "",
                    fallbackMime: msg.media?.mime ?? ""
                ) {
                    try await api.fetchChatMediaWithMeta(account: mediaAcc, chatId: mediaChat, messageId: waId, site: msgSite)
                }
                let result: PhotoLibrarySaver.SaveResult
                if kind == "video" {
                    result = await PhotoLibrarySaver.saveVideo(fileURL: cached.fileURL)
                } else {
                    let fallback = MediaPreviewHelper.loadFullResolutionImage(at: cached.fileURL)
                    result = await PhotoLibrarySaver.saveImage(fileURL: cached.fileURL, fallbackImage: fallback)
                }
                switch result {
                case .saved:
                    UINotificationFeedbackGenerator().notificationOccurred(.success)
                    appState.showToast(kind == "video" ? "视频已保存到相册" : "图片已保存到相册")
                case .denied:
                    appState.showToast("请在系统设置中开启相册写入权限")
                case let .failed(err):
                    appState.showToast("保存失败：\(err)")
                }
            } catch {
                appState.showToast("媒体下载失败：\(error.localizedDescription)")
            }
        }
    }

    private func shareMessageMedia(_ msg: ChatMessage) {
        let waId = msg.waId.isEmpty ? msg.id : msg.waId
        let mediaAcc = msg.effectiveMediaAccount
        let mediaChat = msg.effectiveMediaChatId
        let msgSite = msg.site.isEmpty ? currentChat.site : msg.site
        let diskKey = "\(msg.mediaDiskKeyPrefix)_\(mediaAcc)_\(mediaChat)_\(waId)"
        let api = appState.api
        Task {
            do {
                let cached = try await MediaDiskCache.shared.fetchOrCache(
                    cacheKey: diskKey,
                    fallbackFileName: msg.media?.filename ?? "",
                    fallbackMime: msg.media?.mime ?? ""
                ) {
                    try await api.fetchChatMediaWithMeta(account: mediaAcc, chatId: mediaChat, messageId: waId, site: msgSite)
                }
                let shareable = await MediaDiskCache.shared.exportShareableCopy(of: cached, displayName: msg.media?.filename ?? cached.fileName)
                sharePresentation = MediaFilePresentation(url: shareable)
            } catch {
                appState.showToast("文件准备失败：\(error.localizedDescription)")
            }
        }
    }

    private func addMessageToCustomerNotes(_ msg: ChatMessage) {
        let snippet = msg.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !snippet.isEmpty else {
            appState.showToast("这条消息没有可添加到备注的文字内容")
            return
        }
        let cid = currentChat.chatId
        let chatKey = currentChat.compositeKey
        let targetSite = currentChat.site
        let prev = appState.mockStore.customerProfile(for: chatKey)?.notes ?? ""
        let nextNotes = prev.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? snippet : "\(prev)\n\(snippet)"
        appState.mockStore.updateChatProfile(chatId: chatKey, notes: nextNotes)
        appState.syncFromMockStore()
        let summary = snippet.count > 40 ? "\(snippet.prefix(40))…" : snippet
        appState.runOnlineSync("添加到客户备注") {
            try await appState.api.patchCustomer(
                chatId: cid,
                notes: nextNotes,
                activityText: "将消息加入客户备注：\(summary)",
                activityCategory: "profile",
                site: targetSite
            )
        }
        appState.showToast("已将文字添加到客户备注")
    }

    private func react(to msg: ChatMessage, emoji: String) {
        let targetSite = currentChat.site
        Task {
            try? await appState.api.sendReaction(account: currentChat.account, chatId: currentChat.chatId, messageId: msg.waId.isEmpty ? msg.id : msg.waId, emoji: emoji, site: targetSite)
            await loadMessages()
        }
    }

    private func toggleStarMessages(_ ids: [String]) {
        let liveTargets = ids.compactMap { id in messages.first(where: { $0.id == id && !$0.isLegacy(in: currentChat) && !$0.isHandoffDivider }) }
        guard !liveTargets.isEmpty else {
            appState.showToast("旧号历史记录仅支持本地操作，不支持星标")
            return
        }
        let targetSite = currentChat.site
        Task {
            for m in liveTargets {
                try? await appState.api.setMessageStarred(account: currentChat.account, chatId: currentChat.chatId, messageId: m.waId.isEmpty ? m.id : m.waId, starred: !m.starred, site: targetSite)
            }
            appState.showToast("已更新星标消息")
            await loadMessages()
        }
    }

    private func transcribe(_ msg: ChatMessage) {
        let msgSite = msg.site.isEmpty ? currentChat.site : msg.site
        Task {
            let mediaAcc = msg.effectiveMediaAccount
            let mediaChat = msg.effectiveMediaChatId
            if let txt = try? await appState.api.transcribeVoice(account: mediaAcc, chatId: mediaChat, messageId: msg.waId.isEmpty ? msg.id : msg.waId, site: msgSite),
               let idx = messages.firstIndex(where: { $0.id == msg.id }) {
                messages[idx].text = txt
            }
        }
    }

    private func translateSingle(_ msg: ChatMessage) {
        Task {
            if let zh = try? await appState.api.translateText(msg.text),
               let idx = messages.firstIndex(where: { $0.id == msg.id }) {
                messages[idx].translation = zh
            }
        }
    }

    private func forwardSelectedMessages(ids: [String], to targetIds: [String]) {
        let liveTargets = ids.compactMap { id in messages.first(where: { $0.id == id && !$0.isLegacy(in: currentChat) && !$0.isHandoffDivider }) }
        guard !liveTargets.isEmpty else {
            appState.showToast("旧号历史记录仅支持本地操作，不支持转发")
            return
        }
        let originSite = currentChat.site
        var sameSiteRawIds: [String] = []
        var crossSiteTargets: [ChatSummary] = []
        for tid in targetIds {
            if let dest = appState.chatById(tid) {
                if dest.site == originSite || originSite.isEmpty || dest.site.isEmpty {
                    sameSiteRawIds.append(dest.chatId)
                } else {
                    crossSiteTargets.append(dest)
                }
            } else {
                sameSiteRawIds.append(ChatSummary.splitCompositeKey(tid).chatId)
            }
        }
        Task {
            for m in liveTargets {
                if !sameSiteRawIds.isEmpty {
                    try? await appState.api.forwardMessage(
                        account: currentChat.account,
                        fromChat: currentChat.chatId,
                        toChats: sameSiteRawIds,
                        messageId: m.waId.isEmpty ? m.id : m.waId,
                        site: originSite
                    )
                }
                if !crossSiteTargets.isEmpty, !m.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    for dest in crossSiteTargets {
                        try? await appState.api.sendMessage(
                            account: dest.account,
                            to: dest.chatId,
                            text: m.text,
                            site: dest.site
                        )
                    }
                }
            }
            appState.showToast("已转发至 \(targetIds.count) 个会话")
            await appState.refreshAllChats()
        }
    }

    private func saveEditedMessage(_ msg: ChatMessage, newText: String) {
        guard !msg.isLegacy(in: currentChat) else { return }
        let targetSite = currentChat.site
        Task {
            try? await appState.api.editMessage(account: currentChat.account, chatId: currentChat.chatId, messageId: msg.waId.isEmpty ? msg.id : msg.waId, text: newText, site: targetSite)
            await loadMessages()
        }
    }

    private func executeDelete(ids: [String], everyone: Bool) {
        let targets = ids.compactMap { id in messages.first(where: { $0.id == id && !$0.isHandoffDivider }) }
        let legacyTargets = targets.filter { $0.isLegacy(in: currentChat) }
        let liveTargets = targets.filter { !$0.isLegacy(in: currentChat) }
        let localOnlyIds = Set((everyone ? legacyTargets : targets).map(\.id))
        let chatId = currentChat.chatId
        let chatKey = currentChat.compositeKey
        let targetSite = currentChat.site

        // Optimistically remove locally-deleted messages immediately so UI responds cleanly
        if !localOnlyIds.isEmpty {
            messages.removeAll { localOnlyIds.contains($0.id) }
            appState.mockStore.removeLocalMessages(chatId: chatKey, ids: localOnlyIds)
            appState.syncFromMockStore()
        }

        Task {
            for m in liveTargets {
                try? await appState.api.deleteMessage(account: currentChat.account, chatId: chatId, messageId: m.waId.isEmpty ? m.id : m.waId, everyone: everyone, site: targetSite)
            }
            let persistDeleteIds = (everyone ? legacyTargets : targets).flatMap { m in
                m.waId.isEmpty ? [m.id] : [m.id, m.waId]
            }
            if !persistDeleteIds.isEmpty {
                try? await appState.api.patchCustomer(chatId: chatId, deleteMessageIds: persistDeleteIds, site: targetSite)
            }
            if !legacyTargets.isEmpty && liveTargets.isEmpty {
                appState.showToast("已删除旧号本地历史记录")
            } else {
                appState.showToast(everyone ? "已撤回所选消息" : "已删除所选消息")
            }
            await loadMessages()
            await appState.refreshAllChats()
        }
        pendingDeleteIds = []
        isMsgSelectMode = false
        selectedMsgIds.removeAll()
    }
}

// MARK: - 1:1 Desktop Inline AI Ghost Candidate Bubbles (fidelity-ai.js:1368-1465)

private struct AIGhostCandidatesView: View {
    let batch: AIGhostBatch
    let personas: [AIPersonaItem]
    let onSelectOption: (Int) -> Void
    let onSwitchPersona: (String) -> Void
    let onEditInstruction: () -> Void
    let onRegenerate: () -> Void
    let onToggleEdit: () -> Void
    let onUpdateOptionText: (Int, String) -> Void
    let onUpdateEditHow: (Int, String) -> Void
    let onAIQuickEdit: (Int) -> Void
    let onSendSelected: () -> Void
    let onCancel: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            // Top bar
            HStack(spacing: 6) {
                Label("AI 草稿 · \(batch.targetLang)", systemImage: "sparkles")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(WADeskTheme.primaryBlue)
                Spacer()
                if !personas.isEmpty && !batch.loading {
                    Menu {
                        ForEach(personas) { p in
                            Button {
                                onSwitchPersona(p.id)
                            } label: {
                                Label(p.name, systemImage: batch.personaId == p.id ? "checkmark" : "person")
                            }
                        }
                        Button {
                            onSwitchPersona("none")
                        } label: {
                            Label("不使用人设", systemImage: batch.personaId == "none" ? "checkmark" : "person.slash")
                        }
                    } label: {
                        HStack(spacing: 2) {
                            Text(batch.personaName.isEmpty ? "无人设" : batch.personaName)
                                .lineLimit(1)
                            Image(systemName: "chevron.down").font(.system(size: 8))
                        }
                        .font(.caption2.weight(.medium))
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(Color(.secondarySystemBackground), in: Capsule())
                    }
                }
                Button("改指令", action: onEditInstruction)
                    .font(.caption2.weight(.semibold))
                Button("换一批", action: onRegenerate)
                    .font(.caption2.weight(.semibold))
                    .disabled(batch.loading)
            }

            if batch.loading {
                HStack(spacing: 10) {
                    ProgressView().controlSize(.small)
                    Text("正在结合最近聊天与客户档案执行「\(batch.instruction)」…")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .padding(.vertical, 8)
            } else if !batch.error.isEmpty || batch.options.isEmpty {
                Text(batch.error.isEmpty ? "未能生成候选回复，请重试。" : batch.error)
                    .font(.caption)
                    .foregroundStyle(WADeskTheme.dangerRed)
            } else {
                if batch.hasNewInbound {
                    HStack(spacing: 6) {
                        Image(systemName: "exclamationmark.circle.fill")
                        Text("客户刚发来新消息，可点「换一批」或直接发送当前方案")
                    }
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(WADeskTheme.warningAmber)
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(WADeskTheme.warningAmber.opacity(0.12), in: RoundedRectangle(cornerRadius: 8))
                }

                if !batch.analysis.isEmpty {
                    HStack(alignment: .top, spacing: 6) {
                        Text("💡")
                        Text(batch.analysis)
                            .font(.caption)
                            .foregroundStyle(.primary)
                    }
                    .padding(9)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(WADeskTheme.primaryBlue.opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
                }

                ForEach(Array(batch.options.enumerated()), id: \.element.id) { idx, opt in
                    let isSelected = idx == batch.selectedIndex
                    let isEditing = isSelected && batch.editing

                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 6) {
                            Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                                .foregroundStyle(isSelected ? WADeskTheme.primaryBlue : .secondary)
                            Text(idx == 0 ? "方案 1 · 推荐" : "方案 \(idx + 1)")
                                .font(.caption.weight(.bold))
                            Text(opt.label)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                            Spacer()
                            Text(isSelected ? "已选草稿" : "未发送")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(isSelected ? WADeskTheme.primaryBlue : .secondary)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background((isSelected ? WADeskTheme.primaryBlue : Color.gray).opacity(0.12), in: Capsule())
                        }

                        if isEditing {
                            TextEditor(text: Binding(
                                get: { opt.text },
                                set: { onUpdateOptionText(idx, $0) }
                            ))
                            .font(.subheadline)
                            .frame(minHeight: 74)
                            .padding(6)
                            .background(Color(.systemBackground), in: RoundedRectangle(cornerRadius: 8))
                            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(WADeskTheme.primaryBlue.opacity(0.4)))

                            HStack(spacing: 6) {
                                TextField("哪里要改？（如：更短一点、去掉最后一句）", text: Binding(
                                    get: { opt.editHow },
                                    set: { onUpdateEditHow(idx, $0) }
                                ))
                                .font(.caption)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 6)
                                .background(Color(.systemBackground), in: RoundedRectangle(cornerRadius: 8))

                                Button {
                                    onAIQuickEdit(idx)
                                } label: {
                                    Text(batch.editPending ? "改写中" : "AI 改")
                                        .font(.caption.weight(.semibold))
                                }
                                .buttonStyle(.borderedProminent)
                                .tint(WADeskTheme.primaryBlue)
                                .controlSize(.small)
                                .disabled(batch.editPending || opt.editHow.trimmingCharacters(in: .whitespaces).isEmpty)
                            }
                        } else {
                            Text(opt.text)
                                .font(.subheadline)
                                .foregroundStyle(.primary)
                                .frame(maxWidth: .infinity, alignment: .leading)

                            if !opt.preview.isEmpty {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(opt.zhStale ? "改前译文" : "中文译文")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(WADeskTheme.primaryBlue)
                                    Text(opt.preview)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                                .padding(.leading, 8)
                                .overlay(alignment: .leading) {
                                    Rectangle().fill(WADeskTheme.primaryBlue.opacity(0.6)).frame(width: 2)
                                }
                            }
                        }
                    }
                    .padding(10)
                    .background(Color(.systemBackground), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .strokeBorder(isSelected ? WADeskTheme.primaryBlue : Color(.separator), style: StrokeStyle(lineWidth: isSelected ? 1.5 : 1, dash: isSelected ? [] : [5, 4]))
                    )
                    .onTapGesture {
                        if !isEditing { onSelectOption(idx) }
                    }
                }

                // Bottom action row (1:1 desktop: 修改 | 发送方案 N | 取消)
                HStack(spacing: 8) {
                    Button {
                        onToggleEdit()
                    } label: {
                        Label(batch.editing ? "完成修改" : "修改", systemImage: batch.editing ? "checkmark" : "pencil")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)

                    Button {
                        onSendSelected()
                    } label: {
                        Label("发送方案 \(batch.selectedIndex + 1)", systemImage: "paperplane.fill")
                            .font(.caption.weight(.bold))
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(WADeskTheme.waGreen)
                    .controlSize(.small)

                    Button("取消", action: onCancel)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.secondary)
                }
            }
        }
        .padding(12)
        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(WADeskTheme.primaryBlue.opacity(0.3), lineWidth: 1)
        )
    }
}

// MARK: - Message Bubble Row (WhatsApp Business iOS Geometry + Swipe-Right to Reply + Long-Press Overlay)

// MARK: - Historical Account-Handoff Divider Line (1:1 PC Web .wa-handoff-divider)

private struct HandoffDividerView: View {
    let message: ChatMessage
    @Environment(\.colorScheme) private var colorScheme

    private var stampText: String {
        let ts = (message.handoff?.at ?? 0) > 0 ? message.handoff!.at : message.timestampMs
        guard ts > 0 else { return "" }
        let date = Date(timeIntervalSince1970: Double(ts) / 1000.0)
        let df = DateFormatter()
        df.dateFormat = "MM-dd HH:mm"
        return df.string(from: date)
    }

    var body: some View {
        HStack(spacing: 8) {
            Rectangle()
                .fill(
                    LinearGradient(
                        colors: [WADeskTheme.waGreen.opacity(0.06), WADeskTheme.waGreen.opacity(0.45)],
                        startPoint: .leading,
                        endPoint: .trailing
                    )
                )
                .frame(height: 1)

            VStack(spacing: 3) {
                HStack(spacing: 5) {
                    Image(systemName: "arrow.left.arrow.right")
                        .font(.system(size: 10.5, weight: .bold))
                        .foregroundStyle(WADeskTheme.waGreen)
                    Text("以下由新号继续跟进")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(colorScheme == .dark ? Color(red: 52/255, green: 211/255, blue: 153/255) : Color(red: 4/255, green: 120/255, blue: 87/255))
                    if !stampText.isEmpty {
                        Text(stampText)
                            .font(.system(size: 9.5, weight: .semibold).monospacedDigit())
                            .foregroundStyle(colorScheme == .dark ? Color(red: 110/255, green: 231/255, blue: 183/255) : Color(red: 4/255, green: 120/255, blue: 87/255))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(WADeskTheme.waGreen.opacity(0.14), in: Capsule())
                    }
                }

                if let h = message.handoff, !h.fromAccountId.isEmpty || !h.toAccountId.isEmpty {
                    Text(h.routeLabel)
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                        .lineLimit(2)
                } else if !message.text.isEmpty {
                    Text(message.text)
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                        .lineLimit(2)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(
                (colorScheme == .dark ? Color(red: 15/255, green: 36/255, blue: 30/255).opacity(0.92) : Color.white.opacity(0.96)),
                in: RoundedRectangle(cornerRadius: 14, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .strokeBorder(WADeskTheme.waGreen.opacity(colorScheme == .dark ? 0.42 : 0.35), lineWidth: 1)
            )
            .shadow(color: .black.opacity(colorScheme == .dark ? 0.22 : 0.06), radius: 5, y: 1.5)
            .layoutPriority(1)

            Rectangle()
                .fill(
                    LinearGradient(
                        colors: [WADeskTheme.waGreen.opacity(0.45), WADeskTheme.waGreen.opacity(0.06)],
                        startPoint: .leading,
                        endPoint: .trailing
                    )
                )
                .frame(height: 1)
        }
        .padding(.vertical, 10)
        .padding(.horizontal, 2)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("账号迁移历史划分线，以下由新号继续跟进")
    }
}

private struct MessageBubbleRow: View {
    let message: ChatMessage
    let isGroup: Bool
    let isLegacy: Bool
    let showTranslation: Bool
    let isSearchHit: Bool
    let isActiveSearchHit: Bool
    let isMultiSelectMode: Bool
    let onOpenMediaGallery: () -> Void
    let onOpenVideo: (URL) -> Void
    let onOpenDocument: (URL) -> Void
    let onTranscribeVoice: () -> Void
    var onLongPress: (() -> Void)? = nil
    let onReply: () -> Void
    let onOpenActionOverlay: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @State private var swipeOffset: CGFloat = 0
    @State private var didTriggerReplyHaptic = false

    private var isOutgoing: Bool { message.side == "out" }
    private var isRevoked: Bool { message.status == "revoked" }

    var body: some View {
        ZStack(alignment: .leading) {
            // WhatsApp swipe-right reply arrow indicator (disabled on legacy history messages)
            if swipeOffset > 8 && !isRevoked && !isLegacy {
                let progress = min(1.0, swipeOffset / 44.0)
                ZStack {
                    Circle()
                        .fill(Color(.secondarySystemBackground))
                        .frame(width: 30, height: 30)
                        .shadow(color: .black.opacity(0.08), radius: 3, y: 1)
                    Image(systemName: "arrowshape.turn.up.left.fill")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(progress >= 1.0 ? WADeskTheme.waGreen : .secondary)
                }
                .scaleEffect(0.75 + 0.25 * progress)
                .opacity(progress)
                .padding(.leading, 4)
            }

            HStack(alignment: .bottom, spacing: 0) {
                if isOutgoing { Spacer(minLength: 56) }

                VStack(alignment: isOutgoing ? .trailing : .leading, spacing: 3) {
                    MessageBubbleSurface(
                        message: message,
                        isGroup: isGroup,
                        isLegacy: isLegacy,
                        showTranslation: showTranslation,
                        isSearchHit: isSearchHit,
                        isActiveSearchHit: isActiveSearchHit,
                        onOpenMediaGallery: onOpenMediaGallery,
                        onOpenVideo: onOpenVideo,
                        onOpenDocument: onOpenDocument,
                        onTranscribeVoice: onTranscribeVoice,
                        onLongPress: isMultiSelectMode || isRevoked ? nil : onOpenActionOverlay
                    )
                    .allowsHitTesting(!isMultiSelectMode)
                    .onLongPressGesture(minimumDuration: 0.26, maximumDistance: 14) {
                        onOpenActionOverlay()
                    }

                    if !message.reactions.isEmpty && !isRevoked {
                        Button {
                            onOpenActionOverlay()
                        } label: {
                            HStack(spacing: 3) {
                                ForEach(message.reactions, id: \.self) { emoji in
                                    Text(emoji).font(.caption)
                                }
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(.regularMaterial, in: Capsule())
                            .overlay(Capsule().strokeBorder(.primary.opacity(0.08), lineWidth: 0.5))
                            .shadow(color: .black.opacity(0.06), radius: 2, y: 1)
                        }
                        .buttonStyle(.plain)
                        .offset(y: -4)
                    }
                }

                if !isOutgoing { Spacer(minLength: 56) }
            }
            .offset(x: swipeOffset)
        }
        .simultaneousGesture(
            DragGesture(minimumDistance: 18, coordinateSpace: .local)
                .onChanged { value in
                    guard !isMultiSelectMode, !isRevoked, !isLegacy else { return }
                    let dx = value.translation.width
                    let dy = value.translation.height
                    // Strictly horizontal right-swipe lock so vertical ScrollView never stutters
                    guard dx > 12, dx > abs(dy) * 1.5 else {
                        if swipeOffset != 0 { swipeOffset = 0 }
                        return
                    }
                    let damped = min(64, dx * 0.55)
                    swipeOffset = damped
                    if damped >= 40 && !didTriggerReplyHaptic {
                        didTriggerReplyHaptic = true
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    } else if damped < 36 {
                        didTriggerReplyHaptic = false
                    }
                }
                .onEnded { _ in
                    let shouldReply = swipeOffset >= 40 && !isMultiSelectMode && !isRevoked && !isLegacy
                    withAnimation(.spring(response: 0.26, dampingFraction: 0.78)) {
                        swipeOffset = 0
                    }
                    didTriggerReplyHaptic = false
                    if shouldReply {
                        onReply()
                    }
                }
        )
    }
}

/// Reusable WhatsApp Business iOS bubble card (hug-content text + edge-to-edge 262pt media cards)
private struct MessageBubbleSurface: View {
    let message: ChatMessage
    let isGroup: Bool
    let isLegacy: Bool
    let showTranslation: Bool
    let isSearchHit: Bool
    let isActiveSearchHit: Bool
    let onOpenMediaGallery: () -> Void
    let onOpenVideo: (URL) -> Void
    let onOpenDocument: (URL) -> Void
    let onTranscribeVoice: () -> Void
    var onLongPress: (() -> Void)? = nil

    @Environment(\.colorScheme) private var colorScheme

    private var isOutgoing: Bool { message.side == "out" }
    private var isRevoked: Bool { message.status == "revoked" }
    private var mediaKind: String { message.media?.kind.lowercased() ?? message.type.lowercased() }
    private var isStickerBubble: Bool { !isRevoked && mediaKind == "sticker" }
    private var isVisualMediaBubble: Bool { !isRevoked && (mediaKind == "image" || mediaKind == "video") }
    private var isDocumentBubble: Bool { !isRevoked && mediaKind == "document" }
    private var hasCaptionBelow: Bool {
        !message.text.isEmpty || (showTranslation && !message.translation.isEmpty)
    }

    var body: some View {
        Group {
            if isStickerBubble {
                VStack(alignment: isOutgoing ? .trailing : .leading, spacing: 4) {
                    if isGroup && !isOutgoing && !message.senderName.isEmpty {
                        Text(message.senderName)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(WADeskTheme.primaryBlue)
                            .padding(.horizontal, 6)
                    }
                    ChatMediaPhotoCard(
                        message: message,
                        isSticker: true,
                        isLegacy: isLegacy,
                        showOverlayFooter: true,
                        onTapOpenGallery: onOpenMediaGallery,
                        onLongPress: onLongPress
                    )
                }
            } else if isVisualMediaBubble {
                visualMediaBubbleBody
            } else if isDocumentBubble {
                documentBubbleBody
            } else {
                standardBubbleBody
            }
        }
    }

    /// 1:1 WhatsApp edge-to-edge photo/video card: tight 3.5pt bezel, 262pt locked column width, zero empty side voids.
    private var visualMediaBubbleBody: some View {
        VStack(alignment: .trailing, spacing: 0) {
            if (isGroup && !isOutgoing && !message.senderName.isEmpty) || !message.quotedText.isEmpty {
                VStack(alignment: .leading, spacing: 5) {
                    if isGroup && !isOutgoing && !message.senderName.isEmpty {
                        Text(message.senderName)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(WADeskTheme.primaryBlue)
                    }
                    if !message.quotedText.isEmpty {
                        quotedReplyStrip
                    }
                }
                .frame(width: WhatsAppMediaLayout.cardWidth - 12, alignment: .leading)
                .padding(.horizontal, 10)
                .padding(.top, 7)
                .padding(.bottom, 3)
            }

            Group {
                if mediaKind == "video" {
                    ChatMediaVideoCard(
                        message: message,
                        isLegacy: isLegacy,
                        showOverlayFooter: !hasCaptionBelow,
                        onOpenVideo: onOpenVideo,
                        onLongPress: onLongPress
                    )
                } else {
                    ChatMediaPhotoCard(
                        message: message,
                        isSticker: false,
                        isLegacy: isLegacy,
                        showOverlayFooter: !hasCaptionBelow,
                        onTapOpenGallery: onOpenMediaGallery,
                        onLongPress: onLongPress
                    )
                }
            }
            .padding(3.5)

            if hasCaptionBelow {
                VStack(alignment: .trailing, spacing: 5) {
                    VStack(alignment: .leading, spacing: 6) {
                        if !message.text.isEmpty {
                            Text(message.text)
                                .font(.body)
                                .foregroundStyle(.primary)
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        if showTranslation && !message.translation.isEmpty {
                            translationBlock(message.translation)
                        }
                    }
                    footerTimestampRow
                }
                .frame(width: WhatsAppMediaLayout.cardWidth - 12, alignment: .leading)
                .padding(.horizontal, 10)
                .padding(.top, 5)
                .padding(.bottom, 7)
            }
        }
        .frame(width: WhatsAppMediaLayout.cardWidth + 7)
        .background(bubbleBackground, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(bubbleStroke)
    }

    private var documentBubbleBody: some View {
        VStack(alignment: .trailing, spacing: 5) {
            if (isGroup && !isOutgoing && !message.senderName.isEmpty) || !message.quotedText.isEmpty {
                VStack(alignment: .leading, spacing: 5) {
                    if isGroup && !isOutgoing && !message.senderName.isEmpty {
                        Text(message.senderName)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(WADeskTheme.primaryBlue)
                    }
                    if !message.quotedText.isEmpty {
                        quotedReplyStrip
                    }
                }
                .frame(width: WhatsAppMediaLayout.cardWidth - 8, alignment: .leading)
                .padding(.horizontal, 8)
                .padding(.top, 6)
            }

            ChatMediaDocumentCard(message: message, onOpenDocument: onOpenDocument, onLongPress: onLongPress)
                .padding(.horizontal, 4)
                .padding(.top, 4)

            if hasCaptionBelow {
                VStack(alignment: .leading, spacing: 6) {
                    if !message.text.isEmpty {
                        Text(message.text)
                            .font(.body)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    if showTranslation && !message.translation.isEmpty {
                        translationBlock(message.translation)
                    }
                }
                .frame(width: WhatsAppMediaLayout.cardWidth - 12, alignment: .leading)
                .padding(.horizontal, 10)
            }

            footerTimestampRow
                .padding(.horizontal, 10)
                .padding(.bottom, 7)
        }
        .frame(width: WhatsAppMediaLayout.cardWidth + 8)
        .background(bubbleBackground, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(bubbleStroke)
    }

    private var standardBubbleBody: some View {
        VStack(alignment: .trailing, spacing: 4) {
            VStack(alignment: .leading, spacing: 6) {
                if isGroup && !isOutgoing && !message.senderName.isEmpty {
                    Text(message.senderName)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(WADeskTheme.primaryBlue)
                }

                if !message.quotedText.isEmpty && !isRevoked {
                    quotedReplyStrip
                }

                if isRevoked {
                    HStack(spacing: 4) {
                        Image(systemName: "nosign").font(.caption)
                        Text("已撤回一条消息").font(.subheadline).italic()
                    }
                    .foregroundStyle(.secondary)
                } else if mediaKind == "audio" || mediaKind == "voice" || message.type == "ptt" {
                    VStack(alignment: .leading, spacing: 6) {
                        ChatMediaVoiceCard(message: message, onTranscribeVoice: onTranscribeVoice, onLongPress: onLongPress)
                        if !message.text.isEmpty {
                            Text(message.text)
                                .font(.subheadline)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        if showTranslation && !message.translation.isEmpty {
                            translationBlock(message.translation)
                        }
                    }
                } else {
                    if !message.text.isEmpty {
                        Text(message.text)
                            .font(.body)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if showTranslation && !message.translation.isEmpty {
                        translationBlock(message.translation)
                    }
                }
            }
            .frame(alignment: .leading)

            footerTimestampRow
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(bubbleBackground, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(bubbleStroke)
    }

    private var quotedReplyStrip: some View {
        HStack(spacing: 6) {
            RoundedRectangle(cornerRadius: 1.5)
                .fill(WADeskTheme.waGreen)
                .frame(width: 2.5)
            Text(message.quotedText)
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(2)
        }
        .padding(6)
        .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 7))
    }

    private var footerTimestampRow: some View {
        HStack(spacing: 4) {
            if isLegacy && !isRevoked {
                Text("旧号")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 4.5)
                    .padding(.vertical, 1.5)
                    .background(Color.primary.opacity(0.08), in: RoundedRectangle(cornerRadius: 4, style: .continuous))
            }
            if message.starred && !isRevoked {
                Image(systemName: "star.fill")
                    .font(.system(size: 9))
                    .foregroundStyle(WADeskTheme.warningAmber)
            }
            if message.edited && !isRevoked {
                Text("已编辑")
                    .font(.system(size: 10))
                    .foregroundStyle(.secondary)
            }
            Text(WADeskTheme.formatBubbleTime(message.timestampMs))
                .font(.system(size: 10).monospacedDigit())
                .foregroundStyle(.secondary)
            if isOutgoing && !isRevoked {
                WhatsAppReceiptTickView(status: message.status, compact: false)
            }
        }
    }

    private var bubbleStroke: some View {
        RoundedRectangle(cornerRadius: 16, style: .continuous)
            .strokeBorder(
                isActiveSearchHit ? WADeskTheme.warningAmber : (isSearchHit ? WADeskTheme.primaryBlue.opacity(0.55) : Color.primary.opacity(0.06)),
                lineWidth: isActiveSearchHit ? 2 : (isSearchHit ? 1.2 : 0.5)
            )
    }

    private func translationBlock(_ text: String) -> some View {
        Text(text)
            .font(.footnote)
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.leading, 8)
            .padding(.vertical, 2)
            .overlay(alignment: .leading) {
                RoundedRectangle(cornerRadius: 1.5)
                    .fill(isOutgoing && colorScheme == .dark ? Color.white.opacity(0.42) : WADeskTheme.primaryBlue.opacity(0.65))
                    .frame(width: 2.5)
            }
    }

    private var bubbleBackground: Color {
        if isOutgoing {
            return colorScheme == .dark ? WADeskTheme.outBubbleDark : WADeskTheme.outBubbleLight
        }
        return colorScheme == .dark ? Color(.secondarySystemBackground) : .white
    }
}

// MARK: - Native iOS 26/27 Liquid Glass Surface Helper

private struct LiquidGlassSurface<S: InsettableShape>: ViewModifier {
    let shape: S
    let interactive: Bool

    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content
                .glassEffect(interactive ? .regular.interactive() : .regular, in: shape)
        } else {
            content
                .background(.ultraThinMaterial, in: shape)
                .overlay(
                    shape.strokeBorder(
                        LinearGradient(
                            colors: [.white.opacity(0.24), .white.opacity(0.06)],
                            startPoint: .topLeading,
                            endPoint: .bottomTrailing
                        ),
                        lineWidth: 0.6
                    )
                )
        }
    }
}

private struct GlassMenuRowButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .fill(configuration.isPressed ? Color.primary.opacity(0.11) : Color.clear)
                    .padding(.horizontal, 6)
            )
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

// MARK: - Full-Screen Liquid Glass Message Long-Press Focus Overlay (Zero NavBar Bleed, Zero Menu Clipping)

private struct WhatsAppMessageActionOverlay: View {
    let message: ChatMessage
    let isGroup: Bool
    let isLegacy: Bool
    let showTranslation: Bool
    @Binding var showMoreEmojis: Bool
    let onDismiss: () -> Void
    let onReact: (String) -> Void
    let onReply: () -> Void
    let onForward: () -> Void
    let onCopyOriginal: () -> Void
    let onCopyTranslation: () -> Void
    let onAddToNotes: () -> Void
    let onTranslateSingle: () -> Void
    let onToggleStar: () -> Void
    let onEnterMultiSelect: () -> Void
    let onEdit: () -> Void
    let onSaveMediaToPhotos: () -> Void
    let onShareMedia: () -> Void
    let onDelete: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @State private var appeared = false

    private var isOutgoing: Bool { message.side == "out" }
    private var mediaKind: String { message.media?.kind.lowercased() ?? message.type.lowercased() }
    private var canSaveToPhotos: Bool { mediaKind == "image" || mediaKind == "sticker" || mediaKind == "video" }
    private var canShareMedia: Bool { canSaveToPhotos || mediaKind == "document" || mediaKind == "audio" || mediaKind == "voice" || message.type == "ptt" }
    private let quickEmojis = ["👍", "❤️", "😂", "😮", "😢", "🙏"]
    private let extraEmojis = ["🔥", "🎉", "💯", "🤝", "✅", "👌", "😍", "🤔", "👏", "📦", "✨", "💪"]

    private var visibleMenuRowCount: Int {
        var count = isLegacy ? 2 : 5 // Legacy: header note + 删除; Live: 回复, 转发, 星标, 多选, 删除
        if canSaveToPhotos { count += 1 }
        if canShareMedia { count += 1 }
        if !message.text.isEmpty { count += 2 } // 复制原文 + 添加到客户备注
        if !message.translation.isEmpty || !message.text.isEmpty { count += 1 } // 复制译文 or 翻译此条
        if !isLegacy && isOutgoing && !message.text.isEmpty { count += 1 } // 编辑
        return count
    }

    private func animateOutAndRun(_ block: @escaping () -> Void) {
        withAnimation(.easeOut(duration: 0.14)) {
            appeared = false
        }
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(135))
            block()
        }
    }

    var body: some View {
        ZStack {
            // Window-level frosted blur + dim backdrop (covers NavigationBar & bottom composer completely)
            Rectangle()
                .fill(.ultraThinMaterial)
                .overlay(Color.black.opacity(colorScheme == .dark ? 0.42 : 0.20))
                .ignoresSafeArea()
                .opacity(appeared ? 1 : 0)
                .onTapGesture {
                    animateOutAndRun(onDismiss)
                }

            GeometryReader { geo in
                let topMargin: CGFloat = 10
                let bottomMargin: CGFloat = 12
                let stackSpacing: CGFloat = 10
                let reactionHeight: CGFloat = isLegacy ? 0 : (showMoreEmojis ? 162 : 52)
                let estimatedMenuHeight: CGFloat = min(
                    CGFloat(visibleMenuRowCount) * 39 + 24,
                    max(210, geo.size.height * 0.46)
                )
                let maxBubbleHeight = max(
                    120,
                    geo.size.height - topMargin - bottomMargin - reactionHeight - estimatedMenuHeight - (stackSpacing * 2)
                )

                VStack(alignment: isOutgoing ? .trailing : .leading, spacing: stackSpacing) {
                    Spacer(minLength: 0)

                    // 1. Floating Liquid Glass Reaction Pill (ONLY for live current-account messages; hidden on legacy history!)
                    if !isLegacy {
                        reactionBar
                            .scaleEffect(appeared ? 1 : 0.90, anchor: isOutgoing ? .bottomTrailing : .bottomLeading)
                            .opacity(appeared ? 1 : 0)
                    }

                    // 2. Focused Message Bubble (hugs natural height when short; internal smooth scroll when tall — NEVER pushes menu off-screen!)
                    HStack(spacing: 0) {
                        if isOutgoing { Spacer(minLength: 40) }
                        ViewThatFits(in: .vertical) {
                            focusedBubbleCard
                                .fixedSize(horizontal: false, vertical: true)
                            ScrollView(.vertical, showsIndicators: true) {
                                focusedBubbleCard
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            .frame(maxHeight: maxBubbleHeight)
                            .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                        }
                        .frame(maxHeight: maxBubbleHeight)
                        .shadow(color: .black.opacity(colorScheme == .dark ? 0.36 : 0.16), radius: 20, y: 8)
                        if !isOutgoing { Spacer(minLength: 40) }
                    }
                    .scaleEffect(appeared ? 1 : 0.95)
                    .opacity(appeared ? 1 : 0)

                    // 3. Native iOS 26/27 Liquid Glass Action Menu (guaranteed 100% inside bottom safe area)
                    ViewThatFits(in: .vertical) {
                        actionMenuCard
                            .fixedSize(horizontal: false, vertical: true)
                        ScrollView(.vertical, showsIndicators: false) {
                            actionMenuCard
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .frame(maxHeight: estimatedMenuHeight)
                        .clipShape(RoundedRectangle(cornerRadius: 26, style: .continuous))
                    }
                    .scaleEffect(appeared ? 1 : 0.88, anchor: isOutgoing ? .topTrailing : .topLeading)
                    .opacity(appeared ? 1 : 0)

                    Spacer(minLength: 0)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: isOutgoing ? .trailing : .leading)
                .padding(.horizontal, 16)
                .padding(.top, topMargin)
                .padding(.bottom, bottomMargin)
            }
        }
        .onAppear {
            withAnimation(.spring(response: 0.27, dampingFraction: 0.84)) {
                appeared = true
            }
        }
    }

    private var reactionBar: some View {
        VStack(alignment: isOutgoing ? .trailing : .leading, spacing: 8) {
            HStack(spacing: 3) {
                ForEach(quickEmojis, id: \.self) { emoji in
                    let active = message.reactions.contains(emoji)
                    Button {
                        animateOutAndRun { onReact(emoji) }
                    } label: {
                        Text(emoji)
                            .font(.system(size: 25))
                            .frame(width: 40, height: 40)
                            .background(active ? Color.primary.opacity(0.14) : Color.clear, in: Circle())
                    }
                    .buttonStyle(.plain)
                }

                Button {
                    withAnimation(.spring(response: 0.26, dampingFraction: 0.84)) {
                        showMoreEmojis.toggle()
                    }
                } label: {
                    Image(systemName: showMoreEmojis ? "xmark" : "plus")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(.secondary)
                        .frame(width: 34, height: 34)
                        .background(Color.primary.opacity(0.09), in: Circle())
                }
                .buttonStyle(.plain)
                .padding(.leading, 2)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .modifier(LiquidGlassSurface(shape: Capsule(), interactive: true))
            .shadow(color: .black.opacity(colorScheme == .dark ? 0.30 : 0.14), radius: 16, y: 6)

            if showMoreEmojis {
                LazyVGrid(columns: Array(repeating: GridItem(.fixed(42), spacing: 4), count: 6), spacing: 6) {
                    ForEach(extraEmojis, id: \.self) { emoji in
                        let active = message.reactions.contains(emoji)
                        Button {
                            animateOutAndRun { onReact(emoji) }
                        } label: {
                            Text(emoji)
                                .font(.system(size: 23))
                                .frame(width: 38, height: 38)
                                .background(active ? Color.primary.opacity(0.14) : Color.clear, in: Circle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(10)
                .modifier(LiquidGlassSurface(shape: RoundedRectangle(cornerRadius: 22, style: .continuous), interactive: false))
                .shadow(color: .black.opacity(colorScheme == .dark ? 0.28 : 0.14), radius: 14, y: 5)
                .transition(.scale(scale: 0.92, anchor: isOutgoing ? .topTrailing : .topLeading).combined(with: .opacity))
            }
        }
    }

    private var focusedBubbleCard: some View {
        MessageBubbleSurface(
            message: message,
            isGroup: isGroup,
            isLegacy: isLegacy,
            showTranslation: showTranslation,
            isSearchHit: false,
            isActiveSearchHit: false,
            onOpenMediaGallery: {},
            onOpenVideo: { _ in },
            onOpenDocument: { _ in },
            onTranscribeVoice: {}
        )
        .allowsHitTesting(false)
    }

    private var actionMenuCard: some View {
        VStack(spacing: 1) {
            if isLegacy {
                Text("旧号历史记录 · 仅支持本地操作")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 18)
                    .padding(.top, 6)
                    .padding(.bottom, 6)

                Rectangle()
                    .fill(Color.primary.opacity(0.08))
                    .frame(height: 0.5)
                    .padding(.horizontal, 14)
                    .padding(.bottom, 2)
            } else {
                menuRow("回复", icon: "arrowshape.turn.up.left", action: onReply)
                menuRow("转发", icon: "arrowshape.turn.up.right", action: onForward)
            }

            if canSaveToPhotos {
                menuRow(mediaKind == "video" ? "保存视频到相册" : "保存图片到相册", icon: "square.and.arrow.down", action: onSaveMediaToPhotos)
            }
            if canShareMedia {
                menuRow("分享 / 存到文件", icon: "square.and.arrow.up", action: onShareMedia)
            }
            if !message.text.isEmpty {
                menuRow(isLegacy ? "复制" : "复制原文", icon: "doc.on.doc", action: onCopyOriginal)
            }
            if !message.translation.isEmpty {
                menuRow("复制译文", icon: "text.quote", action: onCopyTranslation)
            } else if !message.text.isEmpty {
                menuRow("翻译此条", icon: "character.bubble", action: onTranslateSingle)
            }
            if !message.text.isEmpty {
                menuRow("将文字添加到客户备注", icon: "note.text.badge.plus", action: onAddToNotes)
            }

            if !isLegacy {
                menuRow(message.starred ? "取消星标" : "星标", icon: message.starred ? "star.slash" : "star", action: onToggleStar)
                menuRow("多选", icon: "checkmark.circle", action: onEnterMultiSelect)
                if isOutgoing && !message.text.isEmpty {
                    menuRow("编辑", icon: "pencil", action: onEdit)
                }
            }

            Rectangle()
                .fill(Color.primary.opacity(0.10))
                .frame(height: 0.5)
                .padding(.horizontal, 16)
                .padding(.vertical, 4)

            menuRow("删除", icon: "trash", isDestructive: true, action: onDelete)
        }
        .padding(.vertical, 8)
        .frame(width: isLegacy ? 252 : 238)
        .modifier(LiquidGlassSurface(shape: RoundedRectangle(cornerRadius: 26, style: .continuous), interactive: false))
        .shadow(color: .black.opacity(colorScheme == .dark ? 0.34 : 0.16), radius: 22, y: 10)
    }

    private func menuRow(_ title: String, icon: String, isDestructive: Bool = false, action: @escaping () -> Void) -> some View {
        Button {
            animateOutAndRun(action)
        } label: {
            HStack(spacing: 12) {
                Image(systemName: icon)
                    .font(.system(size: 16, weight: .regular))
                    .frame(width: 22, alignment: .center)
                    .foregroundStyle(isDestructive ? WADeskTheme.dangerRed : .primary)
                Text(title)
                    .font(.system(size: 16, weight: .regular))
                    .foregroundStyle(isDestructive ? WADeskTheme.dangerRed : .primary)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 9)
            .contentShape(Rectangle())
        }
        .buttonStyle(GlassMenuRowButtonStyle())
    }
}
