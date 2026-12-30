import SwiftUI
import UIKit

private struct FollowupDossierTarget: Identifiable {
    let id: String
}

struct FollowupsTabView: View {
    @Environment(AppState.self) private var appState

    enum SubTab: String, CaseIterable {
        case crmTodos = "自动待办"
        case manual = "手动排期"
        case closed = "已结束"
        case history = "日志"
    }

    enum CrmTodoFilter: String, CaseIterable {
        case all = "全部"
        case logistics = "物流异常"
        case abandoned = "弃单追单"
        case emailReply = "邮件待回"
        case deliveredCare = "签收关怀"
        case resolved = "已完成"
    }

    enum TaskQueueFilter: String, CaseIterable {
        case pending = "待处理"
        case overdue = "已逾期"
        case today = "今日到期"
        case done = "已完成"
    }

    @State private var subTab: SubTab = .crmTodos
    @State private var crmFilter: CrmTodoFilter = .all
    @State private var queueFilter: TaskQueueFilter = .pending
    @State private var selectedTagFilterId: String?
    @State private var logSearch = ""
    @State private var showTagPicker = false
    @State private var showNewFollowupSheet = false
    @State private var completingItem: FollowupOverviewItem?
    @State private var reopenTargetChat: ChatSummary?
    @State private var dossierTarget: FollowupDossierTarget?
    @State private var resolvingTodoId: String?

    private var tagFilterSet: Set<String> {
        if let tid = selectedTagFilterId { return [tid] }
        return []
    }

    private var filteredCrmTodos: [CRMTodoItem] {
        let base = crmFilter == .resolved ? appState.crmTodosResolved : appState.crmTodosActive
        switch crmFilter {
        case .all, .resolved: return base
        case .logistics: return base.filter(\.isLogistics)
        case .abandoned: return base.filter(\.isAbandoned)
        case .emailReply: return base.filter(\.isEmailReply)
        case .deliveredCare: return base.filter(\.isDeliveredCare)
        }
    }

    private var crmActiveCount: Int { appState.crmTodosActive.count }
    private var crmLogisticsCount: Int { appState.crmTodosActive.filter(\.isLogistics).count }
    private var crmAbandonedCount: Int { appState.crmTodosActive.filter(\.isAbandoned).count }
    private var crmEmailReplyCount: Int { appState.crmTodosActive.filter(\.isEmailReply).count }
    private var crmDeliveredCount: Int { appState.crmTodosActive.filter(\.isDeliveredCare).count }

    private var allItems: [FollowupOverviewItem] {
        let _ = appState.storeRevision
        return appState.mockStore.followupOverviewItems(tagFilter: tagFilterSet)
    }

    private var filteredTasks: [FollowupOverviewItem] {
        switch queueFilter {
        case .pending: return allItems.filter { !$0.task.done }
        case .overdue: return allItems.filter { !$0.task.done && $0.isOverdue }
        case .today: return allItems.filter { !$0.task.done && $0.isToday }
        case .done: return allItems.filter { $0.task.done }
        }
    }

    private var closedList: [(chat: ChatSummary, health: EngagementHealth)] {
        let _ = appState.storeRevision
        return appState.mockStore.closedFollowupCustomers(tagFilter: tagFilterSet)
    }

    private var logs: [ActivityLogEntry] {
        let _ = appState.storeRevision
        return appState.mockStore.allActivityLogs(query: logSearch)
    }

    private var pendingCount: Int { allItems.filter { !$0.task.done }.count }
    private var overdueCount: Int { allItems.filter { !$0.task.done && $0.isOverdue }.count }
    private var todayCount: Int { allItems.filter { !$0.task.done && $0.isToday }.count }
    private var recontactCount: Int { closedList.filter { $0.health.recontact }.count }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Picker("视图", selection: $subTab) {
                    Text("自动待办(\(crmActiveCount))").tag(SubTab.crmTodos)
                    Text("排期(\(pendingCount))").tag(SubTab.manual)
                    Text("已结束(\(closedList.count))").tag(SubTab.closed)
                    Text("日志").tag(SubTab.history)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 14)
                .padding(.vertical, 8)

                if subTab == .manual || subTab == .closed {
                    tagFilterStrip
                }

                Divider().opacity(0.45)

                switch subTab {
                case .crmTodos:
                    crmTodosQueueView
                case .manual:
                    todoQueueView
                case .closed:
                    closedCustomersView
                case .history:
                    activityLogView
                }
            }
            .navigationTitle("跟进闭环")
            .navigationBarTitleDisplayMode(.large)
            .toolbar {
                ToolbarItemGroup(placement: .topBarTrailing) {
                    if subTab == .crmTodos {
                        Button {
                            Task {
                                await appState.refreshCRMTodos(status: crmFilter == .resolved ? "resolved" : "active", silent: false)
                            }
                        } label: {
                            if appState.crmTodosLoading {
                                ProgressView().controlSize(.small)
                            } else {
                                Image(systemName: "arrow.clockwise")
                                    .font(.subheadline)
                            }
                        }
                        .accessibilityLabel("刷新待办")
                    }
                    Button {
                        showNewFollowupSheet = true
                    } label: {
                        Image(systemName: "plus.circle.fill")
                            .font(.title3)
                            .foregroundStyle(WADeskTheme.primaryBlue)
                    }
                    .accessibilityLabel("新建跟进任务")
                }
            }
            .task {
                if appState.crmTodosActive.isEmpty {
                    await appState.refreshCRMTodos(status: "active", silent: false)
                } else {
                    await appState.refreshCRMTodos(status: "active", silent: true)
                }
            }
            .onChange(of: crmFilter) { _, next in
                if next == .resolved && appState.crmTodosResolved.isEmpty {
                    Task { await appState.refreshCRMTodos(status: "resolved", silent: false) }
                }
            }
            .sheet(isPresented: $showNewFollowupSheet) {
                ScheduleFollowupSheet(initialChat: nil)
            }
            .sheet(item: $completingItem) { item in
                CompleteFollowupLoopSheet(chat: item.chat, task: item.task)
            }
            .sheet(item: $reopenTargetChat) { target in
                ScheduleFollowupSheet(initialChat: target)
            }
            .sheet(item: $dossierTarget) { target in
                CustomerCardSheet(crmCustomerId: target.id)
            }
            .sheet(isPresented: $showTagPicker) {
                TagFilterAndManageSheet(selectedTagId: selectedTagFilterId) { tid in
                    selectedTagFilterId = tid
                    showTagPicker = false
                }
            }
            .onChange(of: appState.followupFocusCustomerId) { _, focusCid in
                guard let focusCid, !focusCid.isEmpty else { return }
                if appState.crmTodosActive.contains(where: { $0.customerId == focusCid }) {
                    subTab = .crmTodos
                    crmFilter = .all
                } else if closedList.contains(where: { $0.chat.customerId == focusCid }) {
                    subTab = .closed
                } else {
                    subTab = .manual
                    queueFilter = .pending
                }
            }
        }
    }

    // MARK: - SubTab 0: V2 CRM Hub Automated Todos Queue (/api/crm/todos)

    private var crmTodosQueueView: some View {
        List {
            Section {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        crmFilterPill(.all, count: crmActiveCount, color: WADeskTheme.primaryBlue)
                        crmFilterPill(.logistics, count: crmLogisticsCount, color: WADeskTheme.dangerRed)
                        crmFilterPill(.abandoned, count: crmAbandonedCount, color: WADeskTheme.warningAmber)
                        crmFilterPill(.emailReply, count: crmEmailReplyCount, color: .indigo)
                        crmFilterPill(.deliveredCare, count: crmDeliveredCount, color: WADeskTheme.waGreen)
                        crmFilterPill(.resolved, count: appState.crmTodosResolved.count, color: .secondary)
                    }
                }
                .listRowInsets(EdgeInsets(top: 6, leading: 14, bottom: 6, trailing: 14))
                .listRowBackground(Color.clear)
            }

            if let err = appState.crmTodosError, filteredCrmTodos.isEmpty {
                Section {
                    HStack {
                        Label("加载失败：\(err)", systemImage: "wifi.exclamationmark")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        Spacer()
                        Button("重试") {
                            Task { await appState.refreshCRMTodos(status: crmFilter == .resolved ? "resolved" : "active", silent: false) }
                        }
                        .font(.caption.weight(.semibold))
                    }
                }
            } else if appState.crmTodosLoading && filteredCrmTodos.isEmpty {
                Section {
                    HStack(spacing: 10) {
                        ProgressView()
                        Text("正在同步 V2 自动化跟进队列…")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 8)
                }
            } else if filteredCrmTodos.isEmpty {
                ContentUnavailableView(
                    crmFilter == .resolved ? "暂无已处理记录" : "当前分类下暂无待处理事项",
                    systemImage: "checkmark.seal",
                    description: Text("物流异常、弃单挽回、待回邮件与签收关怀会自动汇入此队列，与 PC 端保持完全一致。")
                )
                .listRowBackground(Color.clear)
            } else {
                Section("\(crmFilter.rawValue) (\(filteredCrmTodos.count))") {
                    ForEach(filteredCrmTodos) { todo in
                        crmTodoRow(todo)
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .refreshable {
            await appState.refreshCRMTodos(status: crmFilter == .resolved ? "resolved" : "active", silent: false)
        }
    }

    private func crmTodoRow(_ todo: CRMTodoItem) -> some View {
        let isFocused = appState.followupFocusCustomerId == todo.customerId
        let badgeColor = crmTodoColor(todo)
        let linkedChat = appState.findChatForCRMCustomer(customerId: todo.customerId, phone: todo.customerPhone)
        let tracking = !todo.detail.trackingNumber.isEmpty ? todo.detail.trackingNumber : todo.refTrackingNumber
        let returnTracking = todo.detail.returnTrackingNumber

        return VStack(alignment: .leading, spacing: 8) {
            // Top badges & time
            HStack(spacing: 6) {
                Text(todo.displayBadge)
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(badgeColor, in: Capsule())

                if todo.priority == "urgent" {
                    Text("紧急")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(WADeskTheme.dangerRed)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(WADeskTheme.dangerRed.opacity(0.14), in: Capsule())
                }

                if !todo.detail.severityLabel.isEmpty {
                    Text(todo.detail.severityLabel)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(WADeskTheme.dangerRed)
                        .lineLimit(1)
                }

                Spacer()

                if !todo.createdAt.isEmpty {
                    Text(String(todo.createdAt.prefix(10)))
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
            }

            // Customer name + contact info + store domain
            HStack(spacing: 6) {
                Text(todo.displayCustomerTitle)
                    .font(.subheadline.weight(.bold))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                if !todo.detail.storeDomain.isEmpty {
                    Text("· \(todo.detail.storeDomain)")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer()
                if !todo.detail.amount.isEmpty {
                    Text("$\(todo.detail.amount)")
                        .font(.caption.weight(.bold).monospacedDigit())
                        .foregroundStyle(WADeskTheme.warningAmber)
                }
            }

            if !todo.customerPhone.isEmpty || !todo.customerEmail.isEmpty {
                Text([todo.customerPhone, todo.customerEmail].filter { !$0.isEmpty }.joined(separator: " · "))
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }

            // Main action title
            Text(todo.title)
                .font(.subheadline)
                .foregroundStyle(todo.status == "active" ? .primary : .secondary)

            // Logistics event detail or recovery mail status
            if !todo.detail.lastEventText.isEmpty {
                Text(todo.detail.lastEventText)
                    .font(.caption)
                    .foregroundStyle(todo.isLogistics ? WADeskTheme.dangerRed : .secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if !tracking.isEmpty || !returnTracking.isEmpty {
                HStack(spacing: 8) {
                    if !tracking.isEmpty {
                        Button {
                            UIPasteboard.general.string = tracking
                            appState.showToast("已复制运单号 \(tracking)")
                        } label: {
                            Label(tracking, systemImage: "shippingbox")
                                .font(.caption2.monospaced())
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.mini)
                    }
                    if !returnTracking.isEmpty {
                        Button {
                            UIPasteboard.general.string = returnTracking
                            appState.showToast("已复制退回单号 \(returnTracking)")
                        } label: {
                            Label("退回 \(returnTracking)", systemImage: "arrow.uturn.left")
                                .font(.caption2.monospaced())
                        }
                        .buttonStyle(.bordered)
                        .tint(WADeskTheme.dangerRed)
                        .controlSize(.mini)
                    }
                }
            }

            if let mail = todo.recoveryMail, !mail.displayLabel.isEmpty {
                Label(mail.displayLabel, systemImage: "envelope.badge")
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(WADeskTheme.primaryBlue)
            }

            // Action Buttons Row
            HStack(spacing: 8) {
                Button {
                    dossierTarget = FollowupDossierTarget(id: todo.customerId)
                } label: {
                    Label("360 档案", systemImage: "person.text.rectangle")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)

                if let chat = linkedChat {
                    Button {
                        if todo.isAbandoned && !todo.detail.checkoutUrl.isEmpty {
                            appState.openChatWithPrefilledDraft(chat.chatId, text: todo.detail.checkoutUrl, site: chat.site)
                        } else {
                            appState.openChatFromPush(chat.chatId, site: chat.site)
                        }
                    } label: {
                        Label(todo.isAbandoned && !todo.detail.checkoutUrl.isEmpty ? "带链接聊" : "去聊天", systemImage: "message.fill")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .tint(WADeskTheme.waGreen)
                    .controlSize(.small)
                } else if !todo.customerEmail.isEmpty || !todo.detail.threadId.isEmpty {
                    Button {
                        _ = appState.openEmailForCRMCustomer(
                            customerId: todo.customerId,
                            email: todo.customerEmail,
                            threadId: todo.detail.threadId
                        )
                    } label: {
                        Label("去发邮件", systemImage: "envelope.fill")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .tint(WADeskTheme.primaryBlue)
                    .controlSize(.small)
                }

                Spacer()

                if todo.status == "active" {
                    Button {
                        Task {
                            guard resolvingTodoId == nil else { return }
                            resolvingTodoId = todo.id
                            defer { resolvingTodoId = nil }
                            _ = await appState.resolveCRMTodo(todo, status: "resolved", reason: "移动端跟进中心标记已处理")
                        }
                    } label: {
                        if resolvingTodoId == todo.id {
                            ProgressView().controlSize(.mini)
                        } else {
                            Label("已处理", systemImage: "checkmark.circle.fill")
                                .font(.caption.weight(.semibold))
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(WADeskTheme.primaryBlue)
                    .controlSize(.small)
                    .disabled(resolvingTodoId == todo.id)
                }
            }
        }
        .padding(.vertical, 4)
        .listRowBackground(isFocused ? WADeskTheme.primaryBlue.opacity(0.08) : nil)
    }

    private func crmFilterPill(_ filter: CrmTodoFilter, count: Int, color: Color) -> some View {
        let active = crmFilter == filter
        return Button {
            crmFilter = filter
        } label: {
            HStack(spacing: 5) {
                Text(filter.rawValue)
                    .font(.caption.weight(active ? .semibold : .medium))
                if filter != .resolved || count > 0 {
                    Text("\(count)")
                        .font(.caption2.weight(.bold).monospacedDigit())
                        .foregroundStyle(active ? .white.opacity(0.92) : color)
                }
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 6)
            .background(active ? color : Color(.secondarySystemBackground), in: Capsule())
            .foregroundStyle(active ? .white : .primary)
        }
        .buttonStyle(.plain)
    }

    private func crmTodoColor(_ todo: CRMTodoItem) -> Color {
        if todo.isLogistics { return WADeskTheme.dangerRed }
        if todo.isAbandoned { return WADeskTheme.warningAmber }
        if todo.isEmailReply { return .indigo }
        if todo.isDeliveredCare { return WADeskTheme.waGreen }
        return WADeskTheme.primaryBlue
    }

    private var tagFilterStrip: some View {
        HStack(spacing: 8) {
            Button {
                showTagPicker = true
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "tag")
                        .font(.caption2)
                    if let tid = selectedTagFilterId {
                        Text("标签：\(appState.mockStore.tagName(for: tid))")
                            .font(.caption.weight(.semibold))
                    } else {
                        Text("按标签筛选")
                            .font(.caption.weight(.medium))
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(selectedTagFilterId != nil ? WADeskTheme.primaryBlue : Color(.secondarySystemBackground), in: Capsule())
                .foregroundStyle(selectedTagFilterId != nil ? .white : .primary)
            }
            .buttonStyle(.plain)

            if selectedTagFilterId != nil {
                Button("清除") { selectedTagFilterId = nil }
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Spacer()

            if recontactCount > 0 && subTab == .manual {
                Button {
                    subTab = .closed
                } label: {
                    Label("复联待处理 \(recontactCount)", systemImage: "flame.fill")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(WADeskTheme.dangerRed)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(WADeskTheme.dangerRed.opacity(0.12), in: Capsule())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 14)
        .padding(.bottom, 8)
    }

    // MARK: - SubTab 1: 待办队列

    private var todoQueueView: some View {
        List {
            Section {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        queuePill(.pending, count: pendingCount, color: WADeskTheme.primaryBlue)
                        queuePill(.overdue, count: overdueCount, color: WADeskTheme.dangerRed)
                        queuePill(.today, count: todayCount, color: WADeskTheme.warningAmber)
                        queuePill(.done, count: allItems.filter { $0.task.done }.count, color: WADeskTheme.waGreen)
                    }
                }
                .listRowInsets(EdgeInsets(top: 6, leading: 14, bottom: 6, trailing: 14))
                .listRowBackground(Color.clear)
            }

            if filteredTasks.isEmpty {
                ContentUnavailableView(
                    queueFilter == .pending ? "暂无待办跟进" : "当前筛选下没有记录",
                    systemImage: "checklist",
                    description: Text("系统不会自动建立待办。可在聊天顶部点「明天 / 3天后」或点右上角 + 手动安排客户跟进。")
                )
                .listRowBackground(Color.clear)
            } else {
                Section(queueFilter.rawValue) {
                    ForEach(filteredTasks) { item in
                        let isFocused = appState.followupFocusCustomerId == item.chat.customerId
                        VStack(alignment: .leading, spacing: 8) {
                            HStack(alignment: .top, spacing: 10) {
                                ChatAvatarView(chat: item.chat, size: 38)
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: 5) {
                                        Text(item.chat.name)
                                            .font(.subheadline.weight(.semibold))
                                        if item.task.priority == "high" && !item.task.done {
                                            Text("重点")
                                                .font(.system(size: 10, weight: .bold))
                                                .foregroundStyle(WADeskTheme.dangerRed)
                                                .padding(.horizontal, 5)
                                                .padding(.vertical, 1)
                                                .background(WADeskTheme.dangerRed.opacity(0.12), in: Capsule())
                                        }
                                        Spacer()
                                        Text(DesktopDateHelper.shortDueLabel(item.task.due))
                                            .font(.caption2.weight(.semibold).monospacedDigit())
                                            .foregroundStyle(item.isOverdue ? WADeskTheme.dangerRed : (item.isToday ? WADeskTheme.warningAmber : .secondary))
                                    }

                                    Text(item.task.title)
                                        .font(.subheadline)
                                        .foregroundStyle(item.task.done ? .secondary : .primary)
                                        .strikethrough(item.task.done)

                                    if !item.task.outcome.isEmpty {
                                        Text("结果：\(item.task.outcome)")
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                    }
                                }
                            }

                            HStack(spacing: 8) {
                                if item.task.done {
                                    Button {
                                        let chatId = item.chat.chatId
                                        let chatKey = item.chat.compositeKey
                                        let targetSite = item.chat.site
                                        let taskId = item.task.id
                                        appState.mockStore.reopenTask(chatId: chatKey, taskId: taskId)
                                        appState.syncFromMockStore()
                                        appState.runOnlineSync("重新打开跟进", refreshWorkspace: true) {
                                            try await appState.api.patchCustomer(chatId: chatId, toggleTaskId: taskId, site: targetSite)
                                        }
                                        appState.showToast("已重新打开该条跟进待办")
                                    } label: {
                                        Label("重新打开", systemImage: "arrow.uturn.backward")
                                            .font(.caption.weight(.semibold))
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)
                                } else {
                                    // 1:1 Desktop rule: Completing a task MUST open the closed-loop 2-choice modal!
                                    Button {
                                        completingItem = item
                                    } label: {
                                        Label("完成并闭环", systemImage: "checkmark.circle.fill")
                                            .font(.caption.weight(.semibold))
                                    }
                                    .buttonStyle(.borderedProminent)
                                    .tint(WADeskTheme.primaryBlue)
                                    .controlSize(.small)
                                }

                                Button {
                                    appState.openChatFromPush(item.chat.chatId, site: item.chat.site)
                                } label: {
                                    Label("去聊天", systemImage: "message")
                                        .font(.caption.weight(.semibold))
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)

                                Spacer()
                            }
                        }
                        .padding(.vertical, 4)
                        .listRowBackground(isFocused ? WADeskTheme.primaryBlue.opacity(0.08) : nil)
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
    }

    private func queuePill(_ filter: TaskQueueFilter, count: Int, color: Color) -> some View {
        let active = queueFilter == filter
        return Button {
            queueFilter = filter
        } label: {
            HStack(spacing: 5) {
                Text(filter.rawValue)
                    .font(.caption.weight(active ? .semibold : .medium))
                Text("\(count)")
                    .font(.caption2.weight(.bold).monospacedDigit())
                    .foregroundStyle(active ? .white.opacity(0.92) : color)
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 6)
            .background(active ? color : Color(.secondarySystemBackground), in: Capsule())
            .foregroundStyle(active ? .white : .primary)
        }
        .buttonStyle(.plain)
    }

    // MARK: - SubTab 2: 已结束跟进（含复联回流）

    private var closedCustomersView: some View {
        List {
            if closedList.isEmpty {
                ContentUnavailableView(
                    "暂无已结束跟进的客户",
                    systemImage: "archivebox",
                    description: Text("已结束跟进的客户不再产生提醒；客户再次来信时会自动亮起「复联待处理」，可随时重新跟进并保留全部历史。")
                )
                .listRowBackground(Color.clear)
            } else {
                ForEach(closedList, id: \.chat.id) { entry in
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 10) {
                            ChatAvatarView(chat: entry.chat, size: 38)
                            VStack(alignment: .leading, spacing: 2) {
                                HStack {
                                    Text(entry.chat.name).font(.subheadline.weight(.semibold))
                                    Spacer()
                                    if entry.health.recontact {
                                        Label("复联待处理", systemImage: "flame.fill")
                                            .font(.caption2.weight(.bold))
                                            .foregroundStyle(WADeskTheme.dangerRed)
                                            .padding(.horizontal, 7)
                                            .padding(.vertical, 2)
                                            .background(WADeskTheme.dangerRed.opacity(0.14), in: Capsule())
                                    } else {
                                        Text("已结束跟进")
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                    }
                                }
                                Text("结束原因：\(entry.chat.closedReason.isEmpty ? "未记录原因" : entry.chat.closedReason)")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                Text("结束于 \(String(entry.chat.closedAt.prefix(10))) · 重开 \(entry.chat.reactivatedCount) 次")
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(.tertiary)
                            }
                        }

                        HStack(spacing: 8) {
                            Button {
                                reopenTargetChat = entry.chat
                            } label: {
                                Label("重新跟进", systemImage: "arrow.counterclockwise")
                                    .font(.caption.weight(.semibold))
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(entry.health.recontact ? WADeskTheme.dangerRed : WADeskTheme.primaryBlue)
                            .controlSize(.small)

                            Button {
                                appState.openChatFromPush(entry.chat.chatId, site: entry.chat.site)
                            } label: {
                                Label("去聊天", systemImage: "message")
                                    .font(.caption.weight(.semibold))
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)

                            Spacer()

                            Button(role: .destructive) {
                                let chatId = entry.chat.chatId
                                let chatKey = entry.chat.compositeKey
                                let targetSite = entry.chat.site
                                appState.mockStore.removeClosedRecord(chatId: chatKey)
                                appState.syncFromMockStore()
                                appState.runOnlineSync("重新开启跟进", refreshWorkspace: true) {
                                    try await appState.api.patchCustomer(chatId: chatId, reopenEngagement: true, site: targetSite)
                                }
                            } label: {
                                Image(systemName: "trash")
                                    .font(.caption)
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                    }
                    .padding(.vertical, 4)
                }
            }
        }
        .listStyle(.insetGrouped)
    }

    // MARK: - SubTab 3: 跟进与操作日志

    private var activityLogView: some View {
        List {
            if logs.isEmpty {
                ContentUnavailableView("暂无跟进与操作日志", systemImage: "clock.arrow.circlepath")
                    .listRowBackground(Color.clear)
            } else {
                ForEach(logs) { entry in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Text(logCategoryLabel(entry.category))
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(WADeskTheme.primaryBlue)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(WADeskTheme.primaryBlue.opacity(0.1), in: Capsule())
                            Text(entry.customerName)
                                .font(.caption.weight(.semibold))
                            Spacer()
                            Text(DesktopDateHelper.shortDueLabel(entry.createdAt))
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                        Text(entry.text)
                            .font(.subheadline)
                            .foregroundStyle(.primary)
                        Text("操作人：\(entry.by)")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 2)
                }
            }
        }
        .listStyle(.insetGrouped)
        .searchable(text: $logSearch, prompt: "搜索客户名、操作人或日志内容")
    }

    private func logCategoryLabel(_ cat: String) -> String {
        switch cat {
        case "followup": return "跟进闭环"
        case "order": return "订单物流"
        case "archive": return "聊天归档"
        case "inbound": return "客户来信"
        default: return "资料变更"
        }
    }
}

// MARK: - 1:1 Desktop Mandatory Closed-Loop Task Completion Sheet (lc-complete-task)

struct CompleteFollowupLoopSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss
    let chat: ChatSummary
    let task: FollowupTask

    @State private var outcome = DesktopBusinessCatalog.followupOutcomes[0]
    @State private var outcomeNote = ""
    @State private var nextAction = "next" // "next" | "close"
    @State private var nextTitle = "跟进客户最新反馈"
    @State private var nextDue = Date().addingTimeInterval(48 * 3600)
    @State private var nextPriority = "normal"
    @State private var closeReason = ""
    @State private var syncStatus = false
    @State private var syncStatusVal = "converted"

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("已完成事项：\(task.title)")
                            .font(.subheadline.weight(.semibold))
                        Text("完成后必须二选一：安排下一次跟进，或填写原因结束跟进，客户不会悬空。")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }

                Section("本次跟进结果") {
                    Picker("跟进结果", selection: $outcome) {
                        ForEach(DesktopBusinessCatalog.followupOutcomes, id: \.self) { opt in
                            Text(opt).tag(opt)
                        }
                    }
                    TextField("结果纪要（选填，写入互动轨迹）", text: $outcomeNote)
                }

                Section("后续安排（必选其一）") {
                    Picker("后续安排", selection: $nextAction) {
                        Text("继续跟进：安排下一次提醒").tag("next")
                        Text("结束跟进：不再提醒，复联自动提示").tag("close")
                    }
                    .pickerStyle(.inline)
                    .labelsHidden()
                }

                if nextAction == "next" {
                    Section("下一次跟进计划") {
                        TextField("下次跟进事项", text: $nextTitle)
                        DatePicker("下次提醒时间", selection: $nextDue, in: Date()...)
                        QuickDueChipsRow { date in nextDue = date }
                        Picker("优先级", selection: $nextPriority) {
                            Text("普通").tag("normal")
                            Text("重点优先").tag("high")
                        }
                    }
                } else {
                    Section("结束跟进原因") {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(DesktopBusinessCatalog.closeReasons) { chip in
                                    Button {
                                        closeReason = chip.reason
                                        if !chip.suggestedStatus.isEmpty {
                                            syncStatusVal = chip.suggestedStatus
                                            syncStatus = chip.defaultSync
                                        }
                                    } label: {
                                        Text(chip.reason)
                                            .font(.caption.weight(.semibold))
                                            .padding(.horizontal, 10)
                                            .padding(.vertical, 6)
                                            .background(closeReason == chip.reason ? WADeskTheme.primaryBlue : Color(.secondarySystemBackground), in: Capsule())
                                            .foregroundStyle(closeReason == chip.reason ? .white : .primary)
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                            .padding(.vertical, 2)
                        }
                        TextField("点选上方常用原因，或手填补充说明", text: $closeReason)

                        if appState.canEditCoreGrade {
                            Toggle("同步更新客户状态", isOn: $syncStatus)
                            if syncStatus {
                                Picker("联动客户状态", selection: $syncStatusVal) {
                                    Text("已成交").tag("converted")
                                    Text("弃单").tag("abandoned")
                                    Text("自然线索").tag("organic")
                                }
                            }
                        }
                    }
                }
            }
            .navigationTitle("完成跟进闭环 · \(chat.name)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("确认闭环") {
                        let chatId = chat.chatId
                        let taskId = task.id
                        let fullOutcome = outcomeNote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            ? outcome
                            : "\(outcome) · \(outcomeNote.trimmingCharacters(in: .whitespacesAndNewlines))"
                        let nextDueIso = DesktopDateHelper.isoString(nextDue)
                        let cleanCloseReason = closeReason.trimmingCharacters(in: .whitespacesAndNewlines)
                        let syncSt = (appState.canEditCoreGrade && syncStatus) ? syncStatusVal : nil
                        let chosenAction = nextAction
                        let chosenNextTitle = nextTitle
                        let chosenPriority = nextPriority

                        let chatKey = chat.compositeKey
                        let targetSite = chat.site
                        appState.mockStore.completeTaskWithLoop(
                            chatId: chatKey,
                            taskId: taskId,
                            outcome: outcome,
                            outcomeNote: outcomeNote.trimmingCharacters(in: .whitespacesAndNewlines),
                            updatedTags: nil,
                            nextAction: chosenAction,
                            nextTitle: chosenNextTitle,
                            nextDueIso: nextDueIso,
                            nextPriority: chosenPriority,
                            closeReason: cleanCloseReason,
                            syncCustomerStatus: syncSt
                        )
                        appState.syncFromMockStore()
                        appState.runOnlineSync("跟进闭环", refreshWorkspace: true) {
                            if chosenAction == "close" {
                                try await appState.api.patchCustomer(
                                    chatId: chatId,
                                    completeTaskId: taskId,
                                    outcome: fullOutcome,
                                    closeEngagement: .init(reason: cleanCloseReason, syncStatus: syncSt),
                                    site: targetSite
                                )
                            } else {
                                try await appState.api.patchCustomer(
                                    chatId: chatId,
                                    completeTaskId: taskId,
                                    outcome: fullOutcome,
                                    nextTask: .init(title: chosenNextTitle, due: nextDueIso, priority: chosenPriority),
                                    site: targetSite
                                )
                            }
                        }
                        appState.showToast(chosenAction == "close" ? "已结束跟进并结清待办" : "已完成并安排下一次跟进")
                        dismiss()
                    }
                    .fontWeight(.semibold)
                    .disabled(nextAction == "close" && closeReason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
    }
}

// MARK: - 1:1 Desktop Schedule / Reopen Followup Sheet (openFollowup)

struct ScheduleFollowupSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss
    let initialChat: ChatSummary?

    @State private var selectedChatId = ""
    @State private var title = "跟进客户最新反馈"
    @State private var dueDate = Date().addingTimeInterval(24 * 3600)
    @State private var priority = "normal"

    private var selectedChat: ChatSummary? {
        appState.chatById(selectedChatId) ?? initialChat ?? appState.directChats.first
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("目标客户") {
                    Picker("客户", selection: $selectedChatId) {
                        ForEach(appState.mockStore.allDirectUnfiltered()) { c in
                            Text("\(c.name)\(appState.isMultiSiteSession && !c.site.isEmpty ? " [\(c.site)]" : "")\(c.engagement == "closed" ? " · 已结束跟进" : "")").tag(c.compositeKey)
                        }
                    }
                    if selectedChat?.engagement == "closed" {
                        Text("该客户已结束跟进。保存后重新纳入跟进闭环，历史记录全部保留。")
                            .font(.caption)
                            .foregroundStyle(WADeskTheme.primaryBlue)
                    }
                }

                Section("跟进计划") {
                    TextField("写清本次跟进要达成的具体目标", text: $title)
                    DatePicker("提醒时间", selection: $dueDate, in: Date()...)
                    QuickDueChipsRow { date in dueDate = date }
                    Picker("优先级", selection: $priority) {
                        Text("普通").tag("normal")
                        Text("重点优先").tag("high")
                    }
                }
            }
            .navigationTitle(selectedChat?.engagement == "closed" ? "重新跟进" : "安排客户下一步跟进")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存跟进计划") {
                        if let c = selectedChat {
                            let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
                            let dueIso = DesktopDateHelper.isoString(dueDate)
                            let prio = priority
                            let wasClosed = c.engagement == "closed"
                            appState.mockStore.scheduleFollowup(
                                chatId: c.compositeKey,
                                title: cleanTitle,
                                dueIso: dueIso,
                                priority: prio
                            )
                            appState.syncFromMockStore()
                            appState.runOnlineSync("保存跟进计划", refreshWorkspace: true) {
                                try await appState.api.patchCustomer(
                                    chatId: c.chatId,
                                    addTaskTitle: cleanTitle,
                                    addTaskDue: dueIso,
                                    addTaskPriority: prio,
                                    reopenEngagement: wasClosed ? true : nil,
                                    site: c.site
                                )
                            }
                            appState.showToast("已保存跟进计划")
                        }
                        dismiss()
                    }
                    .fontWeight(.semibold)
                    .disabled(selectedChat == nil || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .onAppear {
                let target = initialChat ?? appState.directChats.first
                selectedChatId = target?.compositeKey ?? ""
                if target?.engagement == "closed" {
                    title = "重新联系并了解最新需求"
                }
            }
        }
    }
}

// MARK: - 1:1 Desktop Quick Snooze Sheet from Chat Top Strip (openSnoozeForm)

struct SnoozeFollowupSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss
    let chat: ChatSummary
    let initialDate: Date

    @State private var dueDate = Date().addingTimeInterval(24 * 3600)
    @State private var title = ""

    var body: some View {
        NavigationStack {
            Form {
                Section("快捷跟进排期 · \(chat.name)") {
                    DatePicker("跟进日期与时间", selection: $dueDate, in: Date()...)
                    TextField("跟进内容（如：确认报价反馈 / 跟进付款进度）", text: $title)
                }
            }
            .navigationTitle(chat.engagement == "closed" ? "重新跟进" : "安排跟进")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("确定安排") {
                        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
                        let dueIso = DesktopDateHelper.isoString(dueDate)
                        let chatId = chat.chatId
                        let chatKey = chat.compositeKey
                        let targetSite = chat.site
                        let wasClosed = chat.engagement == "closed"
                        let existingTaskId = appState.mockStore.health(for: chat).nextTask?.id
                        appState.mockStore.snoozeFollowup(
                            chatId: chatKey,
                            dueIso: dueIso,
                            title: cleanTitle
                        )
                        appState.syncFromMockStore()
                        appState.runOnlineSync("安排跟进", refreshWorkspace: true) {
                            if let tid = existingTaskId {
                                try await appState.api.patchCustomer(chatId: chatId, postponeTaskId: tid, postponeDue: dueIso, site: targetSite)
                            } else {
                                try await appState.api.patchCustomer(
                                    chatId: chatId,
                                    addTaskTitle: cleanTitle,
                                    addTaskDue: dueIso,
                                    reopenEngagement: wasClosed ? true : nil,
                                    site: targetSite
                                )
                            }
                        }
                        appState.showToast("已安排跟进提醒")
                        dismiss()
                    }
                    .fontWeight(.semibold)
                    .disabled(title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .onAppear {
                dueDate = initialDate
                title = appState.mockStore.health(for: chat).nextTask?.title ?? (chat.engagement == "closed" ? "重新联系并了解最新需求" : "跟进客户最新反馈")
            }
        }
        .presentationDetents([.medium])
    }
}

// MARK: - 1:1 Desktop Close Engagement Sheet (openCloseEngagement)

struct CloseEngagementSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss
    let chat: ChatSummary

    @State private var reason = ""

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text("结束后不再提醒跟进，未完成待办将自动结清；聊天与轨迹全部保留。客户再次来信时会亮起「复联待处理」，随时可重新跟进。")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Section("快捷结束原因") {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(DesktopBusinessCatalog.closeReasons) { chip in
                                Button {
                                    reason = chip.reason
                                } label: {
                                    Text(chip.reason)
                                        .font(.caption.weight(.semibold))
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 6)
                                        .background(reason == chip.reason ? WADeskTheme.primaryBlue : Color(.secondarySystemBackground), in: Capsule())
                                        .foregroundStyle(reason == chip.reason ? .white : .primary)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    TextField("结束原因（必填）", text: $reason)
                }
            }
            .navigationTitle("结束跟进 · \(chat.name)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("确认结束") {
                        let cleanReason = reason.trimmingCharacters(in: .whitespacesAndNewlines)
                        let chatId = chat.chatId
                        let chatKey = chat.compositeKey
                        let targetSite = chat.site
                        appState.mockStore.closeEngagement(chatId: chatKey, reason: cleanReason)
                        appState.syncFromMockStore()
                        appState.runOnlineSync("结束跟进", refreshWorkspace: true) {
                            try await appState.api.patchCustomer(chatId: chatId, closeEngagement: .init(reason: cleanReason), site: targetSite)
                        }
                        appState.showToast("已结束该客户跟进")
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

struct QuickDueChipsRow: View {
    let onPick: (Date) -> Void

    private let presets: [(String, Double)] = [
        ("2小时后", 2),
        ("明天此时", 24),
        ("3天后", 72),
        ("7天后", 168),
        ("30天后", 720),
    ]

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 7) {
                ForEach(presets, id: \.0) { label, hours in
                    Button {
                        onPick(Date().addingTimeInterval(hours * 3600))
                    } label: {
                        Text(label)
                            .font(.caption2.weight(.semibold))
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .background(Color(.secondarySystemBackground), in: Capsule())
                            .foregroundStyle(.primary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.vertical, 2)
        }
    }
}
