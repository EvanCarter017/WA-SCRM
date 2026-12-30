import SwiftUI
import UIKit

struct ChatListView: View {
    @Environment(AppState.self) private var appState
    let title: String
    let isGroupTab: Bool

    @State private var searchText = ""
    @FocusState private var searchFocused: Bool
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
        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return list }
        let searchPool: [ChatSummary]
        if !isGroupTab && appState.directFilter == .all && !appState.archivedDirectChats.isEmpty {
            var merged = list
            var seen = Set(list.map(\.compositeKey))
            for item in appState.archivedDirectChats where !seen.contains(item.compositeKey) {
                seen.insert(item.compositeKey)
                merged.append(item)
            }
            searchPool = merged
        } else {
            searchPool = list
        }
        return searchPool.filter { chat in
            appState.mockStore.matchesCustomerSearch(chat, query: q, includeMessages: true)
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
            // Keep List as the direct root child of NavigationStack (no outer VStack, no sibling horizontal
            // ScrollView above List, no .large title + .searchable drawer inset fight) so UIRefreshControl
            // pulls and snaps back smoothly on iOS 17–26/27 without ever stalling halfway.
            List {
                // Row 0: Always-accessible inline search bar + WhatsApp-style filter strip inside List
                VStack(spacing: 0) {
                    inlineSearchBar
                    if !isGroupTab && appState.directFilter != .archived {
                        desktopFilterStrip
                    }
                    Divider().opacity(0.45)
                }
                .listRowInsets(EdgeInsets())
                .listRowSeparator(.hidden)
                .listRowBackground(Color.clear)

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

                if visibleChats.isEmpty {
                    if appState.isBootstrappingChats && searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        VStack(spacing: 12) {
                            ProgressView()
                                .controlSize(.regular)
                            Text("正在同步最新会话…")
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 64)
                        .listRowInsets(EdgeInsets())
                        .listRowSeparator(.hidden)
                        .listRowBackground(Color.clear)
                    } else {
                        ContentUnavailableView(
                            searchText.isEmpty ? (isGroupTab ? "暂无群聊" : "当前筛选下没有会话") : "没有找到匹配会话",
                            systemImage: isGroupTab ? "person.3" : "bubble.left.and.bubble.right",
                            description: Text(searchText.isEmpty ? "下拉可手动刷新，客户或群消息同步后会实时显示在这里。" : "支持按客户名、手机号、标签、备注、订单号或聊天正文搜索。")
                        )
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 56)
                        .listRowInsets(EdgeInsets())
                        .listRowSeparator(.hidden)
                        .listRowBackground(Color.clear)
                    }
                } else {
                    ForEach(visibleChats) { chat in
                        Button {
                            if isSelecting && !isGroupTab {
                                toggleSelect(chat.compositeKey)
                            } else {
                                selectedChat = chat
                            }
                        } label: {
                            HStack(spacing: 10) {
                                if isSelecting && !isGroupTab {
                                    Image(systemName: selectedChatIds.contains(chat.compositeKey) ? "checkmark.circle.fill" : "circle")
                                        .font(.title3)
                                        .foregroundStyle(selectedChatIds.contains(chat.compositeKey) ? WADeskTheme.primaryBlue : .secondary)
                                }
                                ChatRowView(chat: chat)
                            }
                        }
                        .buttonStyle(.plain)
                        .listRowInsets(EdgeInsets(top: 9, leading: 14, bottom: 9, trailing: 14))
                        .swipeActions(edge: .leading, allowsFullSwipe: true) {
                            Button {
                                appState.toggleUnread(chatId: chat.compositeKey)
                            } label: {
                                Label(chat.unread > 0 ? "标为已读" : "标为未读", systemImage: chat.unread > 0 ? "envelope.open" : "envelope.badge")
                            }
                            .tint(WADeskTheme.primaryBlue)
                        }
                        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                            if !isGroupTab {
                                Button {
                                    appState.toggleArchived(chatId: chat.compositeKey)
                                } label: {
                                    Label(chat.archived ? "取消归档" : "归档", systemImage: "archivebox")
                                }
                                .tint(.gray)

                                Button {
                                    appState.toggleStar(chatId: chat.compositeKey)
                                } label: {
                                    Label(chat.star ? "取消关注" : "特别关注", systemImage: chat.star ? "heart.slash" : "heart.fill")
                                }
                                .tint(.pink)
                            }
                            Button {
                                appState.toggleMute(chatId: chat.compositeKey)
                            } label: {
                                Label(chat.muted ? "取消静音" : "静音", systemImage: chat.muted ? "bell" : "bell.slash")
                            }
                            .tint(.orange)
                            Button {
                                appState.togglePin(chatId: chat.compositeKey)
                            } label: {
                                Label(chat.pinned ? "取消置顶" : "置顶", systemImage: chat.pinned ? "pin.slash" : "pin")
                            }
                            .tint(WADeskTheme.waGreen)
                        }
                    }
                }
            }
            .listStyle(.plain)
            .scrollDismissesKeyboard(.interactively)
            .refreshable {
                await appState.pullToRefreshChats(refreshWorkspaceMeta: true)
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if isSelecting && !isGroupTab {
                    VStack(spacing: 0) {
                        Divider().opacity(0.45)
                        batchSelectionTopBar
                    }
                    .background(.bar)
                }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    if appState.waAccounts.count > 1 || appState.isMultiSiteSession {
                        Menu {
                            Button {
                                appState.selectedAccountFilter = "all"
                                appState.syncFromMockStore(search: searchText)
                            } label: {
                                Label(
                                    appState.isMultiSiteSession
                                        ? "全部子站 · \(appState.waAccounts.count) 个号码"
                                        : "全部号码",
                                    systemImage: appState.selectedAccountFilter == "all" ? "checkmark" : "phone.badge.checkmark"
                                )
                            }

                            if appState.isMultiSiteSession {
                                ForEach(appState.boundSites, id: \.self) { sid in
                                    let siteAccs = appState.waAccounts.filter { $0.site == sid }
                                    let siteUnread = appState.mockStore.allDirectUnfiltered()
                                        .filter { !$0.archived && $0.site == sid }
                                        .reduce(0) { $0 + max(0, $1.unread) }
                                    Section(siteUnread > 0 ? "子站 \(sid)（\(siteUnread) 未读）" : "子站 \(sid)") {
                                        Button {
                                            appState.selectedAccountFilter = "site:\(sid)"
                                            appState.syncFromMockStore(search: searchText)
                                        } label: {
                                            Label(
                                                "整个 \(sid) 子站（\(siteAccs.count) 号）",
                                                systemImage: appState.selectedAccountFilter == "site:\(sid)" ? "checkmark" : "square.stack.3d.up"
                                            )
                                        }
                                        ForEach(siteAccs) { acc in
                                            Button {
                                                appState.selectedAccountFilter = acc.accountKey
                                                appState.syncFromMockStore(search: searchText)
                                            } label: {
                                                Label(
                                                    "\(acc.displayLabel)\(acc.state == "online" ? "" : "（离线）")",
                                                    systemImage: appState.selectedAccountFilter == acc.accountKey ? "checkmark" : "iphone"
                                                )
                                            }
                                        }
                                    }
                                }
                            } else {
                                ForEach(appState.waAccounts) { acc in
                                    Button {
                                        appState.selectedAccountFilter = acc.accountKey
                                        appState.syncFromMockStore(search: searchText)
                                    } label: {
                                        Label(
                                            "\(acc.displayLabel)\(acc.state == "online" ? "" : "（离线）")",
                                            systemImage: (appState.selectedAccountFilter == acc.accountKey || appState.selectedAccountFilter == acc.account) ? "checkmark" : "iphone"
                                        )
                                    }
                                }
                            }
                        } label: {
                            HStack(spacing: 4) {
                                Circle()
                                    .fill(WADeskTheme.waGreen)
                                    .frame(width: 7, height: 7)
                                Text(selectedAccountLabel)
                                    .font(.caption.weight(.semibold))
                                    .lineLimit(1)
                                Image(systemName: "chevron.down")
                                    .font(.caption2)
                            }
                            .frame(maxWidth: 132)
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
            .onChange(of: appState.pendingDeepLinkChatId) { _, _ in
                consumePendingDeepLinkIfReady()
            }
            .onChange(of: appState.storeRevision) { _, _ in
                consumePendingDeepLinkIfReady()
            }
            .onAppear {
                consumePendingDeepLinkIfReady()
            }
        }
    }

    private func consumePendingDeepLinkIfReady() {
        guard let targetId = appState.pendingDeepLinkChatId, !targetId.isEmpty else { return }
        let pool = isGroupTab ? appState.groupChats : (appState.directChats + appState.archivedDirectChats)
        if let chat = pool.first(where: { $0.compositeKey == targetId }) ?? pool.first(where: { $0.chatId == targetId }) {
            selectedChat = chat
            appState.pendingDeepLinkChatId = nil
        }
    }

    private var selectedAccountLabel: String {
        let f = appState.selectedAccountFilter
        if f == "all" {
            return appState.isMultiSiteSession ? "全站 (\(appState.boundSites.count))" : "全部号码"
        }
        if f.hasPrefix("site:") {
            return "子站 \(f.dropFirst(5))"
        }
        if let acc = appState.waAccounts.first(where: { $0.accountKey == f || $0.account == f }) {
            return acc.displayLabel
        }
        return "当前号码"
    }

    private func toggleSelect(_ id: String) {
        if selectedChatIds.contains(id) {
            selectedChatIds.remove(id)
        } else {
            selectedChatIds.insert(id)
        }
    }

    private var inlineSearchBar: some View {
        HStack(spacing: 8) {
            HStack(spacing: 7) {
                Image(systemName: "magnifyingglass")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                TextField(
                    isGroupTab ? "搜索群名称或聊天内容" : "搜索姓名、号码、标签、备注或订单号",
                    text: $searchText
                )
                .font(.subheadline)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.search)
                .focused($searchFocused)
                if !searchText.isEmpty {
                    Button {
                        searchText = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 11, style: .continuous))

            if searchFocused {
                Button("取消") {
                    searchText = ""
                    searchFocused = false
                }
                .font(.subheadline)
                .foregroundStyle(WADeskTheme.primaryBlue)
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 14)
        .padding(.top, 8)
        .padding(.bottom, (isGroupTab || appState.directFilter == .archived) ? 8 : 2)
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
                let allIds = Set(visibleChats.map(\.compositeKey))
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
                            ? (appState.mockStore.messages(for: chat.compositeKey).last?.status ?? "sent")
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

                // Multi-site / multi-WA account badge + customer tags & custom group pills
                let sourceBadgeText: String? = {
                    guard appState.isMultiSiteSession || appState.waAccounts.count > 1 else { return nil }
                    if let acc = appState.waAccounts.first(where: { $0.accountKey == chat.accountKey }) {
                        let digits = acc.phone.filter(\.isNumber)
                        let tail = digits.count >= 4 ? String(digits.suffix(4)) : ""
                        if appState.isMultiSiteSession && !chat.site.isEmpty {
                            return tail.isEmpty ? chat.site : "\(chat.site)·\(tail)"
                        }
                        return acc.displayLabel
                    }
                    return appState.isMultiSiteSession && !chat.site.isEmpty ? chat.site : nil
                }()
                if sourceBadgeText != nil || (!chat.isGroup && (!chat.tags.isEmpty || !chat.groups.isEmpty)) {
                    HStack(spacing: 4) {
                        if let badge = sourceBadgeText {
                            HStack(spacing: 2.5) {
                                Image(systemName: "iphone")
                                    .font(.system(size: 8.5, weight: .semibold))
                                Text(badge)
                            }
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(WADeskTheme.primaryBlue)
                            .padding(.horizontal, 5.5)
                            .padding(.vertical, 2)
                            .background(WADeskTheme.primaryBlue.opacity(0.1), in: Capsule())
                        }
                        if !chat.isGroup {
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
                                CustomerTagPillView(tagId: tid, compact: true)
                            }
                            if chat.tags.count > 3 {
                                Text("+\(chat.tags.count - 3)")
                                    .font(.system(size: 10, weight: .semibold).monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                    .lineLimit(1)
                }
            }
        }
        .contentShape(Rectangle())
    }
}

/// PC-matched crisp solid colored customer tag pill (never leaks raw `tagmx...` internal IDs).
struct CustomerTagPillView: View {
    @Environment(AppState.self) private var appState
    let tagId: String
    var compact: Bool = false

    private var resolved: (name: String, color: Color)? {
        let _ = appState.storeRevision
        if let def = appState.mockStore.tagDef(for: tagId) {
            return (def.name, WADeskTheme.listColor(def.color))
        }
        // Hide raw unresolved internal IDs (e.g. "tagmx3d111yxz8o") while workspace metadata hydrates.
        let lower = tagId.lowercased()
        if lower.hasPrefix("tag") && lower.count >= 10 && lower.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "_" || $0 == "-" }) {
            return nil
        }
        let clean = tagId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return nil }
        return (clean, WADeskTheme.primaryBlue)
    }

    var body: some View {
        if let tag = resolved {
            Text(tag.name)
                .font(.system(size: compact ? 10 : 11, weight: .semibold))
                .foregroundStyle(.white)
                .lineLimit(1)
                .padding(.horizontal, compact ? 6.5 : 8)
                .padding(.vertical, compact ? 2 : 3)
                .background(tag.color, in: Capsule())
        }
    }
}

struct ChatAvatarView: View {
    @Environment(AppState.self) private var appState
    let chat: ChatSummary
    let size: CGFloat

    @State private var remoteImage: UIImage?

    private var resolvedAvatarPath: String {
        chat.resolvedAvatarPath
    }

    private var isRemoteAvatarPath: Bool {
        !resolvedAvatarPath.isEmpty && (resolvedAvatarPath.hasPrefix("/api/") || resolvedAvatarPath.hasPrefix("/site/"))
    }

    private var localImage: UIImage? {
        LocalMediaResolver.loadAvatarImage(relativePath: chat.avatarUrl)
    }

    private var avatarCacheKey: String {
        "avatar_\(resolvedAvatarPath)@160"
    }

    private var cachedMemoryAvatar: UIImage? {
        guard isRemoteAvatarPath else { return nil }
        return LocalMediaResolver.cachedImage(forKey: avatarCacheKey)
    }

    var body: some View {
        ZStack {
            if let img = localImage ?? cachedMemoryAvatar ?? remoteImage {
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
        .task(id: resolvedAvatarPath) {
            guard localImage == nil, cachedMemoryAvatar == nil, isRemoteAvatarPath else { return }
            remoteImage = await appState.fetchRemoteImage(cacheKey: avatarCacheKey, maxPixelSize: 160) {
                try await appState.api.fetchBinary(path: resolvedAvatarPath, site: chat.site)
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
    @State private var checkError: String?
    @State private var duplicateChat: ChatSummary?
    @State private var lastCheckedKey = ""
    @State private var debounceTask: Task<Void, Never>?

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

    private var e164Digits: String {
        let raw = phoneInput.trimmingCharacters(in: .whitespacesAndNewlines)
        let rawDigits = raw.filter(\.isNumber)
        guard !rawDigits.isEmpty else { return "" }
        if raw.hasPrefix("+") {
            return rawDigits
        }
        let dialDigits = dialCode.filter(\.isNumber)
        if dialDigits == "1" && rawDigits.count == 11 && rawDigits.hasPrefix("1") {
            return rawDigits
        }
        return dialDigits + rawDigits
    }

    private var isPhoneReadyForAutoCheck: Bool {
        let raw = phoneInput.trimmingCharacters(in: .whitespacesAndNewlines)
        let localDigits = raw.filter(\.isNumber)
        if raw.hasPrefix("+") {
            return localDigits.count >= 10
        }
        if dialCode == "+1" {
            return localDigits.count >= 10
        }
        return localDigits.count >= 8
    }

    private var fullPhone: String {
        let d = e164Digits
        return d.isEmpty ? "" : "+\(d)"
    }

    private var canCreateCustomer: Bool {
        guard duplicateChat == nil, !isChecking else { return false }
        if let res = checkResult {
            return res.registered
        }
        return false
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("WhatsApp 号码自动核验（必填）") {
                    HStack(spacing: 8) {
                        Picker("区号", selection: $dialCode) {
                            ForEach(dialOptions, id: \.0) { code, label in
                                Text(label).tag(code)
                            }
                        }
                        .labelsHidden()
                        .frame(maxWidth: 145)

                        TextField("输入手机号（自动检测）", text: $phoneInput)
                            .keyboardType(.phonePad)
                    }

                    // 1:1 PC Web automatic check status card (zero manual check button needed!)
                    if let dup = duplicateChat {
                        HStack(spacing: 10) {
                            Image(systemName: "person.crop.circle.badge.exclamationmark")
                                .font(.title3)
                                .foregroundStyle(WADeskTheme.warningAmber)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("本地已有档案「\(dup.name)」")
                                    .font(.subheadline.weight(.semibold))
                                Text("无需重复创建，可直接打开会话继续跟进。")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            Button("打开会话") {
                                onStartChat(dup)
                            }
                            .font(.caption.weight(.bold))
                            .buttonStyle(.borderedProminent)
                            .tint(WADeskTheme.waGreen)
                            .controlSize(.small)
                        }
                        .padding(.vertical, 2)
                    } else if isChecking {
                        HStack(spacing: 10) {
                            ProgressView().controlSize(.small)
                            Text("正在自动检测该手机号是否已注册 WhatsApp…")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    } else if let res = checkResult {
                        HStack(spacing: 10) {
                            Image(systemName: res.registered ? "checkmark.seal.fill" : "exclamationmark.triangle.fill")
                                .font(.title3)
                                .foregroundStyle(res.registered ? WADeskTheme.waGreen : WADeskTheme.dangerRed)
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 5) {
                                    Text(res.registered ? "已注册 WhatsApp" : "未注册 WhatsApp")
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(res.registered ? WADeskTheme.waGreen : WADeskTheme.dangerRed)
                                    if res.registered && res.isBusiness {
                                        Text("企业号")
                                            .font(.system(size: 10, weight: .bold))
                                            .foregroundStyle(WADeskTheme.primaryBlue)
                                            .padding(.horizontal, 5)
                                            .padding(.vertical, 1.5)
                                            .background(WADeskTheme.primaryBlue.opacity(0.12), in: Capsule())
                                    }
                                }
                                if res.registered {
                                    Text(res.displayName.isEmpty ? res.phone : "\(res.displayName) · \(res.phone)")
                                        .font(.caption.monospacedDigit())
                                        .foregroundStyle(.secondary)
                                } else {
                                    Text("该手机号未开通 WhatsApp，无法创建客户档案。")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                            }
                            Spacer()
                            if res.registered && !res.displayName.isEmpty && nameInput.trimmingCharacters(in: .whitespaces).isEmpty {
                                Button("填入称呼") {
                                    nameInput = res.displayName
                                }
                                .font(.caption.weight(.semibold))
                                .buttonStyle(.bordered)
                                .tint(WADeskTheme.waGreen)
                                .controlSize(.small)
                            }
                        }
                        .padding(.vertical, 2)
                    } else if let err = checkError {
                        HStack(spacing: 10) {
                            Image(systemName: "wifi.exclamationmark")
                                .foregroundStyle(WADeskTheme.warningAmber)
                            Text(err)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            Spacer()
                            Button("重试") {
                                scheduleAutoCheck(immediate: true)
                            }
                            .font(.caption.weight(.semibold))
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                    } else {
                        Text(dialCode == "+1" ? "输入 10 位手机号后将自动核验是否已开通 WhatsApp" : "输入完整手机号后将自动核验是否已开通 WhatsApp")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }

                Section("客户基础档案") {
                    TextField("客户称呼（选填，留空默认用手机号）", text: $nameInput)

                    if !appState.waAccounts.isEmpty {
                        Picker("归属接待号", selection: $selectedAccount) {
                            ForEach(appState.waAccounts) { acc in
                                Text("\(acc.labelWithSite(showSite: appState.isMultiSiteSession))\(acc.state == "online" ? "" : "（离线）")").tag(acc.accountKey)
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
                    Button("取消") {
                        debounceTask?.cancel()
                        dismiss()
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("创建并聊天") {
                        let phone = fullPhone
                        let verifiedName = checkResult?.displayName ?? ""
                        let cleanName = nameInput.trimmingCharacters(in: .whitespacesAndNewlines)
                        let finalName = cleanName.isEmpty ? (verifiedName.isEmpty ? phone : verifiedName) : cleanName
                        let pickedAcc = appState.waAccounts.first(where: { $0.accountKey == selectedAccount || $0.account == selectedAccount })
                        let acc = pickedAcc?.account ?? selectedAccount
                        let targetSite = pickedAcc?.site ?? appState.session?.site ?? ""
                        let lang = selectedLanguage
                        let country = selectedCountry
                        let src = selectedSource
                        let notes = demandInput
                        let verifiedJid = checkResult?.chatId
                        let chat = appState.mockStore.startNewCustomerChat(
                            phone: phone,
                            name: finalName,
                            accountId: acc,
                            language: lang,
                            country: country,
                            source: src,
                            demand: notes,
                            site: targetSite
                        )
                        appState.syncFromMockStore()
                        appState.runOnlineSync("新建客户档案") {
                            try await appState.api.createCustomer(
                                phone: phone, name: finalName,
                                account: acc, source: src, language: lang, country: country, notes: notes,
                                waChat: verifiedJid,
                                site: targetSite
                            )
                            await appState.refreshAllChats()
                        }
                        onStartChat(chat)
                    }
                    .fontWeight(.semibold)
                    .disabled(!canCreateCustomer)
                }
            }
            .onAppear {
                if selectedAccount.isEmpty {
                    selectedAccount = appState.waAccounts.first(where: { $0.state == "online" })?.accountKey ?? appState.waAccounts.first?.accountKey ?? ""
                }
            }
            .onChange(of: phoneInput) { _, _ in scheduleAutoCheck() }
            .onChange(of: dialCode) { _, _ in scheduleAutoCheck() }
            .onChange(of: selectedAccount) { _, _ in scheduleAutoCheck(immediate: true) }
            .onDisappear { debounceTask?.cancel() }
        }
    }

    private func selectedAccountObject() -> WAAccountStatus? {
        if !selectedAccount.isEmpty,
           let hit = appState.waAccounts.first(where: { $0.accountKey == selectedAccount || $0.account == selectedAccount }) {
            return hit
        }
        return appState.waAccounts.first(where: { $0.state == "online" }) ?? appState.waAccounts.first
    }

    private func findLocalDuplicate(digits: String, waChatId: String? = nil) -> ChatSummary? {
        guard digits.count >= 7 else { return nil }
        let targetSite = selectedAccountObject()?.site ?? ""
        return appState.mockStore.allDirectUnfiltered().first { c in
            if !targetSite.isEmpty && !c.site.isEmpty && c.site != targetSite { return false }
            if let jid = waChatId, !jid.isEmpty, c.chatId == jid { return true }
            let cPhone = c.phone.filter(\.isNumber)
            let cJidDigits = c.chatId.split(separator: "@").first.map { String($0).filter(\.isNumber) } ?? ""
            return (!cPhone.isEmpty && cPhone == digits) || (!cJidDigits.isEmpty && cJidDigits == digits)
        }
    }

    private func scheduleAutoCheck(immediate: Bool = false) {
        debounceTask?.cancel()
        checkResult = nil
        checkError = nil
        duplicateChat = nil

        guard isPhoneReadyForAutoCheck else {
            isChecking = false
            lastCheckedKey = ""
            return
        }

        let digits = e164Digits
        if let dup = findLocalDuplicate(digits: digits) {
            duplicateChat = dup
            isChecking = false
            return
        }

        guard let accObj = selectedAccountObject(), !accObj.account.isEmpty else {
            checkError = "暂无可用 WhatsApp 接待号"
            return
        }
        if accObj.state != "online" {
            checkError = "当前接待号「\(accObj.labelWithSite(showSite: appState.isMultiSiteSession))」离线，请切换在线接待号后再自动核验"
            return
        }

        let acc = accObj.account
        let targetSite = accObj.site
        let reqKey = "\(accObj.accountKey):\(digits)"
        debounceTask = Task {
            if !immediate {
                try? await Task.sleep(for: .milliseconds(480))
            }
            guard !Task.isCancelled else { return }
            isChecking = true
            lastCheckedKey = reqKey
            defer {
                if lastCheckedKey == reqKey { isChecking = false }
            }
            do {
                let res = try await appState.api.checkNumber(account: acc, number: digits, site: targetSite)
                guard !Task.isCancelled, lastCheckedKey == reqKey else { return }
                if res.registered, let dupByJid = findLocalDuplicate(digits: digits, waChatId: res.chatId) {
                    duplicateChat = dupByJid
                } else {
                    checkResult = res
                    // Auto-detect Puerto Rico region + Spanish hint if 787 / 939 area code
                    if digits.hasPrefix("1787") || digits.hasPrefix("1939") {
                        selectedCountry = "波多黎各"
                    }
                }
            } catch let MobileAPIError.httpStatus(code, msg) {
                guard !Task.isCancelled, lastCheckedKey == reqKey else { return }
                switch code {
                case 409: checkError = "当前接待号未在线，请切换在线接待号后再检测"
                case 404: checkError = "当前接待号尚未绑定 WhatsApp"
                case 429: checkError = "检测过于频繁，请稍等片刻后重试"
                default: checkError = msg.isEmpty ? "查号失败 (\(code))，请重试" : msg
                }
            } catch {
                guard !Task.isCancelled, lastCheckedKey == reqKey else { return }
                checkError = "网络异常，请点击重试"
            }
        }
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
                                        let multi = appState.isMultiSiteSession
                                        appState.mockStore.deleteTag(id: tid)
                                        appState.syncFromMockStore()
                                        appState.runOnlineSync("删除标签", refreshWorkspace: true) {
                                            try await appState.api.updateWorkspaceMeta(deleteTagId: tid, multiSiteSync: multi)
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
                        let multi = appState.isMultiSiteSession
                        let created = appState.mockStore.createTag(name: name, color: color)
                        newName = ""
                        appState.syncFromMockStore()
                        appState.runOnlineSync("新建标签", refreshWorkspace: true) {
                            try await appState.api.updateWorkspaceMeta(createTagId: created.id, createTagName: name, createTagColor: color, multiSiteSync: multi)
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
                            let multi = appState.isMultiSiteSession
                            let created = appState.mockStore.createTag(name: name, color: color)
                            selectedIds.insert(created.id)
                            newTagName = ""
                            appState.syncFromMockStore()
                            appState.runOnlineSync("新建标签", refreshWorkspace: true) {
                                try await appState.api.updateWorkspaceMeta(createTagId: created.id, createTagName: name, createTagColor: color, multiSiteSync: multi)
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
                        let ensureTags = appState.ensureTagDefs(for: tags)
                        let targets = ids.map { key -> (chatId: String, site: String) in
                            if let c = appState.chatById(key) { return (c.chatId, c.site) }
                            let parts = ChatSummary.splitCompositeKey(key)
                            return (parts.chatId, parts.site)
                        }
                        appState.mockStore.setCustomerTags(chatIds: ids, tagIds: tags)
                        appState.syncFromMockStore()
                        appState.runOnlineSync("设置客户标签") {
                            for t in targets {
                                try await appState.api.patchCustomer(chatId: t.chatId, tags: tags, ensureTags: ensureTags, site: t.site)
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
                                let multi = appState.isMultiSiteSession
                                appState.mockStore.deleteChatGroup(id: gid)
                                selectedIds.remove(gid)
                                appState.syncFromMockStore()
                                appState.runOnlineSync("删除分组", refreshWorkspace: true) {
                                    try await appState.api.updateWorkspaceMeta(deleteChatGroupId: gid, multiSiteSync: multi)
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
                            let multi = appState.isMultiSiteSession
                            let created = appState.mockStore.createChatGroup(name: name, color: color)
                            if !isManageOnly { selectedIds.insert(created.id) }
                            newGroupName = ""
                            appState.syncFromMockStore()
                            appState.runOnlineSync("新建分组", refreshWorkspace: true) {
                                try await appState.api.updateWorkspaceMeta(createChatGroupId: created.id, createChatGroupName: name, createChatGroupColor: color, multiSiteSync: multi)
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
                            let ensureGroups = appState.ensureChatGroupDefs(for: groups)
                            let targets = ids.map { key -> (chatId: String, site: String) in
                                if let c = appState.chatById(key) { return (c.chatId, c.site) }
                                let parts = ChatSummary.splitCompositeKey(key)
                                return (parts.chatId, parts.site)
                            }
                            appState.mockStore.setCustomerGroups(chatIds: ids, groupIds: groups)
                            appState.syncFromMockStore()
                            appState.runOnlineSync("设置客户分组") {
                                for t in targets {
                                    try await appState.api.patchCustomer(chatId: t.chatId, groups: groups, ensureChatGroups: ensureGroups, site: t.site)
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
