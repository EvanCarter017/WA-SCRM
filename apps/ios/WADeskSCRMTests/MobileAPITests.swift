import AVFoundation
import UIKit
import XCTest
@testable import WADeskSCRM

private final class RefreshStubURLProtocol: URLProtocol, @unchecked Sendable {
    private static let lock = NSLock()
    private nonisolated(unsafe) static var _requestCount = 0

    static var requestCount: Int {
        get { lock.withLock { _requestCount } }
        set { lock.withLock { _requestCount = newValue } }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        Self.lock.withLock { Self._requestCount += 1 }
        let tab = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?
            .queryItems?.first(where: { $0.name == "tab" })?.value ?? "all"
        let chatsJSON: String
        if tab == "all" {
            chatsJSON = """
            [{"chatId":"17192106637@c.us","customerId":"c1","account":"acc1","name":"Aarron","phone":"+17192106637","isGroup":false,"unread":1,"pinned":true,"star":false,"muted":false,"archived":false,"tags":[],"groups":[],"tier":"S","status":"converted","source":"Facebook","lastMessageText":"Hello","lastMessageSide":"in","lastMessageAt":1734700005000,"avatarUrl":""}]
            """
        } else {
            chatsJSON = "[]"
        }
        let body = """
        {"site":"mango","tab":"\(tab)","total":\(tab == "all" ? 1 : 0),"directUnreadCount":1,"groupUnreadCount":0,"docVersion":2,"lastEventSeq":10,"accounts":[{"account":"acc1","name":"VialCove","phone":"+13032461035","state":"online","restricted":false}],"chats":\(chatsJSON)}
        """
        let resp = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

final class MobileAPITests: XCTestCase {
    func testHexTokenEncoding() {
        let bytes = Data([0xde, 0xad, 0xbe, 0xef, 0x01, 0x23])
        XCTAssertEqual(PushPayloadParser.hexToken(from: bytes), "deadbeef0123")
    }

    func testPushDeepLinkChatExtraction() {
        let payload: [AnyHashable: Any] = [
            "aps": ["alert": ["title": "Alice", "body": "Hi"]],
            "chatId": "15551234567@c.us",
            "site": "yang",
        ]
        XCTAssertEqual(PushPayloadParser.extractChatId(from: payload), "15551234567@c.us")
        XCTAssertNil(PushPayloadParser.extractChatId(from: ["aps": [:]]))
    }

    func testChatListDecodingWithDesktopDefaults() throws {
        let json = """
        {
          "site": "yang",
          "tab": "all",
          "total": 1,
          "directUnreadCount": 3,
          "groupUnreadCount": 1,
          "docVersion": 12,
          "lastEventSeq": 450,
          "chats": [
            {
              "chatId": "15551234567@c.us",
              "customerId": "c1",
              "account": "wa1",
              "name": "Alice",
              "phone": "+15551234567",
              "isGroup": false,
              "unread": 3,
              "pinned": true,
              "star": true,
              "muted": false,
              "archived": false,
              "tags": ["VIP"],
              "tier": "A",
              "status": "organic",
              "engagement": "open",
              "lastMessageText": "Hello",
              "lastMessageSide": "in",
              "lastMessageAt": 1734700000000,
              "avatarUrl": "/api/wa/avatar?account=wa1&chat=15551234567%40c.us"
            }
          ]
        }
        """
        let decoded = try JSONDecoder().decode(ChatListResponse.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.site, "yang")
        XCTAssertEqual(decoded.directUnreadCount, 3)
        XCTAssertEqual(decoded.chats.count, 1)
        XCTAssertTrue(decoded.chats[0].star)
        XCTAssertEqual(decoded.chats[0].effectiveTargetLanguage, "英语")
    }

    func testSendGuardRulesMatchDesktop() {
        // Neutral text passes straight through
        XCTAssertTrue(SendGuardRules.isNeutral("ok!"))
        XCTAssertTrue(SendGuardRules.isNeutral("123456"))
        XCTAssertTrue(SendGuardRules.isNeutral("https://scrm.lunhuiyan.com"))

        // Chinese intercepted when sendGuard ON & target language set
        XCTAssertTrue(SendGuardRules.requiresTranslationBeforeSend(
            text: "现货都有，明天发货",
            sendGuardEnabled: true,
            targetLanguage: "英语",
            existingPreviewSource: nil
        ))

        // Stage 2: once preview matches exact source draft, allow sending
        XCTAssertFalse(SendGuardRules.requiresTranslationBeforeSend(
            text: "现货都有，明天发货",
            sendGuardEnabled: true,
            targetLanguage: "英语",
            existingPreviewSource: "现货都有，明天发货"
        ))

        // SendGuard OFF -> never intercepts
        XCTAssertFalse(SendGuardRules.requiresTranslationBeforeSend(
            text: "现货都有，明天发货",
            sendGuardEnabled: false,
            targetLanguage: "英语",
            existingPreviewSource: nil
        ))

        // Target language "none" -> never intercepts
        XCTAssertFalse(SendGuardRules.requiresTranslationBeforeSend(
            text: "现货都有，明天发货",
            sendGuardEnabled: true,
            targetLanguage: nil,
            existingPreviewSource: nil
        ))
    }

    @MainActor
    func testDesktopFollowupClosedLoopAndRecontact() {
        let store = MockWorkspaceStore()
        // Fresh store MUST start 100% empty (zero hardcoded demo accounts, chats, tags, scripts, or materials)
        XCTAssertTrue(store.waAccounts.isEmpty)
        XCTAssertTrue(store.tagDefs.isEmpty)
        XCTAssertTrue(store.chatGroups.isEmpty)
        XCTAssertTrue(store.quickScripts.isEmpty)
        XCTAssertTrue(store.materialAssets.isEmpty)
        XCTAssertTrue(store.listDirect().isEmpty)
        XCTAssertTrue(store.listGroups().isEmpty)

        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let isoClosed = DesktopDateHelper.isoString(Date().addingTimeInterval(-48 * 3600))
        let isoTomorrow = DesktopDateHelper.isoString(Date().addingTimeInterval(24 * 3600))
        let sofia = ChatSummary(
            chatId: "17875551234@c.us", customerId: "c_sofia", account: "acc_1",
            name: "Sofia", phone: "+17875551234", isGroup: false, unread: 1, pinned: true, star: true,
            muted: false, archived: false, tags: ["tag_1"], tier: "S", status: "converted",
            engagement: "open", lastMessageText: "Hola", lastMessageSide: "in", lastMessageAt: nowMs, avatarUrl: ""
        )
        let elena = ChatSummary(
            chatId: "14075556611@c.us", customerId: "c_elena", account: "acc_1",
            name: "Elena", phone: "+14075556611", isGroup: false, unread: 1, pinned: false, star: false,
            muted: false, archived: false, tags: [], tier: "B", status: "abandoned",
            engagement: "closed", closedReason: "暂无采购计划", closedAt: isoClosed,
            lastMessageText: "Ready now", lastMessageSide: "in", lastMessageAt: nowMs - 1000, avatarUrl: ""
        )
        let grp = ChatSummary(
            chatId: "120363044118822@g.us", customerId: "g_1", account: "acc_1",
            name: "Ops Group", phone: "", isGroup: true, unread: 0, pinned: false, muted: false,
            archived: false, tags: [], tier: "", status: "",
            lastMessageText: "Done", lastMessageSide: "in", lastMessageAt: nowMs, avatarUrl: ""
        )
        store.hydrateOnlineChats(direct: [sofia, elena], groups: [grp])
        store.hydrateOnlineCRM(
            tags: [CustomerTagDef(id: "tag_1", name: "已收货", color: "crimson")],
            chatGroups: [],
            tasksByCustomer: ["c_sofia": [FollowupTask(id: "t1", customerId: "c_sofia", title: "跟进报价", due: isoTomorrow, done: false)]],
            ordersByCustomer: [:],
            activitiesByCustomer: [:],
            personas: [],
            defaultPersonaId: "",
            repNamesByAccount: [:],
            notesByChat: [:],
            countryByChat: [:]
        )

        // 1. Direct & Group chats remain strictly separated, and tag ID resolves cleanly
        XCTAssertEqual(store.listDirect().count, 2)
        XCTAssertEqual(store.listGroups().count, 1)
        XCTAssertEqual(store.tagName(for: "tag_1"), "已收货")

        // 2. Closed customer Elena who wrote back MUST show recontact ("复联待处理")
        XCTAssertEqual(store.health(for: elena).primary, .recontact)

        // 3. Desktop `无需回复` clears recontact until next inbound
        store.acknowledgeNoReplyNeeded(chatId: elena.chatId)
        let elenaAcked = store.chat(by: elena.chatId)!
        XCTAssertEqual(store.health(for: elenaAcked).primary, .closed)

        // 4. Mandatory 2-choice task completion: "next" branch creates a new follow-up
        store.completeTaskWithLoop(
            chatId: sofia.chatId,
            taskId: "t1",
            outcome: "客户已积极回复推进",
            outcomeNote: "确认 2 套价格",
            updatedTags: nil,
            nextAction: "next",
            nextTitle: "明天跟进付款链接",
            nextDueIso: isoTomorrow
        )
        let updatedSofiaTasks = store.customerProfile(for: sofia.chatId)!.tasks
        XCTAssertTrue(updatedSofiaTasks.contains(where: { $0.id == "t1" && $0.done }))
        XCTAssertTrue(updatedSofiaTasks.contains(where: { !$0.done && $0.title == "明天跟进付款链接" }))

        // 5. Mandatory 2-choice task completion: "close" branch closes engagement & settles pending tasks
        let nextTaskId = updatedSofiaTasks.first(where: { !$0.done })!.id
        store.completeTaskWithLoop(
            chatId: sofia.chatId,
            taskId: nextTaskId,
            outcome: "已确认下单",
            outcomeNote: "",
            updatedTags: nil,
            nextAction: "close",
            closeReason: "已成交下单"
        )
        let closedSofia = store.chat(by: sofia.chatId)!
        XCTAssertEqual(closedSofia.engagement, "closed")
        XCTAssertTrue(store.customerProfile(for: sofia.chatId)!.tasks.allSatisfy(\.done))
    }

    @MainActor
    func testDesktopOrderTrackingAndAccountDisplayLabel() {
        let store = MockWorkspaceStore()
        let sofia = ChatSummary(
            chatId: "17875551234@c.us", customerId: "c_sofia", account: "amwu9dkddr850",
            name: "Sofia", phone: "+17875551234", isGroup: false, unread: 0, pinned: false,
            muted: false, archived: false, tags: [], tier: "S", status: "converted",
            lastMessageText: "Hi", lastMessageSide: "in", lastMessageAt: 1000, avatarUrl: ""
        )
        store.hydrateOnlineChats(direct: [sofia], groups: [])

        // Order progression & undo (PRODUCT.md #10)
        store.addOrder(chatId: sofia.chatId, number: "PR-TEST-01", placedAtIso: DesktopDateHelper.isoString(Date()))
        let created = store.customerProfile(for: sofia.chatId)!.orders.first(where: { $0.number == "PR-TEST-01" })!
        XCTAssertEqual(created.shipping, .pending)
        XCTAssertEqual(created.reachedStepCount, 1)

        store.updateOrderShipping(chatId: sofia.chatId, orderId: created.id, nextStatus: .shipped)
        var afterShip = store.customerProfile(for: sofia.chatId)!.orders.first(where: { $0.id == created.id })!
        XCTAssertEqual(afterShip.shipping, .shipped)
        XCTAssertEqual(afterShip.reachedStepCount, 2)

        store.undoOrderStep(chatId: sofia.chatId, orderId: created.id)
        afterShip = store.customerProfile(for: sofia.chatId)!.orders.first(where: { $0.id == created.id })!
        XCTAssertEqual(afterShip.shipping, .pending)
        XCTAssertEqual(afterShip.history.count, 1)

        // Real account displayLabel distinguishes same-name accounts by phone suffix
        let acc1 = WAAccountStatus(account: "amwu9dkddr850", state: "offline", phone: "+13032461035", name: "VialCove", restricted: false)
        let acc2 = WAAccountStatus(account: "amxjdpbhprd9d", state: "online", phone: "+13142247402", name: "vialcove", restricted: false)
        XCTAssertEqual(acc1.displayLabel, "VialCove · 1035")
        XCTAssertEqual(acc2.displayLabel, "vialcove · 7402")
    }

    @MainActor
    func testWorkbenchScriptsAndMaterialsManagersCRUD() {
        let store = MockWorkspaceStore()
        store.hydrateOnlineIdentity(site: "mango", displayName: "芒果")

        // Create script group + script -> cannot delete non-empty group -> delete script -> delete empty group
        let grp = store.createScriptGroup(zone: "public", name: "测试分组")
        let scr = store.saveScript(
            zone: "public",
            groupId: grp.id,
            title: "满额免邮测试",
            foreignText: "Free shipping over $380!",
            chineseHint: "满 380 免邮",
            shortcut: "/ship380",
            pinned: true
        )
        XCTAssertEqual(scr.shortcut, "ship380")
        XCTAssertFalse(store.deleteScriptGroup(id: grp.id))

        store.recordScriptUse(id: scr.id)
        XCTAssertEqual(store.quickScripts.first(where: { $0.id == scr.id })?.useCount, 1)

        store.deleteScript(id: scr.id)
        XCTAssertTrue(store.deleteScriptGroup(id: grp.id))

        // Material group + item + empty-group guard
        let mGrp = store.createMaterialGroup(zone: store.myZoneId, name: "个人实拍")
        let mat = store.addMaterialItem(
            zone: store.myZoneId,
            groupId: mGrp.id,
            title: "打包实拍图",
            kind: "image",
            fileName: "pack.jpg",
            sizeLabel: "1.1 MB",
            caption: "Packed safely."
        )
        XCTAssertFalse(store.deleteMaterialGroup(id: mGrp.id))
        store.deleteMaterial(id: mat.id)
        XCTAssertTrue(store.deleteMaterialGroup(id: mGrp.id))
    }

    func testCommercialRankBadgeShieldGeometries() {
        let rect = CGRect(x: 0, y: 0, width: 32, height: 32)
        XCTAssertFalse(HexShieldShape().path(in: rect).isEmpty)
        XCTAssertFalse(MiniCrownShape().path(in: CGRect(x: 0, y: 0, width: 14, height: 8)).isEmpty)
        XCTAssertFalse(DiamondShieldShape().path(in: rect).isEmpty)
        XCTAssertFalse(EnterpriseShieldShape().path(in: rect).isEmpty)
        XCTAssertEqual(CustomerRankStyle.normalize("s"), "S")
        XCTAssertEqual(CustomerRankStyle.normalize(""), "D")
        XCTAssertTrue(CustomerRankStyle.commercialTitle(for: "S").contains("黑金"))
    }

    func testLocalMediaResolverDownsamplingAndCache() throws {
        LocalMediaResolver.clearImageCache()

        // Create a 640x480 test image and persist it into sandbox media directory
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: 640, height: 480))
        let raw = renderer.image { ctx in
            UIColor.systemBlue.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 640, height: 480))
        }
        let relPath = try XCTUnwrap(LocalMediaResolver.saveTemporaryPhoto(raw))
        defer {
            let fullURL = LocalMediaResolver.documentsDir.appendingPathComponent(relPath)
            try? FileManager.default.removeItem(at: fullURL)
            LocalMediaResolver.clearImageCache()
        }

        let first = try XCTUnwrap(LocalMediaResolver.loadAvatarImage(relativePath: relPath, maxPixelSize: 120))
        let maxDim = max(first.size.width * first.scale, first.size.height * first.scale)
        XCTAssertLessThanOrEqual(maxDim, 121)

        // Second call with same bucket must hit NSCache and return identical instance
        let second = try XCTUnwrap(LocalMediaResolver.loadAvatarImage(relativePath: relPath, maxPixelSize: 120))
        XCTAssertTrue(first === second)

        // Missing file path returns nil cleanly without throwing
        XCTAssertNil(LocalMediaResolver.loadAvatarImage(relativePath: "avatars/does-not-exist-999.jpg"))
    }

    func testWhatsAppReceiptStateMappingAndShapes() {
        XCTAssertEqual(WhatsAppReceiptState(rawStatus: "pending"), .pending)
        XCTAssertEqual(WhatsAppReceiptState(rawStatus: "sending"), .pending)
        XCTAssertEqual(WhatsAppReceiptState(rawStatus: "queued"), .pending)
        XCTAssertEqual(WhatsAppReceiptState(rawStatus: "sent"), .sent)
        XCTAssertEqual(WhatsAppReceiptState(rawStatus: ""), .sent)
        XCTAssertEqual(WhatsAppReceiptState(rawStatus: "delivered"), .delivered)
        XCTAssertEqual(WhatsAppReceiptState(rawStatus: "read"), .read)
        XCTAssertEqual(WhatsAppReceiptState(rawStatus: "played"), .read)
        XCTAssertEqual(WhatsAppReceiptState(rawStatus: "failed"), .failed)
        XCTAssertEqual(WhatsAppReceiptState(rawStatus: "revoked"), .hidden)

        let rect = CGRect(x: 0, y: 0, width: 16, height: 10)
        XCTAssertFalse(WhatsAppSingleTickShape().path(in: rect).isEmpty)
        XCTAssertFalse(WhatsAppDoubleTickShape().path(in: rect).isEmpty)
    }

    func testCatalogQuoteEngineDesktopParity() throws {
        let snap = CatalogSnapshot.fallbackDefault

        // 1. PR region auto-detection (787/939 area codes & es-pr language) vs US default
        XCTAssertEqual(CatalogQuoteEngine.detectRegion(phone: "+17875551234"), "PR")
        XCTAssertEqual(CatalogQuoteEngine.detectRegion(phone: "+19393907277"), "PR")
        XCTAssertEqual(CatalogQuoteEngine.detectRegion(phone: "+14178397624", language: "西语(波多黎各)"), "PR")
        XCTAssertEqual(CatalogQuoteEngine.detectRegion(phone: "+14178397624", language: "英语"), "US")

        // 2. Fold search matches TR30 regardless of dash/case & prioritizes SKU prefix
        let hits = CatalogQuoteEngine.filterProducts(snap.items, query: "tr-30")
        XCTAssertEqual(hits.first?.sku, "TR30")

        // 3. US shipping tier math ($50 -> $49, $109 -> $39, $250 -> $19, $380 -> $0 FREE)
        let usStd = try XCTUnwrap(CatalogQuoteEngine.defaultShippingRule(for: "US", in: snap))
        XCTAssertEqual(CatalogQuoteEngine.matchTierFee(tiers: usStd.tiers, subtotal: 50, fallbackFee: usStd.fee), 49)
        XCTAssertEqual(CatalogQuoteEngine.matchTierFee(tiers: usStd.tiers, subtotal: 109, fallbackFee: usStd.fee), 39)
        XCTAssertEqual(CatalogQuoteEngine.matchTierFee(tiers: usStd.tiers, subtotal: 250, fallbackFee: usStd.fee), 19)
        XCTAssertEqual(CatalogQuoteEngine.matchTierFee(tiers: usStd.tiers, subtotal: 380, fallbackFee: usStd.fee), 0)

        // PR shipping tier math ($285 -> $0 FREE)
        let prRule = try XCTUnwrap(CatalogQuoteEngine.defaultShippingRule(for: "PR", in: snap))
        XCTAssertEqual(CatalogQuoteEngine.matchTierFee(tiers: prRule.tiers, subtotal: 200, fallbackFee: prRule.fee), 22)
        XCTAssertEqual(CatalogQuoteEngine.matchTierFee(tiers: prRule.tiers, subtotal: 285, fallbackFee: prRule.fee), 0)

        // 4. 4-tier Shipping & Customs Protection
        XCTAssertEqual(CatalogQuoteEngine.protectionFee(subtotal: 120, rule: snap.protectionRule), 9.90, accuracy: 0.001)
        XCTAssertEqual(CatalogQuoteEngine.protectionFee(subtotal: 250, rule: snap.protectionRule), 14.90, accuracy: 0.001)
        XCTAssertEqual(CatalogQuoteEngine.protectionFee(subtotal: 400, rule: snap.protectionRule), 19.90, accuracy: 0.001)
        XCTAssertEqual(CatalogQuoteEngine.protectionFee(subtotal: 650, rule: snap.protectionRule), 24.90, accuracy: 0.001)

        // 5. Gift tier evaluation & gap
        let gift250 = CatalogQuoteEngine.evaluateGifts(subtotal: 250, region: "US", rules: snap.giftRules)
        XCTAssertEqual(gift250.unlocked.map(\.giftSku), ["BA10"])
        XCTAssertEqual(gift250.next?.giftSku, "CU50")
        XCTAssertEqual(gift250.gap, 130, accuracy: 0.001)

        // 6. Full desktop priceInsert() quote text formatting with FREE shipping, protection, coupon & gift
        let tr30 = try XCTUnwrap(snap.items.first(where: { $0.sku == "TR30" }))
        let rt30 = try XCTUnwrap(snap.items.first(where: { $0.sku == "RT30" }))
        let picked = [QuotePickedItem(product: tr30, qty: 2), QuotePickedItem(product: rt30, qty: 1)] // 218 + 165 = 383
        let coupons = [
            QuoteCouponDraft(name: "VIPFIRST10", mode: .amount, valueText: "10"),
            QuoteCouponDraft(name: "WELCOME5", mode: .percent, valueText: "5"),
        ]
        let text = CatalogQuoteEngine.formatQuoteText(
            items: picked,
            region: "US",
            shippingRule: usStd,
            shippingText: "0",
            protectionOn: true,
            includeGifts: true,
            coupons: coupons,
            snapshot: snap
        )
        XCTAssertTrue(text.contains("Tirzepatide TR30 (30mg*10vials): $109 x 2 = $218"))
        XCTAssertTrue(text.contains("Subtotal: $383"))
        XCTAssertTrue(text.contains("FREE ($0)"))
        XCTAssertTrue(text.contains("Shipping & Customs Protection: $19.90"))
        XCTAssertTrue(text.contains("Coupon (VIPFIRST10): -$10"))
        XCTAssertTrue(text.contains("Coupon (WELCOME5, 5% off): -$19.15"))
        XCTAssertTrue(text.contains("Free Gift Included: BA10 x1, CU50 or BC5 x1"))
        XCTAssertTrue(text.contains("Total: $373.75"))

        // 7. HTML entity unescaping from HQ categories
        XCTAssertEqual(CatalogTextHelper.decodeEntities("Anti-Aging &amp; Longevity"), "Anti-Aging & Longevity")
    }

    func testMobileWorkspaceMetaDecodingAndRemoteImageCache() throws {
        let json = """
        {
          "site": "mango",
          "docVersion": 12,
          "accounts": [{"account":"amwu9dkddr850","name":"VialCove","phone":"+13032461035","state":"offline","restricted":false}],
          "tags": [{"id":"tagmx3d111yxz8o","name":"已收货","color":"crimson","groupName":"我的标签","shared":false}],
          "chatGroups": [{"id":"g1","name":"特别关注","color":"crimson"}],
          "tasksByCustomer": {"c1":[{"id":"tk1","customerId":"c1","title":"确认付款","due":"2026-12-25","done":false,"priority":"high","outcome":"","completedAt":""}]},
          "ordersByCustomer": {},
          "activitiesByCustomer": {},
          "notesByChat": {"17873156274@c.us": "PR repeat buyer"},
          "countryByChat": {"17873156274@c.us": "PR"},
          "personas": [{"id":"p1","name":"顾问","summary":"自然","text":"prompt"}],
          "defaultPersonaId": "p1",
          "repNamesByAccount": {"amwu9dkddr850": "Jessica"}
        }
        """
        let meta = try JSONDecoder().decode(MobileAPIClient.MobileWorkspaceMeta.self, from: Data(json.utf8))
        XCTAssertEqual(meta.site, "mango")
        XCTAssertEqual(meta.accounts.first?.displayLabel, "VialCove · 1035")
        XCTAssertEqual(meta.tags.first?.name, "已收货")
        XCTAssertEqual(meta.chatGroups.first?.name, "特别关注")
        XCTAssertEqual(meta.tasksByCustomer["c1"]?.first?.priority, "high")
        XCTAssertEqual(meta.notesByChat["17873156274@c.us"], "PR repeat buyer")
        XCTAssertEqual(meta.repNamesByAccount["amwu9dkddr850"], "Jessica")

        let sharedJson = """
        {
          "version": 4,
          "personas": [{"id":"personaplanb11marcus","name":"1.1 商务沉稳绅士（男·35岁）","text":"prompt"}],
          "defaultPersona": "personaplanb11marcus",
          "tagGroups": [{"id":"tg1","name":"共享","tags":[{"id":"st1","name":"高客单","color":"crimson"}]}]
        }
        """
        let shared = try JSONDecoder().decode(MobileAPIClient.SharedWorkspacePayload.self, from: Data(sharedJson.utf8))
        XCTAssertEqual(shared.personas.first?.name, "1.1 商务沉稳绅士（男·35岁）")
        XCTAssertEqual(shared.tagGroups.first?.tags?.first?.name, "高客单")

        // Verify remote JPEG byte downsampling + NSCache hit
        LocalMediaResolver.clearImageCache()
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: 500, height: 500))
        let img = renderer.image { ctx in
            UIColor.systemGreen.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 500, height: 500))
        }
        let jpeg = try XCTUnwrap(img.jpegData(compressionQuality: 0.8))
        let down = try XCTUnwrap(LocalMediaResolver.cacheDownsampledData(jpeg, forKey: "test_remote_k1", maxPixelSize: 150))
        XCTAssertLessThanOrEqual(max(down.size.width * down.scale, down.size.height * down.scale), 151)
        XCTAssertTrue(LocalMediaResolver.cachedImage(forKey: "test_remote_k1") === down)
        LocalMediaResolver.clearImageCache()
    }

    func testWhatsAppMediaLayoutClampsLongVerticalImagesCleanly() {
        // Tall vertical warehouse packing sheet (1080 x 3600) MUST fill full 262pt width (not shrink to skinny strip!)
        let longSheet = WhatsAppMediaLayout.displaySize(for: CGSize(width: 1080, height: 3600))
        XCTAssertEqual(longSheet.width, WhatsAppMediaLayout.cardWidth)
        XCTAssertEqual(longSheet.height, WhatsAppMediaLayout.maxCardHeight)
        XCTAssertTrue(longSheet.isLongImage)

        // Square photo -> 262 x 262, not long image
        let square = WhatsAppMediaLayout.displaySize(for: CGSize(width: 1000, height: 1000))
        XCTAssertEqual(square.width, 262)
        XCTAssertEqual(square.height, 262)
        XCTAssertFalse(square.isLongImage)

        // Wide 16:9 photo -> clamped cleanly at min height 148
        let wide = WhatsAppMediaLayout.displaySize(for: CGSize(width: 1920, height: 1080))
        XCTAssertEqual(wide.width, 262)
        XCTAssertGreaterThanOrEqual(wide.height, WhatsAppMediaLayout.minCardHeight)
        XCTAssertFalse(wide.isLongImage)

        // Unknown / loading placeholder
        let loading = WhatsAppMediaLayout.displaySize(for: nil)
        XCTAssertEqual(loading.width, WhatsAppMediaLayout.cardWidth)
        XCTAssertEqual(loading.height, WhatsAppMediaLayout.defaultPlaceholderHeight)
    }

    func testMediaTranscoderAndDiskCache() async throws {
        // 1. Tall vertical screenshot preserves horizontal legibility (short edge <= 1440, long edge <= 4096)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1.0
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: 900, height: 2800), format: format)
        let tallImg = renderer.image { ctx in
            UIColor.white.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 900, height: 2800))
        }
        let prepared = try XCTUnwrap(MediaTranscoder.prepareImage(tallImg, preferredName: "packing_sheet.HEIC"))
        XCTAssertEqual(prepared.mimeType, "image/jpeg")
        XCTAssertEqual(prepared.fileName, "packing_sheet.jpg")
        XCTAssertFalse(prepared.data.isEmpty)
        let decoded = try XCTUnwrap(UIImage(data: prepared.data))
        XCTAssertGreaterThanOrEqual(decoded.size.width * decoded.scale, 899)

        // 2. H.264 vs HEVC MP4 detection matches OpenWA's SEND_VIDEO_KINDS / SEND_VIDEO_OTHER
        var h264Header = Data([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])
        h264Header.append(contentsOf: "isom".utf8)
        h264Header.append(contentsOf: "avc1xxxx".utf8)
        XCTAssertTrue(MediaTranscoder.isWhatsAppCompatibleH264MP4(h264Header))

        var hevcHeader = Data([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])
        hevcHeader.append(contentsOf: "isom".utf8)
        hevcHeader.append(contentsOf: "hvc1xxxx".utf8)
        XCTAssertFalse(MediaTranscoder.isWhatsAppCompatibleH264MP4(hevcHeader))

        // 3. Disk cache stores and resolves extension cleanly
        let key = "unit_test_media_\(UUID().uuidString)"
        let stored = try await MediaDiskCache.shared.storeLocalData(
            cacheKey: key,
            data: prepared.data,
            contentType: "image/jpeg",
            fileName: "sheet.jpg"
        )
        XCTAssertEqual(stored.fileURL.pathExtension, "jpg")
        let hit = await MediaDiskCache.shared.existingFile(cacheKey: key)
        XCTAssertEqual(hit?.fileURL, stored.fileURL)
        try? FileManager.default.removeItem(at: stored.fileURL)
    }

    func testOggOpusToCAFRemuxerInitializesNativeAVAudioPlayer() throws {
        // Synthesize minimal valid Ogg/Opus stream (Page 0: OpusHead, Page 1: OpusTags, Page 2: 3 silent 20ms Opus frames)
        func makeOggPage(packets: [Data], headerType: UInt8, seq: UInt32) -> Data {
            var segTable = Data()
            var body = Data()
            for pkt in packets {
                var rem = pkt.count
                while rem >= 255 {
                    segTable.append(255)
                    rem -= 255
                }
                segTable.append(UInt8(rem))
                body.append(pkt)
            }
            var page = Data()
            page.append(contentsOf: [0x4F, 0x67, 0x67, 0x53]) // 'OggS'
            page.append(0) // version
            page.append(headerType)
            page.append(contentsOf: [UInt8](repeating: 0, count: 8)) // granule
            page.append(contentsOf: [0x01, 0x00, 0x00, 0x00]) // serial
            var seqLE = seq.littleEndian
            withUnsafeBytes(of: &seqLE) { page.append(contentsOf: $0) }
            page.append(contentsOf: [0x00, 0x00, 0x00, 0x00]) // crc placeholder
            page.append(UInt8(segTable.count))
            page.append(segTable)
            page.append(body)
            return page
        }

        var opusHead = Data("OpusHead".utf8)
        opusHead.append(contentsOf: [
            0x01,       // version
            0x01,       // mono
            0x38, 0x01, // pre-skip = 312
            0x80, 0xBB, 0x00, 0x00, // 48000 Hz
            0x00, 0x00, // output gain
            0x00,       // channel mapping family 0
        ])
        var opusTags = Data("OpusTags".utf8)
        opusTags.append(contentsOf: [0x04, 0x00, 0x00, 0x00])
        opusTags.append(contentsOf: "test".utf8)
        opusTags.append(contentsOf: [0x00, 0x00, 0x00, 0x00])

        // RFC 6716 valid 20ms SILK-only mono silence packet (TOC 0x08 -> config 1 = 20ms, code 0 = 1 frame)
        let silentFrame = Data([0x08, 0x0B, 0xE4])
        var ogg = Data()
        ogg.append(makeOggPage(packets: [opusHead], headerType: 0x02, seq: 0))
        ogg.append(makeOggPage(packets: [opusTags], headerType: 0x00, seq: 1))
        ogg.append(makeOggPage(packets: [silentFrame, silentFrame, silentFrame], headerType: 0x04, seq: 2))

        XCTAssertTrue(OggOpusToCAFRemuxer.isOggContainer(ogg))
        let parsed = try XCTUnwrap(OggOpusToCAFRemuxer.parseOggOpus(ogg))
        XCTAssertEqual(parsed.channels, 1)
        XCTAssertEqual(parsed.preSkip, 312)
        XCTAssertEqual(parsed.packets.count, 3)
        XCTAssertEqual(parsed.framesPerPacket, 960)

        let caf = try XCTUnwrap(OggOpusToCAFRemuxer.remux(ogg))
        XCTAssertEqual(String(data: caf.subdata(in: 0 ..< 4), encoding: .ascii), "caff")
        // Verify Apple's real CoreAudio AVAudioPlayer accepts the remuxed CAF Opus stream cleanly!
        let player = try AVAudioPlayer(data: caf, fileTypeHint: AVFileType.caf.rawValue)
        XCTAssertGreaterThan(player.duration, 0)
    }

    @MainActor
    func testHandoffDividerLegacyGuardsAndSmartCustomerSearch() throws {
        // 1. Decode handoff divider + legacy message with mediaAccount from mobile-api.cjs JSON
        let dividerJSON = """
        {
          "id": "handoff_accOld_accNew",
          "waId": "",
          "chatId": "17192106637@c.us",
          "account": "accNew",
          "side": "sys",
          "type": "handoff",
          "text": "已切换至新号码继续沟通 · 以上为旧号历史记录",
          "timestampMs": 1734700003000,
          "handoff": {
            "fromAccountId": "accOld",
            "fromAccountName": "VialCove",
            "fromAccountNumber": "+13032461035",
            "toAccountId": "accNew",
            "toAccountName": "vialcove",
            "toAccountNumber": "+13142247402",
            "at": 1734700003000
          }
        }
        """
        let divider = try JSONDecoder().decode(ChatMessage.self, from: Data(dividerJSON.utf8))
        XCTAssertTrue(divider.isHandoffDivider)
        XCTAssertEqual(divider.handoff?.routeLabel, "VialCove +13032461035 → vialcove +13142247402")

        let legacyJSON = """
        {
          "id": "m_leg_1",
          "waId": "wa_leg_1",
          "chatId": "17192106637@c.us",
          "account": "accNew",
          "legacyAccount": "accOld",
          "mediaAccount": "accOld",
          "side": "in",
          "type": "image",
          "text": "Old packing photo",
          "hasMedia": true,
          "timestampMs": 1734700001000
        }
        """
        let legacyMsg = try JSONDecoder().decode(ChatMessage.self, from: Data(legacyJSON.utf8))
        let migratedChat = ChatSummary(
            chatId: "17192106637@c.us", customerId: "c_aarron", account: "accNew",
            name: "Aarron", phone: "+1 (719) 210-6637", isGroup: false, unread: 0, pinned: true, star: false,
            muted: false, archived: false, tags: ["tag_recv"], tier: "S", status: "converted",
            source: "Facebook", lastMessageText: "Order packed", lastMessageSide: "out", lastMessageAt: 1734700005000, avatarUrl: ""
        )
        XCTAssertFalse(legacyMsg.isHandoffDivider)
        XCTAssertTrue(legacyMsg.isLegacy(in: migratedChat))
        XCTAssertEqual(legacyMsg.effectiveMediaAccount, "accOld")

        // Live message on current account is NOT legacy
        let liveMsg = ChatMessage(
            id: "m_live", waId: "wa_live", chatId: migratedChat.chatId, account: "accNew",
            side: "in", type: "text", text: "Thanks", translation: "", translatedTo: "",
            senderName: "", senderPhone: "", quotedId: "", quotedText: "", status: "",
            hasMedia: false, media: nil, timestampMs: 1734700006000, at: ""
        )
        XCTAssertFalse(liveMsg.isLegacy(in: migratedChat))

        // 2. Smart customer search matches digit-only phone, tag name, notes, and order number
        let store = MockWorkspaceStore()
        store.hydrateOnlineChats(direct: [migratedChat], groups: [])
        store.hydrateOnlineCRM(
            tags: [CustomerTagDef(id: "tag_recv", name: "已收货", color: "crimson")],
            chatGroups: [],
            tasksByCustomer: [:],
            ordersByCustomer: ["c_aarron": [CustomerOrder(id: "o1", number: "US-202612-888", placedAt: "2026-12-20")]],
            activitiesByCustomer: [:],
            personas: [],
            defaultPersonaId: "",
            repNamesByAccount: [:],
            notesByChat: [migratedChat.chatId: "Prefers UPS Priority"],
            countryByChat: [migratedChat.chatId: "美国"]
        )
        XCTAssertTrue(store.matchesCustomerSearch(migratedChat, query: "719210"))
        XCTAssertTrue(store.matchesCustomerSearch(migratedChat, query: "已收货"))
        XCTAssertTrue(store.matchesCustomerSearch(migratedChat, query: "UPS Priority"))
        XCTAssertTrue(store.matchesCustomerSearch(migratedChat, query: "202612-888"))
        XCTAssertFalse(store.matchesCustomerSearch(migratedChat, query: "does-not-exist"))
    }

    @MainActor
    func testPullToRefreshEnforcesSmoothMinimumFloorAndSingleAtomicRevision() async throws {
        RefreshStubURLProtocol.requestCount = 0
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [RefreshStubURLProtocol.self]
        let api = MobileAPIClient(baseURL: URL(string: "https://example.test")!, session: URLSession(configuration: cfg))
        await api.configure(token: "tok", site: "mango")

        let state = AppState(api: api, keychain: KeychainStore(service: "com.lunhuiyan.wadesk.test.refresh"))
        state.session = StoredSession(token: "tok", site: "mango", username: "mango", displayName: "Mango", role: "agent")
        let revBefore = state.storeRevision

        let clock = ContinuousClock()
        let t0 = clock.now
        // Fire two concurrent pull-to-refresh calls; second should coalesce into first without duplicate 3x network storm
        async let r1: Void = state.pullToRefreshChats(minimumDuration: .milliseconds(180))
        async let r2: Void = state.pullToRefreshChats(minimumDuration: .milliseconds(180))
        _ = await (r1, r2)
        let elapsed = clock.now - t0

        XCTAssertGreaterThanOrEqual(elapsed, .milliseconds(150))
        XCTAssertEqual(RefreshStubURLProtocol.requestCount, 3)
        XCTAssertEqual(state.directChats.count, 1)
        XCTAssertEqual(state.directChats.first?.name, "Aarron")
        XCTAssertEqual(state.waAccounts.count, 1)
        // Atomic commit: storeRevision bumped exactly once (no intermediate rebuildMergedAccounts re-render)
        XCTAssertEqual(state.storeRevision, revBefore + 1)
    }

    @MainActor
    func testFaultTolerantWorkspaceMetaEmbeddedChatTagsAndMerge() throws {
        // Even if ordersByCustomer contains an unexpected shape, tags MUST still decode cleanly (never wiped!)
        let malformedMetaJSON = """
        {
          "site": "mango",
          "docVersion": 18,
          "tags": [{"id":"tagmx3d111yxz8o","name":"已收货","color":"crimson","groupName":"我的标签","shared":false}],
          "ordersByCustomer": "corrupted-non-dictionary",
          "activitiesByCustomer": 42
        }
        """
        let meta = try JSONDecoder().decode(MobileAPIClient.MobileWorkspaceMeta.self, from: Data(malformedMetaJSON.utf8))
        XCTAssertEqual(meta.tags.count, 1)
        XCTAssertEqual(meta.tags[0].id, "tagmx3d111yxz8o")
        XCTAssertEqual(meta.tags[0].name, "已收货")
        XCTAssertEqual(meta.tags[0].color, "crimson")
        XCTAssertTrue(meta.ordersByCustomer.isEmpty)

        // ChatListResponse embedded tags decode cleanly and mergeOnlineTags preserves shared team tags
        let chatWithTagsJSON = """
        {
          "site": "mango",
          "tab": "all",
          "total": 1,
          "directUnreadCount": 0,
          "groupUnreadCount": 0,
          "docVersion": 19,
          "lastEventSeq": 50,
          "tags": [{"id":"tagmx3d111yxz8o","name":"已收货","color":"crimson","groupName":"我的标签","shared":false}],
          "chats": []
        }
        """
        let decodedChats = try JSONDecoder().decode(ChatListResponse.self, from: Data(chatWithTagsJSON.utf8))
        XCTAssertEqual(decodedChats.tags?.first?.name, "已收货")

        let store = MockWorkspaceStore()
        store.tagDefs = [CustomerTagDef(id: "pub_vip", name: "团队VIP", color: "jade", groupName: "共享标签", shared: true)]
        store.mergeOnlineTags(decodedChats.tags ?? [])
        XCTAssertEqual(store.tagDef(for: "tagmx3d111yxz8o")?.name, "已收货")
        XCTAssertEqual(store.tagDef(for: "pub_vip")?.name, "团队VIP")
    }

    func testMediaGalleryPresentationClampingAndUniqueIdentities() {
        let dummy = GalleryMediaItem(
            id: "m1",
            source: .localFile(URL(fileURLWithPath: "/tmp/a.jpg"), isVideo: false),
            title: "Photo",
            subtitle: "",
            caption: "",
            translation: "",
            isVideo: false,
            isLegacy: false
        )
        let p1 = MediaGalleryPresentation(items: [dummy], initialIndex: 99)
        let p2 = MediaGalleryPresentation(items: [dummy], initialIndex: -5)
        XCTAssertEqual(p1.initialIndex, 0)
        XCTAssertEqual(p2.initialIndex, 0)
        XCTAssertNotEqual(p1.id, p2.id)
        XCTAssertEqual(MediaGalleryPresentation.clampedIndex(3, count: 0), 0)
        XCTAssertEqual(MediaGalleryPresentation.clampedIndex(2, count: 5), 2)
    }

    @MainActor
    func testCRMNotificationsAndEmailWorkbenchDecodingAndTabRouting() throws {
        let notifJSON = """
        {
          "ok": true,
          "pendingCount": 2,
          "items": [
            {
              "id": "notif_em_1",
              "kind": "email_inbound",
              "customerId": "cust_1",
              "customerName": "Gianna",
              "customerPhone": "+17873156274",
              "customerEmail": "gianna@example.com",
              "storeId": "s0001",
              "status": "pending",
              "title": "收到客户邮件 · Gianna",
              "detail": "Order question — Where is my package?",
              "payload": { "threadId": "emth_001", "storeDomain": "dalhoben.com" },
              "createdAt": "2026-12-22T01:10:00.000Z"
            },
            {
              "id": "notif_up_2",
              "kind": "tier_upgrade_suggestion",
              "customerId": "cust_2",
              "customerName": "Aarron",
              "status": "pending",
              "title": "客户升级审批建议",
              "detail": "满足 S 级消费门槛",
              "payload": { "currentTier": "A", "proposedTier": "S" },
              "createdAt": "2026-12-22T01:05:00.000Z"
            }
          ]
        }
        """
        let notifs = try JSONDecoder().decode(CRMNotificationsResponse.self, from: Data(notifJSON.utf8))
        XCTAssertEqual(notifs.pendingCount, 2)
        XCTAssertEqual(notifs.items[0].kindDisplayLabel, "邮件来信")
        XCTAssertEqual(notifs.items[0].payload.threadId, "emth_001")
        XCTAssertEqual(notifs.items[1].kindDisplayLabel, "升级审批")
        XCTAssertEqual(notifs.items[1].payload.proposedTier, "S")

        let emailThreadsJSON = """
        {
          "ok": true,
          "total": 1,
          "counts": { "all": 12, "awaiting": 3, "unread": 2, "unreadMessages": 4, "sent": 9, "suppressed": 1, "blocked": 5 },
          "availableChannels": [
            { "storeId": "s0001", "storeDomain": "dalhoben.com", "emailDomain": "dalhoben.com", "enabled": true, "configured": true, "defaultFromEmail": "support@dalhoben.com" }
          ],
          "globalPolicy": { "defaultPrefix": "support", "maxAttachmentBytes": 10485760, "maxAttachments": 5 },
          "items": [
            {
              "id": "emth_001",
              "customerId": "cust_1",
              "customerName": "Gianna",
              "customerEmail": "gianna@example.com",
              "customerPhone": "+17873156274",
              "customerTier": "S",
              "storeId": "s0001",
              "storeDomain": "dalhoben.com",
              "subject": "Re: Tracking number",
              "lastSnippet": "Thank you so much!",
              "lastDirection": "inbound",
              "messageCount": 3,
              "unreadCount": 1,
              "awaitingReply": true,
              "suppressed": false,
              "lastMessageAt": "2026-12-22T01:12:00.000Z"
            }
          ]
        }
        """
        let threadsRes = try JSONDecoder().decode(EmailThreadsResponse.self, from: Data(emailThreadsJSON.utf8))
        XCTAssertEqual(threadsRes.counts.awaiting, 3)
        XCTAssertEqual(threadsRes.counts.blocked, 5)
        XCTAssertEqual(threadsRes.items.first?.displayTitle, "Gianna")
        XCTAssertEqual(threadsRes.availableChannels.first?.defaultFromEmail, "support@dalhoben.com")

        // Quoted reply splitter separates main text from quoted history cleanly
        let rawEmail = "Hi team, got the parcel today!\n\nOn Mon, Dec 21, 2026 at 5:00 PM Support wrote:\n> Your parcel has shipped."
        let split = EmailQuoteSplitter.split(rawEmail)
        XCTAssertEqual(split.main, "Hi team, got the parcel today!")
        XCTAssertTrue(split.quoted.contains("Your parcel has shipped."))

        // 5-Tab routing indices (0=会话, 1=群聊, 2=邮件, 3=跟进, 4=工作台)
        let state = AppState(api: MobileAPIClient(), keychain: KeychainStore(service: "com.lunhuiyan.wadesk.test.tabs"))
        state.jumpToFollowupCenter(customerId: "cust_1")
        XCTAssertEqual(state.selectedTab, 3)
        state.openEmailThreadFromNotification("emth_001")
        XCTAssertEqual(state.selectedTab, 2)
        XCTAssertEqual(state.pendingDeepLinkEmailThreadId, "emth_001")
    }

    @MainActor
    func testPushPayloadParserDeepLinksForChatEmailAndCrmNotifications() {
        // 1. WhatsApp chat push
        let waPayload: [AnyHashable: Any] = [
            "chatId": "17873156274@c.us",
            "site": "mango",
            "isGroup": false,
        ]
        XCTAssertEqual(PushPayloadParser.parseDeepLink(from: waPayload), .chat(site: "mango", chatId: "17873156274@c.us"))
        XCTAssertEqual(PushPayloadParser.extractChatId(from: waPayload), "17873156274@c.us")

        // 2. Email inbound CRM push -> routes straight to Email thread
        let emailPayload: [AnyHashable: Any] = [
            "pushType": "email_inbound",
            "kind": "email_inbound",
            "threadId": "emth_abc123",
            "notificationId": "notif_em_1",
            "customerId": "cust_1",
        ]
        XCTAssertEqual(PushPayloadParser.parseDeepLink(from: emailPayload), .emailThread("emth_abc123"))

        // 3. System CRM push (e.g. S-tier auto-upgrade / logistics exception / activity) -> System Notifications Center
        let tierPayload: [AnyHashable: Any] = [
            "pushType": "crm_notification",
            "kind": "tier_auto_upgraded",
            "notificationId": "notif_tier_9",
            "customerId": "cust_s_vip",
        ]
        XCTAssertEqual(PushPayloadParser.parseDeepLink(from: tierPayload), .systemNotifications(notificationId: "notif_tier_9"))

        // 4. Fallback: kind-only CRM push (even without pushType)
        let logisticsPayload: [AnyHashable: Any] = [
            "kind": "logistics_exception",
            "notificationId": "notif_log_1",
        ]
        XCTAssertEqual(PushPayloadParser.parseDeepLink(from: logisticsPayload), .systemNotifications(notificationId: "notif_log_1"))

        // 5. Empty/unrelated payload -> nil
        XCTAssertNil(PushPayloadParser.parseDeepLink(from: ["aps": ["badge": 1]]))

        // 6. AppState push router jumps to Workspace Tab (4) and sets pendingOpenNotificationsCenter
        let state = AppState(api: MobileAPIClient(), keychain: KeychainStore(service: "com.lunhuiyan.wadesk.test.pushroute"))
        state.openSystemNotificationsFromPush()
        XCTAssertEqual(state.selectedTab, 4)
        XCTAssertTrue(state.pendingOpenNotificationsCenter)
    }

    @MainActor
    func testSplashLaunchPolicyAndVectorShapesGeometry() {
        // 1. Policy: normal launch plays 2.0s splash; APNs push deep-link skips immediately
        XCTAssertEqual(SplashLaunchPolicy.totalDuration, 2.0, accuracy: 0.001)
        XCTAssertFalse(SplashLaunchPolicy.shouldSkipImmediately(hasPendingPushDeepLink: false))
        XCTAssertTrue(SplashLaunchPolicy.shouldSkipImmediately(hasPendingPushDeepLink: true))

        let state = AppState(api: MobileAPIClient(), keychain: KeychainStore(service: "com.lunhuiyan.wadesk.test.splash"))
        XCTAssertFalse(state.hasPendingPushDeepLink)
        state.openChatFromPush("17873156274@c.us")
        XCTAssertTrue(state.hasPendingPushDeepLink)

        // 2. Vector shape bounding rects match the 200x200 AppIcon-1024.png design grid
        let canvas = CGRect(x: 0, y: 0, width: 200, height: 200)
        let bubbleRect = WADeskSplashBubbleShape().path(in: canvas).boundingRect
        XCTAssertLessThanOrEqual(bubbleRect.minX, 41.0)
        XCTAssertGreaterThanOrEqual(bubbleRect.maxX, 158.0)
        XCTAssertLessThanOrEqual(bubbleRect.minY, 38.0)
        XCTAssertGreaterThanOrEqual(bubbleRect.maxY, 157.5)

        let greenRect = WADeskSplashGreenTickShape().path(in: canvas).boundingRect
        XCTAssertEqual(greenRect.minX, 65.0, accuracy: 0.5)
        XCTAssertEqual(greenRect.maxX, 116.5, accuracy: 0.5)
        XCTAssertEqual(greenRect.minY, 75.5, accuracy: 0.5)
        XCTAssertEqual(greenRect.maxY, 115.5, accuracy: 0.5)

        let blueRect = WADeskSplashBlueTickShape().path(in: canvas).boundingRect
        XCTAssertEqual(blueRect.minX, 96.0, accuracy: 0.5)
        XCTAssertEqual(blueRect.maxX, 139.0, accuracy: 0.5)
        XCTAssertEqual(blueRect.minY, 75.5, accuracy: 0.5)
        XCTAssertEqual(blueRect.maxY, 116.0, accuracy: 0.5)
    }

    @MainActor
    func testColdStartDiskSnapshotHydrationIsolationAndAvatarDiskHit() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("WADeskSnapTest_\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let cache = WorkspaceSnapshotCache(directory: tmpDir)
        let chat = ChatSummary(
            chatId: "17873156274@c.us", customerId: "c_gianna", account: "wa1",
            name: "Gianna", phone: "+17873156274", isGroup: false, unread: 2, pinned: true, star: true,
            muted: false, archived: false, tags: ["tag_recv"], tier: "S", status: "converted",
            source: "Facebook", lastMessageText: "Got it!", lastMessageSide: "in", lastMessageAt: 1734700009000, avatarUrl: ""
        )
        let grp = ChatSummary(
            chatId: "120363999@g.us", customerId: "g_vip", account: "wa1",
            name: "VIP 群", phone: "", isGroup: true, unread: 1, pinned: false, star: false,
            muted: false, archived: false, tags: [], tier: "B", status: "organic",
            source: "", lastMessageText: "Batch shipped", lastMessageSide: "in", lastMessageAt: 1734700008000, avatarUrl: ""
        )
        let snap = WorkspaceColdStartSnapshot(
            site: "mango",
            username: "mango",
            directChats: [chat],
            archivedDirectChats: [],
            groupChats: [grp],
            waAccounts: [WAAccountStatus(account: "wa1", state: "online", phone: "+13032461035", name: "VialCove", restricted: false)],
            tags: [CustomerTagDef(id: "tag_recv", name: "已收货", color: "crimson")],
            chatGroups: [ChatGroupDef(id: "g1", name: "特别关注", color: "crimson")],
            directUnreadCount: 2,
            groupUnreadCount: 1,
            crmNotifPendingCount: 3,
            emailCounts: EmailCounts(all: 8, awaiting: 2, unread: 1, unreadMessages: 1, sent: 6, suppressed: 0, blocked: 0),
            lastEventSeq: 6880
        )
        cache.saveSync(snap)

        // 1. Cross-account isolation: another user/site gets nil
        XCTAssertNil(cache.load(site: "yang", username: "yang"))

        // 2. TTL guard: snapshots older than 7 days auto-evict
        let eightDaysLater = snap.savedAtMs + (8 * 24 * 60 * 60 * 1000)
        XCTAssertNil(cache.load(site: "mango", username: "mango", nowMs: eightDaysLater))

        // Re-save fresh snapshot and verify synchronous AppState.init() cold hydration (0ms network!)
        cache.saveSync(snap)
        let kc = KeychainStore(service: "com.lunhuiyan.wadesk.test.coldsnap.\(UUID().uuidString)")
        let mangoSession = StoredSession(token: "tok_mango", site: "mango", username: "mango", displayName: "Mango", role: "agent")

        let state = AppState(api: MobileAPIClient(), keychain: kc, snapshotCache: cache, initialSession: mangoSession)
        XCTAssertTrue(state.hydratedFromDiskCache)
        XCTAssertEqual(state.directChats.count, 1)
        XCTAssertEqual(state.directChats.first?.name, "Gianna")
        XCTAssertEqual(state.groupChats.count, 1)
        XCTAssertEqual(state.directUnreadCount, 2)
        XCTAssertEqual(state.crmNotifPendingCount, 3)
        XCTAssertEqual(state.emailCounts.awaiting, 2)
        XCTAssertEqual(state.mockStore.tagDef(for: "tag_recv")?.name, "已收货")

        // 3. Disk-backed avatar fetch skips network after RAM cache eviction (simulating cold restart)
        let avKey = "avatar_test_cold_\(UUID().uuidString)@160"
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: 80, height: 80))
        let pngBytes = try XCTUnwrap(renderer.image { ctx in
            UIColor.systemTeal.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 80, height: 80))
        }.jpegData(compressionQuality: 0.8))

        var fetchCount = 0
        let firstImg = await state.fetchRemoteImage(cacheKey: avKey, maxPixelSize: 160) {
            fetchCount += 1
            return pngBytes
        }
        XCTAssertNotNil(firstImg)
        XCTAssertEqual(fetchCount, 1)

        // Wipe RAM cache (cold restart) -> MUST hit SSD MediaDiskCache with 0 extra network calls!
        LocalMediaResolver.clearImageCache()
        XCTAssertNil(LocalMediaResolver.cachedImage(forKey: avKey))
        let secondImg = await state.fetchRemoteImage(cacheKey: avKey, maxPixelSize: 160) {
            fetchCount += 1
            return pngBytes
        }
        XCTAssertNotNil(secondImg)
        XCTAssertEqual(fetchCount, 1, "Cold-start avatar must load from SSD disk cache without re-downloading")
        if let file = await MediaDiskCache.shared.existingFile(cacheKey: avKey) {
            try? FileManager.default.removeItem(at: file.fileURL)
        }
    }

    @MainActor
    func testMessageCacheSWRFreshnessLazyMergeAndCacheStats() throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("WADeskMsgCacheTest_\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let cache = WorkspaceSnapshotCache(directory: tmpDir)
        let makeMsg: (String, Int64, String, String) -> ChatMessage = { id, ts, text, status in
            ChatMessage(
                id: id, waId: "wa_\(id)", chatId: "17873156274@c.us", account: "wa1",
                side: "out", type: "text", text: text, translation: "", translatedTo: "",
                senderName: "", senderPhone: "", quotedId: "", quotedText: "", status: status,
                hasMedia: false, media: nil, timestampMs: ts, at: ""
            )
        }

        let m1 = makeMsg("m1", 1_734_700_001_000, "Older 1", "read")
        let m2 = makeMsg("m2", 1_734_700_002_000, "Older 2", "read")
        let m3 = makeMsg("m3", 1_734_700_003_000, "Latest 3", "delivered")
        let m3Read = makeMsg("m3", 1_734_700_003_000, "Latest 3", "read")
        let m4 = makeMsg("m4", 1_734_700_004_000, "Brand new 4", "sent")

        // 1. Lazy older page prepend preserves deduplication & chronological order
        let expanded = WorkspaceSnapshotCache.mergeOlderMessages(existing: [m3], olderPage: [m1, m2, m3])
        XCTAssertEqual(expanded.map(\.id), ["m1", "m2", "m3"])

        // 2. Fresh latest SWR merge preserves older lazy-loaded history AND updates ticks + new tail messages
        let refreshed = WorkspaceSnapshotCache.mergeLatestMessages(cached: expanded, freshLatest: [m3Read, m4])
        XCTAssertEqual(refreshed.map(\.id), ["m1", "m2", "m3", "m4"])
        XCTAssertEqual(refreshed[2].status, "read")

        // 3. Persist per-chat L2 SSD cache, verify cross-account isolation & stats
        let nowMs: Int64 = 1_734_700_010_000
        let entry = CachedChatMessages(
            site: "mango",
            username: "mango",
            chatId: "17873156274@c.us",
            messages: refreshed,
            hasMore: true,
            nextCursor: m1.timestampMs,
            syncedEventSeq: 6900,
            lastKnownMessageAt: m4.timestampMs,
            savedAtMs: nowMs
        )
        cache.saveChatMessagesSync(entry)

        let loaded = try XCTUnwrap(cache.loadChatMessages(site: "mango", username: "mango", chatId: "17873156274@c.us", nowMs: nowMs + 5_000))
        XCTAssertEqual(loaded.messages.count, 4)
        XCTAssertTrue(loaded.hasMore)
        XCTAssertEqual(loaded.nextCursor, m1.timestampMs)
        XCTAssertNil(cache.loadChatMessages(site: "yang", username: "yang", chatId: "17873156274@c.us", nowMs: nowMs + 5_000))

        // 4. SWR freshness policy: skips network when unchanged & fresh; triggers on unread / newer ts / newer seq / >60s
        XCTAssertFalse(WorkspaceSnapshotCache.shouldRevalidateChat(
            cached: loaded, summaryLastMessageAt: m4.timestampMs, summaryUnread: 0, currentEventSeq: 6900, nowMs: nowMs + 10_000
        ))
        XCTAssertTrue(WorkspaceSnapshotCache.shouldRevalidateChat(
            cached: loaded, summaryLastMessageAt: m4.timestampMs, summaryUnread: 1, currentEventSeq: 6900, nowMs: nowMs + 10_000
        ))
        XCTAssertTrue(WorkspaceSnapshotCache.shouldRevalidateChat(
            cached: loaded, summaryLastMessageAt: m4.timestampMs + 1_000, summaryUnread: 0, currentEventSeq: 6900, nowMs: nowMs + 10_000
        ))
        XCTAssertTrue(WorkspaceSnapshotCache.shouldRevalidateChat(
            cached: loaded, summaryLastMessageAt: m4.timestampMs, summaryUnread: 0, currentEventSeq: 6901, nowMs: nowMs + 10_000
        ))
        XCTAssertTrue(WorkspaceSnapshotCache.shouldRevalidateChat(
            cached: loaded, summaryLastMessageAt: m4.timestampMs, summaryUnread: 0, currentEventSeq: 6900, nowMs: nowMs + 65_000
        ))

        // 5. Storage stats & clearAll wipe disk cleanly
        let statsBefore = cache.storageStats()
        XCTAssertEqual(statsBefore.cachedChatCount, 1)
        XCTAssertGreaterThan(statsBefore.messageCacheBytes, 0)
        cache.clearAll()
        let statsAfter = cache.storageStats()
        XCTAssertEqual(statsAfter.cachedChatCount, 0)
        XCTAssertEqual(statsAfter.messageCacheBytes, 0)
    }

    @MainActor
    func testMobileVersionInfoWindowedForceUpdateDecodingAndBannerPolicy() throws {
        // 1. Outside 11:00-13:00 window: forceUpdate=false, forceUpdatePending=true -> shows dismissible banner ONLY
        let outsideJSON = """
        {
          "platform": "ios",
          "latestVersion": "0.1.0",
          "minSupportedVersion": "0.1.0",
          "buildNumber": 16,
          "minSupportedBuild": 16,
          "releaseNotes": "11:00-13:00 定时强更",
          "installUrl": "itms-beta://beta.itunes.apple.com/v1/app/6740000000",
          "forceUpdate": false,
          "forceUpdatePending": true,
          "updateAvailable": true,
          "inForceWindow": false,
          "forceWindowStart": "11:00",
          "forceWindowEnd": "13:00",
          "forceWindowLabel": "11:00–13:00"
        }
        """
        let outside = try JSONDecoder().decode(MobileVersionInfo.self, from: Data(outsideJSON.utf8))
        XCTAssertFalse(outside.forceUpdate)
        XCTAssertTrue(outside.forceUpdatePending)
        XCTAssertTrue(outside.updateAvailable)
        XCTAssertEqual(outside.forceWindowLabel, "11:00–13:00")
        XCTAssertEqual(outside.effectiveInstallURL?.absoluteString, "itms-beta://beta.itunes.apple.com/v1/app/6740000000")

        let state = AppState(api: MobileAPIClient(), keychain: KeychainStore(service: "com.lunhuiyan.wadesk.test.ver"), snapshotCache: nil)
        state.versionInfo = outside
        XCTAssertFalse(state.shouldShowForceUpdateOverlay)
        XCTAssertTrue(state.shouldShowOptionalUpdateBanner)

        // Dismissing optional banner suppresses it for build 16
        state.dismissOptionalUpdateBanner()
        XCTAssertFalse(state.shouldShowOptionalUpdateBanner)

        // 2. Inside 11:00-13:00 window: forceUpdate=true -> non-dismissible full-screen overlay activates
        let inside = MobileVersionInfo(
            latestVersion: "0.1.0",
            minSupportedVersion: "0.1.0",
            buildNumber: 16,
            minSupportedBuild: 16,
            releaseNotes: "必须更新",
            installUrl: "",
            forceUpdate: true,
            forceUpdatePending: false,
            updateAvailable: true,
            inForceWindow: true
        )
        state.versionInfo = inside
        XCTAssertTrue(state.shouldShowForceUpdateOverlay)
        XCTAssertFalse(state.shouldShowOptionalUpdateBanner)
        XCTAssertEqual(inside.effectiveInstallURL?.absoluteString, "itms-beta://")
    }

    @MainActor
    func testV2CRM360RealProductionFixturesDecodingAndDiskCache() throws {
        // 1. Exact V2 /api/crm/customers/lookup production shape (Aarron: paid order + gift + UPS shipment + abandoned + fingerprint + object collisionBanner + timeline)
        let aarron360JSON = """
        {
          "ok": true,
          "customer": {
            "id": "cust_aarron_real",
            "name": "Aarron",
            "displayName": "Aarron",
            "primaryPhone": "+17192106637",
            "primaryEmail": "aarron.buyer@example.com",
            "birthday": "",
            "language": "en",
            "regionHint": "US",
            "mediaBuyer": "mango",
            "tier": "S",
            "customerStatus": "converted",
            "tags": ["VIP复购"],
            "systemTags": ["高客单"],
            "notes": "Prefers UPS air express",
            "collisionBanner": {
              "active": true,
              "text": "跨站老客（涉及：s0001 mango / s0002 vialcove）｜最近人工跟进：[mango] 通过 [WhatsApp] 联系"
            },
            "sourceChannel": "Facebook",
            "attributionSummary": "FB Ad Campaign #12",
            "initiation": {
              "initiatedBy": "customer",
              "channel": "WhatsApp",
              "label": "客户主动咨询 (WA)",
              "shortLabel": "客主WA",
              "tone": "green"
            },
            "orderSummary": {
              "paidCount": 2,
              "totalSpent": "1641.90",
              "activeAbandonedCount": 1,
              "inTransitOrExceptionCount": 1,
              "cartAmount": 0,
              "abandonedAmount": "320.00",
              "potentialAmount": "320.00"
            },
            "orders": [
              {
                "omsOrderId": "oms_1001",
                "recordKind": "order",
                "storeId": "s0001",
                "storeDomain": "vialmaylin.com",
                "orderNumber": "#VM-8841",
                "orderRelationType": "normal",
                "orderStatus": "paid",
                "fulfillmentStatus": "in_transit",
                "amount": "980.00",
                "currency": "USD",
                "paymentMethod": "Zelle",
                "placedAt": "2026-12-20T14:22:00.000Z",
                "items": [
                  { "sku": "RT30", "title": "Retatrutide 30mg", "qty": 3, "unitPrice": "165.00", "lineTotal": "495.00", "isGift": false },
                  { "sku": "BA10", "title": "BAC Water 10ml", "qty": 1, "unitPrice": "0.00", "lineTotal": "0.00", "isGift": true, "giftLabel": "满额赠品" }
                ],
                "pricing": { "subtotal": "980.00", "shippingFee": 0, "protectionFee": "19.90", "discount": "19.90", "shippingMethod": "Expedited Air" },
                "shipments": [
                  {
                    "trackingNumber": "1Z999AA10123456784",
                    "carrier": "UPS",
                    "status": "in_transit",
                    "subStatus": "InTransit_PickedUp",
                    "lastEventText": "Departed from Facility - Ontario, CA",
                    "lastEventAt": "2026-12-22T08:15:00.000Z",
                    "events": [
                      { "time": "2026-12-22T08:15:00.000Z", "location": "Ontario, CA", "description": "Departed from Facility", "stage": "in_transit" }
                    ]
                  }
                ]
              },
              {
                "omsOrderId": "ab_2001",
                "recordKind": "abandoned",
                "storeId": "s0001",
                "storeDomain": "vialmaylin.com",
                "orderNumber": "AB-2001",
                "checkoutUrl": "https://vialmaylin.com/checkout/?recover=abc",
                "orderStatus": "abandoned",
                "fulfillmentStatus": "unfulfilled",
                "amount": 320.0,
                "currency": "USD",
                "placedAt": "2026-12-21T09:00:00.000Z",
                "items": [{ "sku": "TR30", "name": "Tirzepatide 30mg", "quantity": 2, "price": 160.0 }],
                "recoveryMail": { "status": "clicked", "stage": 2, "sentCount": 2, "lastSentAt": "2026-12-21T12:00:00.000Z", "clickedAt": "2026-12-21T12:30:00.000Z" }
              },
              {
                "omsOrderId": "manual_abcdef123456",
                "recordKind": "order",
                "storeId": "chat_sale",
                "storeDomain": "WhatsApp 聊单",
                "orderNumber": "WA-20261215-A1B2",
                "orderRelationType": "chat_sale",
                "orderStatus": "paid",
                "fulfillmentStatus": "delivered",
                "amount": "661.90",
                "currency": "USD",
                "placedAt": "2026-12-15T12:00:00.000Z",
                "items": [{ "title": "TR30 x6", "qty": 1, "price": "661.90" }]
              }
            ],
            "fingerprints": [
              {
                "storeId": "s0001",
                "storeDomain": "vialmaylin.com",
                "storeCustomerId": "wp_998",
                "mediaBuyer": "mango",
                "dwellSeconds": 1695,
                "lastVisitedAt": "2026-12-22T01:00:00.000Z",
                "viewedProducts": [{ "sku": "RT30", "name": "Retatrutide 30mg", "qty": 1, "price": 165.0 }],
                "cartItems": [{ "sku": "TR30", "title": "Tirzepatide 30mg", "quantity": 2, "unitPrice": "109.00" }],
                "purchasedProducts": [{ "sku": "RT30", "title": "Retatrutide 30mg", "qty": 3 }]
              }
            ],
            "todos": [
              {
                "id": "todo_ab_1",
                "storeId": "s0001",
                "kind": "abandoned_checkout",
                "status": "active",
                "priority": "high",
                "badge": "弃单追单",
                "title": "客户弃单 $320 待跟进",
                "detail": { "storeDomain": "vialmaylin.com", "amount": 320.0, "checkoutUrl": "https://vialmaylin.com/checkout/?recover=abc" },
                "createdAt": "2026-12-21T09:10:00.000Z"
              }
            ],
            "timeline": [
              { "id": "tl_1", "category": "order", "title": "订单 #VM-8841 已付款", "detail": "$980.00", "actor": "system", "occurredAt": "2026-12-20T14:22:00.000Z" }
            ],
            "waTouchpoints": [
              { "siteId": "mango", "waChatId": "17192106637@c.us", "legacyCustomerId": "c_aarron", "lastMessageAt": "2026-12-22T02:00:00.000Z" }
            ]
          }
        }
        """
        let decoded360 = try JSONDecoder().decode(CRMCustomer360Response.self, from: Data(aarron360JSON.utf8))
        let aarron = try XCTUnwrap(decoded360.customer)
        XCTAssertEqual(aarron.id, "cust_aarron_real")
        XCTAssertEqual(aarron.tier, "S")
        XCTAssertEqual(aarron.orderSummary.paidCount, 2)
        XCTAssertEqual(aarron.orderSummary.totalSpent, "1641.90")
        XCTAssertEqual(aarron.orders.count, 3)
        XCTAssertFalse(aarron.orders[0].isManualOrder)
        XCTAssertEqual(aarron.orders[0].shipments.first?.trackingNumber, "1Z999AA10123456784")
        XCTAssertTrue(aarron.orders[0].items[1].isGift)
        XCTAssertTrue(aarron.orders[1].isAbandoned)
        XCTAssertEqual(aarron.orders[1].items.first?.displayName, "Tirzepatide 30mg")
        XCTAssertEqual(aarron.orders[1].items.first?.qty, 2)
        XCTAssertEqual(aarron.orders[1].recoveryMail?.status, "clicked")
        XCTAssertTrue(aarron.orders[2].isManualOrder, "manual_ prefix MUST be recognized as manual order")
        XCTAssertEqual(aarron.fingerprints.first?.dwellLabel, "28分15秒")
        XCTAssertEqual(aarron.fingerprints.first?.cartItems.first?.qty, 2)
        XCTAssertTrue(aarron.collisionBanner.contains("跨站老客"))
        XCTAssertEqual(aarron.activeTodos.count, 1)
        XCTAssertEqual(aarron.timeline.count, 1)

        // 2. Exact V2 /api/crm/todos production shape (Neal Dwiggins logistics_exception with return tracking)
        let todosJSON = """
        {
          "ok": true,
          "items": [
            {
              "id": "todo_log_neal",
              "customerId": "cust_neal",
              "customerName": "Neal Dwiggins",
              "customerPhone": "+15551112222",
              "customerEmail": "neal@example.com",
              "storeId": "s0001",
              "assignedSite": "mango",
              "kind": "logistics_exception",
              "status": "active",
              "priority": "urgent",
              "badge": "物流异常",
              "refOrderId": "oms_neal_1",
              "refTrackingNumber": "US20261207677",
              "title": "包裹退回预警 · Neal Dwiggins",
              "detail": {
                "orderNumber": "#VM-7701",
                "trackingNumber": "US20261207677",
                "returnTrackingNumber": "RT99887766",
                "severityKey": "returned",
                "severityLabel": "退件风险",
                "lastEventText": "Insufficient Address - Returned to Sender",
                "storeDomain": "vialmaylin.com"
              },
              "createdAt": "2026-12-22T06:00:00.000Z"
            }
          ]
        }
        """
        let todosRes = try JSONDecoder().decode(CRMTodosResponse.self, from: Data(todosJSON.utf8))
        XCTAssertEqual(todosRes.items.count, 1)
        let nealTodo = todosRes.items[0]
        XCTAssertTrue(nealTodo.isUrgent)
        XCTAssertTrue(nealTodo.isLogistics)
        XCTAssertEqual(nealTodo.detail.trackingNumber, "US20261207677")
        XCTAssertEqual(nealTodo.detail.returnTrackingNumber, "RT99887766")

        // 3. Exact V2 /api/crm/customers list item (Jason Theriot + pure-email customer)
        let listJSON = """
        {
          "ok": true,
          "total": 2,
          "items": [
            {
              "id": "cust_jason",
              "name": "Jason Theriot",
              "primaryPhone": "+13375559999",
              "primaryEmail": "jason@example.com",
              "tier": "S",
              "customerStatus": "converted",
              "hasWhatsApp": true,
              "isEmailOnly": false,
              "ordersCount": 2,
              "paidCount": 2,
              "totalSpent": "720.00",
              "latestOrderNumber": "#VM-8802",
              "latestFulfillmentStatus": "exception",
              "activeTodoCount": 1,
              "badges": [{ "kind": "exception", "text": "清关延误" }],
              "tags": ["老客"]
            },
            {
              "id": "cust_email_only",
              "name": "Storefront Lead",
              "primaryPhone": "",
              "primaryEmail": "lead@store.com",
              "tier": "C",
              "customerStatus": "abandoned",
              "hasWhatsApp": false,
              "isEmailOnly": true,
              "ordersCount": 1,
              "paidCount": 0,
              "totalSpent": "0.00",
              "activeAbandonedCount": 1,
              "activeTodoCount": 1
            }
          ]
        }
        """
        let listRes = try JSONDecoder().decode(CRMCustomerListResponse.self, from: Data(listJSON.utf8))
        XCTAssertEqual(listRes.total, 2)
        XCTAssertTrue(listRes.items[0].hasLogisticsException)
        XCTAssertTrue(listRes.items[1].isEmailOnly)
        XCTAssertFalse(listRes.items[1].hasWhatsApp)

        // 4. L2 SSD Persistence Round-Trip: Schema v3 Cold Snapshot (crmCustomers + crmTodosActive) + CachedCRMCustomer360
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("WADeskV2CacheTest_\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }
        let cache = WorkspaceSnapshotCache(directory: tmpDir)

        let snap = WorkspaceColdStartSnapshot(
            site: "mango",
            username: "mango",
            directChats: [],
            archivedDirectChats: [],
            groupChats: [],
            waAccounts: [],
            tags: [],
            chatGroups: [],
            directUnreadCount: 0,
            groupUnreadCount: 0,
            crmNotifPendingCount: 0,
            emailCounts: .empty,
            lastEventSeq: 7000,
            crmCustomers: listRes.items,
            crmTodosActive: todosRes.items
        )
        cache.saveSync(snap)
        let loadedSnap = try XCTUnwrap(cache.load(site: "mango", username: "mango"))
        XCTAssertEqual(loadedSnap.crmCustomers.count, 2)
        XCTAssertEqual(loadedSnap.crmTodosActive.count, 1)

        // AppState cold-start restores V2 roster & active todos and reflects them in followupBadgeCount
        let kc = KeychainStore(service: "com.lunhuiyan.wadesk.test.v2cold.\(UUID().uuidString)")
        let mangoSession = StoredSession(token: "tok", site: "mango", username: "mango", displayName: "Mango", role: "agent")
        let state = AppState(api: MobileAPIClient(), keychain: kc, snapshotCache: cache, initialSession: mangoSession)
        XCTAssertEqual(state.crmCustomers.count, 2)
        XCTAssertEqual(state.crmTodosActive.count, 1)
        XCTAssertGreaterThanOrEqual(state.followupBadgeCount, 1)

        // Per-customer L2 360 cache isolation & stats & clearAll
        cache.saveCustomer360Sync(CachedCRMCustomer360(
            site: "mango",
            username: "mango",
            cacheKey: "chat:17192106637@c.us",
            customer: aarron
        ))
        let hit360 = try XCTUnwrap(cache.loadCustomer360(site: "mango", username: "mango", cacheKey: "chat:17192106637@c.us"))
        XCTAssertEqual(hit360.customer.orders.count, 3)
        XCTAssertEqual(hit360.customer.orderSummary.totalSpent, "1641.90")
        XCTAssertNil(cache.loadCustomer360(site: "yang", username: "yang", cacheKey: "chat:17192106637@c.us"))
        XCTAssertGreaterThan(cache.storageStats().messageCacheBytes, 0)
        cache.clearAll()
        XCTAssertEqual(cache.storageStats().messageCacheBytes, 0)
    }

    @MainActor
    func testOptimisticUnreadRecomputationAndUnifiedAppIconBadgeCount() {
        let kc = KeychainStore(service: "com.lunhuiyan.wadesk.test.badge.\(UUID().uuidString)")
        let session = StoredSession(token: "tok", site: "mango", username: "mango", displayName: "Mango", role: "agent")
        let state = AppState(api: MobileAPIClient(), keychain: kc, snapshotCache: nil, initialSession: session)

        let direct1 = ChatSummary(
            chatId: "165052120330375@lid", customerId: "c1", account: "wa1",
            name: "Buyer A", phone: "+13373227700", isGroup: false, unread: 0, pinned: false,
            muted: false, archived: false, tags: [], tier: "S", status: "converted",
            lastMessageText: "Hi", lastMessageSide: "in", lastMessageAt: 1000, avatarUrl: ""
        )
        let archivedUnread = ChatSummary(
            chatId: "999999@lid", customerId: "c2", account: "wa1",
            name: "Archived", phone: "+15550001111", isGroup: false, unread: 4, pinned: false,
            muted: false, archived: true, tags: [], tier: "D", status: "organic",
            lastMessageText: "Old", lastMessageSide: "in", lastMessageAt: 900, avatarUrl: ""
        )
        let grp1 = ChatSummary(
            chatId: "120363999@g.us", customerId: "g1", account: "wa1",
            name: "VIP Group", phone: "", isGroup: true, unread: 2, pinned: false,
            muted: false, archived: false, tags: [], tier: "", status: "",
            lastMessageText: "Shipped", lastMessageSide: "in", lastMessageAt: 1000, avatarUrl: ""
        )
        state.mockStore.hydrateOnlineChats(direct: [direct1], archived: [archivedUnread], groups: [grp1])
        state.syncFromMockStore()
        state.emailCounts = EmailCounts(all: 10, awaiting: 1, unread: 3, unreadMessages: 3, sent: 7, suppressed: 0, blocked: 0)
        state.crmNotifPendingCount = 1
        state.recomputeLocalUnreadCounts()

        // Archived chats MUST NOT inflate directUnreadCount; badge sums direct + group + unread emails + pending notifs
        XCTAssertEqual(state.directUnreadCount, 0)
        XCTAssertEqual(state.groupUnreadCount, 2)
        XCTAssertEqual(state.appIconBadgeCount, 6)

        // Marking direct1 unread immediately bumps directUnreadCount=1 and appIconBadgeCount=7
        state.mockStore.toggleUnread(chatId: direct1.chatId)
        state.syncFromMockStore()
        state.recomputeLocalUnreadCounts()
        XCTAssertEqual(state.directUnreadCount, 1)
        XCTAssertEqual(state.appIconBadgeCount, 7)

        // Marking direct1 read immediately restores directUnreadCount=0 and appIconBadgeCount=6
        state.mockStore.markRead(chatId: direct1.chatId)
        state.syncFromMockStore()
        state.recomputeLocalUnreadCounts()
        XCTAssertEqual(state.directUnreadCount, 0)
        XCTAssertEqual(state.appIconBadgeCount, 6)
    }

    func testChatScrollAnchorPolicyBlocksPrematureOlderHistoryLoad() {
        // Must NOT trigger older history auto-load before bottom settle finishes (prevents landing in middle)
        XCTAssertFalse(ChatScrollAnchorPolicy.shouldAutoLoadOlder(
            hasMoreHistory: true,
            didInitialScroll: true,
            allowAutoLoadOlder: false,
            isLoadingOlder: false,
            hasPendingRestore: false
        ))
        // Must NOT trigger while a scroll restore or active older fetch is in flight
        XCTAssertFalse(ChatScrollAnchorPolicy.shouldAutoLoadOlder(
            hasMoreHistory: true,
            didInitialScroll: true,
            allowAutoLoadOlder: true,
            isLoadingOlder: true,
            hasPendingRestore: false
        ))
        XCTAssertFalse(ChatScrollAnchorPolicy.shouldAutoLoadOlder(
            hasMoreHistory: true,
            didInitialScroll: true,
            allowAutoLoadOlder: true,
            isLoadingOlder: false,
            hasPendingRestore: true
        ))
        // Once settled at bottom and user scrolls up to top, allow lazy older pagination
        XCTAssertTrue(ChatScrollAnchorPolicy.shouldAutoLoadOlder(
            hasMoreHistory: true,
            didInitialScroll: true,
            allowAutoLoadOlder: true,
            isLoadingOlder: false,
            hasPendingRestore: false
        ))
    }

    @MainActor
    func testAllDayForceUpdateAndAppUpdatePushDeepLinkParsing() throws {
        // 1. APNs app_update push payload parses cleanly into .appUpdate(installUrl:)
        let pushUserInfo: [AnyHashable: Any] = [
            "pushType": "app_update",
            "latestVersion": "0.1.0",
            "buildNumber": 20,
            "installUrl": "itms-beta://beta.itunes.apple.com/v1/app/6850141632",
            "forceUpdate": true,
        ]
        let parsedLink = PushPayloadParser.parseDeepLink(from: pushUserInfo)
        XCTAssertEqual(parsedLink, .appUpdate(installUrl: "itms-beta://beta.itunes.apple.com/v1/app/6850141632"))

        // Empty installUrl still parses as .appUpdate("")
        XCTAssertEqual(
            PushPayloadParser.parseDeepLink(from: ["pushType": "app_update"]),
            .appUpdate(installUrl: "")
        )

        // 2. All-day force update JSON (empty forceWindowStart/End/Label) triggers ForceUpdateOverlayView immediately
        let allDayJSON = """
        {
          "platform": "ios",
          "latestVersion": "0.1.0",
          "minSupportedVersion": "0.1.0",
          "buildNumber": 20,
          "minSupportedBuild": 20,
          "releaseNotes": "全天强制更新与发版即时推送上线",
          "installUrl": "itms-beta://beta.itunes.apple.com/v1/app/6850141632",
          "forceUpdate": true,
          "forceUpdatePending": false,
          "updateAvailable": true,
          "inForceWindow": true,
          "forceWindowStart": "",
          "forceWindowEnd": "",
          "forceWindowLabel": ""
        }
        """
        let info = try JSONDecoder().decode(MobileVersionInfo.self, from: Data(allDayJSON.utf8))
        XCTAssertTrue(info.forceUpdate)
        XCTAssertTrue(info.inForceWindow)
        XCTAssertFalse(info.forceUpdatePending)
        XCTAssertEqual(info.forceWindowLabel, "")
        XCTAssertEqual(info.effectiveInstallURL?.absoluteString, "itms-beta://beta.itunes.apple.com/v1/app/6850141632")

        let state = AppState(
            api: MobileAPIClient(),
            keychain: KeychainStore(service: "com.lunhuiyan.wadesk.test.allday.\(UUID().uuidString)"),
            snapshotCache: nil
        )
        state.versionInfo = info
        XCTAssertTrue(state.shouldShowForceUpdateOverlay)
        XCTAssertFalse(state.shouldShowOptionalUpdateBanner)
    }

    @MainActor
    func testSSEFrameParserHandlesBlankLineBoundariesCRLFUTF8AndAppStateLiveSync() {
        // 1. Byte-level SSE parsing MUST emit on \n\n and \r\n\r\n (unlike Swift AsyncBytes.lines which skips empty lines!)
        var parser = SSEFrameParser()
        let rawStream =
            "event: ready\n"
            + "data: {\"site\":\"mango\",\"cursor\":7376}\n"
            + "\n"
            + ": ping 1798411200000\n"
            + "\n"
            + "event: wa\n"
            + "data: {\"seq\":7377,\"event\":\"message.received\",\"chat\":\"43658392936660@lid\",\"text\":\"你好🎉\"}\n"
            + "\n"
        let events = parser.feed(Data(rawStream.utf8))
        XCTAssertEqual(events.count, 2)
        guard events.count == 2 else { return }
        XCTAssertEqual(events[0], MobileSSEEvent(event: "ready", data: #"{"site":"mango","cursor":7376}"#))
        XCTAssertEqual(events[1], MobileSSEEvent(event: "wa", data: #"{"seq":7377,"event":"message.received","chat":"43658392936660@lid","text":"你好🎉"}"#))

        // 2. CRLF (\r\n\r\n) + multi-line data framing
        let crlfPayload = "event: wa\r\ndata: {\"seq\":7378,\r\ndata: \"chat\":\"17192106637@c.us\"}\r\n\r\n"
        let crlfEvents = parser.feed(Data(crlfPayload.utf8))
        XCTAssertEqual(crlfEvents.count, 1)
        XCTAssertEqual(crlfEvents[0].event, "wa")
        XCTAssertEqual(crlfEvents[0].data, "{\"seq\":7378,\n\"chat\":\"17192106637@c.us\"}")

        // 3. AppState processes SSE ready/wa events, advances lastEventSeq, and targets chatSyncSignal cleanly
        let state = AppState(
            api: MobileAPIClient(),
            keychain: KeychainStore(service: "com.lunhuiyan.wadesk.test.sse.\(UUID().uuidString)"),
            snapshotCache: nil
        )
        state.handleIncomingSSEEvent(events[0])
        XCTAssertEqual(state.lastEventSeq, 7376)
        XCTAssertEqual(state.chatSyncSignal(for: "43658392936660@lid"), 0)

        state.handleIncomingSSEEvent(events[1])
        XCTAssertEqual(state.lastEventSeq, 7377)
        XCTAssertEqual(state.chatSyncSignal(for: "43658392936660@lid"), 1)
        XCTAssertEqual(state.chatSyncSignal(for: "other@lid"), 0)

        // 4. Push deep-link routes brand-new @g.us groups to Tab 1 even before groupChats loads, and bumps sync signal
        state.openChatFromPush("120363888888@g.us")
        XCTAssertEqual(state.selectedTab, 1)
        XCTAssertEqual(state.pendingDeepLinkChatId, "120363888888@g.us")
        XCTAssertEqual(state.chatSyncSignal(for: "120363888888@g.us"), 1)

        state.openChatFromPush("43658392936660@lid")
        XCTAssertEqual(state.selectedTab, 0)
        XCTAssertEqual(state.pendingDeepLinkChatId, "43658392936660@lid")
        XCTAssertEqual(state.chatSyncSignal(for: "43658392936660@lid"), 2)
    }

    @MainActor
    func testOrderFulfillmentPosterMetaDecodingEligibilityAndCrossTabStaging() throws {
        // 1. Decode exact /api/crm/orders/poster backend JSON payload
        let posterJSON = """
        {
          "ok": true,
          "customerId": "cust_2f850669bcc9479a9ab3ae9f2b0dbc24",
          "posterToken": "pt_live_abc123",
          "imageProxyUrl": "/api/crm/orders/poster/image?token=pt_live_abc123",
          "downloadUrl": "/api/crm/orders/poster/image?token=pt_live_abc123&download=1",
          "cacheHit": false,
          "renderMs": 1420,
          "orderNo": "US20261224691",
          "storeId": "s0008",
          "storeDomain": "lumornea.com",
          "lang": "en",
          "langSource": "store",
          "maskPrivacy": true,
          "maskPrivacyLocked": true,
          "width": 1200,
          "height": 2680,
          "sizeBytes": 462848,
          "mimeType": "image/jpeg",
          "filename": "VialCove_US20261224691_EN.jpg",
          "expiresAt": "2026-12-28T00:00:00.000Z",
          "trackingNumber": "1Z999AA10123456784",
          "trackingState": "in_transit",
          "photoCounts": { "supplier": 2, "forwarder": 1 },
          "recentOrders": [
            { "orderNo": "US20261224691", "storeId": "s0008", "status": "paid", "isPaid": true, "total": "424.65 USD", "createdAt": "2026-12-24T02:54:23.000Z" },
            { "orderNo": "US20261215102", "storeId": "s0008", "status": "paid", "isPaid": true, "total": "198.00 USD", "createdAt": "2026-12-15T10:12:00.000Z" }
          ]
        }
        """
        let meta = try JSONDecoder().decode(OrderPosterMeta.self, from: Data(posterJSON.utf8))
        XCTAssertTrue(meta.ok)
        XCTAssertEqual(meta.customerId, "cust_2f850669bcc9479a9ab3ae9f2b0dbc24")
        XCTAssertEqual(meta.posterToken, "pt_live_abc123")
        XCTAssertEqual(meta.orderNo, "US20261224691")
        XCTAssertEqual(meta.storeDomain, "lumornea.com")
        XCTAssertTrue(meta.maskPrivacyLocked)
        XCTAssertEqual(meta.trackingStateLabel, "运输中")
        XCTAssertEqual(meta.photoCounts.supplier, 2)
        XCTAssertEqual(meta.photoCounts.forwarder, 1)
        XCTAssertEqual(meta.dimensionsAndSizeLabel, "1200×2680 · 452 KB")
        XCTAssertEqual(meta.recentOrders.count, 2)
        XCTAssertEqual(meta.recentOrders[0].pickerLabel, "US20261224691 · 424.65 USD · 12-24")

        // 2. Verify supportsFulfillmentPoster eligibility rules match Desktop crm-v2.js 1:1
        let formalPaid = try JSONDecoder().decode(CRMOrderRecord.self, from: Data("""
        {"omsOrderId":"s0008:vc2_10044","recordKind":"order","storeId":"s0008","orderNumber":"US20261224691","orderStatus":"paid","fulfillmentStatus":"in_transit","amount":"424.65"}
        """.utf8))
        let manualOrd = try JSONDecoder().decode(CRMOrderRecord.self, from: Data("""
        {"omsOrderId":"manual_001","recordKind":"order","storeId":"chat_sale","orderNumber":"CHAT-1","orderStatus":"paid","amount":"180.00"}
        """.utf8))
        let abandonedOrd = try JSONDecoder().decode(CRMOrderRecord.self, from: Data("""
        {"omsOrderId":"s0008:chk_1","recordKind":"abandoned","storeId":"s0008","orderNumber":"#CHK-1","orderStatus":"abandoned","amount":"120.00"}
        """.utf8))
        let refundedOrd = try JSONDecoder().decode(CRMOrderRecord.self, from: Data("""
        {"omsOrderId":"s0008:vc2_99","recordKind":"order","storeId":"s0008","orderNumber":"US20261201001","orderStatus":"refunded","amount":"150.00"}
        """.utf8))
        XCTAssertTrue(formalPaid.supportsFulfillmentPoster)
        XCTAssertFalse(manualOrd.supportsFulfillmentPoster)
        XCTAssertFalse(abandonedOrd.supportsFulfillmentPoster)
        XCTAssertFalse(refundedOrd.supportsFulfillmentPoster)

        // 3. Cross-tab staging into WhatsApp chat & Email thread composer
        let state = AppState(
            api: MobileAPIClient(),
            keychain: KeychainStore(service: "com.lunhuiyan.wadesk.test.poster.\(UUID().uuidString)"),
            snapshotCache: nil
        )
        let sampleJpeg = Data([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10])
        state.stageOrderPosterForWhatsApp(chatId: "17192106637@c.us", data: sampleJpeg, filename: meta.filename, navigate: true)
        XCTAssertEqual(state.selectedTab, 0)
        XCTAssertEqual(state.pendingDeepLinkChatId, "17192106637@c.us")
        XCTAssertEqual(state.pendingPosterPhotoByChat["17192106637@c.us"]?.filename, "VialCove_US20261224691_EN.jpg")

        let emailStaged = state.stageOrderPosterForEmail(
            threadId: "th_poster_1",
            customerId: "cust_1",
            email: "buyer@example.com",
            data: sampleJpeg,
            filename: meta.filename
        )
        XCTAssertTrue(emailStaged)
        XCTAssertEqual(state.selectedTab, 2)
        XCTAssertEqual(state.pendingDeepLinkEmailThreadId, "th_poster_1")
        XCTAssertEqual(state.pendingPosterEmailAttachmentByThread["th_poster_1"]?.filename, "VialCove_US20261224691_EN.jpg")
        XCTAssertEqual(state.pendingPosterEmailAttachmentByThread["th_poster_1"]?.sizeBytes, sampleJpeg.count)

        // 4. AppState.findCRMCustomerId resolves canonical V2 customerId from crmCustomers even when 360 cache is cold
        let rosterJSON = """
        {"ok":true,"total":1,"items":[{"id":"cust_2f850669bcc9479a9ab3ae9f2b0dbc24","name":"Maria","primaryPhone":"+17875556684","waAvatarChat":"43658392936660@lid"}]}
        """
        let roster = try JSONDecoder().decode(CRMCustomerListResponse.self, from: Data(rosterJSON.utf8))
        state.crmCustomers = roster.items
        let coldChat = ChatSummary(
            chatId: "43658392936660@lid", customerId: "cmxjdsyrj2edo", account: "amxjdpbhprd9d",
            name: "Maria", phone: "+1 (787) 555-6684", isGroup: false, unread: 0, pinned: false,
            muted: false, archived: false, tags: [], tier: "S", status: "converted",
            lastMessageText: "", lastMessageSide: "in", lastMessageAt: 1000, avatarUrl: ""
        )
        XCTAssertEqual(state.findCRMCustomerId(forChat: coldChat), "cust_2f850669bcc9479a9ab3ae9f2b0dbc24")
    }

    @MainActor
    func testPushDeepLinkInboxAndEstimatedAbandonedDecoding() throws {
        // 1. Cold-launch PushDeepLinkInbox buffers and delivers once without crashing
        let inbox = PushDeepLinkInbox()
        XCTAssertNil(inbox.consume())
        inbox.enqueue(.chat(site: "mango", chatId: "43658392936660@lid"))
        XCTAssertEqual(inbox.consume(), .chat(site: "mango", chatId: "43658392936660@lid"))
        XCTAssertNil(inbox.consume())

        let state = AppState(
            api: MobileAPIClient(),
            keychain: KeychainStore(service: "com.lunhuiyan.wadesk.test.inbox.\(UUID().uuidString)"),
            snapshotCache: nil
        )
        state.applyBufferedDeepLink(.systemNotifications(notificationId: "ntf_1"))
        XCTAssertEqual(state.selectedTab, 4)
        XCTAssertTrue(state.pendingOpenNotificationsCenter)

        // 2. Estimated abandoned checkout ($0 lead enriched from catalog) decodes cleanly
        let estJSON = """
        {
          "omsOrderId": "v2:chk_v2_lead_0b3182b909e1",
          "recordKind": "abandoned",
          "storeId": "v2",
          "storeDomain": "v2.vialcovepeptides.com",
          "checkoutUrl": "https://www.dalhoben.com/checkout?restore=abc",
          "orderNumber": "#CHK-V2-82B909E1",
          "orderStatus": "abandoned",
          "amount": "147.00",
          "amountEstimated": true,
          "items": [
            {"sku":"LC216","title":"Lipo-C with Vitamin B12","qty":1,"unitPrice":"69.00","lineTotal":"69.00","priceEstimated":true}
          ]
        }
        """
        let ord = try JSONDecoder().decode(CRMOrderRecord.self, from: Data(estJSON.utf8))
        XCTAssertTrue(ord.amountEstimated)
        XCTAssertEqual(ord.amount, "147.00")
        XCTAssertEqual(ord.checkoutUrl, "https://www.dalhoben.com/checkout?restore=abc")
        XCTAssertEqual(ord.items.first?.priceEstimated, true)
    }

    @MainActor
    func testSalesTickerLiveActivitySummaryAndDeepLinkURL() throws {
        let json = """
        {
          "ok": true,
          "dayKey": "2026-12-29",
          "todayOrderCount": 3,
          "todayRevenue": "1284.70",
          "currency": "USD",
          "updatedAtEpoch": 1798531200,
          "latest": {
            "customerId": "cust_533",
            "customerName": "Karen Torres Colon",
            "orderNo": "PR20261229515",
            "amount": "347.90",
            "storeDomain": "dalhoben.com",
            "tierBadge": "新晋 S 级",
            "paidAt": "2026-12-29T07:05:09.000Z"
          }
        }
        """
        let summary = try JSONDecoder().decode(TodaySalesSummaryResponse.self, from: Data(json.utf8))
        XCTAssertEqual(summary.dayKey, "2026-12-29")
        XCTAssertEqual(summary.todayOrderCount, 3)
        XCTAssertEqual(summary.todayRevenue, "1284.70")
        let cs = summary.toContentState()
        XCTAssertEqual(cs.latestCustomerName, "Karen Torres Colon")
        XCTAssertEqual(cs.latestOrderNo, "PR20261229515")
        XCTAssertEqual(cs.latestStoreDomain, "dalhoben.com")
        XCTAssertEqual(SalesTickerAttributes.formatCurrency(cs.todayRevenue), "$1,284.70")
        XCTAssertEqual(SalesTickerAttributes.compactCurrency("12800.00"), "$12.8k")

        let state = AppState(
            api: MobileAPIClient(),
            keychain: KeychainStore(service: "com.lunhuiyan.wadesk.test.url.\(UUID().uuidString)"),
            snapshotCache: nil
        )
        state.handleDeepLinkURL(URL(string: "wadesk://notifications")!)
        XCTAssertEqual(state.selectedTab, 4)
        XCTAssertTrue(state.pendingOpenNotificationsCenter)
    }

    @MainActor
    func testMultiSiteCompositeKeyIsolationAndFiltering() throws {
        // 1. Same buyer phone/chatId on two different sub-sites stays strictly separated with composite keys
        let buyerA = ChatSummary(
            site: "mango",
            chatId: "17875551234@c.us",
            customerId: "c_1",
            account: "wa1",
            name: "Carlos (Site 1)",
            phone: "+17875551234",
            isGroup: false,
            unread: 2,
            pinned: false,
            muted: false,
            archived: false,
            tags: ["tag_vip"],
            tier: "S",
            status: "converted",
            lastMessageText: "Msg on mango",
            lastMessageSide: "in",
            lastMessageAt: 2000,
            avatarUrl: "/api/wa/avatar?account=wa1&chat=17875551234%40c.us"
        )
        let buyerB = ChatSummary(
            site: "mango-2",
            chatId: "17875551234@c.us",
            customerId: "c_1",
            account: "wa1",
            name: "Carlos (Site 2)",
            phone: "+17875551234",
            isGroup: false,
            unread: 1,
            pinned: false,
            muted: false,
            archived: false,
            tags: [],
            tier: "S",
            status: "converted",
            lastMessageText: "Msg on mango-2",
            lastMessageSide: "in",
            lastMessageAt: 3000,
            avatarUrl: "/api/wa/avatar?account=wa1&chat=17875551234%40c.us"
        )
        XCTAssertNotEqual(buyerA.id, buyerB.id)
        XCTAssertEqual(buyerA.compositeKey, "mango::17875551234@c.us")
        XCTAssertEqual(buyerB.compositeKey, "mango-2::17875551234@c.us")
        XCTAssertEqual(buyerA.resolvedAvatarPath, "/site/mango/api/wa/avatar?account=wa1&chat=17875551234%40c.us")
        XCTAssertEqual(buyerB.resolvedAvatarPath, "/site/mango-2/api/wa/avatar?account=wa1&chat=17875551234%40c.us")

        // 2. MockWorkspaceStore preserves both chats, isolates notes/tasks/messages per site, and filters by site/account
        let store = MockWorkspaceStore()
        let acc1 = WAAccountStatus(site: "mango", account: "wa1", state: "online", phone: "+13032461035", name: "Line 1", restricted: false)
        let acc2 = WAAccountStatus(site: "mango-2", account: "wa1", state: "online", phone: "+13142247402", name: "Line 2", restricted: false)
        XCTAssertNotEqual(acc1.id, acc2.id)
        store.hydrateOnlineAccounts([acc1, acc2])
        store.hydrateOnlineChats(direct: [buyerB, buyerA], groups: [])
        XCTAssertEqual(store.listDirect().count, 2)
        XCTAssertEqual(store.listDirect(accountFilter: "site:mango").map(\.compositeKey), ["mango::17875551234@c.us"])
        XCTAssertEqual(store.listDirect(accountFilter: "mango-2::wa1").map(\.compositeKey), ["mango-2::17875551234@c.us"])

        store.updateChatProfile(chatId: buyerA.compositeKey, notes: "Note site 1")
        store.updateChatProfile(chatId: buyerB.compositeKey, notes: "Note site 2")
        XCTAssertEqual(store.customerProfile(for: buyerA.compositeKey)?.notes, "Note site 1")
        XCTAssertEqual(store.customerProfile(for: buyerB.compositeKey)?.notes, "Note site 2")

        // 3. Push payload parses exact (site, chatId) deep link
        let pushPayload: [AnyHashable: Any] = [
            "site": "mango-2",
            "chatId": "17875551234@c.us",
        ]
        XCTAssertEqual(PushPayloadParser.parseDeepLink(from: pushPayload), .chat(site: "mango-2", chatId: "17875551234@c.us"))

        // 4. StoredSession backward compatibility & multi-site decoding
        let oldSessionJSON = #"{"token":"t1","site":"mango","username":"mango","displayName":"芒果","role":"agent"}"#
        let decodedOld = try JSONDecoder().decode(StoredSession.self, from: Data(oldSessionJSON.utf8))
        XCTAssertEqual(decodedOld.effectiveSites, ["mango"])
        XCTAssertFalse(decodedOld.isMultiSite)

        let multiSession = StoredSession(token: "t2", site: "mango", sites: ["mango", "mango-2", "mango-3"], username: "mango", displayName: "芒果")
        XCTAssertTrue(multiSession.isMultiSite)
        XCTAssertEqual(multiSession.effectiveSites.count, 3)
    }
}
