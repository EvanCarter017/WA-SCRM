import XCTest
@testable import WADeskSCRM

final class MobileAPITests: XCTestCase {
    func testAPNsHexTokenConversion() {
        let raw = Data([0x0A, 0xFF, 0x00, 0x1B])
        XCTAssertEqual(PushPayloadParser.hexToken(from: raw), "0aff001b")
    }

    func testPushDeepLinkChatIdExtraction() {
        let payload: [AnyHashable: Any] = [
            "chatId": "15551234567@c.us",
            "site": "alice",
            "isGroup": false,
        ]
        XCTAssertEqual(PushPayloadParser.extractChatId(from: payload), "15551234567@c.us")
        XCTAssertNil(PushPayloadParser.extractChatId(from: ["site": "alice"]))
    }

    func testDecodeChatListResponse() throws {
        let json = """
        {
          "site": "alice",
          "tab": "all",
          "total": 1,
          "directUnreadCount": 2,
          "groupUnreadCount": 1,
          "docVersion": 12,
          "lastEventSeq": 45,
          "chats": [
            {
              "chatId": "15551112222@c.us",
              "customerId": "c1",
              "account": "wa1",
              "name": "VIP Client",
              "phone": "15551112222",
              "isGroup": false,
              "unread": 2,
              "pinned": true,
              "muted": false,
              "archived": false,
              "tags": ["VIP"],
              "tier": "A",
              "status": "organic",
              "lastMessageText": "Can you quote 500 units?",
              "lastMessageSide": "in",
              "lastMessageAt": 1700000099000,
              "avatarUrl": "/api/wa/avatar?account=wa1&chat=15551112222%40c.us"
            }
          ]
        }
        """
        let decoded = try JSONDecoder().decode(ChatListResponse.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.site, "alice")
        XCTAssertEqual(decoded.directUnreadCount, 2)
        XCTAssertEqual(decoded.groupUnreadCount, 1)
        XCTAssertEqual(decoded.chats.first?.name, "VIP Client")
        XCTAssertEqual(decoded.chats.first?.pinned, true)
    }

    @MainActor
    func testMockWorkspaceStoreV1aFullWorkflows() {
        let store = MockWorkspaceStore(allowLocalSeed: false)
        let direct = store.listDirect(search: "")
        let groups = store.listGroups(search: "")
        XCTAssertEqual(direct.count, 6)
        XCTAssertEqual(groups.count, 3)
        XCTAssertTrue(direct.allSatisfy { !$0.isGroup })
        XCTAssertTrue(groups.allSatisfy { $0.isGroup })

        let sofiaId = "5215512345678@c.us"
        let marcusId = "13105559821@c.us"

        // Outbound translation preview + 3 AI rewrite strategies + quote catalog + materials
        let preview = store.translateDraft(chinese: "500件包税18.2美元", chatId: sofiaId)
        XCTAssertFalse(preview.foreignText.isEmpty)
        XCTAssertFalse(preview.backTranslation.isEmpty)
        XCTAssertEqual(store.rewriteOptions(draft: "", chatId: sofiaId).count, 3)
        XCTAssertGreaterThanOrEqual(store.quoteCatalog.count, 4)
        XCTAssertGreaterThanOrEqual(store.materialAssets.count, 3)

        // Send, react, edit, forward, revoke
        let beforeCount = store.messages(for: sofiaId).count
        let sent = store.appendOutgoing(chatId: sofiaId, text: preview.foreignText, chinesePreview: preview.backTranslation)
        XCTAssertEqual(store.messages(for: sofiaId).count, beforeCount + 1)

        store.toggleReaction(chatId: sofiaId, messageId: sent.id, emoji: "👍")
        XCTAssertEqual(store.messages(for: sofiaId).last?.reactions, ["👍"])

        store.editMessage(chatId: sofiaId, messageId: sent.id, newText: "Updated quote text")
        XCTAssertEqual(store.messages(for: sofiaId).last?.text, "Updated quote text")
        XCTAssertEqual(store.messages(for: sofiaId).last?.edited, true)

        let marcusBefore = store.messages(for: marcusId).count
        store.forwardMessage(store.messages(for: sofiaId).last!, toChatIds: [marcusId])
        XCTAssertEqual(store.messages(for: marcusId).count, marcusBefore + 1)

        store.revokeMessage(chatId: sofiaId, messageId: sent.id)
        XCTAssertEqual(store.messages(for: sofiaId).last?.status, "revoked")

        // Voice transcription + Group info + Follow-up overview + New chat check
        let transcribed = store.transcribeVoice(chatId: sofiaId, messageId: "m_s4")
        XCTAssertFalse(transcribed?.translation.isEmpty ?? true)

        let groupDetail = store.groupInfo(for: "120363044118822@g.us")
        XCTAssertGreaterThanOrEqual(groupDetail.members.count, 2)

        XCTAssertFalse(store.followupOverviewItems().isEmpty)

        let numCheck = store.checkNumber("+1 415 555 0199")
        XCTAssertTrue(numCheck.registered)
        let created = store.ensureNewDirectChat(phone: "+1 415 555 0199", name: "Bay Area Lead")
        XCTAssertEqual(store.chat(for: created.chatId)?.name, "Bay Area Lead")

        // Customer card update & task
        store.updateCustomer(chatId: sofiaId, name: "Sofia VIP", tier: "S", status: "converted", tags: ["VIP"], notes: "Confirmed 500 pcs")
        store.addTask(customerId: "c_sofia", title: "发形式发票", due: "今天 20:00")
        let detail = store.customerDetail(for: sofiaId)
        XCTAssertEqual(detail?.chat.name, "Sofia VIP")
        XCTAssertEqual(detail?.chat.status, "converted")
        XCTAssertTrue(detail?.tasks.contains(where: { $0.title == "发形式发票" }) ?? false)

        // Simulated incoming push banner
        let banner = store.simulateIncomingMessage()
        XCTAssertFalse(banner.chatId.isEmpty)
        XCTAssertGreaterThan(store.chat(for: banner.chatId)?.unread ?? 0, 0)
    }
}
