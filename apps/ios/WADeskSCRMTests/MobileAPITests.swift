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
    func testMockWorkspaceStoreSeparatesDirectAndGroupsAndSupportsInteractiveMutations() {
        let store = MockWorkspaceStore(allowLocalSeed: false)
        let direct = store.listDirect(search: "")
        let groups = store.listGroups(search: "")
        XCTAssertEqual(direct.count, 6)
        XCTAssertEqual(groups.count, 3)
        XCTAssertTrue(direct.allSatisfy { !$0.isGroup })
        XCTAssertTrue(groups.allSatisfy { $0.isGroup })

        // Verify outbound translation preview and 3 AI rewrite strategies
        let sofiaId = "5215512345678@c.us"
        let preview = store.translateDraft(chinese: "500件包税18.2美元", chatId: sofiaId)
        XCTAssertFalse(preview.foreignText.isEmpty)
        XCTAssertFalse(preview.backTranslation.isEmpty)

        let options = store.rewriteOptions(draft: "", chatId: sofiaId)
        XCTAssertEqual(options.count, 3)

        // Verify sending outgoing message clears unread and appends chronologically
        let beforeCount = store.messages(for: sofiaId).count
        let sent = store.appendOutgoing(chatId: sofiaId, text: preview.foreignText, chinesePreview: preview.backTranslation)
        XCTAssertEqual(store.messages(for: sofiaId).count, beforeCount + 1)
        XCTAssertEqual(store.chat(for: sofiaId)?.unread, 0)
        store.revokeMessage(chatId: sofiaId, messageId: sent.id)
        XCTAssertEqual(store.messages(for: sofiaId).last?.status, "revoked")

        // Verify voice transcription populates both original text and Chinese translation
        let transcribed = store.transcribeVoice(chatId: sofiaId, messageId: "m_s4")
        XCTAssertNotNil(transcribed)
        XCTAssertFalse(transcribed?.text.isEmpty ?? true)
        XCTAssertFalse(transcribed?.translation.isEmpty ?? true)

        // Verify customer card update & follow-up task creation
        store.updateCustomer(chatId: sofiaId, name: "Sofia VIP", tier: "S", status: "converted", tags: ["VIP"], notes: "Confirmed 500 pcs")
        store.addTask(customerId: "c_sofia", title: "发形式发票", due: "今天 20:00")
        let detail = store.customerDetail(for: sofiaId)
        XCTAssertEqual(detail?.chat.name, "Sofia VIP")
        XCTAssertEqual(detail?.chat.status, "converted")
        XCTAssertTrue(detail?.tasks.contains(where: { $0.title == "发形式发票" }) ?? false)

        // Verify simulated incoming message raises unread count and yields banner
        let banner = store.simulateIncomingMessage()
        XCTAssertEqual(banner.chatId, "393471122334@c.us")
        XCTAssertGreaterThan(store.chat(for: banner.chatId)?.unread ?? 0, 0)
    }
}
