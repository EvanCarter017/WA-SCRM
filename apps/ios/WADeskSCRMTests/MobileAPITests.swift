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
}
