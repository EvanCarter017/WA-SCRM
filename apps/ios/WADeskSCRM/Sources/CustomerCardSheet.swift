import SwiftUI

struct CustomerCardSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss
    let chatId: String

    @State private var name = ""
    @State private var tier = ""
    @State private var status = ""
    @State private var notes = ""
    @State private var tags: [String] = []
    @State private var newTag = ""
    @State private var newTaskTitle = ""
    @State private var tasks: [FollowupTask] = []
    @State private var language = ""
    @State private var country = ""
    @State private var customerId = ""
    @State private var savedNotice = false

    private let tiers = ["S", "A", "B", "C", "D"]
    private let statuses: [(id: String, label: String)] = [
        ("organic", "自然线索"),
        ("converted", "已成交"),
        ("abandoned", "弃单"),
    ]

    var body: some View {
        NavigationStack {
            Form {
                Section("客户基础信息") {
                    TextField("客户备注名", text: $name)
                    if !country.isEmpty {
                        LabeledContent("国家 / 时区", value: country)
                    }
                    if !language.isEmpty {
                        LabeledContent("沟通语言", value: language)
                    }
                }

                Section("客户等级与成交状态") {
                    VStack(alignment: .leading, spacing: 10) {
                        Text("客户等级")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        HStack(spacing: 8) {
                            ForEach(tiers, id: \.self) { t in
                                let active = tier == t
                                Button(t) {
                                    tier = active ? "" : t
                                }
                                .font(.subheadline.bold())
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 7)
                                .foregroundStyle(active ? .white : WADeskTheme.tierColor(t))
                                .background(active ? WADeskTheme.tierColor(t) : WADeskTheme.tierColor(t).opacity(0.12), in: RoundedRectangle(cornerRadius: 8))
                                .buttonStyle(.plain)
                            }
                        }

                        Text("成交状态")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .padding(.top, 4)
                        HStack(spacing: 8) {
                            ForEach(statuses, id: \.id) { s in
                                let active = status == s.id
                                Button(s.label) {
                                    status = active ? "" : s.id
                                }
                                .font(.caption.weight(.semibold))
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 7)
                                .foregroundStyle(active ? .white : .primary)
                                .background(active ? WADeskTheme.brandTeal : Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8))
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    .padding(.vertical, 4)
                }

                Section("客户标签") {
                    if !tags.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                ForEach(tags, id: \.self) { tag in
                                    HStack(spacing: 4) {
                                        Text(tag)
                                            .font(.caption.weight(.medium))
                                        Button {
                                            tags.removeAll { $0 == tag }
                                        } label: {
                                            Image(systemName: "xmark.circle.fill")
                                                .font(.caption2)
                                        }
                                    }
                                    .foregroundStyle(WADeskTheme.brandTeal)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                                    .background(WADeskTheme.brandTeal.opacity(0.12), in: Capsule())
                                }
                            }
                        }
                    }
                    HStack {
                        TextField("输入新标签，如 询价500件", text: $newTag)
                        Button("添加") {
                            let clean = newTag.trimmingCharacters(in: .whitespacesAndNewlines)
                            if !clean.isEmpty && !tags.contains(clean) {
                                tags.append(clean)
                                newTag = ""
                            }
                        }
                        .disabled(newTag.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }

                Section("跟进备注") {
                    TextEditor(text: $notes)
                        .frame(minHeight: 72)
                }

                Section("跟进待办") {
                    ForEach(tasks) { task in
                        Button {
                            appState.mockStore.toggleTask(customerId: customerId, taskId: task.id)
                            reload()
                        } label: {
                            HStack(spacing: 10) {
                                Image(systemName: task.done ? "checkmark.circle.fill" : "circle")
                                    .foregroundStyle(task.done ? WADeskTheme.brandTeal : .secondary)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(task.title)
                                        .font(.subheadline)
                                        .strikethrough(task.done)
                                        .foregroundStyle(task.done ? .secondary : .primary)
                                    Text("提醒：\(task.due)")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                            }
                        }
                        .buttonStyle(.plain)
                    }
                    HStack {
                        TextField("新增一条跟进待办…", text: $newTaskTitle)
                        Button("添加") {
                            let clean = newTaskTitle.trimmingCharacters(in: .whitespacesAndNewlines)
                            if !clean.isEmpty {
                                appState.mockStore.addTask(customerId: customerId, title: clean, due: "明天 10:00")
                                newTaskTitle = ""
                                reload()
                            }
                        }
                        .disabled(newTaskTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
            }
            .navigationTitle("轻量客户卡")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("关闭") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(savedNotice ? "已保存" : "保存") {
                        save()
                    }
                    .fontWeight(.semibold)
                    .disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .onAppear { reload() }
        }
    }

    private func reload() {
        if let profile = appState.mockStore.customerDetail(for: chatId) {
            name = profile.chat.name
            tier = profile.chat.tier
            status = profile.chat.status
            tags = profile.chat.tags
            notes = profile.notes
            language = profile.customerLanguage
            country = profile.countryLabel
            customerId = profile.chat.customerId
            tasks = profile.tasks
        }
    }

    private func save() {
        let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if appState.isDemoMode {
            appState.mockStore.updateCustomer(
                chatId: chatId,
                name: cleanName,
                tier: tier,
                status: status,
                tags: tags,
                notes: notes
            )
            appState.syncFromMockStore()
        } else {
            Task {
                try? await appState.api.patchCustomer(
                    chatId: chatId,
                    name: cleanName,
                    tier: tier,
                    status: status,
                    tags: tags,
                    notes: notes
                )
                await appState.refreshAllChats()
            }
        }
        savedNotice = true
        Task {
            try? await Task.sleep(for: .milliseconds(700))
            dismiss()
        }
    }
}
