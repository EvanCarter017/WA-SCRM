import SwiftUI
import UIKit

struct ChatListView: View {
    @Environment(AppState.self) private var appState
    let title: String
    let isGroupTab: Bool

    @State private var searchText = ""
    @State private var selectedChat: ChatSummary?
    @State private var showNewChat = false
    @State private var showTagFilterSheet = false
    @State private var showGroupManageSheet = false
    @State private var isSelecting = false
    @State private var selectedChatIds: Set<String> = []
    @State private var showBatchGroupSheet = false
    @State private var showBatchTagSheet = false

    private var baseChats: [ChatSummary] {
        let _ = appState.storeRevision
        if isGroupTab {
            return appState.groupChats
        }
        if appState.directFilter == .archived {
            return appState.archivedDirectChats
        }
        return appState.directChats
    }

    private var visibleChats: [ChatSummary] {
        let _ = appState.storeRevision
        let pool = baseChats
        if isGroupTab {
            return filterBySearch(pool)
        }
        let filteredByFacet: [ChatSummary]
        switch appState.directFilter {
        case .all, .archived:
            filteredByFacet = pool
        case .unread:
            filteredByFacet = pool.filter { $0.unread > 0 }
        case .star:
            filteredByFacet = pool.filter { $0.star }
        case .reply:
            filteredByFacet = pool.filter { appState.mockStore.isAwaitingReply($0) }
        case .followup:
            filteredByFacet = pool.filter { appState.mockStore.needsFollowupNow($0) }
        case let .group(gid):
            filteredByFacet = pool.filter { $0.groups.contains(gid) }
        case let .tag(tid):
            filteredByFacet = pool.filter { $0.tags.contains(tid) }
        }
        return filterBySearch(filteredByFacet)
    }

    private func filterBySearch(_ list: [ChatSummary]) -> [ChatSummary] {
        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return list }
        return list.filter { chat in
            if chat.name.lowercased().contains(q)
                || chat.phone.lowercased().contains(q)
                || chat.lastMessageText.lowercased().contains(q)
                || chat.tags.contains(where: { appState.mockStore.tagName(for: $0).lowercased().contains(q) }) {
                return true
            }
            return appState.mockStore.messages(for: chat.chatId).contains {
                $0.text.lowercased().contains(q) || $0.translation.lowercased().contains(q)
            }
        }
    }

    private var unreadChatCount: Int { appState.directChats.filter { $0.unread > 0 }.count }
    private var starChatCount: Int { appState.directChats.filter { $0.star }.count }
    private var replyChatCount: Int { appState.directChats.filter { appState.mockStore.isAwaitingReply($0) }.count }
    private var followupChatCount: Int { appState.directChats.filter { appState.mockStore.needsFollowupNow($0) }.count }

    private var activeTagDef: CustomerTagDef? {
        if case let .tag(tid) = appState.directFilter {
            return appState.mockStore.tagDef(for: tid)
        }
        return nil
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if !isGroupTab && appState.directFilter != .archived {
                    desktopFilterStrip
                    Divider().opacity(0.45)
                }

                if isSelecting && !isGroupTab {
                    batchSelectionTopBar
                    Divider().opacity(0.45)
                }

                Group {
                    if visibleChats.isEmpty && (isGroupTab || appState.archivedDirectChats.isEmpty || appState.directFilter == .archived) {
                        ContentUnavailableView(
                            searchText.isEmpty ? (isGroupTab ? "暂无群聊" : "当前筛选下没有会话") : "没有找到匹配会话",
                            systemImage: isGroupTab ? "person.3" : "bubble.left.and.bubble.right",
                            description: Text(searchText.isEmpty ? "客户或群消息同步后会实时显示在这里。" : "支持按客户名、手机号、标签或聊天正文搜索。")
                        )
                    } else {
                        List {
                            // 1:1 Desktop Archived Strip (when not searching)
                            if !isGroupTab && searchText.trimmingCharacters(in: .whitespaces).isEmpty {
                                if appState.directFilter == .archived {
                                    Button {
                                        appState.directFilter = .all
                                    } label: {
                                        HStack(spacing: 10) {
                                            Image(systemName: "arrow.left")
                                                .foregroundStyle(WADeskTheme.primaryBlue)
                                            Text("返回全部对话")
                                                .font(.subheadline.weight(.semibold))
                                                .foregroundStyle(WADeskTheme.primaryBlue)
                                            Spacer()
                                            Text("\(appState.archivedDirectChats.count)")
                                                .font(.caption.monospacedDigit())
                                                .foregroundStyle(.secondary)
                                        }
                                    }
                                    .listRowInsets(EdgeInsets(top: 10, leading: 16, bottom: 10, trailing: 16))
                                } else if !appState.archivedDirectChats.isEmpty {
                                    Button {
                                        appState.directFilter = .archived
                                    } label: {
                                        HStack(spacing: 10) {
                                            Image(systemName: "archivebox")
                                                .foregroundStyle(.secondary)
                                            Text("已归档")
                                                .font(.subheadline.weight(.medium))
                                                .foregroundStyle(.primary)
                                            Spacer()
                                            Text("\(appState.archivedDirectChats.count)")
                                                .font(.caption.weight(.semibold).monospacedDigit())
                                                .foregroundStyle(WADeskTheme.waGreen)
                                        }
                                    }
                                    .listRowInsets(EdgeInsets(top: 10, leading: 16, bottom: 10, trailing: 16))
                                }
                            }

                            ForEach(visibleChats) { chat in
                                Button {
                                    if isSelecting && !isGroupTab {
                                        toggleSelect(chat.chatId)
                                    } else {
                                        selectedChat = chat
                                    }
                                } label: {
                                    HStack(spacing: 10) {
                                        if isSelecting && !isGroupTab {
                                            Image(systemName: selectedChatIds.contains(chat.chatId) ? "checkmark.circle.fill" : "circle")
                                                .font(.title3)
                                                .foregroundStyle(selectedChatIds.contains(chat.chatId) ? WADeskTheme.primaryBlue : .secondary)
                                        }
                                        ChatRowView(chat: chat)
                                    }
                                }
                                .buttonStyle(.plain)
                                .listRowInsets(EdgeInsets(top: 9, leading: 14, bottom: 9, trailing: 14))
                                .swipeActions(edge: .leading, allowsFullSwipe: true) {
                                    Button {
                                        appState.toggleUnread(chatId: chat.chatId)
                                    } label: {
                                        Label(chat.unread > 0 ? "标为已读" : "标为未读", systemImage: chat.unread > 0 ? "envelope.open" : "envelope.badge")
                                    }
                                    .tint(WADeskTheme.primaryBlue)
                                }
                                .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                    if !isGroupTab {
                                        Button {
                                            appState.toggleArchived(chatId: chat.chatId)
                                        } label: {
                                            Label(chat.archived ? "取消归档" : "归档", systemImage: "archivebox")
                                        }
                                        .tint(.gray)

                                        Button {
                                            appState.toggleStar(chatId: chat.chatId)
                                        } label: {
                                            Label(chat.star ? "取消关注" : "特别关注", systemImage: chat.star ? "heart.slash" : "heart.fill")
                                        }
                                        .tint(.pink)
                                    }
                                    Button {
                                        appState.toggleMute(chatId: chat.chatId)
                                    } label: {
                                        Label(chat.muted ? "取消静音" : "静音", systemImage: chat.muted ? "bell" : "bell.slash")
                                    }
                                    .tint(.orange)
                                    Button {
                                        appState.togglePin(chatId: chat.chatId)
                                    } label: {
                                        Label(chat.pinned ? "取消置顶" : "置顶", systemImage: chat.pinned ? "pin.slash" : "pin")
                                    }
                                    .tint(WADeskTheme.waGreen)
                                }
                            }
                        }
                        .listStyle(.plain)
                        .refreshable {
                            await appState.refreshAllChats(search: searchText)
                        }
                    }
                }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.large)
            .searchable(text: $searchText, placement: .navigationBarDrawer(displayMode: .always), prompt: isGroupTab ? "搜索群名称或聊天内容" : "搜索姓名、号码、标签或聊天内容")
            .onSubmit(of: .search) {
                Task { await appState.refreshAllChats(search: searchText) }
            }
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    if appState.waAccounts.count > 1 {
                        Menu {
                            Button {
                                appState.selectedAccountFilter = "all"
                                appState.syncFromMockStore(search: searchText)
                            } label: {
                                Label("全部号码", systemImage: appState.selectedAccountFilter == "all" ? "checkmark" : "phone.badge.checkmark")
                            }
                            ForEach(appState.waAccounts) { acc in
                                Button {
                                    appState.selectedAccountFilter = acc.account
                                    appState.syncFromMockStore(search: searchText)
                                } label: {
                                    Label(
                                        "\(acc.displayLabel)\(acc.state == "online" ? "" : "（离线）")",
                                        systemImage: appState.selectedAccountFilter == acc.account ? "checkmark" : "iphone"
                                    )
                                }
                            }
                        } label: {
                            HStack(spacing: 4) {
                                Circle()
                                    .fill(WADeskTheme.waGreen)
                                    .frame(width: 7, height: 7)
                                Text(selectedAccountLabel)
                                    .font(.caption.weight(.semibold))
                                Image(systemName: "chevron.down")
                                    .font(.caption2)
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(Color(.secondarySystemBackground), in: Capsule())
                        }
                    }
                }

                if !isGroupTab {
                    ToolbarItemGroup(placement: .topBarTrailing) {
                        Menu {
                            Button {
                                isSelecting.toggle()
                                selectedChatIds.removeAll()
                            } label: {
                                Label(isSelecting ? "退出多选" : "多选批量分组 / 打标", systemImage: "checkmark.circle")
                            }
                            Button {
                                showGroupManageSheet = true
                            } label: {
                                Label("新建 / 管理客户分组", systemImage: "square.stack.3d.up")
                            }
                            Button {
                                showTagFilterSheet = true
                            } label: {
                                Label("按标签筛选 / 新建标签", systemImage: "tag")
                            }
                            if !appState.archivedDirectChats.isEmpty {
                                Button {
                                    appState.directFilter = appState.directFilter == .archived ? .all : .archived
                                } label: {
                                    Label(appState.directFilter == .archived ? "返回全部会话" : "已归档会话 (\(appState.archivedDirectChats.count))", systemImage: "archivebox")
                                }
                            }
                        } label: {
                            Image(systemName: "ellipsis.circle")
                                .foregroundStyle(.primary)
                        }
                        .tint(.primary)

                        Button {
                            showNewChat = true
                        } label: {
                            Image(systemName: "plus.circle.fill")
                                .font(.title3)
                                .foregroundStyle(WADeskTheme.waGreen)
                        }
                        .accessibilityLabel("新增 WhatsApp 客户档案")
                    }
                }
            }
            .navigationDestination(item: $selectedChat) { chat in
                ChatDetailView(chat: chat)
            }
            .sheet(isPresented: $showNewChat) {
                NewCustomerChatSheet { created in
                    showNewChat = false
                    selectedChat = created
                }
            }
            .sheet(isPresented: $showTagFilterSheet) {
                TagFilterAndManageSheet(
                    selectedTagId: activeTagDef?.id,
                    onPickTag: { tid in
                        appState.directFilter = tid == nil ? .all : .tag(tid!)
                        showTagFilterSheet = false
                    }
                )
            }
            .sheet(isPresented: $showGroupManageSheet) {
                AssignCustomerGroupsSheet(chatIds: [], isManageOnly: true)
            }
            .sheet(isPresented: $showBatchGroupSheet) {
                AssignCustomerGroupsSheet(chatIds: Array(selectedChatIds), isManageOnly: false) {
                    isSelecting = false
                    selectedChatIds.removeAll()
                }
            }
            .sheet(isPresented: $showBatchTagSheet) {
                AssignCustomerTagsSheet(chatIds: Array(selectedChatIds)) {
                    isSelecting = false
                    selectedChatIds.removeAll()
                }
            }
            .onChange(of: appState.pendingDeepLinkChatId) { _, newValue in
                guard let targetId = newValue, !targetId.isEmpty else { return }
                let matchInThisTab = (isGroupTab ? appState.groupChats : (appState.directChats + appState.archivedDirectChats)).first(where: { $0.chatId == targetId })
                if let chat = matchInThisTab {
                    selectedChat = chat
                    appState.pendingDeepLinkChatId = nil
                }
            }
            .onAppear {
                if let targetId = appState.pendingDeepLinkChatId, !targetId.isEmpty {
                    let matchInThisTab = (isGroupTab ? appState.groupChats : (appState.directChats + appState.archivedDirectChats)).first(where: { $0.chatId == targetId })
                    if let chat = matchInThisTab {
                        selectedChat = chat
                        appState.pendingDeepLinkChatId = nil
                    }
                }
            }
        }
    }

    private var selectedAccountLabel: String {
        if appState.selectedAccountFilter == "all" { return "全部号码" }
        return appState.waAccounts.first(where: { $0.account == appState.selectedAccountFilter })?.displayLabel ?? "当前号码"
    }

    private func toggleSelect(_ id: String) {
        if selectedChatIds.contains(id) {
            selectedChatIds.remove(id)
        } else {
            selectedChatIds.insert(id)
        }
    }

    // 1:1 Desktop filter bar: 所有 / 未读 / 特别关注 / 待回复 / 待跟进 + 自定义颜色分组 + 标签筛选
    private var desktopFilterStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                filterChip(title: "所有", count: 0, active: appState.directFilter == .all) {
                    appState.directFilter = .all
                }
                filterChip(title: "未读", count: unreadChatCount, active: appState.directFilter == .unread) {
                    appState.directFilter = .unread
                }
                filterChip(title: "特别关注", count: starChatCount, active: appState.directFilter == .star) {
                    appState.directFilter = .star
                }
                if replyChatCount > 0 || appState.directFilter == .reply {
                    filterChip(title: "待回复", count: replyChatCount, active: appState.directFilter == .reply, accent: WADeskTheme.warningAmber) {
                        appState.directFilter = .reply
                    }
                }
                if followupChatCount > 0 || appState.directFilter == .followup {
                    filterChip(title: "待跟进", count: followupChatCount, active: appState.directFilter == .followup, accent: WADeskTheme.dangerRed) {
                        appState.directFilter = .followup
                    }
                }

                // Inline custom chat groups (1:1 desktop MAX_INLINE_GROUPS = 3 + more)
                ForEach(appState.mockStore.chatGroups.prefix(4)) { grp in
                    let cnt = appState.directChats.filter { $0.groups.contains(grp.id) }.count
                    let active = appState.directFilter == .group(grp.id)
                    Button {
                        appState.directFilter = active ? .all : .group(grp.id)
                    } label: {
                        HStack(spacing: 5) {
                            Circle()
                                .fill(WADeskTheme.listColor(grp.color))
                                .frame(width: 7, height: 7)
                            Text(grp.name)
                                .font(.caption.weight(active ? .semibold : .medium))
                            if cnt > 0 {
                                Text("\(cnt)")
                                    .font(.caption2.weight(.semibold).monospacedDigit())
                            }
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(active ? WADeskTheme.primaryBlue : Color(.secondarySystemBackground), in: Capsule())
                        .foregroundStyle(active ? .white : .primary)
                    }
                    .buttonStyle(.plain)
                }

                // Tag filter chip
                Button {
                    showTagFilterSheet = true
                } label: {
                    HStack(spacing: 5) {
                        if let t = activeTagDef {
                            Circle()
                                .fill(WADeskTheme.listColor(t.color))
                                .frame(width: 7, height: 7)
                            Text(t.name)
                                .font(.caption.weight(.semibold))
                        } else {
                            Image(systemName: "tag")
                                .font(.caption2)
                            Text("标签")
                                .font(.caption.weight(.medium))
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(activeTagDef != nil ? WADeskTheme.primaryBlue : Color(.secondarySystemBackground), in: Capsule())
                    .foregroundStyle(activeTagDef != nil ? .white : .primary)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
        }
        .background(Color(.systemBackground))
    }

    private func filterChip(title: String, count: Int, active: Bool, accent: Color = WADeskTheme.primaryBlue, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 4) {
                Text(title)
                    .font(.caption.weight(active ? .semibold : .medium))
                if count > 0 {
                    Text("\(count)")
                        .font(.caption2.weight(.semibold).monospacedDigit())
                        .foregroundStyle(active ? .white.opacity(0.92) : accent)
                }
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 6)
            .background(active ? accent : Color(.secondarySystemBackground), in: Capsule())
            .foregroundStyle(active ? .white : .primary)
        }
        .buttonStyle(.plain)
    }

    private var batchSelectionTopBar: some View {
        HStack(spacing: 10) {
            Button {
                isSelecting = false
                selectedChatIds.removeAll()
            } label: {
                Image(systemName: "xmark")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(.secondary)
            }
            Text("已选 \(selectedChatIds.count)")
                .font(.caption.weight(.semibold).monospacedDigit())
            Button {
                let allIds = Set(visibleChats.map(\.chatId))
                if selectedChatIds == allIds {
                    selectedChatIds.removeAll()
                } else {
                    selectedChatIds = allIds
                }
            } label: {
                Text(selectedChatIds.count == visibleChats.count && !visibleChats.isEmpty ? "取消全选" : "全选")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(WADeskTheme.primaryBlue)
            }
            Spacer()
            Button {
                showBatchGroupSheet = true
            } label: {
                Label("分组", systemImage: "square.stack.3d.up")
                    .font(.caption.weight(.semibold))
            }
            .buttonStyle(.bordered)
            .controlSize(.mini)
            .disabled(selectedChatIds.isEmpty)

            Button {
                showBatchTagSheet = true
            } label: {
                Label("标签", systemImage: "tag")
                    .font(.caption.weight(.semibold))
            }
            .buttonStyle(.borderedProminent)
            .tint(WADeskTheme.primaryBlue)
            .controlSize(.mini)
            .disabled(selectedChatIds.isEmpty)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(WADeskTheme.primaryBlue.opacity(0.06))
    }
}

struct ChatRowView: View {
    @Environment(AppState.self) private var appState
    let chat: ChatSummary

    var body: some View {
        let _ = appState.storeRevision
        HStack(alignment: .center, spacing: 12) {
            ChatAvatarView(chat: chat, size: 48)

            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline, spacing: 5) {
                    if chat.pinned {
                        Image(systemName: "pin.fill")
                            .font(.system(size: 10))
                            .foregroundStyle(WADeskTheme.waGreen)
                    }
                    if chat.star && !chat.isGroup {
                        Image(systemName: "heart.fill")
                            .font(.system(size: 10))
                            .foregroundStyle(.pink)
                    }
                    Text(chat.name)
                        .font(.body.weight(chat.unread > 0 ? .semibold : .medium))
                        .foregroundStyle(.primary)
                        .lineLimit(1)

                    if !chat.tier.isEmpty && !chat.isGroup {
                        CustomerRankBadgeView(tier: chat.tier, size: .xs)
                    }

                    Spacer(minLength: 4)

                    Text(WADeskTheme.formatRelativeTime(chat.lastMessageAt))
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(chat.unread > 0 ? WADeskTheme.waGreen : .secondary)
                }

                HStack(alignment: .center, spacing: 6) {
                    if chat.lastMessageSide == "out" {
                        let resolvedStatus = chat.lastMessageStatus.isEmpty
                            ? (appState.mockStore.messages(for: chat.chatId).last?.status ?? "sent")
                            : chat.lastMessageStatus
                        if resolvedStatus != "revoked" {
                            WhatsAppReceiptTickView(status: resolvedStatus, compact: true)
                        }
                    }
                    Text(chat.lastMessageText.isEmpty ? "暂无消息" : chat.lastMessageText)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)

                    Spacer(minLength: 4)

                    if chat.muted {
                        Image(systemName: "bell.slash.fill")
                            .font(.caption2)
                            .foregroundStyle(.tertiary)
                    }
                    if chat.unread > 0 {
                        Text(chat.unread > 99 ? "99+" : "\(chat.unread)")
                            .font(.caption2.weight(.bold).monospacedDigit())
                            .foregroundStyle(.white)
                            .padding(.horizontal, 6.5)
                            .padding(.vertical, 2)
                            .background(chat.muted ? Color.gray : WADeskTheme.waGreen, in: Capsule())
                    }
                }

                // 1:1 PRODUCT.md #6: Customer card shows up to 3 tags (+N), NO follow-up status clutter.
                if !chat.isGroup && (!chat.tags.isEmpty || !chat.groups.isEmpty) {
                    HStack(spacing: 4) {
                        ForEach(chat.groups.prefix(1), id: \.self) { gid in
                            if let grp = appState.mockStore.chatGroupDef(for: gid) {
                                HStack(spacing: 3) {
                                    Circle()
                                        .fill(WADeskTheme.listColor(grp.color))
                                        .frame(width: 5, height: 5)
                                    Text(grp.name)
                                }
                                .font(.system(size: 10, weight: .medium))
                                .foregroundStyle(.secondary)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(Color(.tertiarySystemFill), in: Capsule())
                            }
                        }
                        ForEach(chat.tags.prefix(3), id: \.self) { tid in
                            let def = appState.mockStore.tagDef(for: tid)
                            let color = WADeskTheme.listColor(def?.color ?? "blue")
                            Text(def?.name ?? tid)
                                .font(.system(size: 10, weight: .medium))
                                .foregroundStyle(color)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(color.opacity(0.12), in: Capsule())
                        }
                        if chat.tags.count > 3 {
                            Text("+\(chat.tags.count - 3)")
                                .font(.system(size: 10, weight: .semibold).monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                    }
                    .lineLimit(1)
                }
            }
        }
        .contentShape(Rectangle())
    }
}

struct ChatAvatarView: View {
    @Environment(AppState.self) private var appState
    let chat: ChatSummary
    let size: CGFloat

    @State private var remoteImage: UIImage?

    private var localImage: UIImage? {
        LocalMediaResolver.loadAvatarImage(relativePath: chat.avatarUrl)
    }

    var body: some View {
        ZStack {
            if let img = localImage ?? remoteImage {
                Image(uiImage: img)
                    .resizable()
                    .scaledToFill()
                    .frame(width: size, height: size)
                    .clipShape(Circle())
            } else {
                Circle()
                    .fill(chat.isGroup ? WADeskTheme.primaryBlue.opacity(0.15) : WADeskTheme.waGreen.opacity(0.15))
                    .frame(width: size, height: size)
                if chat.isGroup {
                    Image(systemName: "person.3.fill")
                        .font(.system(size: size * 0.36))
                        .foregroundStyle(WADeskTheme.primaryBlue)
                } else {
                    Text(String(chat.name.trimmingCharacters(in: .whitespaces).prefix(1)).uppercased())
                        .font(.system(size: size * 0.4, weight: .semibold))
                        .foregroundStyle(WADeskTheme.waGreen)
                }
            }
        }
        .task(id: chat.avatarUrl) {
            guard localImage == nil, !chat.avatarUrl.isEmpty, chat.avatarUrl.hasPrefix("/api/") else { return }
            let key = "avatar_\(chat.avatarUrl)@160"
            remoteImage = await appState.fetchRemoteImage(cacheKey: key, maxPixelSize: 160) {
                try await appState.api.fetchBinary(path: chat.avatarUrl)
            }
        }
    }
}

// MARK: - 1:1 Desktop New WhatsApp Customer Sheet (fidelity-lifecycle.js)

struct NewCustomerChatSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss
    let onStartChat: (ChatSummary) -> Void

    @State private var dialCode = "+1"
    @State private var phoneInput = ""
    @State private var nameInput = ""
    @State private var selectedAccount = ""
    @State private var selectedLanguage = ""
    @State private var selectedCountry = "美国"
    @State private var selectedSource = "广告投流"
    @State private var demandInput = ""
    @State private var isChecking = false
    @State private var checkResult: NumberCheckResult?

    private let dialOptions = [
        ("+1", "美国/波多黎各 +1"),
        ("+52", "墨西哥 +52"),
        ("+55", "巴西 +55"),
        ("+44", "英国 +44"),
        ("+34", "西班牙 +34"),
        ("+61", "澳大利亚 +61"),
        ("+86", "中国 +86"),
    ]

    private let countryOptions = ["美国", "波多黎各", "加拿大", "墨西哥", "英国", "澳大利亚", "其他地区"]

    private var fullPhone: String {
        let raw = phoneInput.trimmingCharacters(in: .whitespacesAndNewlines)
        if raw.hasPrefix("+") { return raw }
        return "\(dialCode) \(raw)"
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("WhatsApp 号码验证（必填）") {
                    HStack(spacing: 8) {
                        Picker("区号", selection: $dialCode) {
                            ForEach(dialOptions, id: \.0) { code, label in
                                Text(label).tag(code)
                            }
                        }
                        .labelsHidden()
                        .frame(maxWidth: 145)

                        TextField("输入手机号", text: $phoneInput)
                            .keyboardType(.phonePad)
                    }

                    Button {
                        Task { await runCheck() }
                    } label: {
                        HStack {
                            if isChecking { ProgressView().controlSize(.small) }
                            Text(isChecking ? "正在向 WhatsApp 核验号码…" : "立即查号验证是否已开通 WhatsApp")
                        }
                    }
                    .disabled(phoneInput.filter(\.isNumber).count < 6 || isChecking)

                    if let res = checkResult {
                        HStack(spacing: 8) {
                            Image(systemName: res.registered ? "checkmark.seal.fill" : "exclamationmark.triangle.fill")
                                .foregroundStyle(res.registered ? WADeskTheme.waGreen : WADeskTheme.warningAmber)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(res.registered ? "已开通 WhatsApp" : "未检测到注册记录")
                                    .font(.subheadline.weight(.semibold))
                                Text(res.phone)
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                }

                Section("客户基础档案") {
                    TextField("客户称呼（选填，留空默认用手机号）", text: $nameInput)

                    if !appState.waAccounts.isEmpty {
                        Picker("归属接待号", selection: $selectedAccount) {
                            ForEach(appState.waAccounts) { acc in
                                Text("\(acc.displayLabel)\(acc.state == "online" ? "" : "（离线）")").tag(acc.account)
                            }
                        }
                    }

                    Picker("沟通语言", selection: $selectedLanguage) {
                        ForEach(DesktopBusinessCatalog.customerLanguages, id: \.id) { item in
                            Text(item.label).tag(item.id)
                        }
                    }

                    Picker("国家地区", selection: $selectedCountry) {
                        ForEach(countryOptions, id: \.self) { c in
                            Text(c).tag(c)
                        }
                    }

                    Picker("来源渠道", selection: $selectedSource) {
                        ForEach(DesktopBusinessCatalog.sources, id: \.self) { src in
                            Text(src).tag(src)
                        }
                    }

                    TextField("初步需求（选填：记录客户首句来意）", text: $demandInput)
                }
            }
            .navigationTitle("新增 WhatsApp 客户档案")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("创建并聊天") {
                        let phone = fullPhone
                        let name = nameInput
                        let acc = selectedAccount
                        let lang = selectedLanguage
                        let country = selectedCountry
                        let src = selectedSource
                        let notes = demandInput
                        let chat = appState.mockStore.startNewCustomerChat(
                            phone: phone,
                            name: name,
                            accountId: acc,
                            language: lang,
                            country: country,
                            source: src,
                            demand: notes
                        )
                        appState.syncFromMockStore()
                        appState.runOnlineSync("新建客户档案") {
                            try await appState.api.createCustomer(
                                phone: phone, name: name.isEmpty ? phone : name,
                                account: acc, source: src, language: lang, country: country, notes: notes
                            )
                            await appState.refreshAllChats()
                        }
                        onStartChat(chat)
                    }
                    .fontWeight(.semibold)
                    .disabled(phoneInput.filter(\.isNumber).count < 6)
                }
            }
            .onAppear {
                if selectedAccount.isEmpty {
                    selectedAccount = appState.waAccounts.first(where: { $0.state == "online" })?.account ?? appState.waAccounts.first?.account ?? ""
                }
            }
        }
    }

    private func runCheck() async {
        isChecking = true
        defer { isChecking = false }
        let clean = fullPhone
        let acc = selectedAccount.isEmpty ? (appState.waAccounts.first?.account ?? "") : selectedAccount
        guard !acc.isEmpty else {
            appState.showToast("暂无可用 WhatsApp 号码")
            return
        }
        checkResult = try? await appState.api.checkNumber(account: acc, number: clean)
    }
}

// MARK: - Tag & Custom Group Sheets (1:1 Desktop)

struct TagFilterAndManageSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss
    let selectedTagId: String?
    let onPickTag: (String?) -> Void

    @State private var newName = ""
    @State private var newColor = "blue"

    var body: some View {
        NavigationStack {
            List {
                if selectedTagId != nil {
                    Button {
                        onPickTag(nil)
                    } label: {
                        Label("全部会话（清除标签筛选）", systemImage: "xmark.circle")
                            .foregroundStyle(WADeskTheme.primaryBlue)
                    }
                }

                Section("按标签筛选会话") {
                    if appState.mockStore.tagDefs.isEmpty {
                        Text("还没有标签，可在下方快速新建")
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(appState.mockStore.tagDefs) { tag in
                            let cnt = appState.directChats.filter { $0.tags.contains(tag.id) }.count
                            Button {
                                onPickTag(tag.id)
                            } label: {
                                HStack {
                                    Circle()
                                        .fill(WADeskTheme.listColor(tag.color))
                                        .frame(width: 9, height: 9)
                                    Text(tag.name)
                                        .foregroundStyle(.primary)
                                    if tag.shared {
                                        Text("团队")
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                            .padding(.horizontal, 5)
                                            .padding(.vertical, 1)
                                            .background(Color(.tertiarySystemFill), in: Capsule())
                                    }
                                    Spacer()
                                    if cnt > 0 {
                                        Text("\(cnt)")
                                            .font(.caption.monospacedDigit())
                                            .foregroundStyle(.secondary)
                                    }
                                    if selectedTagId == tag.id {
                                        Image(systemName: "checkmark")
                                            .foregroundStyle(WADeskTheme.primaryBlue)
                                    }
                                }
                            }
                            .swipeActions {
                                if !tag.shared {
                                    Button("删除", role: .destructive) {
                                        let tid = tag.id
                                        appState.mockStore.deleteTag(id: tid)
                                        appState.syncFromMockStore()
                                        appState.runOnlineSync("删除标签", refreshWorkspace: true) {
                                            try await appState.api.updateWorkspaceMeta(deleteTagId: tid)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                Section("快速新建个人标签") {
                    TextField("输入新标签名称", text: $newName)
                    ColorDotPickerRow(selected: $newColor)
                    Button("新建并立即筛选") {
                        let name = newName
                        let color = newColor
                        let created = appState.mockStore.createTag(name: name, color: color)
                        newName = ""
                        appState.syncFromMockStore()
                        appState.runOnlineSync("新建标签", refreshWorkspace: true) {
                            try await appState.api.updateWorkspaceMeta(createTagName: name, createTagColor: color)
                        }
                        onPickTag(created.id)
                    }
                    .disabled(newName.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
            .navigationTitle("客户标签")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

struct AssignCustomerTagsSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss
    let chatIds: [String]
    var onSaved: (() -> Void)? = nil

    @State private var selectedIds: Set<String> = []
    @State private var newTagName = ""
    @State private var newTagColor = "blue"

    var body: some View {
        NavigationStack {
            List {
                Section(chatIds.count > 1 ? "为 \(chatIds.count) 位客户批量打标签" : "勾选客户标签") {
                    ForEach(appState.mockStore.tagDefs) { tag in
                        let checked = selectedIds.contains(tag.id)
                        Button {
                            if checked { selectedIds.remove(tag.id) } else { selectedIds.insert(tag.id) }
                        } label: {
                            HStack {
                                Circle()
                                    .fill(WADeskTheme.listColor(tag.color))
                                    .frame(width: 9, height: 9)
                                Text(tag.name)
                                    .foregroundStyle(.primary)
                                if tag.shared {
                                    Text("团队")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                                Spacer()
                                Image(systemName: checked ? "checkmark.circle.fill" : "circle")
                                    .foregroundStyle(checked ? WADeskTheme.primaryBlue : .secondary)
                            }
                        }
                    }
                }

                Section("新建标签并勾选") {
                    HStack {
                        TextField("新标签名", text: $newTagName)
                        Button("添加") {
                            let name = newTagName
                            let color = newTagColor
                            let created = appState.mockStore.createTag(name: name, color: color)
                            selectedIds.insert(created.id)
                            newTagName = ""
                            appState.syncFromMockStore()
                            appState.runOnlineSync("新建标签", refreshWorkspace: true) {
                                try await appState.api.updateWorkspaceMeta(createTagName: name, createTagColor: color)
                            }
                        }
                        .disabled(newTagName.trimmingCharacters(in: .whitespaces).isEmpty)
                    }
                    ColorDotPickerRow(selected: $newTagColor)
                }
            }
            .navigationTitle("设置客户标签")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        let ids = chatIds
                        let tags = Array(selectedIds)
                        appState.mockStore.setCustomerTags(chatIds: ids, tagIds: tags)
                        appState.syncFromMockStore()
                        appState.runOnlineSync("设置客户标签") {
                            for cid in ids {
                                try await appState.api.patchCustomer(chatId: cid, tags: tags)
                            }
                            await appState.refreshAllChats()
                        }
                        onSaved?()
                        dismiss()
                    }
                    .fontWeight(.semibold)
                }
            }
            .onAppear {
                if chatIds.count == 1, let c = appState.chatById(chatIds[0]) {
                    selectedIds = Set(c.tags)
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

struct AssignCustomerGroupsSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss
    let chatIds: [String]
    let isManageOnly: Bool
    var onSaved: (() -> Void)? = nil

    @State private var selectedIds: Set<String> = []
    @State private var newGroupName = ""
    @State private var newGroupColor = "crimson"

    var body: some View {
        NavigationStack {
            List {
                Section(isManageOnly ? "我的自定义分组" : (chatIds.count > 1 ? "批量加入客户分组（\(chatIds.count) 人）" : "选择客户所属分组")) {
                    ForEach(appState.mockStore.chatGroups) { grp in
                        let cnt = appState.directChats.filter { $0.groups.contains(grp.id) }.count
                        let checked = selectedIds.contains(grp.id)
                        Button {
                            guard !isManageOnly else { return }
                            if checked { selectedIds.remove(grp.id) } else { selectedIds.insert(grp.id) }
                        } label: {
                            HStack {
                                Circle()
                                    .fill(WADeskTheme.listColor(grp.color))
                                    .frame(width: 9, height: 9)
                                Text(grp.name)
                                    .foregroundStyle(.primary)
                                Spacer()
                                Text("\(cnt) 位")
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(.secondary)
                                if !isManageOnly {
                                    Image(systemName: checked ? "checkmark.circle.fill" : "circle")
                                        .foregroundStyle(checked ? WADeskTheme.primaryBlue : .secondary)
                                }
                            }
                        }
                        .swipeActions {
                            Button("删除", role: .destructive) {
                                let gid = grp.id
                                appState.mockStore.deleteChatGroup(id: gid)
                                selectedIds.remove(gid)
                                appState.syncFromMockStore()
                                appState.runOnlineSync("删除分组", refreshWorkspace: true) {
                                    try await appState.api.updateWorkspaceMeta(deleteChatGroupId: gid)
                                }
                            }
                        }
                    }
                }

                Section("新建分组") {
                    HStack {
                        TextField("如：高意向 / 待付款", text: $newGroupName)
                        Button("创建") {
                            let name = newGroupName
                            let color = newGroupColor
                            let created = appState.mockStore.createChatGroup(name: name, color: color)
                            if !isManageOnly { selectedIds.insert(created.id) }
                            newGroupName = ""
                            appState.syncFromMockStore()
                            appState.runOnlineSync("新建分组", refreshWorkspace: true) {
                                try await appState.api.updateWorkspaceMeta(createChatGroupName: name, createChatGroupColor: color)
                            }
                        }
                        .disabled(newGroupName.trimmingCharacters(in: .whitespaces).isEmpty)
                    }
                    ColorDotPickerRow(selected: $newGroupColor)
                }
            }
            .navigationTitle(isManageOnly ? "管理客户分组" : "客户分组")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(isManageOnly ? "关闭" : "取消") { dismiss() } }
                if !isManageOnly {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("保存") {
                            let ids = chatIds
                            let groups = Array(selectedIds)
                            appState.mockStore.setCustomerGroups(chatIds: ids, groupIds: groups)
                            appState.syncFromMockStore()
                            appState.runOnlineSync("设置客户分组") {
                                for cid in ids {
                                    try await appState.api.patchCustomer(chatId: cid, groups: groups)
                                }
                                await appState.refreshAllChats()
                            }
                            onSaved?()
                            dismiss()
                        }
                        .fontWeight(.semibold)
                    }
                }
            }
            .onAppear {
                if !isManageOnly, chatIds.count == 1, let c = appState.chatById(chatIds[0]) {
                    selectedIds = Set(c.groups)
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

struct ColorDotPickerRow: View {
    @Binding var selected: String

    var body: some View {
        HStack(spacing: 10) {
            Text("颜色")
                .font(.subheadline)
                .foregroundStyle(.secondary)
            Spacer()
            ForEach(DesktopBusinessCatalog.listColors, id: \.id) { item in
                Button {
                    selected = item.id
                } label: {
                    Circle()
                        .fill(WADeskTheme.listColor(item.id))
                        .frame(width: 22, height: 22)
                        .overlay {
                            if selected == item.id {
                                Circle().strokeBorder(.white, lineWidth: 2)
                                Circle().strokeBorder(Color.primary, lineWidth: 1)
                            }
                        }
                }
                .buttonStyle(.plain)
                .accessibilityLabel(item.label)
            }
        }
    }
}
