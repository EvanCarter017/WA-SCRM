import SwiftUI

struct RootView: View {
    @Environment(AppState.self) private var appState

    var body: some View {
        Group {
            if appState.session != nil {
                MainTabView()
            } else {
                LoginView()
            }
        }
    }
}

struct LoginView: View {
    @Environment(AppState.self) private var appState
    @State private var username = ""
    @State private var password = ""

    var body: some View {
        NavigationStack {
            VStack(spacing: 20) {
                Spacer(minLength: 24)
                VStack(spacing: 8) {
                    Image(systemName: "bubble.left.and.bubble.right.fill")
                        .font(.system(size: 46))
                        .foregroundStyle(.tint)
                    Text("WA Desk SCRM")
                        .font(.title2.bold())
                    Text("客服移动聊单工作台")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }

                VStack(spacing: 12) {
                    TextField("员工用户名", text: $username)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .textContentType(.username)
                        .padding(14)
                        .background(.quaternary.opacity(0.6), in: RoundedRectangle(cornerRadius: 12))

                    SecureField("登录密码", text: $password)
                        .textContentType(.password)
                        .padding(14)
                        .background(.quaternary.opacity(0.6), in: RoundedRectangle(cornerRadius: 12))
                }
                .padding(.top, 12)

                if let err = appState.errorMessage, !err.isEmpty {
                    Text(err)
                        .font(.footnote)
                        .foregroundStyle(.red)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }

                Button {
                    Task { await appState.login(username: username, password: password) }
                } label: {
                    if appState.isBusy {
                        ProgressView()
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 6)
                    } else {
                        Text("登录工作台")
                            .font(.headline)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 6)
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(appState.isBusy || username.isEmpty || password.isEmpty)

                Spacer()
                Text("v\(appState.appVersion)")
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 24)
        }
    }
}

struct MainTabView: View {
    @Environment(AppState.self) private var appState
    @State private var selectedTab = 0

    var body: some View {
        TabView(selection: $selectedTab) {
            ChatListView(title: "消息", chats: appState.directChats)
                .tabItem { Label("消息", systemImage: "message.fill") }
                .badge(appState.directUnreadCount)
                .tag(0)

            ChatListView(title: "群聊", chats: appState.groupChats)
                .tabItem { Label("群聊", systemImage: "person.3.fill") }
                .badge(appState.groupUnreadCount)
                .tag(1)

            SettingsView()
                .tabItem { Label("我的", systemImage: "person.crop.circle") }
                .tag(2)
        }
    }
}

struct ChatListView: View {
    @Environment(AppState.self) private var appState
    let title: String
    let chats: [ChatSummary]
    @State private var searchText = ""

    var body: some View {
        NavigationStack {
            List(chats) { chat in
                NavigationLink(value: chat) {
                    ChatRowView(chat: chat)
                }
            }
            .listStyle(.plain)
            .navigationTitle(title)
            .searchable(text: $searchText, prompt: "搜索客户、备注或消息")
            .refreshable {
                await appState.refreshAllChats(search: searchText)
            }
            .onChange(of: searchText) { _, newValue in
                Task { await appState.refreshAllChats(search: newValue) }
            }
            .navigationDestination(for: ChatSummary.self) { chat in
                ChatDetailView(chat: chat)
            }
        }
    }
}

struct ChatRowView: View {
    let chat: ChatSummary

    var body: some View {
        HStack(spacing: 12) {
            Circle()
                .fill(.tint.opacity(0.16))
                .frame(width: 46, height: 46)
                .overlay {
                    Text(String(chat.name.prefix(2)).uppercased())
                        .font(.subheadline.bold())
                        .foregroundStyle(.tint)
                }
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    if chat.pinned {
                        Image(systemName: "pin.fill")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    Text(chat.name)
                        .font(.body.weight(.semibold))
                        .lineLimit(1)
                    Spacer()
                    if chat.unread > 0 {
                        Text(chat.unread > 99 ? "99+" : "\(chat.unread)")
                            .font(.caption2.bold())
                            .foregroundStyle(.white)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(.red, in: Capsule())
                    }
                }
                Text(chat.lastMessageText.isEmpty ? "暂无消息" : chat.lastMessageText)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
        }
        .padding(.vertical, 4)
    }
}

struct ChatDetailView: View {
    @Environment(AppState.self) private var appState
    let chat: ChatSummary
    @State private var messages: [ChatMessage] = []
    @State private var draft = ""
    @State private var isSending = false

    var body: some View {
        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(spacing: 10) {
                        ForEach(messages) { msg in
                            MessageBubbleView(message: msg)
                                .id(msg.id)
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                }
                .scrollDismissesKeyboard(.interactively)
                .onChange(of: messages.count) { _, _ in
                    if let last = messages.last {
                        withAnimation(.easeOut(duration: 0.18)) {
                            proxy.scrollTo(last.id, anchor: .bottom)
                        }
                    }
                }
            }

            Divider()
            HStack(alignment: .bottom, spacing: 8) {
                TextField("输入回复内容…", text: $draft, axis: .vertical)
                    .lineLimit(1 ... 5)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)
                    .background(.quaternary.opacity(0.6), in: RoundedRectangle(cornerRadius: 18))

                Button {
                    Task { await send() }
                } label: {
                    Image(systemName: "paperplane.fill")
                        .font(.system(size: 16, weight: .semibold))
                        .padding(10)
                }
                .buttonStyle(.borderedProminent)
                .clipShape(Circle())
                .disabled(isSending || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(.bar)
        }
        .navigationTitle(chat.name)
        .navigationBarTitleDisplayMode(.inline)
        .task {
            await loadMessages()
        }
    }

    private func loadMessages() async {
        if let res = try? await appState.api.fetchMessages(chatId: chat.chatId) {
            messages = res.messages
        }
    }

    private func send() async {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !chat.account.isEmpty else { return }
        isSending = true
        defer { isSending = false }
        do {
            try await appState.api.sendMessage(account: chat.account, to: chat.chatId, text: text)
            draft = ""
            await loadMessages()
        } catch {}
    }
}

struct MessageBubbleView: View {
    let message: ChatMessage

    private var isOutgoing: Bool { message.side == "out" }

    var body: some View {
        HStack {
            if isOutgoing { Spacer(minLength: 44) }
            VStack(alignment: .leading, spacing: 4) {
                if !isOutgoing && !message.senderName.isEmpty {
                    Text(message.senderName)
                        .font(.caption2.bold())
                        .foregroundStyle(.secondary)
                }
                Text(message.text.isEmpty && message.hasMedia ? "[媒体消息]" : message.text)
                    .font(.body)
                if !message.translation.isEmpty {
                    Divider()
                    Text(message.translation)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(
                isOutgoing ? Color.accentColor.opacity(0.18) : Color(.secondarySystemBackground),
                in: RoundedRectangle(cornerRadius: 14)
            )
            if !isOutgoing { Spacer(minLength: 44) }
        }
    }
}

struct SettingsView: View {
    @Environment(AppState.self) private var appState

    var body: some View {
        NavigationStack {
            List {
                if let session = appState.session {
                    Section("当前账号") {
                        LabeledContent("姓名", value: session.displayName)
                        LabeledContent("用户名", value: session.username)
                        LabeledContent("子站", value: session.site)
                    }
                }
                Section("系统推送与版本") {
                    LabeledContent("APNs 离线推送", value: appState.pushRegistered ? "已注册" : "待授权/真机生效")
                    LabeledContent("当前版本", value: "v\(appState.appVersion)")
                    if let ver = appState.versionInfo {
                        LabeledContent("服务器最新版本", value: "v\(ver.latestVersion)")
                    }
                }
                Section {
                    Button("退出登录", role: .destructive) {
                        Task { await appState.logout() }
                    }
                }
            }
            .navigationTitle("我的")
        }
    }
}
