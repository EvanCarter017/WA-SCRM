import SwiftUI

enum FollowupSegment: String, CaseIterable, Identifiable {
    case pending = "待跟进"
    case overdue = "已逾期"
    case awaiting = "待回复客户"
    case done = "已完成"

    var id: String { rawValue }
}

struct FollowupsTabView: View {
    @Environment(AppState.self) private var appState
    @State private var segment: FollowupSegment = .pending
    @State private var showNewTaskSheet = false
    @State private var selectedTierFilter: String = ""

    private var overdueItems: [FollowupOverviewItem] {
        appState.followupItems.filter { $0.isOverdue && !$0.task.done }
    }

    private var todayItems: [FollowupOverviewItem] {
        appState.followupItems.filter { $0.isToday && !$0.task.done }
    }

    private var pendingItems: [FollowupOverviewItem] {
        appState.followupItems.filter { !$0.task.done }
    }

    private var doneItems: [FollowupOverviewItem] {
        appState.followupItems.filter { $0.task.done }
    }

    private var awaitingChats: [ChatSummary] {
        let base = appState.directChats.filter { $0.unread > 0 || $0.lastMessageSide == "in" }
        if selectedTierFilter.isEmpty { return base }
        return base.filter { $0.tier.uppercased() == selectedTierFilter }
    }

    var body: some View {
        NavigationStack {
            List {
                // 3-second KPI Overview Cards (1-tap filters)
                Section {
                    LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 10) {
                        KPICardButton(
                            title: "逾期未跟进",
                            value: "\(overdueItems.count)",
                            icon: "exclamationmark.triangle.fill",
                            tint: overdueItems.isEmpty ? .secondary : .red,
                            active: segment == .overdue
                        ) { segment = .overdue }

                        KPICardButton(
                            title: "待办总计",
                            value: "\(pendingItems.count)",
                            icon: "checklist",
                            tint: WADeskTheme.brandTeal,
                            active: segment == .pending
                        ) { segment = .pending }

                        KPICardButton(
                            title: "等待回复客户",
                            value: "\(appState.directChats.filter { $0.unread > 0 }.count)",
                            icon: "bubble.left.and.exclamationmark.bubble.right.fill",
                            tint: .blue,
                            active: segment == .awaiting
                        ) { segment = .awaiting }

                        KPICardButton(
                            title: "今日已完成",
                            value: "\(doneItems.count)",
                            icon: "checkmark.seal.fill",
                            tint: .green,
                            active: segment == .done
                        ) { segment = .done }
                    }
                    .listRowInsets(EdgeInsets(top: 6, leading: 14, bottom: 6, trailing: 14))
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                }

                if segment == .awaiting {
                    Section {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(["", "S", "A", "B", "C"], id: \.self) { t in
                                    let active = selectedTierFilter == t
                                    Button(t.isEmpty ? "全部等级" : "\(t) 级客户") {
                                        selectedTierFilter = t
                                    }
                                    .font(.caption.weight(active ? .semibold : .regular))
                                    .foregroundStyle(active ? .white : .primary)
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 6)
                                    .background(active ? WADeskTheme.brandTeal : Color(.secondarySystemBackground), in: Capsule())
                                    .buttonStyle(.plain)
                                }
                            }
                            .padding(.vertical, 2)
                        }
                        .listRowInsets(EdgeInsets(top: 4, leading: 14, bottom: 4, trailing: 14))
                    } header: {
                        Text("等待回复客户（点一行直接进聊天）")
                    }

                    Section {
                        if awaitingChats.isEmpty {
                            ContentUnavailableView("暂无待回复客户", systemImage: "checkmark.circle", description: Text("当前筛选下所有客户都已回复。"))
                        } else {
                            ForEach(awaitingChats) { chat in
                                Button {
                                    appState.openChatFromPush(chat.chatId)
                                } label: {
                                    HStack(spacing: 12) {
                                        VStack(alignment: .leading, spacing: 3) {
                                            HStack(spacing: 6) {
                                                Text(chat.name)
                                                    .font(.subheadline.weight(.semibold))
                                                    .foregroundStyle(.primary)
                                                    .lineLimit(1)
                                                if !chat.tier.isEmpty {
                                                    Text(chat.tier)
                                                        .font(.caption2.bold())
                                                        .foregroundStyle(.white)
                                                        .padding(.horizontal, 6)
                                                        .padding(.vertical, 1)
                                                        .background(WADeskTheme.tierColor(chat.tier), in: Capsule())
                                                }
                                            }
                                            Text(chat.lastMessageText)
                                                .font(.caption)
                                                .foregroundStyle(.secondary)
                                                .lineLimit(1)
                                        }
                                        Spacer()
                                        if chat.unread > 0 {
                                            Text("\(chat.unread) 条未读")
                                                .font(.caption2.weight(.semibold))
                                                .foregroundStyle(.red)
                                                .padding(.horizontal, 8)
                                                .padding(.vertical, 3)
                                                .background(.red.opacity(0.1), in: Capsule())
                                        }
                                        Image(systemName: "chevron.right")
                                            .font(.caption2)
                                            .foregroundStyle(.tertiary)
                                    }
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                } else {
                    let list: [FollowupOverviewItem] = {
                        switch segment {
                        case .pending: return pendingItems
                        case .overdue: return overdueItems
                        case .done: return doneItems
                        case .awaiting: return []
                        }
                    }()

                    Section(segment.rawValue) {
                        if list.isEmpty {
                            ContentUnavailableView(
                                segment == .overdue ? "没有逾期跟进" : "暂无\(segment.rawValue)事项",
                                systemImage: segment == .overdue ? "checkmark.seal" : "calendar.badge.checkmark",
                                description: Text("点右上角「+」可随时为客户安排下次跟进提醒。")
                            )
                        } else {
                            ForEach(list) { item in
                                HStack(alignment: .top, spacing: 12) {
                                    Button {
                                        appState.toggleFollowupTask(
                                            customerId: item.task.customerId,
                                            taskId: item.task.id,
                                            chatId: item.chat.chatId
                                        )
                                    } label: {
                                        Image(systemName: item.task.done ? "checkmark.circle.fill" : "circle")
                                            .font(.title3)
                                            .foregroundStyle(item.task.done ? WADeskTheme.brandTeal : (item.isOverdue ? .red : .secondary))
                                    }
                                    .buttonStyle(.plain)
                                    .padding(.top, 2)

                                    VStack(alignment: .leading, spacing: 5) {
                                        Text(item.task.title)
                                            .font(.subheadline.weight(.medium))
                                            .strikethrough(item.task.done)
                                            .foregroundStyle(item.task.done ? .secondary : .primary)

                                        HStack(spacing: 8) {
                                            Button {
                                                appState.openChatFromPush(item.chat.chatId)
                                            } label: {
                                                HStack(spacing: 4) {
                                                    Image(systemName: "message.fill")
                                                        .font(.system(size: 10))
                                                    Text(item.chat.name)
                                                        .lineLimit(1)
                                                }
                                                .font(.caption.weight(.medium))
                                                .foregroundStyle(WADeskTheme.brandTeal)
                                                .padding(.horizontal, 8)
                                                .padding(.vertical, 3)
                                                .background(WADeskTheme.brandTeal.opacity(0.12), in: Capsule())
                                            }
                                            .buttonStyle(.plain)

                                            Text(item.task.due)
                                                .font(.caption2.weight(item.isOverdue ? .semibold : .regular))
                                                .foregroundStyle(item.isOverdue ? .red : .secondary)
                                        }
                                    }
                                }
                                .padding(.vertical, 4)
                            }
                        }
                    }
                }
            }
            .listStyle(.insetGrouped)
            .navigationTitle("跟进")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        showNewTaskSheet = true
                    } label: {
                        Image(systemName: "plus")
                            .accessibilityLabel("新增跟进待办")
                    }
                }
            }
            .sheet(isPresented: $showNewTaskSheet) {
                AddFollowupTaskSheet()
                    .presentationDetents([.medium])
                    .presentationDragIndicator(.visible)
            }
        }
    }
}

private struct KPICardButton: View {
    let title: String
    let value: String
    let icon: String
    let tint: Color
    let active: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Image(systemName: icon)
                        .font(.subheadline)
                        .foregroundStyle(active ? .white : tint)
                    Spacer()
                    Text(value)
                        .font(.title2.bold().monospacedDigit())
                        .foregroundStyle(active ? .white : .primary)
                }
                Text(title)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(active ? .white.opacity(0.92) : .secondary)
            }
            .padding(12)
            .background(
                active ? WADeskTheme.brandTeal : Color(.secondarySystemGroupedBackground),
                in: RoundedRectangle(cornerRadius: 14, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .strokeBorder(active ? Color.clear : Color(.separator).opacity(0.35), lineWidth: 0.5)
            )
        }
        .buttonStyle(.plain)
    }
}

private struct AddFollowupTaskSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss

    @State private var selectedChatId = ""
    @State private var title = ""
    @State private var duePreset = "今天 18:00"

    private let presets = ["今天 18:00", "今天 20:00", "明天 10:00", "明天 15:00", "3天后跟进"]

    var body: some View {
        NavigationStack {
            Form {
                Section("关联客户") {
                    Picker("选择客户", selection: $selectedChatId) {
                        ForEach(appState.directChats.prefix(30)) { c in
                            Text(c.name).tag(c.chatId)
                        }
                    }
                }
                Section("跟进事项") {
                    TextField("例如：确认 500 件含税报价与打样时间", text: $title)
                }
                Section("提醒时间") {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(presets, id: \.self) { p in
                                let active = duePreset == p
                                Button(p) { duePreset = p }
                                    .font(.caption.weight(active ? .semibold : .regular))
                                    .foregroundStyle(active ? .white : .primary)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 6)
                                    .background(active ? WADeskTheme.brandTeal : Color(.secondarySystemBackground), in: Capsule())
                                    .buttonStyle(.plain)
                            }
                        }
                    }
                }
            }
            .navigationTitle("新增跟进待办")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("保存") {
                        if let chat = appState.chatById(selectedChatId) {
                            appState.addFollowupTask(
                                customerId: chat.customerId,
                                chatId: chat.chatId,
                                title: title.trimmingCharacters(in: .whitespacesAndNewlines),
                                due: duePreset
                            )
                            dismiss()
                        }
                    }
                    .fontWeight(.semibold)
                    .disabled(selectedChatId.isEmpty || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .onAppear {
                if selectedChatId.isEmpty, let first = appState.directChats.first {
                    selectedChatId = first.chatId
                }
            }
        }
    }
}
