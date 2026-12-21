import UIKit
import XCTest
@testable import WADeskSCRM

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
}
