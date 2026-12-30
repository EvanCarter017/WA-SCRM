import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

// MARK: - 1. 话术库完整原生管理页 (1:1 Desktop scripts-store.cjs)

struct ScriptsManagerView: View {
    @Environment(AppState.self) private var appState

    @State private var selectedZone = "all" // "all" | "public" | myZoneId
    @State private var selectedGroupId = "all"
    @State private var searchText = ""
    @State private var showCreateScript = false
    @State private var editingScript: QuickScriptItem?
    @State private var showCreateGroupAlert = false
    @State private var newGroupName = ""
    @State private var newGroupZone = "public"
    @State private var showGroupManager = false
    @State private var pickingCustomerForScript: QuickScriptItem?

    private var visibleGroups: [LibraryGroupItem] {
        let _ = appState.storeRevision
        if selectedZone == "all" { return appState.mockStore.scriptGroups }
        return appState.mockStore.scriptGroups.filter { $0.zone == selectedZone }
    }

    private var filteredScripts: [QuickScriptItem] {
        let _ = appState.storeRevision
        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return appState.mockStore.quickScripts.filter { item in
            let zoneOk = selectedZone == "all" || item.zone == selectedZone
            let grpOk = selectedGroupId == "all" || item.groupId == selectedGroupId
            let qOk = q.isEmpty
                || item.title.lowercased().contains(q)
                || item.foreignText.lowercased().contains(q)
                || item.chineseHint.lowercased().contains(q)
                || item.shortcut.lowercased().contains(q.replacingOccurrences(of: "/", with: ""))
            return zoneOk && grpOk && qOk
        }.sorted { a, b in
            if a.pinned != b.pinned { return a.pinned }
            if a.useCount != b.useCount { return a.useCount > b.useCount }
            return a.id < b.id
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            // Zone picker (全部 / 公共区 / 我的话术)
            Picker("分区", selection: $selectedZone) {
                Text("全部").tag("all")
                Text("公共话术区").tag("public")
                Text("我的话术").tag(appState.mockStore.myZoneId)
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, 14)
            .padding(.top, 8)
            .padding(.bottom, 6)
            .onChange(of: selectedZone) { _, _ in
                selectedGroupId = "all"
            }

            // Group pills strip + create/manage group
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 7) {
                    groupChip(id: "all", label: "全部分组")
                    ForEach(visibleGroups) { g in
                        groupChip(id: g.id, label: g.name)
                    }
                    Button {
                        newGroupZone = selectedZone == "all" ? "public" : selectedZone
                        newGroupName = ""
                        showCreateGroupAlert = true
                    } label: {
                        Label("新建分组", systemImage: "plus")
                            .font(.caption.weight(.semibold))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(WADeskTheme.primaryBlue.opacity(0.12), in: Capsule())
                            .foregroundStyle(WADeskTheme.primaryBlue)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 14)
                .padding(.bottom, 8)
            }

            Divider().opacity(0.45)

            if filteredScripts.isEmpty {
                ContentUnavailableView(
                    searchText.isEmpty ? "当前分组暂无话术" : "没有找到匹配话术",
                    systemImage: "text.bubble",
                    description: Text("点右上角 + 新增话术，支持公共团队区与个人目录分区管理，并可设 /快捷词。")
                )
            } else {
                List {
                    ForEach(filteredScripts) { item in
                        VStack(alignment: .leading, spacing: 7) {
                            HStack(spacing: 6) {
                                if item.pinned {
                                    Image(systemName: "pin.fill")
                                        .font(.caption2)
                                        .foregroundStyle(WADeskTheme.waGreen)
                                }
                                Text(item.title)
                                    .font(.subheadline.weight(.semibold))
                                    .lineLimit(1)
                                if !item.shortcut.isEmpty {
                                    Text("/\(item.shortcut)")
                                        .font(.caption2.weight(.semibold).monospaced())
                                        .foregroundStyle(WADeskTheme.primaryBlue)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 1)
                                        .background(WADeskTheme.primaryBlue.opacity(0.1), in: Capsule())
                                }
                                Spacer()
                                Text(item.zone == "public" ? "公共" : "个人")
                                    .font(.caption2.weight(.medium))
                                    .foregroundStyle(item.zone == "public" ? WADeskTheme.waGreen : .secondary)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background((item.zone == "public" ? WADeskTheme.waGreen : Color.gray).opacity(0.12), in: Capsule())
                            }

                            Text(item.foreignText)
                                .font(.footnote)
                                .foregroundStyle(.primary)
                                .lineLimit(4)

                            if !item.chineseHint.isEmpty {
                                Text("中文备注：\(item.chineseHint)")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(2)
                            }

                            HStack(spacing: 8) {
                                Text("\(item.category) · 已用 \(item.useCount) 次")
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(.tertiary)
                                Spacer()
                                Button {
                                    UIPasteboard.general.string = item.foreignText
                                    appState.showToast("已复制话术正文")
                                } label: {
                                    Label("复制", systemImage: "doc.on.doc")
                                        .font(.caption2.weight(.semibold))
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.mini)

                                Button {
                                    pickingCustomerForScript = item
                                } label: {
                                    Label("发给客户", systemImage: "arrow.uturn.forward")
                                        .font(.caption2.weight(.semibold))
                                }
                                .buttonStyle(.borderedProminent)
                                .tint(WADeskTheme.primaryBlue)
                                .controlSize(.mini)
                            }
                        }
                        .padding(.vertical, 4)
                        .swipeActions(edge: .leading) {
                            Button {
                                let itemId = item.id
                                let nextPinned = !item.pinned
                                appState.mockStore.toggleScriptPin(id: itemId)
                                appState.syncFromMockStore()
                                appState.runOnlineSync("话术置顶", refreshWorkspace: true) {
                                    try await appState.api.toggleScriptPin(id: itemId, pinned: nextPinned)
                                }
                                appState.showToast(nextPinned ? "已置顶话术" : "已取消置顶")
                            } label: {
                                Label(item.pinned ? "取消置顶" : "置顶", systemImage: item.pinned ? "pin.slash" : "pin")
                            }
                            .tint(WADeskTheme.waGreen)
                        }
                        .swipeActions(edge: .trailing) {
                            Button(role: .destructive) {
                                let itemId = item.id
                                appState.mockStore.deleteScript(id: itemId)
                                appState.syncFromMockStore()
                                appState.runOnlineSync("删除话术", refreshWorkspace: true) {
                                    try await appState.api.deleteScriptItems(ids: [itemId])
                                }
                                appState.showToast("已删除话术")
                            } label: {
                                Label("删除", systemImage: "trash")
                            }
                            Button {
                                editingScript = item
                            } label: {
                                Label("编辑", systemImage: "pencil")
                            }
                            .tint(WADeskTheme.primaryBlue)
                        }
                    }
                }
                .listStyle(.insetGrouped)
            }
        }
        .navigationTitle("话术管理")
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $searchText, prompt: "搜索标题、英文、中文备注或 /快捷词")
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button {
                    showGroupManager = true
                } label: {
                    Image(systemName: "folder.badge.gearshape")
                }
                .accessibilityLabel("管理话术分组")

                Button {
                    showCreateScript = true
                } label: {
                    Image(systemName: "plus.circle.fill")
                        .font(.title3)
                        .foregroundStyle(WADeskTheme.primaryBlue)
                }
                .accessibilityLabel("新增话术")
            }
        }
        .sheet(isPresented: $showCreateScript) {
            ScriptEditorSheet(
                editing: nil,
                defaultZone: selectedZone == "all" ? "public" : selectedZone,
                defaultGroupId: selectedGroupId == "all" ? "" : selectedGroupId
            )
        }
        .sheet(item: $editingScript) { script in
            ScriptEditorSheet(editing: script, defaultZone: script.zone, defaultGroupId: script.groupId)
        }
        .sheet(isPresented: $showGroupManager) {
            LibraryGroupsManagerSheet(isMaterials: false)
        }
        .sheet(item: $pickingCustomerForScript) { script in
            CustomerTargetPickerSheet(title: "选择客户填入话术") { target in
                let scriptId = script.id
                appState.mockStore.recordScriptUse(id: scriptId)
                appState.syncFromMockStore()
                appState.runOnlineSync("记录话术使用") {
                    try await appState.api.recordScriptUse(id: scriptId)
                }
                pickingCustomerForScript = nil
                appState.openChatWithPrefilledDraft(target.chatId, text: script.foreignText, site: target.site)
            }
        }
        .alert("新建话术分组", isPresented: $showCreateGroupAlert) {
            TextField("输入分组名称（如：售后安抚）", text: $newGroupName)
            Button("创建") {
                let cleanName = newGroupName.trimmingCharacters(in: .whitespaces)
                if !cleanName.isEmpty {
                    let targetZone = newGroupZone
                    let g = appState.mockStore.createScriptGroup(zone: targetZone, name: cleanName)
                    selectedGroupId = g.id
                    appState.syncFromMockStore()
                    appState.runOnlineSync("新建话术分组", refreshWorkspace: true) {
                        try await appState.api.createScriptGroup(zone: targetZone, name: cleanName)
                    }
                    appState.showToast("已新建分组「\(g.name)」")
                }
            }
            Button("取消", role: .cancel) {}
        } message: {
            Text("将创建在「\(newGroupZone == "public" ? "公共话术区" : "我的话术")」，与 PC 端实时同步。")
        }
    }

    private func groupChip(id: String, label: String) -> some View {
        let active = selectedGroupId == id
        return Button {
            selectedGroupId = id
        } label: {
            Text(label)
                .font(.caption.weight(active ? .semibold : .medium))
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(active ? WADeskTheme.primaryBlue : Color(.secondarySystemBackground), in: Capsule())
                .foregroundStyle(active ? .white : .primary)
        }
        .buttonStyle(.plain)
    }
}

private struct ScriptEditorSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss
    let editing: QuickScriptItem?
    let defaultZone: String
    let defaultGroupId: String

    @State private var zone = "public"
    @State private var groupId = ""
    @State private var title = ""
    @State private var foreignText = ""
    @State private var chineseHint = ""
    @State private var shortcut = ""
    @State private var pinned = false

    private var groupsInZone: [LibraryGroupItem] {
        appState.mockStore.scriptGroups.filter { $0.zone == zone }
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("分区与分组") {
                    Picker("所属分区", selection: $zone) {
                        Text("公共话术区（全员共享）").tag("public")
                        Text("我的话术（个人目录）").tag(appState.mockStore.myZoneId)
                    }
                    .onChange(of: zone) { _, _ in
                        if !groupsInZone.contains(where: { $0.id == groupId }) {
                            groupId = groupsInZone.first?.id ?? ""
                        }
                    }

                    Picker("分组", selection: $groupId) {
                        Text("未分组").tag("")
                        ForEach(groupsInZone) { g in
                            Text(g.name).tag(g.id)
                        }
                    }
                }

                Section("话术内容") {
                    TextField("话术标题（必填，如：满 380 刀免邮说明）", text: $title)
                    VStack(alignment: .leading, spacing: 4) {
                        Text("外文话术正文（必填，填入聊天框内容）")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        TextEditor(text: $foreignText)
                            .frame(minHeight: 110)
                    }
                    TextField("中文摘要备注（方便快速检索）", text: $chineseHint)
                    TextField("快捷词（选填，仅字母数字，如 freeship）", text: $shortcut)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Toggle("置顶此话术", isOn: $pinned)
                }
            }
            .navigationTitle(editing == nil ? "新增话术" : "编辑话术")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        let editId = editing?.id
                        let z = zone
                        let gid = groupId
                        let t = title
                        let bodyText = foreignText
                        let cn = chineseHint
                        let sc = shortcut
                        let pin = pinned
                        appState.mockStore.saveScript(
                            editingId: editId,
                            zone: z,
                            groupId: gid,
                            title: t,
                            foreignText: bodyText,
                            chineseHint: cn,
                            shortcut: sc,
                            pinned: pin
                        )
                        appState.syncFromMockStore()
                        appState.runOnlineSync("保存话术", refreshWorkspace: true) {
                            try await appState.api.saveScriptItem(
                                id: editId,
                                zone: z,
                                groupId: gid,
                                title: t,
                                body: bodyText,
                                cnSummary: cn,
                                shortcut: sc,
                                pinned: pin
                            )
                        }
                        appState.showToast(editId == nil ? "已新增话术" : "话术已更新")
                        dismiss()
                    }
                    .fontWeight(.semibold)
                    .disabled(title.trimmingCharacters(in: .whitespaces).isEmpty || foreignText.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
            .onAppear {
                if let e = editing {
                    zone = e.zone
                    groupId = e.groupId
                    title = e.title
                    foreignText = e.foreignText
                    chineseHint = e.chineseHint
                    shortcut = e.shortcut
                    pinned = e.pinned
                } else {
                    zone = defaultZone
                    groupId = defaultGroupId.isEmpty ? (appState.mockStore.scriptGroups.first(where: { $0.zone == defaultZone })?.id ?? "") : defaultGroupId
                }
            }
        }
    }
}

// MARK: - 2. 素材库完整原生管理页 (1:1 Desktop materials-store.cjs + 手机相册/文件直传入库)

struct MaterialsManagerView: View {
    @Environment(AppState.self) private var appState

    @State private var selectedZone = "all"
    @State private var selectedGroupId = "all"
    @State private var kindFilter = "all" // all | image | video | doc
    @State private var searchText = ""
    @State private var showUploadSheet = false
    @State private var showGroupManager = false
    @State private var showCreateGroupAlert = false
    @State private var newGroupName = ""
    @State private var newGroupZone = "public"
    private struct MaterialSendPresentation: Identifiable {
        let id = UUID()
        let target: ChatSummary
    }

    @State private var editingMaterial: MaterialAssetItem?
    @State private var sendingMaterial: MaterialAssetItem?
    @State private var sendPreviewPresentation: MaterialSendPresentation?
    @State private var stagedSendItems: [StagedSendMedia] = []
    @State private var galleryPresentation: MediaGalleryPresentation?
    @State private var previewVideoPresentation: MediaFilePresentation?
    @State private var previewQuickLookPresentation: MediaFilePresentation?
    @State private var loadingPreviewId: String?

    private var visibleGroups: [LibraryGroupItem] {
        let _ = appState.storeRevision
        if selectedZone == "all" { return appState.mockStore.materialGroups }
        return appState.mockStore.materialGroups.filter { $0.zone == selectedZone }
    }

    private var filteredMaterials: [MaterialAssetItem] {
        let _ = appState.storeRevision
        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return appState.mockStore.materialAssets.filter { item in
            let zoneOk = selectedZone == "all" || item.zone == selectedZone
            let grpOk = selectedGroupId == "all" || item.groupId == selectedGroupId
            let kindOk: Bool
            switch kindFilter {
            case "image": kindOk = item.kind == "image"
            case "video": kindOk = item.kind == "video"
            case "doc": kindOk = (item.kind == "pdf" || item.kind == "document")
            default: kindOk = true
            }
            let qOk = q.isEmpty
                || item.title.lowercased().contains(q)
                || item.caption.lowercased().contains(q)
                || item.group.lowercased().contains(q)
                || item.fileName.lowercased().contains(q)
            return zoneOk && grpOk && kindOk && qOk
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            Picker("分区", selection: $selectedZone) {
                Text("全部").tag("all")
                Text("公共素材区").tag("public")
                Text("我的文件夹").tag(appState.mockStore.myZoneId)
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, 14)
            .padding(.top, 8)
            .padding(.bottom, 6)
            .onChange(of: selectedZone) { _, _ in selectedGroupId = "all" }

            // Group + Type filter strip
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 7) {
                    ForEach([("all", "全部类型"), ("image", "图片"), ("video", "视频"), ("doc", "文档")], id: \.0) { code, lbl in
                        let active = kindFilter == code
                        Button {
                            kindFilter = code
                        } label: {
                            Text(lbl)
                                .font(.caption.weight(active ? .semibold : .medium))
                                .padding(.horizontal, 9)
                                .padding(.vertical, 5)
                                .background(active ? WADeskTheme.waGreen : Color(.secondarySystemBackground), in: Capsule())
                                .foregroundStyle(active ? .white : .primary)
                        }
                        .buttonStyle(.plain)
                    }

                    Divider().frame(height: 16)

                    groupPill(id: "all", label: "全部分组")
                    ForEach(visibleGroups) { g in
                        groupPill(id: g.id, label: g.name)
                    }

                    Button {
                        newGroupZone = selectedZone == "all" ? "public" : selectedZone
                        newGroupName = ""
                        showCreateGroupAlert = true
                    } label: {
                        Label("新建分组", systemImage: "plus")
                            .font(.caption.weight(.semibold))
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .background(WADeskTheme.primaryBlue.opacity(0.12), in: Capsule())
                            .foregroundStyle(WADeskTheme.primaryBlue)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 14)
                .padding(.bottom, 8)
            }

            Divider().opacity(0.45)

            if filteredMaterials.isEmpty {
                ContentUnavailableView(
                    "暂无匹配素材",
                    systemImage: "photo.on.rectangle.angled",
                    description: Text("点右上角 + 可直接从手机相册传实拍图或选 PDF/文档入素材库，与 PC 端同步共用。")
                )
            } else {
                List {
                    ForEach(filteredMaterials) { mat in
                        HStack(alignment: .top, spacing: 12) {
                            materialThumbnail(mat)

                            VStack(alignment: .leading, spacing: 5) {
                                HStack(spacing: 5) {
                                    Text(mat.title)
                                        .font(.subheadline.weight(.semibold))
                                        .lineLimit(2)
                                    Spacer()
                                    Text(mat.zone == "public" ? "公共" : "个人")
                                        .font(.caption2.weight(.medium))
                                        .foregroundStyle(mat.zone == "public" ? WADeskTheme.waGreen : .secondary)
                                        .padding(.horizontal, 5)
                                        .padding(.vertical, 1)
                                        .background((mat.zone == "public" ? WADeskTheme.waGreen : Color.gray).opacity(0.12), in: Capsule())
                                }

                                Text("\(mat.group) · \(mat.sizeLabel) · \(mat.fileName)")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)

                                if !mat.caption.isEmpty {
                                    Text("配文：\(mat.caption)")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(2)
                                }

                                HStack(spacing: 8) {
                                    Button {
                                        sendingMaterial = mat
                                    } label: {
                                        Label("发给客户", systemImage: "paperplane.fill")
                                            .font(.caption2.weight(.semibold))
                                    }
                                    .buttonStyle(.borderedProminent)
                                    .tint(WADeskTheme.waGreen)
                                    .controlSize(.mini)

                                    Button {
                                        editingMaterial = mat
                                    } label: {
                                        Label("编辑", systemImage: "pencil")
                                            .font(.caption2.weight(.semibold))
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.mini)
                                }
                            }
                        }
                        .padding(.vertical, 4)
                        .swipeActions(edge: .trailing) {
                            Button(role: .destructive) {
                                let matId = mat.id
                                appState.mockStore.deleteMaterial(id: matId)
                                appState.syncFromMockStore()
                                appState.runOnlineSync("删除素材", refreshWorkspace: true) {
                                    try await appState.api.deleteMaterialItems(ids: [matId])
                                }
                                appState.showToast("已删除素材")
                            } label: {
                                Label("删除", systemImage: "trash")
                            }
                        }
                    }
                }
                .listStyle(.insetGrouped)
            }
        }
        .navigationTitle("素材管理")
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $searchText, prompt: "搜索素材标题、文件名或配文")
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button {
                    showGroupManager = true
                } label: {
                    Image(systemName: "folder.badge.gearshape")
                }

                Button {
                    showUploadSheet = true
                } label: {
                    Image(systemName: "plus.circle.fill")
                        .font(.title3)
                        .foregroundStyle(WADeskTheme.waGreen)
                }
                .accessibilityLabel("上传新素材")
            }
        }
        .sheet(isPresented: $showUploadSheet) {
            MaterialUploadSheet(
                defaultZone: selectedZone == "all" ? "public" : selectedZone,
                defaultGroupId: selectedGroupId == "all" ? "" : selectedGroupId
            )
        }
        .sheet(item: $editingMaterial) { mat in
            MaterialMetaEditorSheet(material: mat)
        }
        .sheet(isPresented: $showGroupManager) {
            LibraryGroupsManagerSheet(isMaterials: true)
        }
        .sheet(item: $sendingMaterial) { mat in
            CustomerTargetPickerSheet(title: "选择客户发送素材") { target in
                sendingMaterial = nil
                stagedSendItems = [StagedSendMedia(source: .material(mat), caption: mat.caption)]
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                    sendPreviewPresentation = MaterialSendPresentation(target: target)
                }
            }
        }
        .fullScreenCover(item: $sendPreviewPresentation) { pres in
            let target = pres.target
            MediaSendPreviewSheet(
                recipientName: target.name,
                targetLanguage: target.effectiveTargetLanguage,
                stagedItems: $stagedSendItems,
                onSend: { items in
                    sendPreviewPresentation = nil
                    stagedSendItems = []
                    let acc = target.account
                    let cid = target.chatId
                    let targetSite = target.site
                    let targetName = target.name
                    appState.runOnlineSync("发送素材") {
                        for item in items {
                            if case let .material(mat) = item.source {
                                try await appState.api.sendMaterial(
                                    account: acc,
                                    to: cid,
                                    materialId: mat.id,
                                    caption: item.caption.trimmingCharacters(in: .whitespacesAndNewlines),
                                    site: targetSite
                                )
                            }
                        }
                        await appState.refreshAllChats()
                    }
                    appState.showToast("已发送素材给 \(targetName)")
                    appState.openChatFromPush(cid, site: targetSite)
                },
                onCancel: {
                    sendPreviewPresentation = nil
                    stagedSendItems = []
                }
            )
        }
        .alert("新建素材分组", isPresented: $showCreateGroupAlert) {
            TextField("输入分组名称（如：产品实拍）", text: $newGroupName)
            Button("创建") {
                let cleanName = newGroupName.trimmingCharacters(in: .whitespaces)
                if !cleanName.isEmpty {
                    let targetZone = newGroupZone
                    let g = appState.mockStore.createMaterialGroup(zone: targetZone, name: cleanName)
                    selectedGroupId = g.id
                    appState.syncFromMockStore()
                    appState.runOnlineSync("新建素材分组", refreshWorkspace: true) {
                        try await appState.api.createMaterialGroup(zone: targetZone, name: cleanName)
                    }
                    appState.showToast("已新建素材分组「\(g.name)」")
                }
            }
            Button("取消", role: .cancel) {}
        }
        .fullScreenCover(item: $galleryPresentation) { pres in
            MediaGalleryViewer(items: pres.items, initialIndex: pres.initialIndex) {
                galleryPresentation = nil
            }
        }
        .fullScreenCover(item: $previewVideoPresentation) { pres in
            NativeVideoPlayerSheet(videoURL: pres.url) { previewVideoPresentation = nil }
        }
        .sheet(item: $previewQuickLookPresentation) { pres in
            NativeQuickLookPreview(fileURL: pres.url) { previewQuickLookPresentation = nil }
                .ignoresSafeArea()
        }
    }

    @ViewBuilder
    private func materialThumbnail(_ mat: MaterialAssetItem) -> some View {
        Button {
            openMaterialPreview(mat)
        } label: {
            ZStack {
                CachedMaterialThumbView(material: mat, size: 58)
                if loadingPreviewId == mat.id {
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .fill(Color.black.opacity(0.42))
                        .frame(width: 58, height: 58)
                    ProgressView().controlSize(.small).tint(.white)
                }
            }
        }
        .buttonStyle(.plain)
    }

    private func openMaterialPreview(_ mat: MaterialAssetItem) {
        if mat.kind == "image" {
            let visual = filteredMaterials.filter { $0.kind == "image" || $0.kind == "video" }
            let gItems = visual.map { GalleryMediaItem.fromMaterial($0) }
            let startIdx = visual.firstIndex(where: { $0.id == mat.id }) ?? 0
            galleryPresentation = MediaGalleryPresentation(items: gItems, initialIndex: startIdx)
            return
        }
        guard loadingPreviewId == nil else { return }
        loadingPreviewId = mat.id
        let api = appState.api
        Task {
            defer { loadingPreviewId = nil }
            do {
                let cached = try await MediaDiskCache.shared.fetchOrCache(
                    cacheKey: "mat_full_\(mat.id)",
                    fallbackFileName: mat.fileName,
                    fallbackMime: ""
                ) {
                    try await api.fetchMaterialFileWithMeta(materialId: mat.id, thumb: false)
                }
                if mat.kind == "video" {
                    previewVideoPresentation = MediaFilePresentation(url: cached.fileURL)
                } else {
                    let exported = await MediaDiskCache.shared.exportShareableCopy(of: cached, displayName: mat.fileName)
                    previewQuickLookPresentation = MediaFilePresentation(url: exported)
                }
            } catch {
                appState.showToast("素材加载失败：\(error.localizedDescription)")
            }
        }
    }

    private func iconName(_ kind: String) -> String {
        switch kind {
        case "image": return "photo.fill"
        case "video": return "video.fill"
        default: return "doc.richtext.fill"
        }
    }

    private func iconColor(_ kind: String) -> Color {
        switch kind {
        case "image": return WADeskTheme.waGreen
        case "video": return WADeskTheme.warningAmber
        default: return WADeskTheme.primaryBlue
        }
    }

    private func groupPill(id: String, label: String) -> some View {
        let active = selectedGroupId == id
        return Button {
            selectedGroupId = id
        } label: {
            Text(label)
                .font(.caption.weight(active ? .semibold : .medium))
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(active ? WADeskTheme.primaryBlue : Color(.secondarySystemBackground), in: Capsule())
                .foregroundStyle(active ? .white : .primary)
        }
        .buttonStyle(.plain)
    }
}

private struct MaterialUploadSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss
    let defaultZone: String
    let defaultGroupId: String

    @State private var zone = "public"
    @State private var groupId = ""
    @State private var title = ""
    @State private var caption = ""
    @State private var pickedPhotoItem: PhotosPickerItem?
    @State private var pickedImage: UIImage?
    @State private var showCameraPicker = false
    @State private var showFileImporter = false
    @State private var importedFileName = ""
    @State private var importedFileSize = ""
    @State private var importedKind = "image"
    @State private var importedFileData: Data?
    @State private var importedFileMime = "application/octet-stream"
    @State private var isPreparingFile = false
    @State private var prepareError: String?

    private var groupsInZone: [LibraryGroupItem] {
        appState.mockStore.materialGroups.filter { $0.zone == zone }
    }

    private var hasSelectedFile: Bool {
        pickedImage != nil || (importedFileData != nil && !importedFileName.isEmpty)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("选择来源（相册实拍、现场拍摄或手机文件）") {
                    PhotosPicker(selection: $pickedPhotoItem, matching: .any(of: [.images, .videos])) {
                        Label("从手机相册选择图片 / 视频", systemImage: "photo.on.rectangle.angled")
                            .foregroundStyle(WADeskTheme.primaryBlue)
                    }

                    Button {
                        showCameraPicker = true
                    } label: {
                        Label("现场拍照 / 录像入库", systemImage: "camera.fill")
                            .foregroundStyle(Color(red: 234/255, green: 88/255, blue: 12/255))
                    }

                    Button {
                        showFileImporter = true
                    } label: {
                        Label("从手机「文件」选择 PDF / 视频 / 文档", systemImage: "doc.badge.plus")
                            .foregroundStyle(WADeskTheme.waGreen)
                    }

                    if isPreparingFile {
                        HStack(spacing: 10) {
                            ProgressView().controlSize(.small)
                            Text("正在优化格式（转 JPEG / H.264 MP4）…")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }

                    if let prepareError {
                        Text(prepareError)
                            .font(.caption)
                            .foregroundStyle(WADeskTheme.dangerRed)
                    }

                    if let img = pickedImage {
                        HStack(spacing: 12) {
                            Image(uiImage: img)
                                .resizable()
                                .scaledToFill()
                                .frame(width: 64, height: 64)
                                .clipShape(RoundedRectangle(cornerRadius: 8))
                            VStack(alignment: .leading, spacing: 3) {
                                Text(importedKind == "video" ? "已选视频（H.264 MP4）" : "已选图片（JPEG）").font(.subheadline.weight(.semibold))
                                Text(importedFileSize.isEmpty ? "自动优化体积与格式" : "\(importedFileName) · \(importedFileSize)")
                                    .font(.caption).foregroundStyle(.secondary)
                                    .lineLimit(2)
                            }
                        }
                    } else if !importedFileName.isEmpty {
                        HStack(spacing: 10) {
                            Image(systemName: importedKind == "video" ? "video.fill" : "doc.fill")
                                .foregroundStyle(WADeskTheme.primaryBlue)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(importedFileName).font(.subheadline.weight(.medium)).lineLimit(1)
                                Text(importedFileSize).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                }

                Section("分区、分组与说明") {
                    Picker("入库分区", selection: $zone) {
                        Text("公共素材区（全员共享）").tag("public")
                        Text("我的文件夹（个人目录）").tag(appState.mockStore.myZoneId)
                    }
                    .onChange(of: zone) { _, _ in
                        if !groupsInZone.contains(where: { $0.id == groupId }) {
                            groupId = groupsInZone.first?.id ?? ""
                        }
                    }

                    Picker("素材分组", selection: $groupId) {
                        Text("未分组").tag("")
                        ForEach(groupsInZone) { g in
                            Text(g.name).tag(g.id)
                        }
                    }

                    TextField("素材标题（必填，如：最新批次 COA 检测图）", text: $title)
                    TextField("发给客户时附带的英文配文（选填）", text: $caption)
                }
            }
            .navigationTitle("上传素材入库")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("确认入库") {
                        var relPath = ""
                        var fName = importedFileName
                        var uploadBytes = importedFileData
                        var mime = importedFileMime
                        if let img = pickedImage, importedKind == "image" {
                            relPath = LocalMediaResolver.saveTemporaryPhoto(img) ?? ""
                            if fName.isEmpty { fName = "photo_\(Int(Date().timeIntervalSince1970)).jpg" }
                            if uploadBytes == nil { uploadBytes = img.jpegData(compressionQuality: 0.85) }
                            mime = "image/jpeg"
                        }
                        let finalName = fName.isEmpty ? title : fName
                        let targetZone = zone
                        let targetGroup = groupId
                        let targetTitle = title
                        let targetCaption = caption
                        appState.mockStore.addMaterialItem(
                            zone: targetZone,
                            groupId: targetGroup,
                            title: targetTitle,
                            kind: importedKind,
                            fileName: finalName,
                            sizeLabel: importedFileSize.isEmpty ? "1.2 MB" : importedFileSize,
                            caption: targetCaption,
                            localRelativePath: relPath
                        )
                        appState.syncFromMockStore()
                        if let bytes = uploadBytes, !bytes.isEmpty {
                            appState.runOnlineSync("上传素材", refreshWorkspace: true) {
                                try await appState.api.uploadMaterialItem(
                                    zone: targetZone,
                                    groupId: targetGroup,
                                    title: targetTitle,
                                    caption: targetCaption,
                                    fileName: finalName,
                                    mimeType: mime,
                                    bytes: bytes
                                )
                            }
                        }
                        appState.showToast("已入库「\(targetTitle)」，聊天室即可调用")
                        dismiss()
                    }
                    .fontWeight(.semibold)
                    .disabled(title.trimmingCharacters(in: .whitespaces).isEmpty || !hasSelectedFile || isPreparingFile)
                }
            }
            .onChange(of: pickedPhotoItem) { _, newItem in
                guard let newItem else { return }
                Task {
                    isPreparingFile = true
                    prepareError = nil
                    defer { isPreparingFile = false }
                    let isMovie = newItem.supportedContentTypes.contains(where: { $0.conforms(to: .movie) || $0.conforms(to: .video) })
                    if isMovie, let movie = try? await newItem.loadTransferable(type: PickedMovieFile.self) {
                        await prepareVideoAsset(url: movie.url, defaultTitle: "实拍视频 \(WADeskTheme.formatBubbleTime(Int64(Date().timeIntervalSince1970 * 1000)))")
                    } else if let data = try? await newItem.loadTransferable(type: Data.self),
                              let uiImg = UIImage(data: data) {
                        await prepareImageAsset(uiImg, defaultTitle: "手机实拍图 \(WADeskTheme.formatBubbleTime(Int64(Date().timeIntervalSince1970 * 1000)))")
                    }
                }
            }
            .fullScreenCover(isPresented: $showCameraPicker) {
                NativeCameraPicker(allowVideo: true) { result in
                    showCameraPicker = false
                    Task {
                        isPreparingFile = true
                        prepareError = nil
                        defer { isPreparingFile = false }
                        switch result {
                        case let .photo(img):
                            await prepareImageAsset(img, defaultTitle: "现场实拍 \(WADeskTheme.formatBubbleTime(Int64(Date().timeIntervalSince1970 * 1000)))")
                        case let .video(url):
                            await prepareVideoAsset(url: url, defaultTitle: "现场视频 \(WADeskTheme.formatBubbleTime(Int64(Date().timeIntervalSince1970 * 1000)))")
                        }
                    }
                } onCancel: {
                    showCameraPicker = false
                }
                .ignoresSafeArea()
            }
            .fileImporter(isPresented: $showFileImporter, allowedContentTypes: [.pdf, .image, .movie, .data]) { result in
                if case let .success(url) = result {
                    Task {
                        isPreparingFile = true
                        prepareError = nil
                        defer { isPreparingFile = false }
                        let scoped = url.startAccessingSecurityScopedResource()
                        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                        let ext = url.pathExtension.lowercased()
                        if ["jpg", "jpeg", "png", "webp", "heic"].contains(ext), let img = UIImage(contentsOfFile: url.path) {
                            await prepareImageAsset(img, defaultTitle: url.deletingPathExtension().lastPathComponent)
                        } else if ["mp4", "mov", "m4v"].contains(ext) {
                            let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("imp_mat_\(UUID().uuidString.prefix(8)).\(ext)")
                            try? FileManager.default.removeItem(at: tmp)
                            if (try? FileManager.default.copyItem(at: url, to: tmp)) != nil {
                                await prepareVideoAsset(url: tmp, defaultTitle: url.deletingPathExtension().lastPathComponent)
                            }
                        } else {
                            pickedImage = nil
                            let data = try? Data(contentsOf: url)
                            importedFileData = data
                            importedFileName = url.lastPathComponent
                            importedKind = ext == "pdf" ? "pdf" : "document"
                            importedFileMime = MediaDiskCache.mimeType(forExtension: ext)
                            let bytes = Int64(data?.count ?? 0)
                            importedFileSize = ByteCountFormatter.string(fromByteCount: max(0, bytes), countStyle: .file)
                            if title.isEmpty { title = url.deletingPathExtension().lastPathComponent }
                        }
                    }
                }
            }
            .onAppear {
                zone = defaultZone
                groupId = defaultGroupId.isEmpty ? (appState.mockStore.materialGroups.first(where: { $0.zone == defaultZone })?.id ?? "") : defaultGroupId
            }
        }
    }

    private func prepareImageAsset(_ img: UIImage, defaultTitle: String) async {
        let prepared = await Task.detached(priority: .userInitiated) {
            MediaTranscoder.prepareImage(img)
        }.value
        guard let prepared else {
            prepareError = "图片优化失败，请换一张重试"
            return
        }
        pickedImage = img
        importedFileData = prepared.data
        importedFileMime = prepared.mimeType
        importedKind = "image"
        importedFileName = prepared.fileName
        importedFileSize = ByteCountFormatter.string(fromByteCount: Int64(prepared.data.count), countStyle: .file)
        if title.isEmpty { title = defaultTitle }
    }

    private func prepareVideoAsset(url: URL, defaultTitle: String) async {
        do {
            let prepared = try await MediaTranscoder.prepareVideo(sourceURL: url)
            let meta = await MediaPreviewHelper.extractVideoPosterAndDuration(at: url)
            pickedImage = meta.poster
            importedFileData = prepared.data
            importedFileMime = prepared.mimeType
            importedKind = "video"
            importedFileName = prepared.fileName
            importedFileSize = ByteCountFormatter.string(fromByteCount: Int64(prepared.data.count), countStyle: .file)
            if title.isEmpty { title = defaultTitle }
        } catch {
            prepareError = error.localizedDescription
        }
    }
}

private struct MaterialMetaEditorSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss
    let material: MaterialAssetItem

    @State private var title = ""
    @State private var caption = ""
    @State private var zone = "public"
    @State private var groupId = ""

    private var groupsInZone: [LibraryGroupItem] {
        appState.mockStore.materialGroups.filter { $0.zone == zone }
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("调整素材信息与归属") {
                    TextField("标题", text: $title)
                    TextField("附带配文", text: $caption)
                    Picker("分区", selection: $zone) {
                        Text("公共素材区").tag("public")
                        Text("我的文件夹").tag(appState.mockStore.myZoneId)
                    }
                    Picker("分组", selection: $groupId) {
                        Text("未分组").tag("")
                        ForEach(groupsInZone) { g in
                            Text(g.name).tag(g.id)
                        }
                    }
                }
            }
            .navigationTitle("编辑素材")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        let matId = material.id
                        let t = title
                        let cap = caption
                        let z = zone
                        let gid = groupId
                        appState.mockStore.updateMaterialMeta(id: matId, title: t, caption: cap, zone: z, groupId: gid)
                        appState.syncFromMockStore()
                        appState.runOnlineSync("修改素材", refreshWorkspace: true) {
                            try await appState.api.updateMaterialItemMeta(id: matId, zone: z, groupId: gid, title: t, caption: cap)
                        }
                        appState.showToast("已保存素材修改")
                        dismiss()
                    }
                    .fontWeight(.semibold)
                    .disabled(title.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
            .onAppear {
                title = material.title
                caption = material.caption
                zone = material.zone
                groupId = material.groupId
            }
        }
        .presentationDetents([.medium])
    }
}

// MARK: - Shared Group Manager Sheet (1:1 Desktop empty-group delete guard)

private struct LibraryGroupsManagerSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss
    let isMaterials: Bool

    @State private var newName = ""
    @State private var newZone = "public"

    private var groups: [LibraryGroupItem] {
        let _ = appState.storeRevision
        return isMaterials ? appState.mockStore.materialGroups : appState.mockStore.scriptGroups
    }

    var body: some View {
        NavigationStack {
            List {
                Section("已有分组（左滑删除空分组）") {
                    ForEach(groups) { g in
                        let cnt = isMaterials
                            ? appState.mockStore.materialAssets.filter { $0.groupId == g.id }.count
                            : appState.mockStore.quickScripts.filter { $0.groupId == g.id }.count
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(g.name).font(.subheadline.weight(.medium))
                                Text(g.zone == "public" ? "公共区" : "个人目录")
                                    .font(.caption2).foregroundStyle(.secondary)
                            }
                            Spacer()
                            Text("\(cnt) 条")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                        .swipeActions {
                            Button("删除", role: .destructive) {
                                let gid = g.id
                                let ok = isMaterials
                                    ? appState.mockStore.deleteMaterialGroup(id: gid)
                                    : appState.mockStore.deleteScriptGroup(id: gid)
                                appState.syncFromMockStore()
                                if ok {
                                    let isMat = isMaterials
                                    appState.runOnlineSync("删除分组", refreshWorkspace: true) {
                                        if isMat {
                                            try await appState.api.deleteMaterialGroup(id: gid)
                                        } else {
                                            try await appState.api.deleteScriptGroup(id: gid)
                                        }
                                    }
                                }
                                appState.showToast(ok ? "已删除分组「\(g.name)」" : "请先清空此分组内的内容后再删除")
                            }
                        }
                    }
                }

                Section("新建分组") {
                    Picker("分区", selection: $newZone) {
                        Text("公共区").tag("public")
                        Text("个人目录").tag(appState.mockStore.myZoneId)
                    }
                    HStack {
                        TextField("输入分组名称", text: $newName)
                        Button("创建") {
                            let z = newZone
                            let n = newName.trimmingCharacters(in: .whitespaces)
                            let isMat = isMaterials
                            if isMat {
                                _ = appState.mockStore.createMaterialGroup(zone: z, name: n)
                            } else {
                                _ = appState.mockStore.createScriptGroup(zone: z, name: n)
                            }
                            newName = ""
                            appState.syncFromMockStore()
                            appState.runOnlineSync("新建分组", refreshWorkspace: true) {
                                if isMat {
                                    try await appState.api.createMaterialGroup(zone: z, name: n)
                                } else {
                                    try await appState.api.createScriptGroup(zone: z, name: n)
                                }
                            }
                        }
                        .disabled(newName.trimmingCharacters(in: .whitespaces).isEmpty)
                    }
                }
            }
            .navigationTitle(isMaterials ? "管理素材分组" : "管理话术分组")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("完成") { dismiss() } }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

// MARK: - 3. 独立站只读价格表与报价工作台 (1:1 Desktop fidelity-pricelist.js)

struct PriceListToolView: View {
    @Environment(AppState.self) private var appState
    @State private var search = ""
    @State private var selectedCategory = "all"
    @State private var picked: [QuotePickedItem] = []
    @State private var rulesExpanded = false
    @State private var isSyncing = false
    @State private var showConfirmQuoteSheet = false
    @State private var pendingQuoteTextForCustomer: String?

    private var snapshot: CatalogSnapshot {
        let _ = appState.storeRevision
        return appState.mockStore.catalogSnapshot
    }

    private var categories: [(id: String, title: String, count: Int)] {
        var order: [String] = []
        var counts: [String: Int] = [:]
        for item in snapshot.items where !item.category.isEmpty {
            if counts[item.category] == nil { order.append(item.category) }
            counts[item.category, default: 0] += 1
        }
        return [("all", "全部", snapshot.items.count)] + order.map { ($0, $0, counts[$0] ?? 0) }
    }

    private var filtered: [CatalogProductItem] {
        CatalogQuoteEngine.filterProducts(snapshot.items, query: search, category: selectedCategory)
    }

    private var pickedSubtotal: Double {
        CatalogQuoteEngine.subtotal(for: picked) ?? 0
    }

    var body: some View {
        VStack(spacing: 0) {
            // Read-only HQ snapshot status banner
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text("独立站实时报价快照")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(WADeskTheme.primaryBlue)
                        Text("\(snapshot.items.count) 款 · \(snapshot.currency)")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                    if !snapshot.snapshotVersion.isEmpty {
                        Text("版本 \(snapshot.snapshotVersion)（只读真源）")
                            .font(.caption2.monospaced())
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
                Spacer()
                Button {
                    Task {
                        isSyncing = true
                        await appState.syncCatalog(force: true)
                        isSyncing = false
                    }
                } label: {
                    if isSyncing {
                        ProgressView().controlSize(.small)
                    } else {
                        Label("同步最新", systemImage: "arrow.clockwise")
                            .font(.caption.weight(.semibold))
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .background(Color(.secondarySystemBackground))

            // Collapsible Storefront Rules Quick Reference (Shipping / Protection / Gifts / Coupons)
            DisclosureGroup(isExpanded: $rulesExpanded) {
                VStack(alignment: .leading, spacing: 10) {
                    if !snapshot.shippingRules.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("运费阶梯")
                                .font(.caption.weight(.bold))
                                .foregroundStyle(.primary)
                            ForEach(snapshot.shippingRules) { r in
                                let regPrefix = r.regions.isEmpty ? "" : "[\(r.regions.joined(separator: "/"))] "
                                let tiersStr = r.tiers.isEmpty
                                    ? CatalogTextHelper.formatMoney(r.fee, currency: snapshot.currency)
                                    : r.tiers.map(\.summaryText).joined(separator: " · ")
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(regPrefix + r.label)
                                        .font(.caption2.weight(.semibold))
                                    Text(tiersStr)
                                        .font(.caption2.monospacedDigit())
                                        .foregroundStyle(.secondary)
                                }
                            }
                        }
                    }

                    if let pr = snapshot.protectionRule, pr.enabled, !pr.tiers.isEmpty {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(pr.label)
                                .font(.caption.weight(.bold))
                            Text(pr.tiers.map(\.summaryText).joined(separator: " · "))
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                    }

                    if !snapshot.giftRules.isEmpty {
                        VStack(alignment: .leading, spacing: 3) {
                            Text("满赠门槛")
                                .font(.caption.weight(.bold))
                            ForEach(snapshot.giftRules) { g in
                                Text("• \(g.label.isEmpty ? g.quoteGiftFragment : g.label)")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }

                    if !snapshot.couponPresets.isEmpty {
                        VStack(alignment: .leading, spacing: 3) {
                            Text("公开优惠码")
                                .font(.caption.weight(.bold))
                            ForEach(snapshot.couponPresets) { cp in
                                Text("• \(cp.chipDescription)")
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(WADeskTheme.primaryBlue)
                            }
                        }
                    }
                }
                .padding(.top, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "doc.text.magnifyingglass")
                        .font(.caption)
                        .foregroundStyle(WADeskTheme.primaryBlue)
                    Text("独立站配套规则速查")
                        .font(.caption.weight(.semibold))
                    Spacer()
                    Text("\(snapshot.shippingRules.count)套运费 · \(snapshot.giftRules.count)档满赠 · \(snapshot.couponPresets.count)个券")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .background(Color(.systemBackground))

            Divider().opacity(0.45)

            // Category horizontal chips
            if categories.count > 2 {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 7) {
                        ForEach(categories, id: \.id) { cat in
                            let active = selectedCategory == cat.id
                            Button {
                                selectedCategory = cat.id
                            } label: {
                                Text("\(cat.title) (\(cat.count))")
                                    .font(.caption.weight(active ? .semibold : .medium))
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 5)
                                    .background(active ? WADeskTheme.primaryBlue : Color(.secondarySystemBackground), in: Capsule())
                                    .foregroundStyle(active ? .white : .primary)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                }
                Divider().opacity(0.45)
            }

            List(filtered) { item in
                let isPicked = picked.contains(where: { $0.id == item.id })
                Button {
                    if let idx = picked.firstIndex(where: { $0.id == item.id }) {
                        picked.remove(at: idx)
                    } else {
                        picked.append(QuotePickedItem(product: item, qty: 1))
                    }
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: isPicked ? "checkmark.circle.fill" : "circle")
                            .font(.title3)
                            .foregroundStyle(isPicked ? WADeskTheme.primaryBlue : Color(.tertiaryLabel))

                        VStack(alignment: .leading, spacing: 3) {
                            HStack(spacing: 6) {
                                Text(item.sku)
                                    .font(.caption2.weight(.bold).monospaced())
                                    .foregroundStyle(WADeskTheme.primaryBlue)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(WADeskTheme.primaryBlue.opacity(0.1), in: RoundedRectangle(cornerRadius: 4))
                                stockBadge(item.stockStatus)
                                if !item.spu.isEmpty {
                                    Text("SPU \(item.spu)")
                                        .font(.caption2.monospacedDigit())
                                        .foregroundStyle(.tertiary)
                                }
                            }
                            Text(item.productName)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                            if !item.spec.isEmpty {
                                Text(item.spec)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }

                        Spacer(minLength: 6)

                        VStack(alignment: .trailing, spacing: 2) {
                            Text(CatalogTextHelper.formatMoney(item.unitPrice, currency: snapshot.currency))
                                .font(.subheadline.weight(.bold).monospacedDigit())
                                .foregroundStyle(.primary)
                            if let cmp = item.compareAtPrice, cmp > item.unitPrice {
                                Text(CatalogTextHelper.formatMoney(cmp, currency: snapshot.currency))
                                    .font(.caption2.monospacedDigit())
                                    .strikethrough()
                                    .foregroundStyle(.tertiary)
                            }
                        }
                    }
                    .contentShape(Rectangle())
                    .padding(.vertical, 2)
                }
                .buttonStyle(.plain)
            }
            .listStyle(.plain)

            // Sticky bottom bar -> opens shared Step 2 Confirm & Rules Calculator
            if !picked.isEmpty {
                VStack(spacing: 0) {
                    Divider()
                    HStack(spacing: 12) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("已选 \(picked.count) 款 · 商品小计 \(CatalogTextHelper.formatMoney(pickedSubtotal, currency: snapshot.currency))")
                                .font(.caption.weight(.semibold).monospacedDigit())
                            Text("下一步自动套用 US/PR 运费阶梯、保障费、满赠与优惠码")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                        Spacer()
                        Button("清空") { picked.removeAll() }
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        Button {
                            showConfirmQuoteSheet = true
                        } label: {
                            Text("核价报价 →")
                                .font(.subheadline.weight(.semibold))
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(WADeskTheme.primaryBlue)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(.bar)
                }
            }
        }
        .navigationTitle("价格表与报价试算")
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $search, prompt: "搜索 SKU / SPU / 商品名称 / 规格")
        .sheet(isPresented: $showConfirmQuoteSheet) {
            CatalogQuoteFlowSheet(
                customer: nil,
                initialPicked: picked,
                startAtConfirm: true,
                actionMode: .workbenchActions(
                    onCopy: { text in
                        UIPasteboard.general.string = text
                        showConfirmQuoteSheet = false
                        picked.removeAll()
                        appState.showToast("已复制标准英文报价单")
                    },
                    onPickCustomer: { text in
                        showConfirmQuoteSheet = false
                        pendingQuoteTextForCustomer = text
                    }
                )
            )
        }
        .sheet(isPresented: Binding(
            get: { pendingQuoteTextForCustomer != nil },
            set: { if !$0 { pendingQuoteTextForCustomer = nil } }
        )) {
            CustomerTargetPickerSheet(title: "选择客户填入报价单") { target in
                let text = pendingQuoteTextForCustomer ?? ""
                pendingQuoteTextForCustomer = nil
                picked.removeAll()
                if !text.isEmpty {
                    appState.openChatWithPrefilledDraft(target.chatId, text: text, site: target.site)
                }
            }
        }
    }

    @ViewBuilder
    private func stockBadge(_ status: String) -> some View {
        switch status.lowercased() {
        case "out_of_stock":
            Text("缺货")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(WADeskTheme.dangerRed)
        case "low_stock":
            Text("低库存")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(WADeskTheme.warningAmber)
        default:
            Text("现货")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(WADeskTheme.waGreen)
        }
    }
}

// MARK: - 4. 号码与 AI 偏好配置页 (Extracted out of Workbench front screen)

struct AccountsAndAISettingsView: View {
    @Environment(AppState.self) private var appState
    @State private var editingRepAccount: WAAccountStatus?
    @State private var repNameDraft = ""
    @State private var confirmLogout = false
    @State private var cacheUsage: LocalCacheUsageSummary = .empty
    @State private var loadingCacheUsage = true
    @State private var clearingCache = false
    @State private var confirmClearCache = false

    var body: some View {
        @Bindable var state = appState
        List {
            if appState.isMultiSiteSession {
                Section {
                    ForEach(appState.boundSites, id: \.self) { sid in
                        let st = appState.siteStatuses.first(where: { $0.site == sid })
                        let siteAccs = appState.waAccounts.filter { $0.site == sid }
                        let onlineCnt = siteAccs.filter { $0.state == "online" }.count
                        HStack(spacing: 10) {
                            Circle()
                                .fill((st?.ok ?? true) ? WADeskTheme.waGreen : WADeskTheme.dangerRed)
                                .frame(width: 8, height: 8)
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 6) {
                                    Text(sid)
                                        .font(.subheadline.weight(.semibold))
                                    if sid == appState.session?.site {
                                        Text("主子站")
                                            .font(.caption2.weight(.semibold))
                                            .foregroundStyle(WADeskTheme.primaryBlue)
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 1.5)
                                            .background(WADeskTheme.primaryBlue.opacity(0.12), in: Capsule())
                                    }
                                }
                                Text(st?.ok == false ? "离线/连接异常（不影响其他子站）" : "\(onlineCnt)/\(siteAccs.count) 个 WA 号在线 · 底层独立隔离")
                                    .font(.caption)
                                    .foregroundStyle(st?.ok == false ? WADeskTheme.dangerRed : .secondary)
                            }
                            Spacer()
                            if let chatsCnt = st?.chatsCount {
                                Text("\(chatsCnt) 会话")
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                } header: {
                    Text("已逻辑合并的子站（\(appState.boundSites.count) 个 · 底层隔离）")
                }
            }

            Section("WhatsApp 号码与对外英文名") {
                if appState.waAccounts.isEmpty {
                    Text("暂无已连接号码").foregroundStyle(.secondary)
                } else {
                    ForEach(appState.waAccounts) { acc in
                        Button {
                            editingRepAccount = acc
                            repNameDraft = appState.mockStore.repName(for: acc)
                        } label: {
                            HStack(spacing: 10) {
                                Circle()
                                    .fill(acc.state == "online" ? WADeskTheme.waGreen : WADeskTheme.warningAmber)
                                    .frame(width: 9, height: 9)
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 6) {
                                        Text(acc.labelWithSite(showSite: appState.isMultiSiteSession))
                                            .font(.subheadline.weight(.medium))
                                            .foregroundStyle(.primary)
                                        Text(acc.state == "online" ? "在线" : "离线")
                                            .font(.caption2.weight(.semibold))
                                            .foregroundStyle(acc.state == "online" ? WADeskTheme.waGreen : WADeskTheme.warningAmber)
                                    }
                                    if !acc.phone.isEmpty {
                                        Text(acc.phone)
                                            .font(.caption.monospacedDigit())
                                            .foregroundStyle(.secondary)
                                    }
                                }
                                Spacer()
                                let rep = appState.mockStore.repName(for: acc)
                                Text(rep.isEmpty ? "设英文名" : "英文名：\(rep)")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(rep.isEmpty ? .secondary : WADeskTheme.primaryBlue)
                            }
                        }
                    }
                }
            }

            Section("AI 能力与默认人设") {
                Picker("本子站兜底默认人设", selection: Binding(
                    get: { appState.mockStore.subsiteDefaultPersonaId },
                    set: { newPersonaId in
                        let multi = appState.isMultiSiteSession
                        appState.mockStore.subsiteDefaultPersonaId = newPersonaId
                        appState.syncFromMockStore()
                        appState.runOnlineSync("默认 AI 人设") {
                            try await appState.api.updateWorkspaceMeta(defaultPersonaId: newPersonaId, multiSiteSync: multi)
                        }
                    }
                )) {
                    ForEach(appState.mockStore.personas) { p in
                        Text(p.name).tag(p.id)
                    }
                    Text("不使用人设").tag("none")
                }
                Toggle("发送保护（中文先译后发）", isOn: $state.sendGuardEnabled)
                Toggle("接收消息默认显示译文", isOn: $state.autoShowTranslations)
                Toggle("群聊推送免打扰", isOn: Binding(
                    get: { appState.muteGroupPush },
                    set: { newVal in Task { await appState.updateGroupPushMute(newVal) } }
                ))
            }

            Section {
                HStack {
                    Text("今日已成交")
                    Spacer()
                    if let s = appState.todaySalesSummary {
                        Text("\(s.todayOrderCount) 单 · \(SalesTickerAttributes.formatCurrency(s.todayRevenue))")
                            .font(.caption.weight(.bold).monospacedDigit())
                            .foregroundStyle(WADeskTheme.waGreen)
                    } else {
                        Text("等待同步")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                HStack {
                    Text("实时活动权限")
                    Spacer()
                    Text(appState.liveActivityManager.areActivitiesEnabled ? "已开启" : "未在系统设置允许")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(appState.liveActivityManager.areActivitiesEnabled ? WADeskTheme.waGreen : WADeskTheme.warningAmber)
                }
                Button {
                    Task {
                        let ok = await appState.refreshTodaySalesLiveActivity(forceStart: true)
                        appState.showToast(ok ? "已开启/刷新锁屏成交实时卡片" : "请在系统设置中允许 WA Desk 使用实时活动")
                    }
                } label: {
                    Label("开启 / 刷新锁屏成交实时高卡片", systemImage: "rectangle.stack.badge.play.fill")
                        .foregroundStyle(WADeskTheme.primaryBlue)
                }
                if appState.liveActivityManager.hasActiveActivity {
                    Button(role: .destructive) {
                        Task { await appState.dismissSalesLiveActivity() }
                    } label: {
                        Label("关闭锁屏实时卡片", systemImage: "xmark.circle")
                    }
                }
            } header: {
                Text("今日成交锁屏实时卡片（Live Activity）")
            } footer: {
                Text("开启后将在锁屏与灵动岛常驻聚合今日累计成交额、单数与最新 S 级订单；每有新成交自动原地刷新，不再刷屏。系统单次活跃上限 8 小时，超期后新成交将自动续起。")
            }

            Section {
                HStack {
                    Text("会话与消息缓存")
                    Spacer()
                    if loadingCacheUsage {
                        ProgressView().controlSize(.small)
                    } else {
                        Text("\(cacheUsage.cachedChatCount) 会话 / \(cacheUsage.cachedEmailCount) 邮件 · \(LocalCacheUsageSummary.formatBytes(cacheUsage.dataBytes))")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                }
                HStack {
                    Text("图片、视频与头像缓存")
                    Spacer()
                    Text(loadingCacheUsage ? "计算中…" : "\(cacheUsage.mediaFileCount) 文件 · \(LocalCacheUsageSummary.formatBytes(cacheUsage.mediaBytes))")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
                HStack {
                    Text("缓存同步策略")
                    Spacer()
                    Text("本地优先 · 上滑懒加载")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(WADeskTheme.waGreen)
                }
                Button(role: .destructive) {
                    confirmClearCache = true
                } label: {
                    HStack {
                        Text(clearingCache ? "正在清理缓存…" : "清理本地缓存（保留登录态）")
                        Spacer()
                        if !loadingCacheUsage && cacheUsage.totalBytes > 0 {
                            Text(LocalCacheUsageSummary.formatBytes(cacheUsage.totalBytes))
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                    }
                }
                .disabled(clearingCache || (!loadingCacheUsage && cacheUsage.totalBytes == 0))
            } header: {
                Text("本地缓存管理")
            } footer: {
                Text("会话列表、聊天记录、邮件详情与客户头像均自动缓存在本机沙盒中（7 天 LRU 自动淘汰），进入会话优先秒开并在后台增量校对，向上滑动自动懒加载更早历史。")
            }

            if let session = appState.session {
                Section("账号与版本") {
                    HStack {
                        Text("当前员工")
                        Spacer()
                        Text(session.isMultiSite ? "\(session.displayName) · \(session.effectiveSites.count) 个子站" : "\(session.displayName) · \(session.site)")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    HStack {
                        Text("运行模式")
                        Spacer()
                        Text("线上实时同步")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(WADeskTheme.waGreen)
                    }
                    HStack {
                        Text("客户端版本")
                        Spacer()
                        Text("v\(appState.appVersion) (Build \(appState.appBuildNumber))")
                            .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                    }
                    if let vInfo = appState.versionInfo, vInfo.updateAvailable {
                        Button {
                            appState.openAppUpdateDestination()
                        } label: {
                            HStack {
                                Label("发现新版本 Build \(vInfo.buildNumber)", systemImage: "arrow.down.circle.fill")
                                    .foregroundStyle(WADeskTheme.primaryBlue)
                                Spacer()
                                Text("去 TestFlight 更新")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(WADeskTheme.primaryBlue)
                            }
                        }
                    } else {
                        Button {
                            Task {
                                await appState.refreshVersionStatus(force: true)
                                if appState.versionInfo?.updateAvailable == true {
                                    appState.showToast("发现新版本 Build \(appState.versionInfo?.buildNumber ?? 0)")
                                } else {
                                    appState.showToast("当前已是最新版本")
                                }
                            }
                        } label: {
                            HStack {
                                Text("检查新版本")
                                    .foregroundStyle(.primary)
                                Spacer()
                                Text(appState.isCheckingVersion ? "检测中…" : "强更时段 11:00–13:00")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                    Button {
                        appState.openAppUpdateDestination()
                    } label: {
                        HStack {
                            Text("TestFlight 夜间自动更新")
                                .foregroundStyle(.primary)
                            Spacer()
                            Text("前往开启")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    Button("退出登录", role: .destructive) {
                        confirmLogout = true
                    }
                }
            }
        }
        .navigationTitle("号码与 AI 配置")
        .navigationBarTitleDisplayMode(.inline)
        .alert("设置对外英文名", isPresented: Binding(
            get: { editingRepAccount != nil },
            set: { if !$0 { editingRepAccount = nil } }
        )) {
            TextField("如：Irene / Marcus / Chloe", text: $repNameDraft)
            Button("保存") {
                if let acc = editingRepAccount {
                    let cleanRep = repNameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                    let accId = acc.account
                    let accKey = acc.accountKey
                    let targetSite = acc.site
                    let multi = appState.isMultiSiteSession
                    appState.mockStore.repNamesByAccount[accKey] = cleanRep
                    appState.syncFromMockStore()
                    appState.runOnlineSync("保存对外英文名") {
                        try await appState.api.updateWorkspaceMeta(repAccount: accId, repName: cleanRep, site: targetSite, multiSiteSync: multi)
                    }
                    appState.showToast("已保存 \(acc.name) 的对外英文名")
                }
                editingRepAccount = nil
            }
            Button("取消", role: .cancel) { editingRepAccount = nil }
        } message: {
            Text("在该 WhatsApp 号码对应会话中调用「AI 助手」时，会自动替换人设里的默认英文名。")
        }
        .confirmationDialog("确认退出当前工作台？", isPresented: $confirmLogout, titleVisibility: .visible) {
            Button("退出登录", role: .destructive) { Task { await appState.logout() } }
            Button("取消", role: .cancel) {}
        }
        .confirmationDialog("清理全部本地缓存？", isPresented: $confirmClearCache, titleVisibility: .visible) {
            Button("确认清理", role: .destructive) {
                Task {
                    clearingCache = true
                    await appState.clearLocalCachesPreservingSession()
                    cacheUsage = await appState.computeLocalCacheUsage()
                    clearingCache = false
                }
            }
            Button("取消", role: .cancel) {}
        } message: {
            Text("将清空本机缓存的会话快照、聊天记录、邮件缓存及图片/视频文件（不影响线上数据与登录态），下次打开会重新按需同步。")
        }
        .task {
            loadingCacheUsage = true
            cacheUsage = await appState.computeLocalCacheUsage()
            loadingCacheUsage = false
        }
    }
}

// MARK: - Reusable Customer Target Picker Sheet

struct CustomerTargetPickerSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss
    let title: String
    let onPick: (ChatSummary) -> Void

    @State private var query = ""

    private var targets: [ChatSummary] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let pool = appState.directChats + appState.groupChats
        guard !q.isEmpty else { return pool }
        return pool.filter { $0.name.lowercased().contains(q) || $0.phone.lowercased().contains(q) }
    }

    var body: some View {
        NavigationStack {
            List(targets) { chat in
                Button {
                    onPick(chat)
                } label: {
                    HStack(spacing: 12) {
                        ChatAvatarView(chat: chat, size: 38)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(chat.name).font(.subheadline.weight(.semibold)).foregroundStyle(.primary)
                            Text(chat.isGroup ? "WhatsApp 群聊" : chat.phone)
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.tertiary)
                    }
                }
                .buttonStyle(.plain)
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $query, prompt: "搜索客户姓名、手机号或群名")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
            }
        }
    }
}
