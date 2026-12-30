import Foundation
import ImageIO
import UIKit

enum LocalMediaResolver {
    private final class ImageCacheBox: @unchecked Sendable {
        let images = NSCache<NSString, UIImage>()
        let missing = NSCache<NSString, NSNumber>()

        init() {
            images.countLimit = 120
            images.totalCostLimit = 32 * 1024 * 1024 // 32 MB ceiling for decoded thumbnails
            missing.countLimit = 256
        }
    }

    private static let cacheBox = ImageCacheBox()

    static var documentsDir: URL {
        FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
    }

    static func clearImageCache() {
        cacheBox.images.removeAllObjects()
        cacheBox.missing.removeAllObjects()
    }

    static func loadAvatarImage(relativePath: String, maxPixelSize: CGFloat = 160) -> UIImage? {
        guard !relativePath.isEmpty, !relativePath.hasPrefix("/api/"), !relativePath.contains("..") else { return nil }
        return loadCachedImage(relativePath: relativePath, maxPixelSize: maxPixelSize)
    }

    static func loadMediaImage(relativePath: String?, maxPixelSize: CGFloat = 720) -> UIImage? {
        guard let rel = relativePath, !rel.isEmpty, !rel.contains("..") else { return nil }
        return loadCachedImage(relativePath: rel, maxPixelSize: maxPixelSize)
    }

    private static func loadCachedImage(relativePath: String, maxPixelSize: CGFloat) -> UIImage? {
        let bucket = max(32, Int(maxPixelSize.rounded()))
        let cacheKey = "\(relativePath)@\(bucket)" as NSString
        if let cached = cacheBox.images.object(forKey: cacheKey) {
            return cached
        }
        let pathKey = relativePath as NSString
        if cacheBox.missing.object(forKey: pathKey) != nil {
            return nil
        }

        let url = documentsDir.appendingPathComponent(relativePath)
        guard FileManager.default.fileExists(atPath: url.path) else {
            cacheBox.missing.setObject(1, forKey: pathKey)
            return nil
        }

        guard let img = downsampleImage(at: url, maxPixelSize: CGFloat(bucket)) else {
            return nil
        }
        let estimatedCost: Int
        if let cg = img.cgImage {
            estimatedCost = max(1, cg.bytesPerRow * cg.height)
        } else {
            estimatedCost = max(1, Int(img.size.width * img.size.height * img.scale * img.scale * 4))
        }
        cacheBox.images.setObject(img, forKey: cacheKey, cost: estimatedCost)
        return img
    }

    static func downsampleImage(at url: URL, maxPixelSize: CGFloat) -> UIImage? {
        let sourceOptions = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let source = CGImageSourceCreateWithURL(url as CFURL, sourceOptions) else {
            return UIImage(contentsOfFile: url.path)
        }
        let pixelLimit = max(32, Int(maxPixelSize.rounded()))
        let downsampleOptions = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: pixelLimit,
        ] as CFDictionary
        guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, downsampleOptions) else {
            return UIImage(contentsOfFile: url.path)
        }
        return UIImage(cgImage: cgImage)
    }

    static func cachedImage(forKey key: String) -> UIImage? {
        cacheBox.images.object(forKey: key as NSString)
    }

    static func cacheDownsampledData(_ data: Data, forKey key: String, maxPixelSize: CGFloat) -> UIImage? {
        let sourceOptions = [kCGImageSourceShouldCache: false] as CFDictionary
        let pixelLimit = max(32, Int(maxPixelSize.rounded()))
        let img: UIImage?
        if let source = CGImageSourceCreateWithData(data as CFData, sourceOptions),
           let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, [
               kCGImageSourceCreateThumbnailFromImageAlways: true,
               kCGImageSourceShouldCacheImmediately: true,
               kCGImageSourceCreateThumbnailWithTransform: true,
               kCGImageSourceThumbnailMaxPixelSize: pixelLimit,
           ] as CFDictionary) {
            img = UIImage(cgImage: cgImage)
        } else {
            img = UIImage(data: data)
        }
        guard let decoded = img else { return nil }
        let cost = decoded.cgImage.map { max(1, $0.bytesPerRow * $0.height) } ?? max(1, data.count)
        cacheBox.images.setObject(decoded, forKey: key as NSString, cost: cost)
        return decoded
    }

    static func saveTemporaryPhoto(_ image: UIImage) -> String? {
        guard let data = image.jpegData(compressionQuality: 0.82) else { return nil }
        let dir = documentsDir.appendingPathComponent("media", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let name = "local_\(UUID().uuidString.prefix(8)).jpg"
        let target = dir.appendingPathComponent(name)
        do {
            try data.write(to: target)
            let relPath = "media/\(name)"
            cacheBox.missing.removeObject(forKey: relPath as NSString)
            return relPath
        } catch {
            return nil
        }
    }
}

public struct ChatMediaBundle: Sendable {
    public struct LinkItem: Identifiable, Sendable {
        public let id = UUID()
        public let url: String
        public let preview: String
        public let timestampMs: Int64
    }
    public let mediaMessages: [ChatMessage]
    public let docMessages: [ChatMessage]
    public let links: [LinkItem]
    public var total: Int { mediaMessages.count + docMessages.count + links.count }
}

@MainActor
final class MockWorkspaceStore {
    private(set) var snapshotSiteName: String = ""
    private(set) var snapshotDisplayName: String = ""

    private var directChats: [ChatSummary] = []
    private var groupChats: [ChatSummary] = []
    private var messagesByChat: [String: [ChatMessage]] = [:]
    private var notesByChat: [String: String] = [:]
    private var languageByChat: [String: String] = [:]
    private var countryByChat: [String: String] = [:]
    private var tasksByCustomer: [String: [FollowupTask]] = [:]
    private var ordersByCustomer: [String: [CustomerOrder]] = [:]
    private var activitiesByCustomer: [String: [ActivityLogEntry]] = [:]
    private(set) var archivedRecords: [ArchivedChatRecord] = []

    var tagDefs: [CustomerTagDef] = []
    var chatGroups: [ChatGroupDef] = []
    var waAccounts: [WAAccountStatus] = []
    var personas: [AIPersonaItem] = []
    var repNamesByAccount: [String: String] = [:]
    var accountDefaultPersonas: [String: String] = [:]
    var subsiteDefaultPersonaId: String = ""

    var scriptGroups: [LibraryGroupItem] = []
    var materialGroups: [LibraryGroupItem] = []
    var quickScripts: [QuickScriptItem] = []
    var materialAssets: [MaterialAssetItem] = []
    var syncedLibraryZones: [LibraryZone] = []
    var catalogSnapshot: CatalogSnapshot = .empty

    init() {}

    func resetAll() {
        snapshotSiteName = ""
        snapshotDisplayName = ""
        directChats = []
        groupChats = []
        messagesByChat = [:]
        notesByChat = [:]
        languageByChat = [:]
        countryByChat = [:]
        tasksByCustomer = [:]
        ordersByCustomer = [:]
        activitiesByCustomer = [:]
        archivedRecords = []
        tagDefs = []
        chatGroups = []
        waAccounts = []
        personas = []
        repNamesByAccount = [:]
        accountDefaultPersonas = [:]
        subsiteDefaultPersonaId = ""
        scriptGroups = []
        materialGroups = []
        quickScripts = []
        materialAssets = []
        syncedLibraryZones = []
        catalogSnapshot = .empty
    }

    func hydrateOnlineIdentity(site: String, displayName: String) {
        snapshotSiteName = site
        snapshotDisplayName = displayName
    }

    func hydrateOnlineAccounts(_ accounts: [WAAccountStatus]) {
        waAccounts = accounts
    }

    func hydrateOnlineChats(direct: [ChatSummary], archived: [ChatSummary] = [], groups: [ChatSummary]) {
        var combinedDirect = direct
        var seen = Set(direct.map(\.compositeKey))
        for item in archived where !seen.contains(item.compositeKey) {
            seen.insert(item.compositeKey)
            combinedDirect.append(item)
        }
        directChats = combinedDirect
        groupChats = groups
        for c in combinedDirect where !c.language.isEmpty {
            languageByChat[c.compositeKey] = c.language
        }
    }

    /// Updates active direct chats without discarding already-cached archived chats or groups (used by Stage-1 cold preload).
    func hydrateOnlineDirectChatsPreservingArchived(_ direct: [ChatSummary]) {
        let existingArchived = directChats.filter(\.archived)
        var combined = direct
        var seen = Set(direct.map(\.compositeKey))
        for item in existingArchived where !seen.contains(item.compositeKey) {
            seen.insert(item.compositeKey)
            combined.append(item)
        }
        directChats = combined
        for c in combined where !c.language.isEmpty {
            languageByChat[c.compositeKey] = c.language
        }
    }

    /// Updates archived direct chats without discarding already-loaded active direct chats (used by Stage-2 background preload).
    func hydrateOnlineArchivedChats(_ archived: [ChatSummary]) {
        let activeDirect = directChats.filter { !$0.archived }
        var combined = activeDirect
        var seen = Set(activeDirect.map(\.compositeKey))
        for item in archived where !seen.contains(item.compositeKey) {
            seen.insert(item.compositeKey)
            combined.append(item)
        }
        directChats = combined
        for c in combined where !c.language.isEmpty {
            languageByChat[c.compositeKey] = c.language
        }
    }

    /// Updates group chats independently without touching direct chats.
    func hydrateOnlineGroupChats(_ groups: [ChatSummary]) {
        groupChats = groups
    }

    func hydrateOnlineMessages(chatId: String, messages: [ChatMessage]) {
        let key = resolvedChatKey(chatId)
        messagesByChat[key] = messages
    }

    func hydrateOnlineCRM(
        tags: [CustomerTagDef],
        chatGroups: [ChatGroupDef],
        tasksByCustomer: [String: [FollowupTask]],
        ordersByCustomer: [String: [CustomerOrder]],
        activitiesByCustomer: [String: [ActivityLogEntry]],
        personas: [AIPersonaItem],
        defaultPersonaId: String,
        repNamesByAccount: [String: String],
        notesByChat: [String: String],
        countryByChat: [String: String]
    ) {
        self.tagDefs = tags
        self.chatGroups = chatGroups
        self.tasksByCustomer = tasksByCustomer
        self.ordersByCustomer = ordersByCustomer
        self.activitiesByCustomer = activitiesByCustomer
        self.personas = personas
        self.subsiteDefaultPersonaId = defaultPersonaId
        self.repNamesByAccount = repNamesByAccount
        self.notesByChat = notesByChat
        self.countryByChat = countryByChat
    }

    /// Merges sub-site tag definitions received from `/api/mobile/chats` without dropping already-loaded shared team tags.
    func mergeOnlineTags(_ incoming: [CustomerTagDef]) {
        guard !incoming.isEmpty else { return }
        var merged = incoming
        var seen = Set(incoming.map(\.id))
        for existing in tagDefs where existing.shared && !seen.contains(existing.id) {
            seen.insert(existing.id)
            merged.append(existing)
        }
        self.tagDefs = merged
    }

    func hydrateOnlineLibraryZones(_ zones: [LibraryZone]) {
        if !zones.isEmpty {
            syncedLibraryZones = zones
        }
    }

    var myZoneId: String {
        let s = snapshotSiteName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return (s.isEmpty || s == "public") ? "public" : s
    }

    var libraryZones: [LibraryZone] {
        if !syncedLibraryZones.isEmpty {
            return syncedLibraryZones
        }
        var out = [
            LibraryZone(id: "public", name: "公共区（全员共享）", ownerName: "全员共享", kind: "public", isMine: false, editable: true),
        ]
        if myZoneId != "public" {
            let label = snapshotDisplayName.isEmpty ? myZoneId : snapshotDisplayName
            out.append(LibraryZone(id: myZoneId, name: "我的目录（\(label)）", ownerName: label, kind: "employee", isMine: true, editable: true))
        }
        return out
    }

    // MARK: - Scripts & Materials CRUD (1:1 Desktop scripts-store.cjs & materials-store.cjs)

    @discardableResult
    func saveScript(
        editingId: String? = nil,
        zone: String,
        groupId: String,
        title: String,
        foreignText: String,
        chineseHint: String,
        shortcut: String,
        pinned: Bool
    ) -> QuickScriptItem {
        let cleanTitle = String(title.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))
        let cleanBody = String(foreignText.trimmingCharacters(in: .whitespacesAndNewlines).prefix(4000))
        let cleanCn = String(chineseHint.trimmingCharacters(in: .whitespacesAndNewlines).prefix(300))
        let cleanSc = shortcut.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "/", with: "").lowercased()
        let grpName = scriptGroups.first(where: { $0.id == groupId })?.name ?? (zone == "public" ? "公共话术" : "我的话术")
        if let eid = editingId, let idx = quickScripts.firstIndex(where: { $0.id == eid }) {
            quickScripts[idx].zone = zone
            quickScripts[idx].groupId = groupId
            quickScripts[idx].category = grpName
            quickScripts[idx].title = cleanTitle
            quickScripts[idx].foreignText = cleanBody
            quickScripts[idx].chineseHint = cleanCn
            quickScripts[idx].shortcut = cleanSc
            quickScripts[idx].pinned = pinned
            quickScripts[idx].shared = (zone == "public")
            return quickScripts[idx]
        }
        let created = QuickScriptItem(
            id: "scr_\(UUID().uuidString.prefix(8))",
            zone: zone,
            groupId: groupId,
            category: grpName,
            title: cleanTitle,
            foreignText: cleanBody,
            chineseHint: cleanCn,
            shortcut: cleanSc,
            pinned: pinned,
            useCount: 0,
            shared: zone == "public",
            createdByName: snapshotDisplayName
        )
        quickScripts.insert(created, at: 0)
        return created
    }

    func toggleScriptPin(id: String) {
        if let idx = quickScripts.firstIndex(where: { $0.id == id }) {
            quickScripts[idx].pinned.toggle()
        }
    }

    func recordScriptUse(id: String) {
        if let idx = quickScripts.firstIndex(where: { $0.id == id }) {
            quickScripts[idx].useCount += 1
        }
    }

    func deleteScript(id: String) {
        quickScripts.removeAll { $0.id == id }
    }

    func moveScript(id: String, toZone: String, toGroupId: String) {
        guard let idx = quickScripts.firstIndex(where: { $0.id == id }) else { return }
        let grpName = scriptGroups.first(where: { $0.id == toGroupId })?.name ?? (toZone == "public" ? "公共话术" : "我的话术")
        quickScripts[idx].zone = toZone
        quickScripts[idx].groupId = toGroupId
        quickScripts[idx].category = grpName
        quickScripts[idx].shared = (toZone == "public")
    }

    @discardableResult
    func createScriptGroup(zone: String, name: String, note: String = "") -> LibraryGroupItem {
        let clean = String(name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(30))
        if let dup = scriptGroups.first(where: { $0.zone == zone && $0.name.lowercased() == clean.lowercased() }) {
            return dup
        }
        let g = LibraryGroupItem(id: "sg_\(UUID().uuidString.prefix(8))", zone: zone, name: clean, note: note, createdByName: snapshotDisplayName)
        scriptGroups.append(g)
        return g
    }

    func renameScriptGroup(id: String, name: String) {
        let clean = String(name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(30))
        guard !clean.isEmpty, let idx = scriptGroups.firstIndex(where: { $0.id == id }) else { return }
        scriptGroups[idx].name = clean
        for i in quickScripts.indices where quickScripts[i].groupId == id {
            quickScripts[i].category = clean
        }
    }

    /// 1:1 Desktop scripts-store.cjs rule: group must be empty before deletion.
    func deleteScriptGroup(id: String) -> Bool {
        if quickScripts.contains(where: { $0.groupId == id }) {
            return false
        }
        scriptGroups.removeAll { $0.id == id }
        return true
    }

    @discardableResult
    func addMaterialItem(
        zone: String,
        groupId: String,
        title: String,
        kind: String,
        fileName: String,
        sizeLabel: String,
        caption: String,
        localRelativePath: String = ""
    ) -> MaterialAssetItem {
        let grpName = materialGroups.first(where: { $0.id == groupId })?.name ?? (zone == "public" ? "公共素材" : "我的素材")
        let item = MaterialAssetItem(
            id: "mat_\(UUID().uuidString.prefix(8))",
            zone: zone,
            groupId: groupId,
            group: grpName,
            title: String(title.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80)),
            kind: kind,
            fileName: fileName,
            sizeLabel: sizeLabel,
            caption: caption.trimmingCharacters(in: .whitespacesAndNewlines),
            localRelativePath: localRelativePath,
            createdByName: snapshotDisplayName
        )
        materialAssets.insert(item, at: 0)
        return item
    }

    func updateMaterialMeta(id: String, title: String, caption: String, zone: String, groupId: String) {
        guard let idx = materialAssets.firstIndex(where: { $0.id == id }) else { return }
        let grpName = materialGroups.first(where: { $0.id == groupId })?.name ?? (zone == "public" ? "公共素材" : "我的素材")
        materialAssets[idx].title = String(title.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))
        materialAssets[idx].caption = caption.trimmingCharacters(in: .whitespacesAndNewlines)
        materialAssets[idx].zone = zone
        materialAssets[idx].groupId = groupId
        materialAssets[idx].group = grpName
    }

    func deleteMaterial(id: String) {
        materialAssets.removeAll { $0.id == id }
    }

    @discardableResult
    func createMaterialGroup(zone: String, name: String, note: String = "") -> LibraryGroupItem {
        let clean = String(name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(30))
        if let dup = materialGroups.first(where: { $0.zone == zone && $0.name.lowercased() == clean.lowercased() }) {
            return dup
        }
        let g = LibraryGroupItem(id: "mg_\(UUID().uuidString.prefix(8))", zone: zone, name: clean, note: note, createdByName: snapshotDisplayName)
        materialGroups.append(g)
        return g
    }

    func deleteMaterialGroup(id: String) -> Bool {
        if materialAssets.contains(where: { $0.groupId == id }) {
            return false
        }
        materialGroups.removeAll { $0.id == id }
        return true
    }

    private static func normalizeLanguageCode(_ raw: String) -> String {
        let lower = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if lower.isEmpty || lower.contains("英语") || lower.hasPrefix("en") { return "" }
        if lower == "none" { return "none" }
        if lower.contains("波多黎各") || lower.contains("es-pr") { return "西班牙语 (波多黎各)" }
        if lower.contains("墨西哥") || lower.contains("es-mx") { return "西班牙语 (墨西哥)" }
        if lower.contains("西") || lower.hasPrefix("es") { return "西班牙语 (美国·拉美)" }
        if lower.contains("葡") || lower.hasPrefix("pt") { return "葡萄牙语" }
        return raw
    }

    // MARK: - Health & Signal Evaluation (1:1 Desktop, Multi-Site Safe)

    private func resolvedChatKey(_ rawKey: String) -> String {
        if let found = chat(by: rawKey) {
            return found.compositeKey
        }
        return rawKey
    }

    private func tasksList(for chat: ChatSummary) -> [FollowupTask] {
        if let list = tasksByCustomer[chat.customerKey] { return list }
        if !chat.customerId.isEmpty, let list = tasksByCustomer[chat.customerId] { return list }
        return []
    }

    private func ordersList(for chat: ChatSummary) -> [CustomerOrder] {
        if let list = ordersByCustomer[chat.customerKey] { return list }
        if !chat.customerId.isEmpty, let list = ordersByCustomer[chat.customerId] { return list }
        return []
    }

    private func activitiesList(for chat: ChatSummary) -> [ActivityLogEntry] {
        if let list = activitiesByCustomer[chat.customerKey] { return list }
        if !chat.customerId.isEmpty, let list = activitiesByCustomer[chat.customerId] { return list }
        return []
    }

    private func storageCustomerKey(for chat: ChatSummary) -> String {
        if tasksByCustomer[chat.customerKey] != nil || ordersByCustomer[chat.customerKey] != nil || activitiesByCustomer[chat.customerKey] != nil {
            return chat.customerKey
        }
        if !chat.site.isEmpty {
            return chat.customerKey
        }
        return chat.customerId
    }

    func repName(for account: WAAccountStatus) -> String {
        repNamesByAccount[account.accountKey] ?? repNamesByAccount[account.account] ?? ""
    }

    func lastInboundAtMs(for chatId: String) -> Int64? {
        messages(for: chatId)
            .filter { $0.side == "in" && $0.type != "handoff" && $0.status != "revoked" }
            .map(\.timestampMs)
            .max()
    }

    func health(for chat: ChatSummary) -> EngagementHealth {
        let tasks = tasksList(for: chat)
        return EngagementHealth.evaluate(chat: chat, tasks: tasks, lastInboundAtMs: lastInboundAtMs(for: chat.compositeKey))
    }

    func isAwaitingReply(_ chat: ChatSummary) -> Bool {
        let h = health(for: chat)
        return h.awaitingReply || h.recontact
    }

    func needsFollowupNow(_ chat: ChatSummary) -> Bool {
        let h = health(for: chat)
        if h.recontact || h.overdue { return true }
        if let next = h.nextTask, DesktopDateHelper.isToday(next.due) { return true }
        return false
    }

    // MARK: - Counts & Lists (1:1 Desktop)

    var directUnreadTotal: Int {
        directChats.filter { !$0.archived }.reduce(0) { $0 + $1.unread }
    }

    var groupUnreadTotal: Int {
        groupChats.filter { !$0.archived }.reduce(0) { $0 + $1.unread }
    }

    var activeDirectChats: [ChatSummary] {
        directChats.filter { !$0.archived }
    }

    var archivedDirectChats: [ChatSummary] {
        directChats.filter { $0.archived }
    }

    func listDirect(search: String = "", accountFilter: String = "all", includeArchived: Bool = false) -> [ChatSummary] {
        let pool = includeArchived ? directChats : directChats.filter { !$0.archived }
        return filterAndSort(pool, search: search, accountFilter: accountFilter)
    }

    func listArchived(search: String = "", accountFilter: String = "all") -> [ChatSummary] {
        filterAndSort(directChats.filter { $0.archived }, search: search, accountFilter: accountFilter)
    }

    func listGroups(search: String = "", accountFilter: String = "all") -> [ChatSummary] {
        filterAndSort(groupChats.filter { !$0.archived }, search: search, accountFilter: accountFilter)
    }

    func allDirectUnfiltered() -> [ChatSummary] {
        directChats
    }

    func allChats() -> [ChatSummary] {
        directChats + groupChats
    }

    func chat(by key: String) -> ChatSummary? {
        if let exact = directChats.first(where: { $0.compositeKey == key }) ?? groupChats.first(where: { $0.compositeKey == key }) {
            return exact
        }
        return directChats.first(where: { $0.chatId == key }) ?? groupChats.first(where: { $0.chatId == key })
    }

    func chat(bySite site: String, chatId: String) -> ChatSummary? {
        let cleanSite = site.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if !cleanSite.isEmpty {
            let composite = ChatSummary.makeCompositeKey(site: cleanSite, chatId: chatId)
            if let exact = directChats.first(where: { $0.compositeKey == composite }) ?? groupChats.first(where: { $0.compositeKey == composite }) {
                return exact
            }
        }
        return chat(by: chatId)
    }

    func chat(byCustomerId customerId: String, site: String = "") -> ChatSummary? {
        let cleanSite = site.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if !cleanSite.isEmpty {
            if let exact = directChats.first(where: { $0.site == cleanSite && $0.customerId == customerId })
                ?? groupChats.first(where: { $0.site == cleanSite && $0.customerId == customerId }) {
                return exact
            }
        }
        return directChats.first(where: { $0.customerKey == customerId || $0.customerId == customerId })
            ?? groupChats.first(where: { $0.customerKey == customerId || $0.customerId == customerId })
    }

    func tagName(for id: String) -> String {
        tagDefs.first(where: { $0.id == id })?.name ?? id
    }

    func tagDef(for id: String) -> CustomerTagDef? {
        tagDefs.first(where: { $0.id == id || $0.name == id })
    }

    func chatGroupDef(for id: String) -> ChatGroupDef? {
        chatGroups.first(where: { $0.id == id })
    }

    func messages(for chatId: String) -> [ChatMessage] {
        if let exact = messagesByChat[chatId] { return exact }
        let key = resolvedChatKey(chatId)
        if key != chatId, let resolved = messagesByChat[key] { return resolved }
        let (_, raw) = ChatSummary.splitCompositeKey(chatId)
        if raw != chatId, let fallback = messagesByChat[raw] { return fallback }
        return []
    }

    func extractChatMediaBundle(chatId: String) -> ChatMediaBundle {
        let msgs = messages(for: chatId).filter { $0.status != "revoked" && !$0.isHandoffDivider }
        var media: [ChatMessage] = []
        var docs: [ChatMessage] = []
        var links: [ChatMediaBundle.LinkItem] = []
        let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue)

        for m in msgs.reversed() {
            let kind = m.media?.kind.lowercased() ?? m.type.lowercased()
            if kind == "image" || kind == "video" || kind == "sticker" {
                media.append(m)
            } else if kind == "document" || (m.hasMedia && kind != "audio" && kind != "voice") {
                docs.append(m)
            }
            if !m.text.isEmpty, let detector {
                let range = NSRange(m.text.startIndex..<m.text.endIndex, in: m.text)
                for match in detector.matches(in: m.text, options: [], range: range) {
                    if let url = match.url?.absoluteString {
                        links.append(ChatMediaBundle.LinkItem(url: url, preview: String(m.text.prefix(80)), timestampMs: m.timestampMs))
                    }
                }
            }
        }
        return ChatMediaBundle(mediaMessages: media, docMessages: docs, links: links)
    }

    func removeLocalMessages(chatId: String, ids: Set<String>) {
        guard !ids.isEmpty else { return }
        let key = resolvedChatKey(chatId)
        if var list = messagesByChat[key] {
            list.removeAll { !$0.isHandoffDivider && (ids.contains($0.id) || (!$0.waId.isEmpty && ids.contains($0.waId))) }
            messagesByChat[key] = list
            if let lastReal = list.last(where: { !$0.isHandoffDivider }) {
                if let idx = directChats.firstIndex(where: { $0.compositeKey == key || $0.chatId == chatId }) {
                    directChats[idx].lastMessageText = lastReal.text.isEmpty && lastReal.hasMedia ? "[媒体消息]" : lastReal.text
                    directChats[idx].lastMessageSide = lastReal.side
                    directChats[idx].lastMessageAt = lastReal.timestampMs
                }
            }
        }
    }

    /// Unified smart customer/chat search matcher: name, phone (with/without symbols), site, tags, groups, source, notes, order numbers, and loaded messages.
    func matchesCustomerSearch(_ chat: ChatSummary, query rawQuery: String, includeMessages: Bool = false) -> Bool {
        let q = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return true }
        if chat.name.lowercased().contains(q)
            || chat.phone.lowercased().contains(q)
            || chat.site.lowercased().contains(q)
            || chat.source.lowercased().contains(q)
            || chat.campaign.lowercased().contains(q)
            || chat.lastMessageText.lowercased().contains(q) {
            return true
        }
        let qDigits = q.filter(\.isNumber)
        if qDigits.count >= 3 {
            let phoneDigits = chat.phone.filter(\.isNumber)
            let chatDigits = chat.chatId.split(separator: "@").first.map { String($0).filter(\.isNumber) } ?? ""
            if phoneDigits.contains(qDigits) || chatDigits.contains(qDigits) {
                return true
            }
        }
        if chat.tags.contains(where: { tagName(for: $0).lowercased().contains(q) || $0.lowercased().contains(q) }) {
            return true
        }
        if chat.groups.contains(where: { (chatGroupDef(for: $0)?.name.lowercased().contains(q) ?? false) }) {
            return true
        }
        if let notes = notesByChat[chat.compositeKey] ?? notesByChat[chat.chatId], notes.lowercased().contains(q) {
            return true
        }
        if let country = countryByChat[chat.compositeKey] ?? countryByChat[chat.chatId], country.lowercased().contains(q) {
            return true
        }
        let orders = ordersList(for: chat)
        if orders.contains(where: { $0.number.lowercased().contains(q) || $0.store.lowercased().contains(q) }) {
            return true
        }
        if includeMessages {
            return messages(for: chat.compositeKey).contains { m in
                !m.isHandoffDivider && (m.text.lowercased().contains(q) || m.translation.lowercased().contains(q))
            }
        }
        return false
    }

    func customerProfile(for chatId: String) -> CustomerDetailProfile? {
        guard let chat = chat(by: chatId) else { return nil }
        let tasks = tasksList(for: chat)
        let orders = ordersList(for: chat).sorted { $0.placedAt > $1.placedAt }
        let acts = activitiesList(for: chat)
        let note = notesByChat[chat.compositeKey] ?? notesByChat[chat.chatId] ?? ""
        let country = countryByChat[chat.compositeKey] ?? countryByChat[chat.chatId] ?? "美国 · EST"
        return CustomerDetailProfile(
            chat: chat,
            notes: note,
            countryLabel: country,
            tasks: tasks,
            orders: orders,
            activities: acts,
            health: health(for: chat)
        )
    }

    func followupOverviewItems(tagFilter: Set<String> = []) -> [FollowupOverviewItem] {
        var result: [FollowupOverviewItem] = []
        for chat in directChats {
            if !tagFilter.isEmpty && !tagFilter.isSubset(of: Set(chat.tags)) { continue }
            let tasks = tasksList(for: chat)
            let h = health(for: chat)
            for t in tasks {
                let overdue = !t.done && DesktopDateHelper.isBeforeToday(t.due)
                let today = !t.done && !overdue && DesktopDateHelper.isToday(t.due)
                result.append(FollowupOverviewItem(task: t, chat: chat, isOverdue: overdue, isToday: today, health: h))
            }
        }
        return result.sorted { a, b in
            if a.task.done != b.task.done { return !a.task.done }
            if a.isOverdue != b.isOverdue { return a.isOverdue }
            return (DesktopDateHelper.parseDate(a.task.due)?.timeIntervalSince1970 ?? .greatestFiniteMagnitude)
                < (DesktopDateHelper.parseDate(b.task.due)?.timeIntervalSince1970 ?? .greatestFiniteMagnitude)
        }
    }

    func closedFollowupCustomers(tagFilter: Set<String> = []) -> [(chat: ChatSummary, health: EngagementHealth)] {
        directChats
            .filter { $0.engagement == "closed" && (tagFilter.isEmpty || tagFilter.isSubset(of: Set($0.tags))) }
            .map { ($0, health(for: $0)) }
            .sorted { a, b in
                if a.1.recontact != b.1.recontact { return a.1.recontact }
                return a.0.closedAt > b.0.closedAt
            }
    }

    func allActivityLogs(query: String = "") -> [ActivityLogEntry] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let flat = activitiesByCustomer.values.flatMap { $0 }.sorted { $0.createdAt > $1.createdAt }
        guard !q.isEmpty else { return flat }
        return flat.filter {
            $0.customerName.lowercased().contains(q)
                || $0.text.lowercased().contains(q)
                || $0.by.lowercased().contains(q)
        }
    }

    func dashboardSignals() -> (awaitingReply: Int, overdue: Int, recontact: Int) {
        var reply = 0, overdue = 0, recontact = 0
        for c in directChats where !c.archived {
            let h = health(for: c)
            if h.awaitingReply { reply += 1 }
            if h.overdue { overdue += 1 }
            if h.recontact { recontact += 1 }
        }
        return (reply, overdue, recontact)
    }

    // MARK: - Follow-up Closed Loop Mutations (1:1 fidelity-lifecycle.js)

    func logActivity(customerId: String, category: String, text: String) {
        let cName = chat(byCustomerId: customerId)?.name ?? customerId
        let entry = ActivityLogEntry(
            id: "act_\(UUID().uuidString.prefix(8))",
            customerId: customerId,
            customerName: cName,
            category: category,
            text: text,
            by: snapshotDisplayName,
            createdAt: DesktopDateHelper.isoString(Date())
        )
        activitiesByCustomer[customerId, default: []].insert(entry, at: 0)
    }

    func scheduleFollowup(chatId: String, title: String, dueIso: String, priority: String = "normal") {
        guard let idx = directChats.firstIndex(where: { $0.compositeKey == chatId || $0.chatId == chatId }) else { return }
        let c = directChats[idx]
        if c.engagement == "closed" {
            reopenEngagement(chatId: c.compositeKey)
        }
        let cKey = storageCustomerKey(for: c)
        let task = FollowupTask(
            id: "t_\(UUID().uuidString.prefix(8))",
            customerId: c.customerId,
            title: title,
            due: dueIso,
            done: false,
            priority: priority
        )
        tasksByCustomer[cKey, default: []].append(task)
        logActivity(customerId: cKey, category: "followup", text: "安排跟进：\(title)（提醒：\(DesktopDateHelper.shortDueLabel(dueIso))）")
    }

    /// Desktop snooze: if customer already has a pending task, postpone it; otherwise create one.
    func snoozeFollowup(chatId: String, dueIso: String, title: String) {
        guard let c = chat(by: chatId), !c.isGroup else { return }
        let cKey = storageCustomerKey(for: c)
        let pending = tasksList(for: c).filter { !$0.done }
        if let first = pending.first,
           let idx = tasksByCustomer[cKey]?.firstIndex(where: { $0.id == first.id }) {
            tasksByCustomer[cKey]?[idx].due = dueIso
            if !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                tasksByCustomer[cKey]?[idx].title = title
            }
            logActivity(customerId: cKey, category: "followup", text: "顺延跟进至 \(DesktopDateHelper.shortDueLabel(dueIso))：\(tasksByCustomer[cKey]?[idx].title ?? title)")
        } else {
            scheduleFollowup(chatId: c.compositeKey, title: title.isEmpty ? "跟进客户最新反馈" : title, dueIso: dueIso)
        }
    }

    /// 1:1 Desktop `lc-complete-task`: MUST either schedule next follow-up OR close engagement!
    func completeTaskWithLoop(
        chatId: String,
        taskId: String,
        outcome: String,
        outcomeNote: String,
        updatedTags: [String]?,
        nextAction: String, // "next" | "close"
        nextTitle: String = "",
        nextDueIso: String = "",
        nextPriority: String = "normal",
        closeReason: String = "",
        syncCustomerStatus: String? = nil
    ) {
        guard let idx = directChats.firstIndex(where: { $0.compositeKey == chatId || $0.chatId == chatId }) else { return }
        let c = directChats[idx]
        let cKey = storageCustomerKey(for: c)
        let nowIso = DesktopDateHelper.isoString(Date())

        if let tidx = tasksByCustomer[cKey]?.firstIndex(where: { $0.id == taskId }) {
            tasksByCustomer[cKey]?[tidx].done = true
            tasksByCustomer[cKey]?[tidx].outcome = outcomeNote.isEmpty ? outcome : "\(outcome) · \(outcomeNote)"
            tasksByCustomer[cKey]?[tidx].completedAt = nowIso
            let title = tasksByCustomer[cKey]?[tidx].title ?? "跟进事项"
            logActivity(customerId: cKey, category: "followup", text: "完成跟进「\(title)」· 结果：\(outcome)\(outcomeNote.isEmpty ? "" : "（\(outcomeNote)）")")
        }

        if let updatedTags {
            directChats[idx].tags = updatedTags
        }

        if nextAction == "close" {
            closeEngagement(chatId: c.compositeKey, reason: closeReason.isEmpty ? outcome : closeReason, syncStatus: syncCustomerStatus, updatedTags: nil)
        } else {
            let tTitle = nextTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "跟进客户最新反馈" : nextTitle
            let due = nextDueIso.isEmpty ? DesktopDateHelper.isoString(Date().addingTimeInterval(48 * 3600)) : nextDueIso
            scheduleFollowup(chatId: c.compositeKey, title: tTitle, dueIso: due, priority: nextPriority)
        }
    }

    func reopenTask(chatId: String, taskId: String) {
        guard let c = chat(by: chatId) else { return }
        if c.engagement == "closed" {
            reopenEngagement(chatId: c.compositeKey)
        }
        let cKey = storageCustomerKey(for: c)
        if let idx = tasksByCustomer[cKey]?.firstIndex(where: { $0.id == taskId }) {
            tasksByCustomer[cKey]?[idx].done = false
            let title = tasksByCustomer[cKey]?[idx].title ?? ""
            logActivity(customerId: cKey, category: "followup", text: "重新打开跟进待办：\(title)")
        }
    }

    /// 1:1 Desktop `lcCloseEngagement(c, reason)`
    func closeEngagement(chatId: String, reason: String, syncStatus: String? = nil, updatedTags: [String]? = nil) {
        guard let idx = directChats.firstIndex(where: { $0.compositeKey == chatId || $0.chatId == chatId }) else { return }
        let c = directChats[idx]
        let cKey = storageCustomerKey(for: c)
        let nowIso = DesktopDateHelper.isoString(Date())
        directChats[idx].engagement = "closed"
        directChats[idx].closedReason = reason
        directChats[idx].closedAt = nowIso
        directChats[idx].recontactAckAt = 0
        directChats[idx].unread = 0
        if let updatedTags { directChats[idx].tags = updatedTags }
        if let syncStatus, !syncStatus.isEmpty { directChats[idx].status = syncStatus }

        if var list = tasksByCustomer[cKey] {
            for i in list.indices where !list[i].done {
                list[i].done = true
                list[i].outcome = "随结束跟进自动结清"
                list[i].completedAt = nowIso
            }
            tasksByCustomer[cKey] = list
        }
        logActivity(customerId: cKey, category: "followup", text: "结束跟进 · \(reason)")
    }

    /// 1:1 Desktop `lcReopenEngagement(c)`
    func reopenEngagement(chatId: String) {
        guard let idx = directChats.firstIndex(where: { $0.compositeKey == chatId || $0.chatId == chatId }),
              directChats[idx].engagement == "closed" else { return }
        let c = directChats[idx]
        let cKey = storageCustomerKey(for: c)
        let prevReason = c.closedReason
        directChats[idx].engagement = "open"
        directChats[idx].reactivatedCount += 1
        directChats[idx].unread = 0
        directChats[idx].recontactAckAt = 0
        logActivity(customerId: cKey, category: "followup", text: "重新跟进（第 \(directChats[idx].reactivatedCount) 次）· 此前结束原因：\(prevReason.isEmpty ? "未记录" : prevReason)")
    }

    func removeClosedRecord(chatId: String) {
        guard let idx = directChats.firstIndex(where: { $0.compositeKey == chatId || $0.chatId == chatId }),
              directChats[idx].engagement == "closed" else { return }
        let cKey = storageCustomerKey(for: directChats[idx])
        directChats[idx].engagement = "open"
        directChats[idx].closedReason = ""
        directChats[idx].closedAt = ""
        directChats[idx].recontactAckAt = 0
        logActivity(customerId: cKey, category: "followup", text: "移出已结束跟进列表")
    }

    /// 1:1 Desktop `lcAckReply`: 无需回复 — clears awaiting/recontact alert until customer writes again.
    func acknowledgeNoReplyNeeded(chatId: String) {
        guard let idx = directChats.firstIndex(where: { $0.compositeKey == chatId || $0.chatId == chatId }) else { return }
        let c = directChats[idx]
        let cKey = storageCustomerKey(for: c)
        let nowMs = max(Int64(Date().timeIntervalSince1970 * 1000), lastInboundAtMs(for: c.compositeKey) ?? 0)
        directChats[idx].unread = 0
        directChats[idx].recontactAckAt = nowMs
        logActivity(customerId: cKey, category: "followup", text: "标记「无需回复」（客户下次来信自动恢复提醒）")
    }

    // MARK: - Order Tracking Mutations (1:1 PRODUCT.md #10)

    func addOrder(chatId: String, number: String, placedAtIso: String) {
        guard let c = chat(by: chatId), !c.isGroup else { return }
        let clean = number.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        let cKey = storageCustomerKey(for: c)
        let order = CustomerOrder(id: "ord_\(UUID().uuidString.prefix(8))", number: clean, placedAt: placedAtIso, shipping: .pending)
        ordersByCustomer[cKey, default: []].insert(order, at: 0)
        logActivity(customerId: cKey, category: "order", text: "登记订单 \(clean)（待发货）")
    }

    func updateOrderShipping(chatId: String, orderId: String, nextStatus: OrderShippingStatus) {
        guard let c = chat(by: chatId) else { return }
        let cKey = storageCustomerKey(for: c)
        guard let idx = ordersByCustomer[cKey]?.firstIndex(where: { $0.id == orderId }) else { return }
        let nowIso = DesktopDateHelper.isoString(Date())
        ordersByCustomer[cKey]?[idx].shipping = nextStatus
        ordersByCustomer[cKey]?[idx].history.append(OrderHistoryEntry(shipping: nextStatus, at: nowIso))
        let num = ordersByCustomer[cKey]?[idx].number ?? ""
        logActivity(customerId: cKey, category: "order", text: "订单 \(num) 状态更新为「\(nextStatus.label)」")
    }

    func undoOrderStep(chatId: String, orderId: String) {
        guard let c = chat(by: chatId) else { return }
        let cKey = storageCustomerKey(for: c)
        guard let idx = ordersByCustomer[cKey]?.firstIndex(where: { $0.id == orderId }),
              let hist = ordersByCustomer[cKey]?[idx].history, hist.count > 1 else { return }
        ordersByCustomer[cKey]?[idx].history.removeLast()
        if let prev = ordersByCustomer[cKey]?[idx].history.last {
            ordersByCustomer[cKey]?[idx].shipping = prev.shipping
            let num = ordersByCustomer[cKey]?[idx].number ?? ""
            logActivity(customerId: cKey, category: "order", text: "订单 \(num) 撤销上一步，恢复为「\(prev.shipping.label)」")
        }
    }

    func removeOrder(chatId: String, orderId: String) {
        guard let c = chat(by: chatId) else { return }
        let cKey = storageCustomerKey(for: c)
        guard let idx = ordersByCustomer[cKey]?.firstIndex(where: { $0.id == orderId }) else { return }
        let num = ordersByCustomer[cKey]?[idx].number ?? ""
        ordersByCustomer[cKey]?.remove(at: idx)
        logActivity(customerId: cKey, category: "order", text: "删除登记订单 \(num)")
    }

    // MARK: - Tags, Chat Groups, Chat Flags, Archive Records

    @discardableResult
    func createChatGroup(name: String, color: String) -> ChatGroupDef {
        let clean = String(name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(30))
        if let existing = chatGroups.first(where: { $0.name.lowercased() == clean.lowercased() }) {
            return existing
        }
        let hex = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased().prefix(8)
        let g = ChatGroupDef(id: "cg_\(hex)", name: clean, color: color)
        chatGroups.append(g)
        return g
    }

    func deleteChatGroup(id: String) {
        chatGroups.removeAll { $0.id == id }
        for i in directChats.indices {
            directChats[i].groups.removeAll { $0 == id }
        }
    }

    func setCustomerGroups(chatIds: [String], groupIds: [String]) {
        let set = Set(chatIds)
        for i in directChats.indices where set.contains(directChats[i].compositeKey) || set.contains(directChats[i].chatId) {
            directChats[i].groups = groupIds
        }
    }

    @discardableResult
    func createTag(name: String, color: String, groupName: String = "我的标签") -> CustomerTagDef {
        let clean = String(name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(30))
        if let existing = tagDefs.first(where: { $0.name.lowercased() == clean.lowercased() }) {
            return existing
        }
        let hex = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased().prefix(8)
        let t = CustomerTagDef(id: "tag_\(hex)", name: clean, color: color, groupName: groupName, shared: false)
        tagDefs.append(t)
        return t
    }

    func deleteTag(id: String) {
        tagDefs.removeAll { $0.id == id && !$0.shared }
        for i in directChats.indices {
            directChats[i].tags.removeAll { $0 == id }
        }
    }

    func setCustomerTags(chatIds: [String], tagIds: [String]) {
        let set = Set(chatIds)
        for i in directChats.indices where set.contains(directChats[i].compositeKey) || set.contains(directChats[i].chatId) {
            directChats[i].tags = tagIds
            logActivity(customerId: storageCustomerKey(for: directChats[i]), category: "profile", text: "更新客户标签（共 \(tagIds.count) 个）")
        }
    }

    func updateChatProfile(
        chatId: String,
        name: String? = nil,
        notes: String? = nil,
        tags: [String]? = nil,
        groups: [String]? = nil,
        language: String? = nil,
        source: String? = nil,
        tier: String? = nil,
        status: String? = nil,
        canEditGrade: Bool = false
    ) {
        if let idx = directChats.firstIndex(where: { $0.compositeKey == chatId || $0.chatId == chatId }) {
            let cKey = directChats[idx].compositeKey
            if let name, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                directChats[idx].name = name.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            if let tags { directChats[idx].tags = tags }
            if let groups { directChats[idx].groups = groups }
            if let language { directChats[idx].language = language }
            if let source { directChats[idx].source = source }
            if canEditGrade {
                if let tier { directChats[idx].tier = tier }
                if let status { directChats[idx].status = status }
            }
            if let notes {
                notesByChat[cKey] = notes
                logActivity(customerId: storageCustomerKey(for: directChats[idx]), category: "profile", text: "保存客户沟通备注")
            }
        } else if let idx = groupChats.firstIndex(where: { $0.compositeKey == chatId || $0.chatId == chatId }), let name, !name.isEmpty {
            groupChats[idx].name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }

    func archiveChatSnapshot(chatId: String, reason: String) {
        guard let c = chat(by: chatId) else { return }
        let msgs = messages(for: c.compositeKey)
        let rec = ArchivedChatRecord(
            id: "rec_\(UUID().uuidString.prefix(8))",
            chatId: c.chatId,
            customerId: c.customerId,
            customerName: c.name,
            reason: reason,
            by: snapshotDisplayName,
            archivedAt: DesktopDateHelper.isoString(Date()),
            messageCount: msgs.count,
            messages: msgs
        )
        archivedRecords.insert(rec, at: 0)
        logActivity(customerId: storageCustomerKey(for: c), category: "archive", text: "移入聊天记录（\(msgs.count) 条消息）· 原因：\(reason)")
    }

    // MARK: - Chat & Message Actions

    func toggleStar(chatId: String) {
        mutateChat(chatId) { $0.star.toggle() }
    }

    func togglePinned(chatId: String) {
        mutateChat(chatId) { $0.pinned.toggle() }
    }

    func toggleUnread(chatId: String) {
        mutateChat(chatId) { $0.unread = $0.unread > 0 ? 0 : 1 }
    }

    func toggleMuted(chatId: String) {
        mutateChat(chatId) { $0.muted.toggle() }
    }

    func toggleArchived(chatId: String) {
        mutateChat(chatId) { $0.archived.toggle() }
    }

    func toggleBlocked(chatId: String) {
        mutateChat(chatId) { $0.blocked.toggle() }
    }

    func markRead(chatId: String) {
        mutateChat(chatId) { $0.unread = 0 }
    }

    @discardableResult
    func appendOutgoingMessage(
        chatId: String,
        text: String,
        chineseBackTranslation: String = "",
        quoted: ChatMessage? = nil,
        type: String = "text",
        media: ChatMediaInfo? = nil
    ) -> ChatMessage {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let target = chat(by: chatId)
        let key = target?.compositeKey ?? chatId
        let rawChatId = target?.chatId ?? ChatSummary.splitCompositeKey(chatId).chatId
        let owningSite = target?.site ?? ChatSummary.splitCompositeKey(chatId).site
        let acc = target?.account ?? waAccounts.first?.account ?? "wa_main"
        let msg = ChatMessage(
            id: "m_\(UUID().uuidString.prefix(8))",
            waId: "wa_\(UUID().uuidString.prefix(8))",
            chatId: rawChatId,
            account: acc,
            side: "out",
            type: type,
            text: text,
            translation: chineseBackTranslation,
            translatedTo: chineseBackTranslation.isEmpty ? "" : "zh",
            senderName: "",
            senderPhone: "",
            quotedId: quoted?.id ?? "",
            quotedText: quoted?.text ?? "",
            status: "sent",
            hasMedia: media != nil,
            media: media,
            timestampMs: nowMs,
            at: DesktopDateHelper.isoString(Date()),
            site: owningSite
        )
        messagesByChat[key, default: []].append(msg)
        let preview = text.isEmpty ? (media?.kind == "image" ? "[图片]" : "[文件]") : text
        mutateChat(key) {
            $0.lastMessageText = preview
            $0.lastMessageSide = "out"
            $0.lastMessageStatus = "sent"
            $0.lastMessageAt = nowMs
            $0.unread = 0
            $0.recontactAckAt = nowMs
        }
        return msg
    }

    func toggleReaction(chatId: String, messageId: String, emoji: String) {
        let key = resolvedChatKey(chatId)
        guard var list = messagesByChat[key],
              let idx = list.firstIndex(where: { $0.id == messageId }) else { return }
        if let existing = list[idx].reactions.firstIndex(of: emoji) {
            list[idx].reactions.remove(at: existing)
        } else {
            list[idx].reactions.append(emoji)
        }
        messagesByChat[key] = list
    }

    func toggleMessageStarred(chatId: String, messageIds: [String]) {
        let key = resolvedChatKey(chatId)
        guard var list = messagesByChat[key] else { return }
        let set = Set(messageIds)
        let targets = list.filter { set.contains($0.id) && $0.status != "revoked" }
        let nextVal = !targets.allSatisfy(\.starred)
        for i in list.indices where set.contains(list[i].id) && list[i].status != "revoked" {
            list[i].starred = nextVal
        }
        messagesByChat[key] = list
    }

    func editMessage(chatId: String, messageId: String, newText: String) {
        let key = resolvedChatKey(chatId)
        guard var list = messagesByChat[key],
              let idx = list.firstIndex(where: { $0.id == messageId }) else { return }
        list[idx].text = newText
        list[idx].edited = true
        messagesByChat[key] = list
        if idx == list.count - 1 {
            mutateChat(key) { $0.lastMessageText = newText }
        }
    }

    func deleteMessages(chatId: String, messageIds: [String], everyone: Bool) {
        let key = resolvedChatKey(chatId)
        guard var list = messagesByChat[key] else { return }
        let set = Set(messageIds)
        if everyone {
            for i in list.indices where set.contains(list[i].id) && list[i].side == "out" {
                list[i].status = "revoked"
                list[i].text = "已撤回一条消息"
                list[i].translation = ""
            }
        } else {
            list.removeAll { set.contains($0.id) }
        }
        messagesByChat[key] = list
        if let last = list.last {
            mutateChat(key) {
                $0.lastMessageText = last.text
                $0.lastMessageSide = last.side
                $0.lastMessageStatus = last.status
            }
        }
    }

    func forwardMessages(fromChatId: String, messageIds: [String], toChatIds: [String]) {
        let originals = messages(for: fromChatId).filter { messageIds.contains($0.id) && $0.status != "revoked" }
        guard !originals.isEmpty else { return }
        for targetId in toChatIds {
            for orig in originals {
                _ = appendOutgoingMessage(
                    chatId: targetId,
                    text: orig.text,
                    chineseBackTranslation: orig.translation,
                    type: orig.type,
                    media: orig.media
                )
            }
        }
    }

    func transcribeVoice(chatId: String, messageId: String) -> String {
        let key = resolvedChatKey(chatId)
        guard var list = messagesByChat[key],
              let idx = list.firstIndex(where: { $0.id == messageId }) else { return "" }
        let transcript = list[idx].text.isEmpty
            ? "语音转写：请帮我确认这批货的运费和到货时间，确认好我今天付款。"
            : list[idx].text
        list[idx].text = transcript
        if list[idx].translation.isEmpty {
            list[idx].translation = "客户确认运费与交期，满意后今天付款。"
        }
        messagesByChat[key] = list
        return transcript
    }

    func translateSingleMessage(chatId: String, messageId: String) -> String {
        let key = resolvedChatKey(chatId)
        guard var list = messagesByChat[key],
              let idx = list.firstIndex(where: { $0.id == messageId }) else { return "" }
        if !list[idx].translation.isEmpty { return list[idx].translation }
        let translated = "[译文] \(list[idx].text)"
        list[idx].translation = translated
        list[idx].translatedTo = "zh"
        messagesByChat[key] = list
        return translated
    }

    func startNewCustomerChat(
        phone: String,
        name: String,
        accountId: String,
        language: String,
        country: String,
        source: String,
        demand: String,
        site: String = ""
    ) -> ChatSummary {
        let cleanSite = site.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let digits = phone.filter(\.isNumber)
        let chatId = "\(digits)@c.us"
        if let existing = directChats.first(where: {
            (cleanSite.isEmpty || $0.site.isEmpty || $0.site == cleanSite)
                && ($0.chatId == chatId || $0.phone.filter(\.isNumber) == digits)
        }) {
            return existing
        }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let displayName = name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? phone : name.trimmingCharacters(in: .whitespacesAndNewlines)
        let newChat = ChatSummary(
            site: cleanSite,
            chatId: chatId,
            customerId: "c_\(digits.suffix(6))",
            account: accountId.isEmpty ? (waAccounts.first?.account ?? "wa_main") : accountId,
            name: displayName,
            phone: phone,
            isGroup: false,
            unread: 0,
            pinned: false,
            star: false,
            muted: false,
            archived: false,
            blocked: false,
            tags: [],
            groups: [],
            tier: "D",
            status: "organic",
            engagement: "open",
            source: source,
            language: language,
            createdAt: DesktopDateHelper.isoString(Date()),
            lastMessageText: demand.isEmpty ? "新建客户会话" : demand,
            lastMessageSide: "out",
            lastMessageAt: nowMs,
            avatarUrl: ""
        )
        directChats.insert(newChat, at: 0)
        countryByChat[newChat.compositeKey] = country
        if !demand.isEmpty { notesByChat[newChat.compositeKey] = "初步需求：\(demand)" }
        messagesByChat[newChat.compositeKey] = []
        logActivity(customerId: storageCustomerKey(for: newChat), category: "profile", text: "新建客户档案（来源：\(source)）")
        return newChat
    }

    // MARK: - AI Persona Resolution (1:1 fidelity-ai.js)

    func resolvePersona(for chat: ChatSummary) -> AIPersonaItem? {
        if chat.aiPersona == "none" { return nil }
        if !chat.aiPersona.isEmpty, let exact = personas.first(where: { $0.id == chat.aiPersona }) { return exact }
        if let accDef = accountDefaultPersonas[chat.accountKey] ?? accountDefaultPersonas[chat.account] {
            if accDef == "none" { return nil }
            if let hit = personas.first(where: { $0.id == accDef }) { return hit }
        }
        return personas.first(where: { $0.id == subsiteDefaultPersonaId }) ?? personas.first
    }

    // MARK: - Internal Helpers

    private func filterAndSort(_ list: [ChatSummary], search: String, accountFilter: String) -> [ChatSummary] {
        let q = search.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let filtered = list.filter { chat in
            if accountFilter != "all" && !accountFilter.isEmpty {
                if accountFilter.hasPrefix("site:") {
                    let targetSite = String(accountFilter.dropFirst(5)).lowercased()
                    if chat.site != targetSite { return false }
                } else if accountFilter.contains("::") {
                    if chat.accountKey != accountFilter { return false }
                } else if chat.account != accountFilter {
                    return false
                }
            }
            guard !q.isEmpty else { return true }
            if chat.name.lowercased().contains(q)
                || chat.phone.lowercased().contains(q)
                || chat.site.lowercased().contains(q)
                || chat.lastMessageText.lowercased().contains(q)
                || chat.tags.contains(where: { tagName(for: $0).lowercased().contains(q) }) {
                return true
            }
            // Match desktop: search inside message history too!
            return messages(for: chat.compositeKey).contains {
                $0.text.lowercased().contains(q) || $0.translation.lowercased().contains(q)
            }
        }
        return filtered.sorted { a, b in
            if a.pinned != b.pinned { return a.pinned }
            return a.lastMessageAt > b.lastMessageAt
        }
    }

    private func mutateChat(_ key: String, _ mutation: (inout ChatSummary) -> Void) {
        if let idx = directChats.firstIndex(where: { $0.compositeKey == key || $0.chatId == key }) {
            mutation(&directChats[idx])
        } else if let idx = groupChats.firstIndex(where: { $0.compositeKey == key || $0.chatId == key }) {
            mutation(&groupChats[idx])
        }
    }
}
