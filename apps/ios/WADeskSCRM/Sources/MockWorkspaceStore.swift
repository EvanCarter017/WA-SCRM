import Foundation
import ImageIO
import UIKit

struct LocalSeedSnapshot: Codable {
    let site: String
    let displayName: String
    let exportedAt: String
    let directChats: [ChatSummary]
    let groupChats: [ChatSummary]
    let messagesByChat: [String: [ChatMessage]]
    let notesByChat: [String: String]
    let languageByChat: [String: String]
    let countryByChat: [String: String]
    let tasksByCustomer: [String: [FollowupTask]]
    let tags: [CustomerTagDef]?
    let chatGroups: [ChatGroupDef]?
    let ordersByCustomer: [String: [CustomerOrder]]?
    let activitiesByCustomer: [String: [ActivityLogEntry]]?
    let waAccounts: [WAAccountStatus]?
    let personas: [AIPersonaItem]?
    let repNamesByAccount: [String: String]?
    let quickScripts: [QuickScriptItem]?
    let catalogSnapshot: CatalogSnapshot?
}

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

    static var seedSnapshotURL: URL {
        documentsDir.appendingPathComponent("seed-snapshot.json")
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
    private(set) var isRealSnapshot: Bool = false
    private(set) var snapshotSiteName: String = "demo"
    private(set) var snapshotDisplayName: String = "Yang · 演示客服"

    private var directChats: [ChatSummary]
    private var groupChats: [ChatSummary]
    private var messagesByChat: [String: [ChatMessage]]
    private var notesByChat: [String: String]
    private var languageByChat: [String: String]
    private var countryByChat: [String: String]
    private var tasksByCustomer: [String: [FollowupTask]]
    private var ordersByCustomer: [String: [CustomerOrder]]
    private var activitiesByCustomer: [String: [ActivityLogEntry]]
    private(set) var archivedRecords: [ArchivedChatRecord] = []

    var tagDefs: [CustomerTagDef]
    var chatGroups: [ChatGroupDef]
    var waAccounts: [WAAccountStatus]
    var personas: [AIPersonaItem]
    var repNamesByAccount: [String: String]
    var accountDefaultPersonas: [String: String] = [:]
    var subsiteDefaultPersonaId: String = ""

    var scriptGroups: [LibraryGroupItem] = [
        LibraryGroupItem(id: "sg_quote", zone: "public", name: "报价与优惠", note: "阶梯报价、免邮政策与促单话术", createdByName: "团队"),
        LibraryGroupItem(id: "sg_ship", zone: "public", name: "物流与售后", note: "单号跟进、签收与安抚", createdByName: "团队"),
        LibraryGroupItem(id: "sg_trust", zone: "public", name: "破冰与信任背书", note: "首次接待、COA 检测与包装说明", createdByName: "团队"),
        LibraryGroupItem(id: "sg_mine", zone: "yang", name: "我的高频常用", note: "个人日常高频话术", createdByName: "Yang"),
    ]

    var materialGroups: [LibraryGroupItem] = [
        LibraryGroupItem(id: "mg_coa", zone: "public", name: "检测报告", note: "各批次 COA 质检图", createdByName: "团队"),
        LibraryGroupItem(id: "mg_pack", zone: "public", name: "包装实拍", note: "隐私外箱与冷链实拍图", createdByName: "团队"),
        LibraryGroupItem(id: "mg_cat", zone: "public", name: "产品目录", note: "PDF 目录与阶梯价文件", createdByName: "团队"),
        LibraryGroupItem(id: "mg_mine", zone: "yang", name: "我的实拍素材", note: "手机随手拍实拍图", createdByName: "Yang"),
    ]

    var quickScripts: [QuickScriptItem] = [
        QuickScriptItem(
            id: "scr_1", zone: "public", groupId: "sg_quote", category: "报价与优惠", title: "阶梯报价与满额免邮",
            foreignText: "For 2+ kits, orders over $380 qualify for complimentary express shipping with full tracking included.",
            chineseHint: "订 2 套以上满 $380 享免费快递并附全程单号追踪。", shortcut: "freeship", pinned: true, useCount: 18, shared: true, createdByName: "团队"
        ),
        QuickScriptItem(
            id: "scr_2", zone: "public", groupId: "sg_ship", category: "物流与售后", title: "发单号与签收跟进",
            foreignText: "Your parcel has been dispatched! I will keep an eye on the tracking updates and notify you as soon as it arrives locally.",
            chineseHint: "包裹已发出，我会持续盯单并在到达当地后第一时间通知您。", shortcut: "track", pinned: true, useCount: 24, shared: true, createdByName: "团队"
        ),
        QuickScriptItem(
            id: "scr_3", zone: "public", groupId: "sg_trust", category: "破冰与信任背书", title: "新询盘礼貌开场",
            foreignText: "Hi there! Thanks for reaching out. Let me know which items and quantities you're looking at and I'll put together the best options for you.",
            chineseHint: "您好，感谢联系！告知需要的款式和数量，我马上为您整理方案。", shortcut: "hi", pinned: false, useCount: 12, shared: true, createdByName: "团队"
        ),
        QuickScriptItem(
            id: "scr_4", zone: "public", groupId: "sg_trust", category: "破冰与信任背书", title: "品质与检测背书说明",
            foreignText: "Every batch comes with third-party purity testing reports and sealed packaging. Happy to share the COA photo before you decide.",
            chineseHint: "每批次均有第三方纯度检测报告与密封包装，下单前可发检测报告照片核对。", shortcut: "coa", pinned: false, useCount: 9, shared: true, createdByName: "团队"
        ),
        QuickScriptItem(
            id: "scr_5", zone: "yang", groupId: "sg_mine", category: "我的高频常用", title: "温和跟进确认意向",
            foreignText: "Just checking in to see if you had a chance to review the options I sent over. No rush at all — let me know if you'd like to adjust quantities.",
            chineseHint: "顺便问下之前发的方案您看过了吗？不着急，需要调整数量随时告诉我。", shortcut: "followup", pinned: false, useCount: 7, shared: false, createdByName: "Yang"
        ),
    ]

    var catalogSnapshot: CatalogSnapshot = .fallbackDefault

    func hydrateOnlineIdentity(site: String, displayName: String) {
        snapshotSiteName = site
        snapshotDisplayName = displayName
    }

    func hydrateOnlineChats(direct: [ChatSummary], groups: [ChatSummary]) {
        directChats = direct
        groupChats = groups
    }

    func hydrateOnlineCRM(
        tasksByCustomer: [String: [FollowupTask]],
        ordersByCustomer: [String: [CustomerOrder]],
        activitiesByCustomer: [String: [ActivityLogEntry]]
    ) {
        self.tasksByCustomer = tasksByCustomer
        self.ordersByCustomer = ordersByCustomer
        self.activitiesByCustomer = activitiesByCustomer
    }

    var materialAssets: [MaterialAssetItem] = [
        MaterialAssetItem(id: "mat_1", zone: "public", groupId: "mg_coa", group: "检测报告", title: "第三方纯度 COA 质检报告高清图", kind: "image", fileName: "COA-2026-batch.jpg", sizeLabel: "1.6 MB", caption: "Here is the third-party lab COA report for the current batch.", createdByName: "团队"),
        MaterialAssetItem(id: "mat_2", zone: "public", groupId: "mg_pack", group: "包装实拍", title: "冷链缓冲与隐私外箱打包实拍", kind: "image", fileName: "discreet-pack.jpg", sizeLabel: "2.1 MB", caption: "Discreet protective packaging photo prior to carrier handoff.", createdByName: "团队"),
        MaterialAssetItem(id: "mat_3", zone: "public", groupId: "mg_cat", group: "产品目录", title: "2026 完整产品与阶梯价格表.pdf", kind: "pdf", fileName: "Catalog-2026-USD.pdf", sizeLabel: "4.8 MB", caption: "Attached is our updated 2026 catalog with tiered pricing.", createdByName: "团队"),
        MaterialAssetItem(id: "mat_4", zone: "public", groupId: "mg_pack", group: "包装实拍", title: "仓库扫码核对与出库实拍视频", kind: "video", fileName: "warehouse-dispatch.mp4", sizeLabel: "6.5 MB", caption: "Quick clip of our warehouse verification and dispatch process.", createdByName: "团队"),
    ]

    var myZoneId: String {
        let s = snapshotSiteName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return (s.isEmpty || s == "public" || s == "demo") ? "yang" : s
    }

    var libraryZones: [LibraryZone] {
        [
            LibraryZone(id: "public", name: "公共区（全员共享）", ownerName: "全员共享", kind: "public", isMine: false, editable: true),
            LibraryZone(id: myZoneId, name: "我的目录（\(snapshotDisplayName)）", ownerName: snapshotDisplayName, kind: "employee", isMine: true, editable: true),
        ]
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

    private static let defaultPersonas: [AIPersonaItem] = [
        AIPersonaItem(id: "p_consult", name: "专业顾问型（默认）", summary: "沉稳真诚、答疑清晰、温和推进下单", text: "资深外贸专业顾问，回复自然简短、有分寸、先答疑再温和推进，默认英文名 Marcus。"),
        AIPersonaItem(id: "p_warm", name: "亲切老客型", summary: "像熟人朋友沟通、自然关心使用体验", text: "亲切自然的老客维护顾问，口语化不生硬，注重长期复购与口碑，默认英文名 Chloe。"),
        AIPersonaItem(id: "p_direct", name: "高效报价型", summary: "直奔重点、结构清晰、利于大单决策", text: "高效务实的大客顾问，条理分明地给出价格/运费/时效方案，默认英文名 Ethan。"),
    ]

    private static let defaultChatGroups: [ChatGroupDef] = [
        ChatGroupDef(id: "cg_deal", name: "已成交 ❤️", color: "crimson"),
        ChatGroupDef(id: "cg_old", name: "老客 ❤️", color: "rose"),
        ChatGroupDef(id: "cg_high", name: "高意向", color: "peach"),
        ChatGroupDef(id: "cg_new", name: "新顾客", color: "blue"),
        ChatGroupDef(id: "cg_pay", name: "待付款", color: "purple"),
        ChatGroupDef(id: "cg_ship", name: "待发货", color: "jade"),
    ]

    init(allowLocalSeed: Bool = true) {
        self.personas = Self.defaultPersonas
        self.repNamesByAccount = [:]
        self.subsiteDefaultPersonaId = Self.defaultPersonas.first?.id ?? ""

        if allowLocalSeed,
           let data = try? Data(contentsOf: LocalMediaResolver.seedSnapshotURL),
           let seed = try? JSONDecoder().decode(LocalSeedSnapshot.self, from: data),
           (!seed.directChats.isEmpty || !seed.groupChats.isEmpty) {
            self.isRealSnapshot = true
            self.snapshotSiteName = seed.site
            self.snapshotDisplayName = seed.displayName
            self.directChats = seed.directChats
            self.groupChats = seed.groupChats
            self.messagesByChat = seed.messagesByChat
            self.notesByChat = seed.notesByChat
            self.languageByChat = seed.languageByChat
            self.countryByChat = seed.countryByChat
            self.tasksByCustomer = seed.tasksByCustomer
            self.ordersByCustomer = seed.ordersByCustomer ?? [:]
            self.activitiesByCustomer = seed.activitiesByCustomer ?? [:]
            self.chatGroups = (seed.chatGroups?.isEmpty == false) ? seed.chatGroups! : Self.defaultChatGroups
            self.waAccounts = (seed.waAccounts?.isEmpty == false) ? seed.waAccounts! : Self.inferAccounts(from: seed.directChats + seed.groupChats)
            if let sp = seed.personas, !sp.isEmpty {
                self.personas = sp
                self.subsiteDefaultPersonaId = sp[0].id
            }
            if let reps = seed.repNamesByAccount { self.repNamesByAccount = reps }
            if let scs = seed.quickScripts, !scs.isEmpty { self.quickScripts = scs }
            if let cat = seed.catalogSnapshot, !cat.items.isEmpty { self.catalogSnapshot = cat }
            if let tdefs = seed.tags, !tdefs.isEmpty {
                self.tagDefs = tdefs
            } else {
                var seen = Set<String>()
                var inferred: [CustomerTagDef] = []
                let palette = DesktopBusinessCatalog.listColors.map(\.id)
                for chat in seed.directChats {
                    for t in chat.tags where !t.isEmpty && !seen.contains(t) {
                        seen.insert(t)
                        inferred.append(CustomerTagDef(id: t, name: t, color: palette[inferred.count % palette.count]))
                    }
                }
                self.tagDefs = inferred
            }
            // Hydrate per-chat language & lastMessageStatus from snapshot messages when absent on ChatSummary
            for i in self.directChats.indices {
                let cid = self.directChats[i].chatId
                if self.directChats[i].language.isEmpty, let lang = self.languageByChat[cid] {
                    self.directChats[i].language = Self.normalizeLanguageCode(lang)
                }
                if self.directChats[i].lastMessageStatus.isEmpty, let lastSt = self.messagesByChat[cid]?.last?.status {
                    self.directChats[i].lastMessageStatus = lastSt
                }
            }
            for i in self.groupChats.indices {
                let gid = self.groupChats[i].chatId
                if self.groupChats[i].lastMessageStatus.isEmpty, let lastSt = self.messagesByChat[gid]?.last?.status {
                    self.groupChats[i].lastMessageStatus = lastSt
                }
            }
            return
        }

        // Offline synthetic mock dataset (strictly obeys desktop engagement rules)
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let min: Int64 = 60_000
        let hour: Int64 = 3_600_000
        let isoNow = DesktopDateHelper.isoString(Date())
        let isoTodayEvening = DesktopDateHelper.isoString(Calendar.current.date(bySettingHour: 18, minute: 0, second: 0, of: Date()) ?? Date().addingTimeInterval(3600))
        let isoYesterday = DesktopDateHelper.isoString(Date().addingTimeInterval(-30 * 3600))
        let isoTomorrow = DesktopDateHelper.isoString(Date().addingTimeInterval(26 * 3600))
        let isoClosed = DesktopDateHelper.isoString(Date().addingTimeInterval(-48 * 3600))

        self.waAccounts = [
            WAAccountStatus(account: "wa_main", state: "online", phone: "+1 (305) 555-0198", name: "北美主力号 · 1", restricted: false),
            WAAccountStatus(account: "wa_backup", state: "online", phone: "+1 (787) 555-0142", name: "波多黎各西语号 · 2", restricted: false),
        ]
        self.repNamesByAccount = ["wa_main": "Irene", "wa_backup": "Chloe"]
        self.chatGroups = Self.defaultChatGroups
        self.tagDefs = [
            CustomerTagDef(id: "t_vip", name: "复购老客", color: "crimson", groupName: "客户价值", shared: true),
            CustomerTagDef(id: "t_pr", name: "波多黎各西语", color: "blue", groupName: "区域语言", shared: true),
            CustomerTagDef(id: "t_abandoned", name: "独立站弃单", color: "peach", groupName: "转化状态", shared: true),
            CustomerTagDef(id: "t_coa", name: "关注检测报告", color: "jade", groupName: "客户诉求", shared: false),
            CustomerTagDef(id: "t_cold", name: "待二次唤醒", color: "purple", groupName: "我的标签", shared: false),
        ]

        self.directChats = [
            ChatSummary(
                chatId: "17875551234@c.us", customerId: "c_sofia", account: "wa_backup",
                name: "Sofia Rivera", phone: "+1 (787) 555-1234", isGroup: false,
                unread: 2, pinned: true, star: true, muted: false, archived: false, blocked: false,
                tags: ["t_vip", "t_pr"], groups: ["cg_high"], tier: "S", status: "converted",
                engagement: "open", source: "老客转介绍", language: "西班牙语 (波多黎各)",
                createdAt: isoClosed,
                lastMessageText: "Hola! ¿Si pido 2 kits hoy me incluye envío gratis a San Juan?",
                lastMessageSide: "in", lastMessageAt: nowMs - 4 * min, avatarUrl: ""
            ),
            ChatSummary(
                chatId: "13105559821@c.us", customerId: "c_marcus", account: "wa_main",
                name: "Marcus Vance", phone: "+1 (310) 555-9821", isGroup: false,
                unread: 1, pinned: false, star: true, muted: false, archived: false, blocked: false,
                tags: ["t_coa"], groups: ["cg_ship"], tier: "A", status: "converted",
                engagement: "open", source: "独立站", language: "",
                createdAt: isoClosed,
                lastMessageText: "Got the photo! Can you check if tracking updated today?",
                lastMessageSide: "in", lastMessageAt: nowMs - 22 * min, avatarUrl: ""
            ),
            ChatSummary(
                chatId: "14075556611@c.us", customerId: "c_elena", account: "wa_main",
                name: "Elena Brooks", phone: "+1 (407) 555-6611", isGroup: false,
                unread: 1, pinned: false, star: false, muted: false, archived: false, blocked: false,
                tags: ["t_abandoned"], groups: ["cg_pay"], tier: "B", status: "abandoned",
                engagement: "closed", closedReason: "暂无采购计划", closedAt: isoClosed, reactivatedCount: 0,
                source: "Facebook 广告", language: "",
                createdAt: isoClosed,
                lastMessageText: "Hey, I'm ready to order now! Is the 10mg kit still in stock?",
                lastMessageSide: "in", lastMessageAt: nowMs - 38 * min, avatarUrl: ""
            ),
            ChatSummary(
                chatId: "12125558833@c.us", customerId: "c_daniel", account: "wa_main",
                name: "Daniel Carter", phone: "+1 (212) 555-8833", isGroup: false,
                unread: 0, pinned: false, star: false, muted: false, archived: false, blocked: false,
                tags: ["t_cold"], groups: ["cg_new"], tier: "C", status: "organic",
                engagement: "open", source: "Instagram 广告", language: "",
                createdAt: isoNow,
                lastMessageText: "Thanks, I'll check the lab report tonight.",
                lastMessageSide: "in", lastMessageAt: nowMs - 4 * hour, avatarUrl: ""
            ),
            ChatSummary(
                chatId: "13055557790@c.us", customerId: "c_carlos", account: "wa_backup",
                name: "Carlos Mendez", phone: "+1 (305) 555-7790", isGroup: false,
                unread: 0, pinned: false, star: false, muted: true, archived: true, blocked: false,
                tags: [], groups: [], tier: "D", status: "",
                engagement: "closed", closedReason: "多次未回冷处理", closedAt: isoClosed, reactivatedCount: 0,
                source: "未知来源", language: "西班牙语 (美国·拉美)",
                createdAt: isoClosed,
                lastMessageText: "Okay thank you.",
                lastMessageSide: "in", lastMessageAt: nowMs - 72 * hour, avatarUrl: ""
            ),
        ]

        self.groupChats = [
            ChatSummary(
                chatId: "120363044118822@g.us", customerId: "g_ops", account: "wa_main",
                name: "仓库出货与物流协同群", phone: "", isGroup: true,
                unread: 2, pinned: true, star: false, muted: false, archived: false, blocked: false,
                tags: [], groups: [], tier: "", status: "",
                lastMessageText: "仓库组：今天下午4点前已全部发出，单号表已更新",
                lastMessageSide: "in", lastMessageAt: nowMs - 9 * min, avatarUrl: ""
            ),
            ChatSummary(
                chatId: "120363099227744@g.us", customerId: "g_vip", account: "wa_backup",
                name: "波多黎各 VIP 团购答疑群", phone: "", isGroup: true,
                unread: 1, pinned: false, star: false, muted: false, archived: false, blocked: false,
                tags: [], groups: [], tier: "", status: "",
                lastMessageText: "Sofia: Anyone splitting a 3-kit order this week?",
                lastMessageSide: "in", lastMessageAt: nowMs - 45 * min, avatarUrl: ""
            ),
        ]

        self.notesByChat = [
            "17875551234@c.us": "圣胡安复购老客，习惯波多黎各西语沟通，喜欢凑满 380 刀免邮。",
            "13105559821@c.us": "加州老客，重视 COA 纯度报告与发货单号追踪。",
            "14075556611@c.us": "此前独立站弃单曾结束跟进，今天主动复联准备下单。",
        ]
        self.languageByChat = [
            "17875551234@c.us": "西班牙语 (波多黎各)",
            "13105559821@c.us": "英语",
            "14075556611@c.us": "英语",
        ]
        self.countryByChat = [
            "17875551234@c.us": "波多黎各 · AST",
            "13105559821@c.us": "美国西部 · PST",
            "14075556611@c.us": "美国东部 · EST",
            "12125558833@c.us": "美国东部 · EST",
        ]

        self.tasksByCustomer = [
            "c_sofia": [
                FollowupTask(id: "t1", customerId: "c_sofia", title: "发 2-kit 阶梯价并提醒满 380 刀免邮", due: isoTodayEvening, done: false, priority: "high"),
            ],
            "c_marcus": [
                FollowupTask(id: "t2", customerId: "c_marcus", title: "同步 USPS 最新在途轨迹并确认预计妥投日", due: isoYesterday, done: false, priority: "high"),
            ],
            "c_daniel": [
                FollowupTask(id: "t3", customerId: "c_daniel", title: "回访是否看完 COA 报告，温和推进首单", due: isoTomorrow, done: false, priority: "normal"),
            ],
        ]

        self.ordersByCustomer = [
            "c_marcus": [
                CustomerOrder(
                    id: "ord_1", number: "US-202612-8841", placedAt: isoClosed, shipping: .shipped,
                    history: [
                        OrderHistoryEntry(shipping: .pending, at: isoClosed),
                        OrderHistoryEntry(shipping: .shipped, at: isoYesterday),
                    ],
                    store: "vialcove.com", amount: "395.00", currency: "USD"
                ),
            ],
            "c_sofia": [
                CustomerOrder(
                    id: "ord_2", number: "PR-202612-7720", placedAt: isoClosed, shipping: .delivered,
                    history: [
                        OrderHistoryEntry(shipping: .pending, at: isoClosed),
                        OrderHistoryEntry(shipping: .shipped, at: isoYesterday),
                        OrderHistoryEntry(shipping: .delivered, at: isoNow),
                    ],
                    store: "vialcove.com", amount: "420.00", currency: "USD"
                ),
            ],
        ]

        self.activitiesByCustomer = [
            "c_sofia": [
                ActivityLogEntry(id: "act_1", customerId: "c_sofia", customerName: "Sofia Rivera", category: "followup", text: "安排跟进：发 2-kit 阶梯价并提醒满 380 刀免邮", by: "Yang", createdAt: isoNow),
            ],
            "c_elena": [
                ActivityLogEntry(id: "act_2", customerId: "c_elena", customerName: "Elena Brooks", category: "followup", text: "结束跟进 · 暂无采购计划", by: "Yang", createdAt: isoClosed),
            ],
        ]

        self.messagesByChat = [
            "17875551234@c.us": [
                ChatMessage(
                    id: "m_s1", waId: "wa_s1", chatId: "17875551234@c.us", account: "wa_backup",
                    side: "in", type: "text",
                    text: "Hola! El pedido anterior llegó súper rápido a San Juan, todo excelente.",
                    translation: "你好！上一单到圣胡安超快，东西非常好。",
                    translatedTo: "zh", senderName: "Sofia Rivera", senderPhone: "17875551234",
                    quotedId: "", quotedText: "", status: "read", hasMedia: false, media: nil,
                    timestampMs: nowMs - 20 * hour, at: "", reactions: ["❤️"], starred: true
                ),
                ChatMessage(
                    id: "m_s2", waId: "wa_s2", chatId: "17875551234@c.us", account: "wa_backup",
                    side: "out", type: "text",
                    text: "¡Qué bueno saberlo, Sofia! Cuando quieras reponer me avisas y te preparo el mejor precio.",
                    translation: "太开心听到这个消息，Sofia！需要补货随时告诉我，我给你安排最优惠价格。",
                    translatedTo: "zh", senderName: "", senderPhone: "",
                    quotedId: "m_s1", quotedText: "Hola! El pedido anterior llegó súper rápido...", status: "read", hasMedia: false, media: nil,
                    timestampMs: nowMs - 19 * hour, at: ""
                ),
                ChatMessage(
                    id: "m_s3", waId: "wa_s3", chatId: "17875551234@c.us", account: "wa_backup",
                    side: "in", type: "text",
                    text: "Hola! ¿Si pido 2 kits hoy me incluye envío gratis a San Juan?",
                    translation: "你好！如果我今天订 2 套，寄圣胡安包免邮吗？",
                    translatedTo: "zh", senderName: "Sofia Rivera", senderPhone: "17875551234",
                    quotedId: "", quotedText: "", status: "read", hasMedia: false, media: nil,
                    timestampMs: nowMs - 4 * min, at: ""
                ),
            ],
            "13105559821@c.us": [
                ChatMessage(
                    id: "m_m1", waId: "wa_m1", chatId: "13105559821@c.us", account: "wa_main",
                    side: "out", type: "text",
                    text: "Here is your tracking link for US-202612-8841: https://t.17track.net/en#nums=94001118995628",
                    translation: "这是您订单 US-202612-8841 的物流追踪链接。",
                    translatedTo: "zh", senderName: "", senderPhone: "",
                    quotedId: "", quotedText: "", status: "read", hasMedia: false, media: nil,
                    timestampMs: nowMs - 2 * hour, at: ""
                ),
                ChatMessage(
                    id: "m_m2", waId: "wa_m2", chatId: "13105559821@c.us", account: "wa_main",
                    side: "in", type: "text",
                    text: "Got the photo! Can you check if tracking updated today?",
                    translation: "收到照片了！能帮我查下今天物流更新了吗？",
                    translatedTo: "zh", senderName: "Marcus Vance", senderPhone: "13105559821",
                    quotedId: "", quotedText: "", status: "read", hasMedia: false, media: nil,
                    timestampMs: nowMs - 22 * min, at: ""
                ),
            ],
            "14075556611@c.us": [
                ChatMessage(
                    id: "m_e1", waId: "wa_e1", chatId: "14075556611@c.us", account: "wa_main",
                    side: "in", type: "text",
                    text: "Hey, I'm ready to order now! Is the 10mg kit still in stock?",
                    translation: "嗨，我现在准备下单了！10mg 套装还有现货吗？",
                    translatedTo: "zh", senderName: "Elena Brooks", senderPhone: "14075556611",
                    quotedId: "", quotedText: "", status: "read", hasMedia: false, media: nil,
                    timestampMs: nowMs - 38 * min, at: ""
                ),
            ],
            "12125558833@c.us": [
                ChatMessage(
                    id: "m_d1", waId: "wa_d1", chatId: "12125558833@c.us", account: "wa_main",
                    side: "in", type: "text",
                    text: "Thanks, I'll check the lab report tonight.",
                    translation: "谢谢，我今晚看下检测报告。",
                    translatedTo: "zh", senderName: "Daniel Carter", senderPhone: "12125558833",
                    quotedId: "", quotedText: "", status: "read", hasMedia: false, media: nil,
                    timestampMs: nowMs - 4 * hour, at: ""
                ),
            ],
            "120363044118822@g.us": [
                ChatMessage(
                    id: "m_g1", waId: "wa_g1", chatId: "120363044118822@g.us", account: "wa_main",
                    side: "in", type: "text",
                    text: "今天下午4点前已全部发出，单号表已更新",
                    translation: "", translatedTo: "", senderName: "仓库组", senderPhone: "",
                    quotedId: "", quotedText: "", status: "read", hasMedia: false, media: nil,
                    timestampMs: nowMs - 9 * min, at: ""
                ),
            ],
            "120363099227744@g.us": [
                ChatMessage(
                    id: "m_g2", waId: "wa_g2", chatId: "120363099227744@g.us", account: "wa_backup",
                    side: "in", type: "text",
                    text: "Anyone splitting a 3-kit order this week?",
                    translation: "这周有人一起拼 3 套的订单吗？",
                    translatedTo: "zh", senderName: "Sofia", senderPhone: "17875551234",
                    quotedId: "", quotedText: "", status: "read", hasMedia: false, media: nil,
                    timestampMs: nowMs - 45 * min, at: ""
                ),
            ],
        ]
    }

    private static func inferAccounts(from chats: [ChatSummary]) -> [WAAccountStatus] {
        var seen = Set<String>()
        var out: [WAAccountStatus] = []
        for c in chats where !c.account.isEmpty && !seen.contains(c.account) {
            seen.insert(c.account)
            out.append(WAAccountStatus(account: c.account, state: "online", phone: "", name: "业务号 \(out.count + 1) (\(c.account))", restricted: false))
        }
        if out.isEmpty {
            out.append(WAAccountStatus(account: "wa_main", state: "online", phone: "", name: "主业务号", restricted: false))
        }
        return out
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

    // MARK: - Health & Signal Evaluation (1:1 Desktop)

    func lastInboundAtMs(for chatId: String) -> Int64? {
        (messagesByChat[chatId] ?? [])
            .filter { $0.side == "in" && $0.type != "handoff" && $0.status != "revoked" }
            .map(\.timestampMs)
            .max()
    }

    func health(for chat: ChatSummary) -> EngagementHealth {
        let tasks = tasksByCustomer[chat.customerId] ?? []
        return EngagementHealth.evaluate(chat: chat, tasks: tasks, lastInboundAtMs: lastInboundAtMs(for: chat.chatId))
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

    func chat(by chatId: String) -> ChatSummary? {
        directChats.first(where: { $0.chatId == chatId }) ?? groupChats.first(where: { $0.chatId == chatId })
    }

    func chat(byCustomerId customerId: String) -> ChatSummary? {
        directChats.first(where: { $0.customerId == customerId }) ?? groupChats.first(where: { $0.customerId == customerId })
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
        messagesByChat[chatId] ?? []
    }

    func extractChatMediaBundle(chatId: String) -> ChatMediaBundle {
        let msgs = (messagesByChat[chatId] ?? []).filter { $0.status != "revoked" }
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

    func customerProfile(for chatId: String) -> CustomerDetailProfile? {
        guard let chat = chat(by: chatId) else { return nil }
        let tasks = tasksByCustomer[chat.customerId] ?? []
        let orders = (ordersByCustomer[chat.customerId] ?? []).sorted { $0.placedAt > $1.placedAt }
        let acts = activitiesByCustomer[chat.customerId] ?? []
        return CustomerDetailProfile(
            chat: chat,
            notes: notesByChat[chatId] ?? "",
            countryLabel: countryByChat[chatId] ?? "美国 · EST",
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
            let tasks = tasksByCustomer[chat.customerId] ?? []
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
        guard let idx = directChats.firstIndex(where: { $0.chatId == chatId }) else { return }
        let c = directChats[idx]
        if c.engagement == "closed" {
            reopenEngagement(chatId: chatId)
        }
        let task = FollowupTask(
            id: "t_\(UUID().uuidString.prefix(8))",
            customerId: c.customerId,
            title: title,
            due: dueIso,
            done: false,
            priority: priority
        )
        tasksByCustomer[c.customerId, default: []].append(task)
        logActivity(customerId: c.customerId, category: "followup", text: "安排跟进：\(title)（提醒：\(DesktopDateHelper.shortDueLabel(dueIso))）")
    }

    /// Desktop snooze: if customer already has a pending task, postpone it; otherwise create one.
    func snoozeFollowup(chatId: String, dueIso: String, title: String) {
        guard let c = chat(by: chatId), !c.isGroup else { return }
        let pending = (tasksByCustomer[c.customerId] ?? []).filter { !$0.done }
        if let first = pending.first,
           let idx = tasksByCustomer[c.customerId]?.firstIndex(where: { $0.id == first.id }) {
            tasksByCustomer[c.customerId]?[idx].due = dueIso
            if !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                tasksByCustomer[c.customerId]?[idx].title = title
            }
            logActivity(customerId: c.customerId, category: "followup", text: "顺延跟进至 \(DesktopDateHelper.shortDueLabel(dueIso))：\(tasksByCustomer[c.customerId]?[idx].title ?? title)")
        } else {
            scheduleFollowup(chatId: chatId, title: title.isEmpty ? "跟进客户最新反馈" : title, dueIso: dueIso)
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
        guard let idx = directChats.firstIndex(where: { $0.chatId == chatId }) else { return }
        let cid = directChats[idx].customerId
        let nowIso = DesktopDateHelper.isoString(Date())

        if let tidx = tasksByCustomer[cid]?.firstIndex(where: { $0.id == taskId }) {
            tasksByCustomer[cid]?[tidx].done = true
            tasksByCustomer[cid]?[tidx].outcome = outcomeNote.isEmpty ? outcome : "\(outcome) · \(outcomeNote)"
            tasksByCustomer[cid]?[tidx].completedAt = nowIso
            let title = tasksByCustomer[cid]?[tidx].title ?? "跟进事项"
            logActivity(customerId: cid, category: "followup", text: "完成跟进「\(title)」· 结果：\(outcome)\(outcomeNote.isEmpty ? "" : "（\(outcomeNote)）")")
        }

        if let updatedTags {
            directChats[idx].tags = updatedTags
        }

        if nextAction == "close" {
            closeEngagement(chatId: chatId, reason: closeReason.isEmpty ? outcome : closeReason, syncStatus: syncCustomerStatus, updatedTags: nil)
        } else {
            let tTitle = nextTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "跟进客户最新反馈" : nextTitle
            let due = nextDueIso.isEmpty ? DesktopDateHelper.isoString(Date().addingTimeInterval(48 * 3600)) : nextDueIso
            scheduleFollowup(chatId: chatId, title: tTitle, dueIso: due, priority: nextPriority)
        }
    }

    func reopenTask(chatId: String, taskId: String) {
        guard let c = chat(by: chatId) else { return }
        if c.engagement == "closed" {
            reopenEngagement(chatId: chatId)
        }
        if let idx = tasksByCustomer[c.customerId]?.firstIndex(where: { $0.id == taskId }) {
            tasksByCustomer[c.customerId]?[idx].done = false
            let title = tasksByCustomer[c.customerId]?[idx].title ?? ""
            logActivity(customerId: c.customerId, category: "followup", text: "重新打开跟进待办：\(title)")
        }
    }

    /// 1:1 Desktop `lcCloseEngagement(c, reason)`
    func closeEngagement(chatId: String, reason: String, syncStatus: String? = nil, updatedTags: [String]? = nil) {
        guard let idx = directChats.firstIndex(where: { $0.chatId == chatId }) else { return }
        let cid = directChats[idx].customerId
        let nowIso = DesktopDateHelper.isoString(Date())
        directChats[idx].engagement = "closed"
        directChats[idx].closedReason = reason
        directChats[idx].closedAt = nowIso
        directChats[idx].recontactAckAt = 0
        directChats[idx].unread = 0
        if let updatedTags { directChats[idx].tags = updatedTags }
        if let syncStatus, !syncStatus.isEmpty { directChats[idx].status = syncStatus }

        if var list = tasksByCustomer[cid] {
            for i in list.indices where !list[i].done {
                list[i].done = true
                list[i].outcome = "随结束跟进自动结清"
                list[i].completedAt = nowIso
            }
            tasksByCustomer[cid] = list
        }
        logActivity(customerId: cid, category: "followup", text: "结束跟进 · \(reason)")
    }

    /// 1:1 Desktop `lcReopenEngagement(c)`
    func reopenEngagement(chatId: String) {
        guard let idx = directChats.firstIndex(where: { $0.chatId == chatId }),
              directChats[idx].engagement == "closed" else { return }
        let prevReason = directChats[idx].closedReason
        directChats[idx].engagement = "open"
        directChats[idx].reactivatedCount += 1
        directChats[idx].unread = 0
        directChats[idx].recontactAckAt = 0
        logActivity(customerId: directChats[idx].customerId, category: "followup", text: "重新跟进（第 \(directChats[idx].reactivatedCount) 次）· 此前结束原因：\(prevReason.isEmpty ? "未记录" : prevReason)")
    }

    func removeClosedRecord(chatId: String) {
        guard let idx = directChats.firstIndex(where: { $0.chatId == chatId }),
              directChats[idx].engagement == "closed" else { return }
        directChats[idx].engagement = "open"
        directChats[idx].closedReason = ""
        directChats[idx].closedAt = ""
        directChats[idx].recontactAckAt = 0
        logActivity(customerId: directChats[idx].customerId, category: "followup", text: "移出已结束跟进列表")
    }

    /// 1:1 Desktop `lcAckReply`: 无需回复 — clears awaiting/recontact alert until customer writes again.
    func acknowledgeNoReplyNeeded(chatId: String) {
        guard let idx = directChats.firstIndex(where: { $0.chatId == chatId }) else { return }
        let nowMs = max(Int64(Date().timeIntervalSince1970 * 1000), lastInboundAtMs(for: chatId) ?? 0)
        directChats[idx].unread = 0
        directChats[idx].recontactAckAt = nowMs
        logActivity(customerId: directChats[idx].customerId, category: "followup", text: "标记「无需回复」（客户下次来信自动恢复提醒）")
    }

    // MARK: - Order Tracking Mutations (1:1 PRODUCT.md #10)

    func addOrder(chatId: String, number: String, placedAtIso: String) {
        guard let c = chat(by: chatId), !c.isGroup else { return }
        let clean = number.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        let order = CustomerOrder(id: "ord_\(UUID().uuidString.prefix(8))", number: clean, placedAt: placedAtIso, shipping: .pending)
        ordersByCustomer[c.customerId, default: []].insert(order, at: 0)
        logActivity(customerId: c.customerId, category: "order", text: "登记订单 \(clean)（待发货）")
    }

    func updateOrderShipping(chatId: String, orderId: String, nextStatus: OrderShippingStatus) {
        guard let c = chat(by: chatId),
              let idx = ordersByCustomer[c.customerId]?.firstIndex(where: { $0.id == orderId }) else { return }
        let nowIso = DesktopDateHelper.isoString(Date())
        ordersByCustomer[c.customerId]?[idx].shipping = nextStatus
        ordersByCustomer[c.customerId]?[idx].history.append(OrderHistoryEntry(shipping: nextStatus, at: nowIso))
        let num = ordersByCustomer[c.customerId]?[idx].number ?? ""
        logActivity(customerId: c.customerId, category: "order", text: "订单 \(num) 状态更新为「\(nextStatus.label)」")
    }

    func undoOrderStep(chatId: String, orderId: String) {
        guard let c = chat(by: chatId),
              let idx = ordersByCustomer[c.customerId]?.firstIndex(where: { $0.id == orderId }),
              let hist = ordersByCustomer[c.customerId]?[idx].history, hist.count > 1 else { return }
        ordersByCustomer[c.customerId]?[idx].history.removeLast()
        if let prev = ordersByCustomer[c.customerId]?[idx].history.last {
            ordersByCustomer[c.customerId]?[idx].shipping = prev.shipping
            let num = ordersByCustomer[c.customerId]?[idx].number ?? ""
            logActivity(customerId: c.customerId, category: "order", text: "订单 \(num) 撤销上一步，恢复为「\(prev.shipping.label)」")
        }
    }

    func removeOrder(chatId: String, orderId: String) {
        guard let c = chat(by: chatId),
              let idx = ordersByCustomer[c.customerId]?.firstIndex(where: { $0.id == orderId }) else { return }
        let num = ordersByCustomer[c.customerId]?[idx].number ?? ""
        ordersByCustomer[c.customerId]?.remove(at: idx)
        logActivity(customerId: c.customerId, category: "order", text: "删除登记订单 \(num)")
    }

    // MARK: - Tags, Chat Groups, Chat Flags, Archive Records

    @discardableResult
    func createChatGroup(name: String, color: String) -> ChatGroupDef {
        let clean = String(name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(30))
        if let existing = chatGroups.first(where: { $0.name.lowercased() == clean.lowercased() }) {
            return existing
        }
        let g = ChatGroupDef(id: "cg_\(UUID().uuidString.prefix(6))", name: clean, color: color)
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
        for i in directChats.indices where set.contains(directChats[i].chatId) {
            directChats[i].groups = groupIds
        }
    }

    @discardableResult
    func createTag(name: String, color: String, groupName: String = "我的标签") -> CustomerTagDef {
        let clean = String(name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(30))
        if let existing = tagDefs.first(where: { $0.name.lowercased() == clean.lowercased() }) {
            return existing
        }
        let t = CustomerTagDef(id: "tag_\(UUID().uuidString.prefix(6))", name: clean, color: color, groupName: groupName, shared: false)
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
        for i in directChats.indices where set.contains(directChats[i].chatId) {
            directChats[i].tags = tagIds
            logActivity(customerId: directChats[i].customerId, category: "profile", text: "更新客户标签（共 \(tagIds.count) 个）")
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
        if let idx = directChats.firstIndex(where: { $0.chatId == chatId }) {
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
                notesByChat[chatId] = notes
                logActivity(customerId: directChats[idx].customerId, category: "profile", text: "保存客户沟通备注")
            }
        } else if let idx = groupChats.firstIndex(where: { $0.chatId == chatId }), let name, !name.isEmpty {
            groupChats[idx].name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }

    func archiveChatSnapshot(chatId: String, reason: String) {
        guard let c = chat(by: chatId) else { return }
        let msgs = messagesByChat[chatId] ?? []
        let rec = ArchivedChatRecord(
            id: "rec_\(UUID().uuidString.prefix(8))",
            chatId: chatId,
            customerId: c.customerId,
            customerName: c.name,
            reason: reason,
            by: snapshotDisplayName,
            archivedAt: DesktopDateHelper.isoString(Date()),
            messageCount: msgs.count,
            messages: msgs
        )
        archivedRecords.insert(rec, at: 0)
        logActivity(customerId: c.customerId, category: "archive", text: "移入聊天记录（\(msgs.count) 条消息）· 原因：\(reason)")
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
        let acc = chat(by: chatId)?.account ?? waAccounts.first?.account ?? "wa_main"
        let msg = ChatMessage(
            id: "m_\(UUID().uuidString.prefix(8))",
            waId: "wa_\(UUID().uuidString.prefix(8))",
            chatId: chatId,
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
            at: DesktopDateHelper.isoString(Date())
        )
        messagesByChat[chatId, default: []].append(msg)
        let preview = text.isEmpty ? (media?.kind == "image" ? "[图片]" : "[文件]") : text
        mutateChat(chatId) {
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
        guard var list = messagesByChat[chatId],
              let idx = list.firstIndex(where: { $0.id == messageId }) else { return }
        if let existing = list[idx].reactions.firstIndex(of: emoji) {
            list[idx].reactions.remove(at: existing)
        } else {
            list[idx].reactions.append(emoji)
        }
        messagesByChat[chatId] = list
    }

    func toggleMessageStarred(chatId: String, messageIds: [String]) {
        guard var list = messagesByChat[chatId] else { return }
        let set = Set(messageIds)
        let targets = list.filter { set.contains($0.id) && $0.status != "revoked" }
        let nextVal = !targets.allSatisfy(\.starred)
        for i in list.indices where set.contains(list[i].id) && list[i].status != "revoked" {
            list[i].starred = nextVal
        }
        messagesByChat[chatId] = list
    }

    func editMessage(chatId: String, messageId: String, newText: String) {
        guard var list = messagesByChat[chatId],
              let idx = list.firstIndex(where: { $0.id == messageId }) else { return }
        list[idx].text = newText
        list[idx].edited = true
        messagesByChat[chatId] = list
        if idx == list.count - 1 {
            mutateChat(chatId) { $0.lastMessageText = newText }
        }
    }

    func deleteMessages(chatId: String, messageIds: [String], everyone: Bool) {
        guard var list = messagesByChat[chatId] else { return }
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
        messagesByChat[chatId] = list
        if let last = list.last {
            mutateChat(chatId) {
                $0.lastMessageText = last.text
                $0.lastMessageSide = last.side
                $0.lastMessageStatus = last.status
            }
        }
    }

    func forwardMessages(fromChatId: String, messageIds: [String], toChatIds: [String]) {
        let originals = (messagesByChat[fromChatId] ?? []).filter { messageIds.contains($0.id) && $0.status != "revoked" }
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
        guard var list = messagesByChat[chatId],
              let idx = list.firstIndex(where: { $0.id == messageId }) else { return "" }
        let transcript = list[idx].text.isEmpty
            ? "语音转写：请帮我确认这批货的运费和到货时间，确认好我今天付款。"
            : list[idx].text
        list[idx].text = transcript
        if list[idx].translation.isEmpty {
            list[idx].translation = "客户确认运费与交期，满意后今天付款。"
        }
        messagesByChat[chatId] = list
        return transcript
    }

    func translateSingleMessage(chatId: String, messageId: String) -> String {
        guard var list = messagesByChat[chatId],
              let idx = list.firstIndex(where: { $0.id == messageId }) else { return "" }
        if !list[idx].translation.isEmpty { return list[idx].translation }
        let translated = "[译文] \(list[idx].text)"
        list[idx].translation = translated
        list[idx].translatedTo = "zh"
        messagesByChat[chatId] = list
        return translated
    }

    func startNewCustomerChat(
        phone: String,
        name: String,
        accountId: String,
        language: String,
        country: String,
        source: String,
        demand: String
    ) -> ChatSummary {
        let digits = phone.filter(\.isNumber)
        let chatId = "\(digits)@c.us"
        if let existing = directChats.first(where: { $0.chatId == chatId || $0.phone.filter(\.isNumber) == digits }) {
            return existing
        }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let displayName = name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? phone : name.trimmingCharacters(in: .whitespacesAndNewlines)
        let newChat = ChatSummary(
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
        countryByChat[chatId] = country
        if !demand.isEmpty { notesByChat[chatId] = "初步需求：\(demand)" }
        messagesByChat[chatId] = []
        logActivity(customerId: newChat.customerId, category: "profile", text: "新建客户档案（来源：\(source)）")
        return newChat
    }

    func checkNumber(phone: String) -> NumberCheckResult {
        let digits = phone.filter(\.isNumber)
        let ok = digits.count >= 7
        return NumberCheckResult(
            phone: phone,
            registered: ok,
            chatId: "\(digits)@c.us",
            displayName: ok ? "WhatsApp 已验证用户" : ""
        )
    }

    func groupInfo(for chatId: String) -> GroupInfoDetail {
        let chat = groupChats.first(where: { $0.chatId == chatId })
        var seen = Set<String>()
        var members: [GroupMemberItem] = [
            GroupMemberItem(id: "me", name: "\(snapshotDisplayName)（我）", phone: "", role: "admin"),
        ]
        for msg in messagesByChat[chatId] ?? [] where msg.side == "in" {
            let key = !msg.senderPhone.isEmpty ? msg.senderPhone : msg.senderName
            if !key.isEmpty && !seen.contains(key) {
                seen.insert(key)
                members.append(GroupMemberItem(
                    id: "gm_\(seen.count)",
                    name: msg.senderName.isEmpty ? "+\(msg.senderPhone)" : msg.senderName,
                    phone: msg.senderPhone.isEmpty ? "" : "+\(msg.senderPhone)",
                    role: seen.count == 1 ? "superadmin" : "member"
                ))
            }
        }
        return GroupInfoDetail(
            chatId: chatId,
            subject: chat?.name ?? "WhatsApp 群聊",
            description: "WA Desk 群聊协同通道 · 支持收发与实时翻译",
            participantCount: max(members.count, 3),
            members: members
        )
    }

    // MARK: - Outbound Translation & AI Ghost Candidates (1:1 fidelity-ai.js)

    func resolvePersona(for chat: ChatSummary) -> AIPersonaItem? {
        if chat.aiPersona == "none" { return nil }
        if !chat.aiPersona.isEmpty, let exact = personas.first(where: { $0.id == chat.aiPersona }) { return exact }
        if let accDef = accountDefaultPersonas[chat.account] {
            if accDef == "none" { return nil }
            if let hit = personas.first(where: { $0.id == accDef }) { return hit }
        }
        return personas.first(where: { $0.id == subsiteDefaultPersonaId }) ?? personas.first
    }

    func translateDraftForPreview(sourceText: String, targetLanguage: String) -> OutboundTranslationPreview {
        let clean = sourceText.trimmingCharacters(in: .whitespacesAndNewlines)
        let isSpanish = targetLanguage.contains("西")
        let isPortuguese = targetLanguage.contains("葡")
        let foreign: String
        if isSpanish {
            if clean.contains("免邮") || clean.contains("运费") {
                foreign = "¡Hola! Sí, para pedidos de $380 o más el envío express es totalmente gratis con número de rastreo incluido."
            } else if clean.contains("现货") || clean.contains("发货") {
                foreign = "¡Sí, tenemos inventario disponible ahora mismo! Podemos despachar tu pedido mañana con seguimiento en línea."
            } else {
                foreign = "Hola, gracias por escribirnos. \(clean) — quedo atento para ayudarte con los detalles."
            }
        } else if isPortuguese {
            foreign = "Olá! Temos estoque pronto para envio imediato. Me avise a quantidade desejada para confirmar o melhor valor."
        } else {
            if clean.contains("免邮") || clean.contains("运费") {
                foreign = "Hi! Yes — orders over $380 qualify for complimentary express shipping with full tracking included."
            } else if clean.contains("现货") || clean.contains("发货") || clean.contains("单号") {
                foreign = "Yes, we have fresh stock ready to ship! Once confirmed, we'll dispatch within 24 hours and send your tracking number right away."
            } else if clean.contains("报价") || clean.contains("价格") {
                foreign = "Here is our direct pricing for you — let me know which quantity works best and I'll lock in the best rate."
            } else {
                foreign = "Hi! Thanks for getting back to me. \(clean) — please let me know if you'd like to move forward."
            }
        }
        return OutboundTranslationPreview(
            sourceText: clean,
            targetLanguage: targetLanguage,
            foreignText: foreign,
            backTranslation: clean,
            originLabel: "发送保护 · 译为\(targetLanguage)"
        )
    }

    func generateAIGhostBatch(chat: ChatSummary, instruction: String, personaId: String, repName: String) -> AIGhostBatch {
        let targetLang = chat.effectiveTargetLanguage ?? "英语"
        let isSpanish = targetLang.contains("西")
        let persona = personaId == "none" ? nil : personas.first(where: { $0.id == personaId })
        let sign = repName.trimmingCharacters(in: .whitespacesAndNewlines)
        let intro = sign.isEmpty ? "" : (isSpanish ? " Soy \(sign)." : " This is \(sign).")
        let customerFirst = chat.name.split(separator: " ").first.map(String.init) ?? ""
        let greetEs = customerFirst.isEmpty || customerFirst.first?.isNumber == true ? "¡Hola!" : "¡Hola \(customerFirst)!"
        let greetEn = customerFirst.isEmpty || customerFirst.first?.isNumber == true ? "Hi there!" : "Hi \(customerFirst)!"

        let analysis = "客户当前处于高意向咨询窗口（\(chat.source)），建议先直接回应核心关切再温和给出下一步确认，避免长篇推销感；按「\(persona?.name ?? "自然沟通")」生成 3 条区分度方案。"
        let opts: [AIGhostOption]
        if isSpanish {
            opts = [
                AIGhostOption(
                    id: "opt_0", label: "自然推进（推荐）",
                    text: "\(greetEs)\(intro) Sí, tenemos stock listo hoy y si llegas a $380 te incluyo el envío express gratis. ¿Te preparo el enlace para 2 kits?",
                    aiText: "\(greetEs)\(intro) Sí, tenemos stock listo hoy y si llegas a $380 te incluyo el envío express gratis. ¿Te preparo el enlace para 2 kits?",
                    preview: "你好！今天有现货，满 $380 包免费快递。要帮你准备好 2 套的下单链接吗？"
                ),
                AIGhostOption(
                    id: "opt_1", label: "简短轻触达",
                    text: "\(greetEs) Con 2 kits ya calificas para envío gratis a tu dirección. ¿Deseas que reservemos tu paquete hoy?",
                    aiText: "\(greetEs) Con 2 kits ya calificas para envío gratis a tu dirección. ¿Deseas que reservemos tu paquete hoy?",
                    preview: "你好！订 2 套就满足免邮条件了，需要今天先帮你留货吗？"
                ),
                AIGhostOption(
                    id: "opt_2", label: "品质背书 + 促单",
                    text: "\(greetEs)\(intro) Este lote viene con reporte COA recién verificado y envío discreto con rastreo. Confírmame la cantidad y salimos hoy mismo.",
                    aiText: "\(greetEs)\(intro) Este lote viene con reporte COA recién verificado y envío discreto con rastreo. Confírmame la cantidad y salimos hoy mismo.",
                    preview: "你好！本批次带最新 COA 检测报告并支持隐私追踪发货，确认数量今天就能安排。"
                ),
            ]
        } else {
            opts = [
                AIGhostOption(
                    id: "opt_0", label: "温和推进（推荐）",
                    text: "\(greetEn)\(intro) Yes, we have fresh stock ready right now — and orders over $380 include complimentary express shipping with tracking. Would you like me to set up your order today?",
                    aiText: "\(greetEn)\(intro) Yes, we have fresh stock ready right now — and orders over $380 include complimentary express shipping with tracking. Would you like me to set up your order today?",
                    preview: "嗨！目前都有新鲜现货，满 $380 免费升级带追踪的快递。需要我今天帮您安排订单吗？"
                ),
                AIGhostOption(
                    id: "opt_1", label: "简短防打扰",
                    text: "\(greetEn) Just a quick update — everything is in stock and ready to ship within 24h. Let me know what quantity you'd like!",
                    aiText: "\(greetEn) Just a quick update — everything is in stock and ready to ship within 24h. Let me know what quantity you'd like!",
                    preview: "简单同步一下——都有现货，24 小时内可发，告诉我您需要的数量就行！"
                ),
                AIGhostOption(
                    id: "opt_2", label: "打消顾虑 + 锁单",
                    text: "\(greetEn)\(intro) Every batch is third-party lab tested (happy to share the COA photo anytime) and shipped discreetly with tracking. Want me to reserve a kit for you?",
                    aiText: "\(greetEn)\(intro) Every batch is third-party lab tested (happy to share the COA photo anytime) and shipped discreetly with tracking. Want me to reserve a kit for you?",
                    preview: "嗨！每批都经过第三方检测（随时可发 COA 图）且隐私带单号发出，需要为您先留一套吗？"
                ),
            ]
        }

        return AIGhostBatch(
            id: UUID(),
            chatId: chat.chatId,
            loading: false,
            error: "",
            personaId: personaId,
            personaName: persona?.name ?? "",
            targetLang: targetLang,
            instruction: instruction,
            analysis: analysis,
            options: opts,
            selectedIndex: 0,
            editing: false,
            editPending: false,
            sending: false,
            hasNewInbound: false
        )
    }

    func applyAIGhostQuickEdit(option: AIGhostOption, how: String) -> AIGhostOption {
        let clean = how.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return option }
        var next = option
        if clean.contains("短") || clean.contains("精简") {
            let parts = option.text.split(separator: ".").map(String.init)
            next.text = (parts.first ?? option.text).trimmingCharacters(in: .whitespacesAndNewlines) + "."
            next.preview = "（已按「\(clean)」精简）\(option.preview)"
        } else {
            next.text = "\(option.text) (\(clean))"
            next.preview = "（已按「\(clean)」微调）\(option.preview)"
        }
        next.zhStale = false
        next.editHow = ""
        return next
    }

    func simulateIncomingMessage() -> InAppPushBanner {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        // Prefer a closed customer so user can immediately see "复联待处理" light up!
        let targetIdx = directChats.firstIndex(where: { $0.engagement == "closed" && !$0.archived })
            ?? directChats.firstIndex(where: { !$0.archived })
        guard let idx = targetIdx else {
            return InAppPushBanner(chatId: "", isGroup: false, title: "新客户消息", body: "Hi! Are you available?")
        }
        let target = directChats[idx]
        let isSpanish = target.effectiveTargetLanguage?.contains("西") == true
        let body = isSpanish
            ? "Hola! Ya estoy listo para pagar, ¿me mandas el enlace ahora?"
            : "Hi! I'm ready to confirm the order now — can you send the payment details?"
        let zh = isSpanish
            ? "你好！我准备好付款了，现在把链接发给我吧？"
            : "你好！我现在准备确认下单了，可以把付款信息发我吗？"

        let msg = ChatMessage(
            id: "m_push_\(UUID().uuidString.prefix(6))",
            waId: "wa_push_\(UUID().uuidString.prefix(6))",
            chatId: target.chatId,
            account: target.account,
            side: "in",
            type: "text",
            text: body,
            translation: zh,
            translatedTo: "zh",
            senderName: target.name,
            senderPhone: target.phone,
            quotedId: "",
            quotedText: "",
            status: "read",
            hasMedia: false,
            media: nil,
            timestampMs: nowMs,
            at: DesktopDateHelper.isoString(Date())
        )
        messagesByChat[target.chatId, default: []].append(msg)
        directChats[idx].unread += 1
        directChats[idx].lastMessageText = body
        directChats[idx].lastMessageSide = "in"
        directChats[idx].lastMessageStatus = ""
        directChats[idx].lastMessageAt = nowMs

        let suffix = directChats[idx].engagement == "closed" ? "【复联待处理】" : ""
        return InAppPushBanner(
            chatId: target.chatId,
            isGroup: false,
            title: "\(target.name) \(suffix)",
            body: "\(body)\n译：\(zh)"
        )
    }

    // MARK: - Internal Helpers

    private func filterAndSort(_ list: [ChatSummary], search: String, accountFilter: String) -> [ChatSummary] {
        let q = search.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let filtered = list.filter { chat in
            if accountFilter != "all" && !accountFilter.isEmpty && chat.account != accountFilter {
                return false
            }
            guard !q.isEmpty else { return true }
            if chat.name.lowercased().contains(q)
                || chat.phone.lowercased().contains(q)
                || chat.lastMessageText.lowercased().contains(q)
                || chat.tags.contains(where: { tagName(for: $0).lowercased().contains(q) }) {
                return true
            }
            // Match desktop: search inside message history too!
            return (messagesByChat[chat.chatId] ?? []).contains {
                $0.text.lowercased().contains(q) || $0.translation.lowercased().contains(q)
            }
        }
        return filtered.sorted { a, b in
            if a.pinned != b.pinned { return a.pinned }
            return a.lastMessageAt > b.lastMessageAt
        }
    }

    private func mutateChat(_ chatId: String, _ mutation: (inout ChatSummary) -> Void) {
        if let idx = directChats.firstIndex(where: { $0.chatId == chatId }) {
            mutation(&directChats[idx])
        } else if let idx = groupChats.firstIndex(where: { $0.chatId == chatId }) {
            mutation(&groupChats[idx])
        }
    }
}
