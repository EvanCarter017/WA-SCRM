import SwiftUI

enum InboxFilter: String, CaseIterable, Identifiable {
    case all = "全部"
    case unread = "未读"
    case pinned = "置顶"

    var id: String { rawValue }
}

struct ChatListView: View {
    @Environment(AppState.self) private var appState
    let title: String
    let isGroupTab: Bool

    @State private var searchText = ""
    @State private var filter: InboxFilter = .all
    @State private var navPath = NavigationPath()

    private var sourceChats: [ChatSummary] {
        isGroupTab ? appState.groupChats : appState.directChats
    }

    private var filteredChats: [ChatSummary] {
        let byFilter: [ChatSummary]
        switch filter {
        case .all:
            byFilter = sourceChats
        case .unread:
            byFilter = sourceChats.filter { $0.unread > 0 }
        case .pinned:
            byFilter = sourceChats.filter { $0.pinned }
        }
        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return byFilter }
        return byFilter.filter {
            $0.name.lowercased().contains(q)
                || $0.phone.lowercased().contains(q)
                || $0.lastMessageText.lowercased().contains(q)
                || $0.tags.contains(where: { $0.lowercased().contains(q) })
        }
    }

    private var unreadCountForTab: Int {
        sourceChats.filter { $0.unread > 0 }.count
    }

    var body: some View {
        NavigationStack(path: $navPath) {
            VStack(spacing: 0) {
                if !isGroupTab {
                    filterStrip
                }

                if filteredChats.isEmpty {
                    ContentUnavailableView {
                        Label(
                            searchText.isEmpty ? (filter == .unread ? "已全部回复完" : "暂无会话") : "没有匹配的客户或消息",
                            systemImage: searchText.isEmpty ? "checkmark.bubble" : "magnifyingglass"
                        )
                    } description: {
                        Text(searchText.isEmpty ? "新消息到达时会第一时间推送到这里。" : "试试换一个客户姓名、标签或消息关键词。")
                    } actions: {
                        if filter != .all || !searchText.isEmpty {
                            Button("查看全部会话") {
                                filter = .all
                                searchText = ""
                            }
                            .buttonStyle(.bordered)
                        }
                    }
                } else {
                    List {
                        if appState.isDemoMode && !isGroupTab && filter == .all && searchText.isEmpty {
                            demoHintRow
                        }

                        ForEach(filteredChats) { chat in
                            ChatRowView(chat: chat)
                                .contentShape(Rectangle())
                                .background(
                                    NavigationLink(value: chat.chatId) { EmptyView() }
                                        .opacity(0)
                                )
                                .listRowInsets(EdgeInsets(top: 10, leading: 14, bottom: 10, trailing: 14))
                            .swipeActions(edge: .leading, allowsFullSwipe: true) {
                                Button {
                                    appState.toggleUnread(chatId: chat.chatId)
                                } label: {
                                    Label(chat.unread > 0 ? "标为已读" : "标为未读", systemImage: chat.unread > 0 ? "envelope.open.fill" : "envelope.badge.fill")
                                }
                                .tint(.blue)
                            }
                            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                Button {
                                    appState.toggleMute(chatId: chat.chatId)
                                } label: {
                                    Label(chat.muted ? "取消静音" : "静音", systemImage: chat.muted ? "bell.fill" : "bell.slash.fill")
                                }
                                .tint(.orange)

                                Button {
                                    appState.togglePin(chatId: chat.chatId)
                                } label: {
                                    Label(chat.pinned ? "取消置顶" : "置顶", systemImage: chat.pinned ? "pin.slash.fill" : "pin.fill")
                                }
                                .tint(WADeskTheme.brandTeal)
                            }
                        }
                    }
                    .listStyle(.plain)
                    .refreshable {
                        await appState.refreshAllChats(search: searchText)
                    }
                }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.large)
            .searchable(text: $searchText, placement: .navigationBarDrawer(displayMode: .automatic), prompt: isGroupTab ? "搜索群聊名称或消息" : "搜索客户、备注、标签或消息")
            .toolbar {
                if appState.isDemoMode {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button {
                            appState.triggerDemoIncomingPush()
                        } label: {
                            Image(systemName: "bell.badge")
                                .accessibilityLabel("模拟来信通知")
                        }
                    }
                }
            }
            .navigationDestination(for: String.self) { chatId in
                if let chat = appState.chatById(chatId) {
                    ChatDetailView(chat: chat)
                }
            }
            .onChange(of: appState.pendingDeepLinkChatId) { _, targetId in
                guard let targetId else { return }
                let belongsHere = sourceChats.contains(where: { $0.chatId == targetId })
                if belongsHere {
                    navPath = NavigationPath()
                    navPath.append(targetId)
                    appState.pendingDeepLinkChatId = nil
                }
            }
        }
    }

    private var filterStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(InboxFilter.allCases) { item in
                    let active = filter == item
                    let suffix = item == .unread && unreadCountForTab > 0 ? " \(unreadCountForTab)" : ""
                    Button {
                        withAnimation(.easeInOut(duration: 0.16)) {
                            filter = item
                        }
                    } label: {
                        Text("\(item.rawValue)\(suffix)")
                            .font(.subheadline.weight(active ? .semibold : .regular))
                            .foregroundStyle(active ? .white : .primary)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 6)
                            .background(
                                active ? WADeskTheme.brandTeal : Color(.secondarySystemBackground),
                                in: Capsule()
                            )
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
        }
        .background(Color(.systemBackground))
        .overlay(alignment: .bottom) { Divider() }
    }

    private var demoHintRow: some View {
        HStack(spacing: 8) {
            Image(systemName: appState.mockStore.isRealSnapshot ? "cylinder.split.1x2.fill" : "hand.draw.fill")
                .font(.caption)
                .foregroundStyle(WADeskTheme.brandTeal)
            Text(
                appState.mockStore.isRealSnapshot
                    ? "真实只读快照（\(appState.mockStore.snapshotSiteName) · 本地沙盒，发送不会外发）· 左右滑动置顶/标未读"
                    : "离线演示数据 · 试试左右滑动会话置顶/标未读，或点右上角铃铛模拟来信"
            )
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .listRowBackground(WADeskTheme.brandTeal.opacity(0.06))
        .listRowInsets(EdgeInsets(top: 8, leading: 14, bottom: 8, trailing: 14))
    }
}

struct ChatRowView: View {
    let chat: ChatSummary

    private var initials: String {
        let clean = chat.name.trimmingCharacters(in: .whitespacesAndNewlines)
        return String(clean.prefix(2)).uppercased()
    }

    var body: some View {
        HStack(spacing: 12) {
            ZStack(alignment: .bottomTrailing) {
                if let avatarImg = LocalMediaResolver.loadAvatarImage(relativePath: chat.avatarUrl) {
                    Image(uiImage: avatarImg)
                        .resizable()
                        .scaledToFill()
                        .frame(width: 50, height: 50)
                        .clipShape(Circle())
                } else {
                    Circle()
                        .fill(chat.isGroup ? Color.blue.opacity(0.14) : WADeskTheme.brandTeal.opacity(0.15))
                        .frame(width: 50, height: 50)
                        .overlay {
                            if chat.isGroup {
                                Image(systemName: "person.3.fill")
                                    .font(.system(size: 18, weight: .medium))
                                    .foregroundStyle(.blue)
                            } else {
                                Text(initials)
                                    .font(.subheadline.bold())
                                    .foregroundStyle(WADeskTheme.brandTeal)
                            }
                        }
                }

                if !chat.tier.isEmpty {
                    Text(chat.tier)
                        .font(.system(size: 10, weight: .heavy))
                        .foregroundStyle(.white)
                        .frame(width: 18, height: 18)
                        .background(WADeskTheme.tierColor(chat.tier), in: Circle())
                        .overlay(Circle().stroke(Color(.systemBackground), lineWidth: 1.5))
                        .offset(x: 2, y: 2)
                }
            }

            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    if chat.pinned {
                        Image(systemName: "pin.fill")
                            .font(.system(size: 10))
                            .foregroundStyle(WADeskTheme.brandTeal)
                    }
                    Text(chat.name)
                        .font(.body.weight(.semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    Spacer(minLength: 6)
                    Text(WADeskTheme.formatRelativeTime(chat.lastMessageAt))
                        .font(.caption)
                        .foregroundStyle(chat.unread > 0 ? WADeskTheme.brandTeal : .secondary)
                }

                HStack(spacing: 6) {
                    if chat.lastMessageSide == "out" {
                        Image(systemName: "checkmark.message")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    Text(chat.lastMessageText.isEmpty ? "暂无消息" : chat.lastMessageText)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                    Spacer(minLength: 6)
                    if chat.muted {
                        Image(systemName: "bell.slash.fill")
                            .font(.caption2)
                            .foregroundStyle(.tertiary)
                    }
                    if chat.unread > 0 {
                        Text(chat.unread > 99 ? "99+" : "\(chat.unread)")
                            .font(.caption2.bold())
                            .foregroundStyle(.white)
                            .padding(.horizontal, 6.5)
                            .padding(.vertical, 2)
                            .background(chat.muted ? Color.secondary : Color.red, in: Capsule())
                    }
                }

                if !chat.tags.isEmpty {
                    HStack(spacing: 5) {
                        ForEach(chat.tags.prefix(3), id: \.self) { tag in
                            Text(tag)
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(.secondary)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1.5)
                                .background(Color(.tertiarySystemFill), in: Capsule())
                        }
                    }
                }
            }
        }
    }
}
