import Foundation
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
}

enum LocalMediaResolver {
    static var documentsDir: URL {
        FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
    }

    static var seedSnapshotURL: URL {
        documentsDir.appendingPathComponent("seed-snapshot.json")
    }

    static func loadAvatarImage(relativePath: String) -> UIImage? {
        guard !relativePath.isEmpty, !relativePath.hasPrefix("/api/"), !relativePath.contains("..") else { return nil }
        let url = documentsDir.appendingPathComponent(relativePath)
        return UIImage(contentsOfFile: url.path)
    }

    static func loadMediaImage(relativePath: String?) -> UIImage? {
        guard let rel = relativePath, !rel.isEmpty, !rel.contains("..") else { return nil }
        let url = documentsDir.appendingPathComponent(rel)
        return UIImage(contentsOfFile: url.path)
    }

    static func saveTemporaryPhoto(_ image: UIImage) -> String? {
        guard let data = image.jpegData(compressionQuality: 0.82) else { return nil }
        let dir = documentsDir.appendingPathComponent("media", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let name = "local_\(UUID().uuidString.prefix(8)).jpg"
        let target = dir.appendingPathComponent(name)
        do {
            try data.write(to: target)
            return "media/\(name)"
        } catch {
            return nil
        }
    }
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

    var quickScripts: [QuickScriptItem] = [
        QuickScriptItem(
            id: "qs1",
            category: "报价",
            title: "500件阶梯报价与交期",
            foreignText: "For 500 pcs, our factory-direct price is $18.50/unit FOB Shenzhen, lead time 5–7 business days with DHL Express door-to-door.",
            chineseHint: "500件工厂直供价 $18.50/件，5-7个工作日出货，支持DHL直达。",
            pinned: true
        ),
        QuickScriptItem(
            id: "qs2",
            category: "物流",
            title: "发单号与签收跟进",
            foreignText: "Your parcel has been picked up by DHL! Tracking #8492017462 — estimated delivery in 4–6 working days. I'll keep an eye on it for you.",
            chineseHint: "包裹已交DHL揽收，单号8492017462，预计4-6个工作日送达，我会持续盯单。",
            pinned: true
        ),
        QuickScriptItem(
            id: "qs3",
            category: "破冰",
            title: "新询盘礼貌开场",
            foreignText: "Hi! Thanks for reaching out. Could you share the quantity and destination country so I can prepare an accurate landed quote for you?",
            chineseHint: "您好，感谢咨询！麻烦告知大概采购数量和目的国家，我马上给您核算含运费报价。",
            pinned: false
        ),
        QuickScriptItem(
            id: "qs4",
            category: "促单",
            title: "样品确认后推进首单",
            foreignText: "Glad to hear the sample quality met your expectations! If we lock the 300-unit trial batch this week, I can reserve priority production slots for you.",
            chineseHint: "很高兴样品让您满意！本周确认300件试单我可以帮您优先锁产线排期。",
            pinned: false
        ),
        QuickScriptItem(
            id: "qs5",
            category: "收款",
            title: "付款方式说明（T/T & PayPal）",
            foreignText: "We accept 30% deposit via Bank T/T, Wise, or PayPal before production, and 70% balance against packing inspection photos before dispatch.",
            chineseHint: "支持T/T银行转账、Wise或PayPal，30%定金排产，出货前发验货图付尾款。",
            pinned: false
        ),
    ]

    let quoteCatalog: [QuoteCatalogItem] = [
        QuoteCatalogItem(id: "q1", sku: "PRO-500-EM", name: "祖母绿硬质礼盒主款", unitPrice: 18.20, currency: "$", moq: 100, unit: "pcs"),
        QuoteCatalogItem(id: "q2", sku: "STD-200-MT", name: "哑光经典款（支持压印Logo）", unitPrice: 14.80, currency: "$", moq: 200, unit: "pcs"),
        QuoteCatalogItem(id: "q3", sku: "BOX-GIFT-01", name: "定制加厚天地盖礼盒", unitPrice: 2.40, currency: "$", moq: 100, unit: "pcs"),
        QuoteCatalogItem(id: "q4", sku: "DDP-AIR-MX", name: "墨西哥/欧美空派双清包税运费", unitPrice: 3.10, currency: "$", moq: 50, unit: "pcs"),
        QuoteCatalogItem(id: "q5", sku: "SMP-KIT-05", name: "5件装高质样品套组（含DHL）", unitPrice: 65.00, currency: "$", moq: 1, unit: "set"),
    ]

    let materialAssets: [MaterialAssetItem] = [
        MaterialAssetItem(id: "mat_1", group: "产品实拍", title: "2026 热销新品九宫格高清图", kind: "image", sizeLabel: "1.8 MB", caption: "Here is our 2026 best-seller lineup with real studio photos."),
        MaterialAssetItem(id: "mat_2", group: "产品实拍", title: "定制礼盒烫金工艺微距实拍", kind: "image", sizeLabel: "2.1 MB", caption: "Close-up of our gold-foil custom logo box finish."),
        MaterialAssetItem(id: "mat_3", group: "报价与手册", title: "2026 英文完整产品目录.pdf", kind: "pdf", sizeLabel: "6.4 MB", caption: "Attached is our full 2026 wholesale product catalog (USD pricing)."),
        MaterialAssetItem(id: "mat_4", group: "工厂资质", title: "深圳厂区质检与装柜实拍视频", kind: "video", sizeLabel: "8.2 MB", caption: "Quick walkthrough of our QC line and export packing process."),
    ]

    let waAccounts: [WAAccountStatus] = [
        WAAccountStatus(account: "wa_main", state: "online", phone: "+86 138 0013 8000", name: "主业务号 · S1", restricted: false),
        WAAccountStatus(account: "wa_backup", state: "online", phone: "+852 5123 4567", name: "欧美大客专号 · S2", restricted: false),
    ]

    init(allowLocalSeed: Bool = true) {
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
            // Ensure real snapshot still has actionable sample follow-up items if none were recorded yet, so Tab 3 is verifiable.
            if self.tasksByCustomer.isEmpty, let first = seed.directChats.first {
                self.tasksByCustomer[first.customerId] = [
                    FollowupTask(id: "t_demo_1", customerId: first.customerId, title: "跟进客户最新报价反馈并确认交期", due: "今天 18:00", done: false)
                ]
                if seed.directChats.count > 1 {
                    let second = seed.directChats[1]
                    self.tasksByCustomer[second.customerId] = [
                        FollowupTask(id: "t_demo_2", customerId: second.customerId, title: "二次触达客户确认样品 / 订单细节", due: "已逾期 · 昨天", done: false)
                    ]
                }
            }
            return
        }

        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let min: Int64 = 60_000
        let hour: Int64 = 3_600_000

        self.directChats = [
            ChatSummary(
                chatId: "5215512345678@c.us",
                customerId: "c_sofia",
                account: "wa_main",
                name: "Sofia Martinez · 墨西哥批发",
                phone: "+52 55 1234 5678",
                isGroup: false,
                unread: 2,
                pinned: true,
                muted: false,
                archived: false,
                tags: ["VIP大客", "询价500件", "墨城"],
                tier: "S",
                status: "organic",
                lastMessageText: "¿Cuál es el mejor precio para 500 unidades con envío a CDMX?",
                lastMessageSide: "in",
                lastMessageAt: nowMs - 4 * min,
                avatarUrl: ""
            ),
            ChatSummary(
                chatId: "13105559821@c.us",
                customerId: "c_marcus",
                account: "wa_main",
                name: "Marcus Vance · US Dropship",
                phone: "+1 (310) 555-9821",
                isGroup: false,
                unread: 1,
                pinned: true,
                muted: false,
                archived: false,
                tags: ["欧美渠道", "物流追单"],
                tier: "A",
                status: "converted",
                lastMessageText: "Got the photo! Can you double check if DHL picked it up today?",
                lastMessageSide: "in",
                lastMessageAt: nowMs - 22 * min,
                avatarUrl: ""
            ),
            ChatSummary(
                chatId: "5511988776655@c.us",
                customerId: "c_lucas",
                account: "wa_main",
                name: "Lucas Oliveira · 巴西复购",
                phone: "+55 11 98877-6655",
                isGroup: false,
                unread: 0,
                pinned: false,
                muted: false,
                archived: false,
                tags: ["复购老客", "语音偏好"],
                tier: "A",
                status: "converted",
                lastMessageText: "[语音 0:14] 点击可一键转文字",
                lastMessageSide: "in",
                lastMessageAt: nowMs - 2 * hour,
                avatarUrl: ""
            ),
            ChatSummary(
                chatId: "393471122334@c.us",
                customerId: "c_elena",
                account: "wa_main",
                name: "Elena Rossi · 米兰买手店",
                phone: "+39 347 112 2334",
                isGroup: false,
                unread: 1,
                pinned: false,
                muted: false,
                archived: false,
                tags: ["样品好评", "待首单"],
                tier: "B",
                status: "organic",
                lastMessageText: "The matte finish looks amazing in person! What is the MOQ for custom logo?",
                lastMessageSide: "in",
                lastMessageAt: nowMs - 5 * hour,
                avatarUrl: ""
            ),
            ChatSummary(
                chatId: "971504455667@c.us",
                customerId: "c_ahmed",
                account: "wa_main",
                name: "Ahmed Al-Mansoor · 迪拜代理",
                phone: "+971 50 445 5667",
                isGroup: false,
                unread: 0,
                pinned: false,
                muted: true,
                archived: false,
                tags: ["中东经销"],
                tier: "B",
                status: "organic",
                lastMessageText: "Let's review the updated catalog next Monday.",
                lastMessageSide: "out",
                lastMessageAt: nowMs - 26 * hour,
                avatarUrl: ""
            ),
            ChatSummary(
                chatId: "447700900412@c.us",
                customerId: "c_liam",
                account: "wa_main",
                name: "Liam O'Connor · Meta广告线索",
                phone: "+44 7700 900412",
                isGroup: false,
                unread: 0,
                pinned: false,
                muted: false,
                archived: false,
                tags: ["Meta广告", "新线索"],
                tier: "C",
                status: "organic",
                lastMessageText: "Hi, saw your reel on Instagram. Do you ship to London?",
                lastMessageSide: "in",
                lastMessageAt: nowMs - 30 * hour,
                avatarUrl: ""
            ),
        ]

        self.groupChats = [
            ChatSummary(
                chatId: "120363044118822@g.us",
                customerId: "g_factory",
                account: "wa_main",
                name: "深圳工厂出货协同群",
                phone: "",
                isGroup: true,
                unread: 2,
                pinned: true,
                muted: false,
                archived: false,
                tags: ["内部协同"],
                tier: "",
                status: "",
                lastMessageText: "陈厂长：Sofia 这批500件外箱贴标已完成，下午4点装车",
                lastMessageSide: "in",
                lastMessageAt: nowMs - 9 * min,
                avatarUrl: ""
            ),
            ChatSummary(
                chatId: "120363099227744@g.us",
                customerId: "g_sofia_deal",
                account: "wa_main",
                name: "Sofia 500件大单三方群",
                phone: "",
                isGroup: true,
                unread: 1,
                pinned: false,
                muted: false,
                archived: false,
                tags: ["大单专项"],
                tier: "",
                status: "",
                lastMessageText: "Sofia: Could we add 50 spare gift boxes into the same shipment?",
                lastMessageSide: "in",
                lastMessageAt: nowMs - 48 * min,
                avatarUrl: ""
            ),
            ChatSummary(
                chatId: "120363011884455@g.us",
                customerId: "g_us_wh",
                account: "wa_main",
                name: "美西海外仓补货通知群",
                phone: "",
                isGroup: true,
                unread: 0,
                pinned: false,
                muted: true,
                archived: false,
                tags: ["仓储"],
                tier: "",
                status: "",
                lastMessageText: "仓储系统：LAX-02 货柜已完成入库上架 1,200 件",
                lastMessageSide: "in",
                lastMessageAt: nowMs - 18 * hour,
                avatarUrl: ""
            ),
        ]

        self.notesByChat = [
            "5215512345678@c.us": "墨西哥城连锁美妆采购负责人，偏好西语沟通，重点关注清关包税与交期稳定性。历史已下过 100 件试单，对包装质感很满意。",
            "13105559821@c.us": "洛杉矶独立站卖家，每周稳定出 200-300 单，要求打包前发实拍核对。",
            "5511988776655@c.us": "圣保罗批发商，习惯发葡语语音条，成交干脆。",
            "393471122334@c.us": "米兰线下精品店，对定制 Logo 起订量敏感。",
        ]

        self.languageByChat = [
            "5215512345678@c.us": "西班牙语 (es-MX)",
            "13105559821@c.us": "英语 (en-US)",
            "5511988776655@c.us": "葡萄牙语 (pt-BR)",
            "393471122334@c.us": "英语 (en-EU)",
            "971504455667@c.us": "英语 (en-AE)",
            "447700900412@c.us": "英语 (en-GB)",
        ]

        self.countryByChat = [
            "5215512345678@c.us": "墨西哥 · UTC-6",
            "13105559821@c.us": "美国西部 · UTC-8",
            "5511988776655@c.us": "巴西 · UTC-3",
            "393471122334@c.us": "意大利 · UTC+1",
            "971504455667@c.us": "阿联酋 · UTC+4",
            "447700900412@c.us": "英国 · UTC+0",
        ]

        self.tasksByCustomer = [
            "c_sofia": [
                FollowupTask(id: "t1", customerId: "c_sofia", title: "发 500 件含墨城空派双清阶梯报价 PDF", due: "今天 18:00", done: false),
                FollowupTask(id: "t2", customerId: "c_sofia", title: "确认定制贴标 AI 设计稿尺寸", due: "明天 11:00", done: false),
            ],
            "c_marcus": [
                FollowupTask(id: "t3", customerId: "c_marcus", title: "发 DHL 揽收单号并同步预计签收日", due: "已逾期 · 昨天", done: false),
            ],
            "c_elena": [
                FollowupTask(id: "t4", customerId: "c_elena", title: "发 200 件小批 Logo 定制方案促成首单", due: "今天 20:00", done: false),
            ],
        ]

        self.messagesByChat = [
            "5215512345678@c.us": [
                ChatMessage(
                    id: "m_s1", waId: "wa_s1", chatId: "5215512345678@c.us", account: "wa_main",
                    side: "in", type: "text",
                    text: "Hola! Ya recibimos las 100 muestras, a nuestros clientes les encantó el empaque.",
                    translation: "你好！我们已经收到 100 件样品了，我们的客户非常喜欢这个包装质感。",
                    translatedTo: "zh", senderName: "Sofia Martinez", senderPhone: "5215512345678",
                    quotedId: "", quotedText: "", status: "read", hasMedia: false, media: nil,
                    timestampMs: nowMs - 26 * hour, at: "", reactions: ["❤️"]
                ),
                ChatMessage(
                    id: "m_s2", waId: "wa_s2", chatId: "5215512345678@c.us", account: "wa_main",
                    side: "out", type: "text",
                    text: "¡Qué alegría escuchar eso, Sofia! Ya tenemos lista la línea de producción si desean avanzar con el lote formal.",
                    translation: "太开心听到这个反馈了，Sofia！如果准备推进正式大货，我们产线已经随时待命。",
                    translatedTo: "zh", senderName: "", senderPhone: "",
                    quotedId: "m_s1", quotedText: "Hola! Ya recibimos las 100 muestras...", status: "read", hasMedia: false, media: nil,
                    timestampMs: nowMs - 36 * min, at: ""
                ),
                ChatMessage(
                    id: "m_s3", waId: "wa_s3", chatId: "5215512345678@c.us", account: "wa_main",
                    side: "in", type: "image",
                    text: "Queremos este mismo tono verde esmeralda con caja rígida.",
                    translation: "我们要这种一样的祖母绿色配硬质礼盒。",
                    translatedTo: "zh", senderName: "Sofia Martinez", senderPhone: "5215512345678",
                    quotedId: "", quotedText: "", status: "read", hasMedia: true,
                    media: ChatMediaInfo(mime: "image/jpeg", filename: "emerald-box-ref.jpg", kind: "image"),
                    timestampMs: nowMs - 11 * min, at: ""
                ),
                ChatMessage(
                    id: "m_s4", waId: "wa_s4", chatId: "5215512345678@c.us", account: "wa_main",
                    side: "in", type: "audio",
                    text: "",
                    translation: "",
                    translatedTo: "", senderName: "Sofia Martinez", senderPhone: "5215512345678",
                    quotedId: "", quotedText: "", status: "read", hasMedia: true,
                    media: ChatMediaInfo(mime: "audio/ogg", filename: "voice-0018.ogg", kind: "audio"),
                    timestampMs: nowMs - 7 * min, at: ""
                ),
                ChatMessage(
                    id: "m_s5", waId: "wa_s5", chatId: "5215512345678@c.us", account: "wa_main",
                    side: "in", type: "text",
                    text: "¿Cuál es el mejor precio para 500 unidades con envío a CDMX? Si el precio funciona cerramos hoy mismo.",
                    translation: "500 件发到墨西哥城的最低含运费报价是多少？价格合适的话我们今天就能敲定。",
                    translatedTo: "zh", senderName: "Sofia Martinez", senderPhone: "5215512345678",
                    quotedId: "", quotedText: "", status: "delivered", hasMedia: false, media: nil,
                    timestampMs: nowMs - 4 * min, at: ""
                ),
            ],
            "13105559821@c.us": [
                ChatMessage(
                    id: "m_m1", waId: "wa_m1", chatId: "13105559821@c.us", account: "wa_main",
                    side: "out", type: "image",
                    text: "All 240 units packed and labeled for Los Angeles — attaching carton inspection photo.",
                    translation: "发往洛杉矶的 240 件已全部打包贴标，附上外箱质检实拍。",
                    translatedTo: "zh", senderName: "", senderPhone: "",
                    quotedId: "", quotedText: "", status: "read", hasMedia: true,
                    media: ChatMediaInfo(mime: "image/jpeg", filename: "dhl-cartons-240.jpg", kind: "image"),
                    timestampMs: nowMs - 40 * min, at: ""
                ),
                ChatMessage(
                    id: "m_m2", waId: "wa_m2", chatId: "13105559821@c.us", account: "wa_main",
                    side: "in", type: "text",
                    text: "Got the photo! Can you double check if DHL picked it up today?",
                    translation: "收到照片了！麻烦帮忙二次确认一下 DHL 今天有没有揽收？",
                    translatedTo: "zh", senderName: "Marcus Vance", senderPhone: "13105559821",
                    quotedId: "m_m1", quotedText: "All 240 units packed and labeled...", status: "read", hasMedia: false, media: nil,
                    timestampMs: nowMs - 22 * min, at: ""
                ),
            ],
            "5511988776655@c.us": [
                ChatMessage(
                    id: "m_l1", waId: "wa_l1", chatId: "5511988776655@c.us", account: "wa_main",
                    side: "in", type: "audio",
                    text: "",
                    translation: "",
                    translatedTo: "", senderName: "Lucas Oliveira", senderPhone: "5511988776655",
                    quotedId: "", quotedText: "", status: "read", hasMedia: true,
                    media: ChatMediaInfo(mime: "audio/ogg", filename: "pt-voice-0014.ogg", kind: "audio"),
                    timestampMs: nowMs - 2 * hour, at: ""
                ),
            ],
            "393471122334@c.us": [
                ChatMessage(
                    id: "m_e1", waId: "wa_e1", chatId: "393471122334@c.us", account: "wa_main",
                    side: "in", type: "text",
                    text: "The matte finish looks amazing in person! What is the MOQ for custom logo?",
                    translation: "实物哑光质感太惊艳了！定制我们自己的 Logo 起订量是多少？",
                    translatedTo: "zh", senderName: "Elena Rossi", senderPhone: "393471122334",
                    quotedId: "", quotedText: "", status: "read", hasMedia: false, media: nil,
                    timestampMs: nowMs - 5 * hour, at: ""
                ),
            ],
            "971504455667@c.us": [
                ChatMessage(
                    id: "m_a1", waId: "wa_a1", chatId: "971504455667@c.us", account: "wa_main",
                    side: "out", type: "text",
                    text: "Let's review the updated catalog next Monday.",
                    translation: "我们下周一一起过一下新版产品目录。",
                    translatedTo: "zh", senderName: "", senderPhone: "",
                    quotedId: "", quotedText: "", status: "delivered", hasMedia: false, media: nil,
                    timestampMs: nowMs - 26 * hour, at: ""
                ),
            ],
            "447700900412@c.us": [
                ChatMessage(
                    id: "m_li1", waId: "wa_li1", chatId: "447700900412@c.us", account: "wa_main",
                    side: "in", type: "text",
                    text: "Hi, saw your reel on Instagram. Do you ship to London?",
                    translation: "你好，在 Instagram 看到你们短视频，支持发伦敦吗？",
                    translatedTo: "zh", senderName: "Liam O'Connor", senderPhone: "447700900412",
                    quotedId: "", quotedText: "", status: "read", hasMedia: false, media: nil,
                    timestampMs: nowMs - 30 * hour, at: ""
                ),
            ],
            "120363044118822@g.us": [
                ChatMessage(
                    id: "m_gf1", waId: "wa_gf1", chatId: "120363044118822@g.us", account: "wa_main",
                    side: "in", type: "text",
                    text: "今天美西和墨城两票货的报关单已出，仓库核对箱数。",
                    translation: "", translatedTo: "", senderName: "物流-小王", senderPhone: "",
                    quotedId: "", quotedText: "", status: "read", hasMedia: false, media: nil,
                    timestampMs: nowMs - 25 * min, at: ""
                ),
                ChatMessage(
                    id: "m_gf2", waId: "wa_gf2", chatId: "120363044118822@g.us", account: "wa_main",
                    side: "in", type: "image",
                    text: "Sofia 这批 500 件外箱贴标已完成，下午 4 点装车发机场。",
                    translation: "", translatedTo: "", senderName: "陈厂长", senderPhone: "",
                    quotedId: "", quotedText: "", status: "read", hasMedia: true,
                    media: ChatMediaInfo(mime: "image/jpeg", filename: "factory-pallet-check.jpg", kind: "image"),
                    timestampMs: nowMs - 9 * min, at: ""
                ),
            ],
            "120363099227744@g.us": [
                ChatMessage(
                    id: "m_gs1", waId: "wa_gs1", chatId: "120363099227744@g.us", account: "wa_main",
                    side: "in", type: "text",
                    text: "Could we add 50 spare gift boxes into the same shipment?",
                    translation: "这一票货里能不能顺便多放 50 个备用礼盒？",
                    translatedTo: "zh", senderName: "Sofia Martinez", senderPhone: "",
                    quotedId: "", quotedText: "", status: "read", hasMedia: false, media: nil,
                    timestampMs: nowMs - 48 * min, at: ""
                ),
            ],
            "120363011884455@g.us": [
                ChatMessage(
                    id: "m_gu1", waId: "wa_gu1", chatId: "120363011884455@g.us", account: "wa_main",
                    side: "in", type: "text",
                    text: "LAX-02 货柜已完成入库上架 1,200 件，可正常派单。",
                    translation: "", translatedTo: "", senderName: "仓储系统", senderPhone: "",
                    quotedId: "", quotedText: "", status: "read", hasMedia: false, media: nil,
                    timestampMs: nowMs - 18 * hour, at: ""
                ),
            ],
        ]
    }

    func listDirect(search: String) -> [ChatSummary] { sortAndFilter(directChats, search: search) }
    func listGroups(search: String) -> [ChatSummary] { sortAndFilter(groupChats, search: search) }
    func listAllChats() -> [ChatSummary] { directChats + groupChats }

    var directUnreadTotal: Int { directChats.reduce(0) { $0 + $1.unread } }
    var groupUnreadTotal: Int { groupChats.reduce(0) { $0 + $1.unread } }

    func chat(for chatId: String) -> ChatSummary? {
        directChats.first(where: { $0.chatId == chatId }) ?? groupChats.first(where: { $0.chatId == chatId })
    }

    func messages(for chatId: String) -> [ChatMessage] {
        messagesByChat[chatId] ?? []
    }

    func customerDetail(for chatId: String) -> CustomerDetailProfile? {
        guard let c = chat(for: chatId) else { return nil }
        return CustomerDetailProfile(
            chat: c,
            notes: notesByChat[chatId] ?? "",
            engagement: "open",
            customerLanguage: languageByChat[chatId] ?? "英语 (en-US)",
            countryLabel: countryByChat[chatId] ?? (c.isGroup ? "WhatsApp 群聊" : "海外客户"),
            tasks: tasksByCustomer[c.customerId] ?? []
        )
    }

    func followupOverviewItems() -> [FollowupOverviewItem] {
        var items: [FollowupOverviewItem] = []
        for c in directChats {
            let tasks = tasksByCustomer[c.customerId] ?? []
            for t in tasks {
                let overdue = !t.done && (t.due.contains("逾期") || t.due.contains("昨天"))
                let today = !t.done && t.due.contains("今天")
                items.append(FollowupOverviewItem(task: t, chat: c, isOverdue: overdue, isToday: today))
            }
        }
        return items.sorted { a, b in
            if a.task.done != b.task.done { return !a.task.done }
            if a.isOverdue != b.isOverdue { return a.isOverdue }
            if a.isToday != b.isToday { return a.isToday }
            return a.chat.lastMessageAt > b.chat.lastMessageAt
        }
    }

    func groupInfo(for chatId: String) -> GroupInfoDetail {
        let g = chat(for: chatId)
        let msgs = messagesByChat[chatId] ?? []
        var seen = Set<String>()
        var derived: [GroupMemberItem] = [
            GroupMemberItem(id: "gm_self", name: "\(snapshotDisplayName)（我）", phone: "+86 138 0013 8000", role: "superadmin")
        ]
        for m in msgs where !m.senderName.isEmpty && !seen.contains(m.senderName) {
            seen.insert(m.senderName)
            derived.append(GroupMemberItem(
                id: "gm_\(derived.count)",
                name: m.senderName,
                phone: m.senderPhone.isEmpty ? "群内成员" : m.senderPhone,
                role: derived.count == 1 ? "admin" : "member"
            ))
        }
        if derived.count < 3 {
            derived.append(GroupMemberItem(id: "gm_ops", name: "出货协同 · 仓库", phone: "+86 139 2210 8899", role: "admin"))
            derived.append(GroupMemberItem(id: "gm_qc", name: "质检专员", phone: "+86 137 6601 2345", role: "member"))
        }
        return GroupInfoDetail(
            chatId: chatId,
            subject: g?.name ?? "WhatsApp 群聊",
            description: "用于客户订单进度、物流报关与多方确认沟通。",
            participantCount: max(derived.count, 5),
            members: derived
        )
    }

    func markRead(chatId: String) { mutateChat(chatId) { $0.unread = 0 } }
    func toggleUnread(chatId: String) { mutateChat(chatId) { $0.unread = $0.unread > 0 ? 0 : 1 } }
    func togglePinned(chatId: String) { mutateChat(chatId) { $0.pinned.toggle() } }
    func toggleMuted(chatId: String) { mutateChat(chatId) { $0.muted.toggle() } }

    func checkNumber(_ rawPhone: String) -> NumberCheckResult {
        let digits = rawPhone.filter(\.isNumber)
        let valid = digits.count >= 7
        return NumberCheckResult(
            phone: rawPhone,
            registered: valid,
            chatId: "\(digits)@c.us",
            displayName: valid ? "新客户 +\(digits)" : rawPhone
        )
    }

    @discardableResult
    func ensureNewDirectChat(phone: String, name: String) -> ChatSummary {
        let digits = phone.filter(\.isNumber)
        let chatId = "\(digits)@c.us"
        if let existing = chat(for: chatId) { return existing }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let created = ChatSummary(
            chatId: chatId,
            customerId: "c_new_\(digits.suffix(6))",
            account: "wa_main",
            name: cleanName.isEmpty ? "+\(digits)" : cleanName,
            phone: "+\(digits)",
            isGroup: false,
            unread: 0,
            pinned: false,
            muted: false,
            archived: false,
            tags: ["主动新建"],
            tier: "B",
            status: "organic",
            lastMessageText: "新建客户档案，点击发送第一条消息",
            lastMessageSide: "out",
            lastMessageAt: nowMs,
            avatarUrl: ""
        )
        directChats.insert(created, at: 0)
        messagesByChat[chatId] = []
        return created
    }

    @discardableResult
    func appendOutgoing(
        chatId: String,
        text: String,
        chinesePreview: String = "",
        quoted: ChatMessage? = nil,
        media: ChatMediaInfo? = nil,
        type: String = "text"
    ) -> ChatMessage {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let msg = ChatMessage(
            id: "m_out_\(UUID().uuidString.prefix(8))",
            waId: "wa_out_\(nowMs)",
            chatId: chatId,
            account: chat(for: chatId)?.account ?? "wa_main",
            side: "out",
            type: type,
            text: text,
            translation: chinesePreview,
            translatedTo: chinesePreview.isEmpty ? "" : "zh",
            senderName: "",
            senderPhone: "",
            quotedId: quoted?.id ?? "",
            quotedText: quoted.map { $0.text.isEmpty ? "[媒体消息]" : String($0.text.prefix(80)) } ?? "",
            status: "sent",
            hasMedia: media != nil,
            media: media,
            timestampMs: nowMs,
            at: ""
        )
        messagesByChat[chatId, default: []].append(msg)
        let preview = text.isEmpty ? (media?.kind == "image" ? "[图片]" : "[文件]") : text
        mutateChat(chatId) {
            $0.lastMessageText = preview
            $0.lastMessageSide = "out"
            $0.lastMessageAt = nowMs
            $0.unread = 0
        }
        return msg
    }

    func markMessageDelivered(chatId: String, messageId: String) {
        guard var list = messagesByChat[chatId], let idx = list.firstIndex(where: { $0.id == messageId }) else { return }
        list[idx].status = "read"
        messagesByChat[chatId] = list
    }

    func toggleReaction(chatId: String, messageId: String, emoji: String) {
        guard var list = messagesByChat[chatId], let idx = list.firstIndex(where: { $0.id == messageId }) else { return }
        if let existing = list[idx].reactions.firstIndex(of: emoji) {
            list[idx].reactions.remove(at: existing)
        } else {
            list[idx].reactions.append(emoji)
        }
        messagesByChat[chatId] = list
    }

    func editMessage(chatId: String, messageId: String, newText: String) {
        guard var list = messagesByChat[chatId], let idx = list.firstIndex(where: { $0.id == messageId }) else { return }
        list[idx].text = newText
        list[idx].edited = true
        messagesByChat[chatId] = list
        if idx == list.count - 1 {
            mutateChat(chatId) { $0.lastMessageText = newText }
        }
    }

    func forwardMessage(_ msg: ChatMessage, toChatIds: [String]) {
        for targetId in toChatIds {
            _ = appendOutgoing(
                chatId: targetId,
                text: msg.text,
                chinesePreview: msg.translation,
                media: msg.media,
                type: msg.type
            )
        }
    }

    func translateSingleMessage(chatId: String, messageId: String) -> ChatMessage? {
        guard var list = messagesByChat[chatId], let idx = list.firstIndex(where: { $0.id == messageId }) else { return nil }
        if list[idx].translation.isEmpty {
            let orig = list[idx].text
            list[idx].translation = "【中文译文】\(orig)"
            list[idx].translatedTo = "zh"
            messagesByChat[chatId] = list
        }
        return list[idx]
    }

    func revokeMessage(chatId: String, messageId: String) {
        guard var list = messagesByChat[chatId], let idx = list.firstIndex(where: { $0.id == messageId }) else { return }
        list[idx].text = "已撤回一条消息"
        list[idx].translation = ""
        list[idx].status = "revoked"
        messagesByChat[chatId] = list
    }

    func transcribeVoice(chatId: String, messageId: String) -> ChatMessage? {
        guard var list = messagesByChat[chatId], let idx = list.firstIndex(where: { $0.id == messageId }) else { return nil }
        if chatId.hasPrefix("52155") {
            list[idx].text = "Hola, necesitamos asegurar que las 500 cajas lleguen antes del 15 del próximo mes para nuestra campaña."
            list[idx].translation = "你好，我们需要确保这 500 套在下个月 15 号之前送达，赶上我们的促销活动。"
        } else {
            list[idx].text = "Hi, can you confirm the shipping schedule and share the invoice once ready?"
            list[idx].translation = "你好，麻烦确认一下发货排期，发票准备好后发我一下。"
        }
        list[idx].translatedTo = "zh"
        messagesByChat[chatId] = list
        return list[idx]
    }

    func translateDraft(chinese: String, chatId: String) -> OutboundTranslationPreview {
        let lang = languageByChat[chatId] ?? "英语 (en-US)"
        let clean = chinese.trimmingCharacters(in: .whitespacesAndNewlines)
        let isSpanish = lang.lowercased().contains("es") || lang.contains("西班牙")
        let isPortuguese = lang.lowercased().contains("pt") || lang.contains("葡萄")

        if isSpanish {
            return OutboundTranslationPreview(
                sourceChinese: clean,
                targetLanguage: lang,
                foreignText: "¡Hola! Con mucho gusto te comparto la cotización actualizada y el tiempo estimado de envío. ¿Te envío los detalles ahora?",
                backTranslation: "你好！很高兴为你提供最新报价和预计发货时效，需要我现在把明细发你吗？",
                originLabel: "AI 译文预览（已按「\(clean.prefix(24))」润色）"
            )
        } else if isPortuguese {
            return OutboundTranslationPreview(
                sourceChinese: clean,
                targetLanguage: lang,
                foreignText: "Perfeito! Já confirmei com a equipe e podemos enviar os detalhes atualizados ainda hoje.",
                backTranslation: "没问题！已和团队确认，今天就能把更新后的明细发给你。",
                originLabel: "AI 译文预览（已按「\(clean.prefix(24))」润色）"
            )
        }
        return OutboundTranslationPreview(
            sourceChinese: clean,
            targetLanguage: lang,
            foreignText: "Hi! Confirmed with our team — here is the updated quote and shipping schedule. Please let me know if you'd like us to lock production.",
            backTranslation: "你好！已和团队确认，这是最新报价与发货排期，如果需要锁定生产请告诉我。",
            originLabel: "AI 译文预览（已按「\(clean.prefix(24))」润色）"
        )
    }

    func rewriteOptions(draft: String, chatId: String) -> [AIRewriteOption] {
        let lang = languageByChat[chatId] ?? "英语 (en-US)"
        let isSpanish = lang.lowercased().contains("es") || lang.contains("西班牙")
        if isSpanish {
            return [
                AIRewriteOption(
                    id: "rw1",
                    strategy: "专业透明报价",
                    badge: "推荐",
                    foreignText: "Hola, ya tenemos lista la cotización detallada con envío puerta a puerta y tiempo de entrega estimado. ¿Deseas que te la comparta ahora?",
                    backTranslation: "你好，我们已经准备好含门到门运费和预计交期的详细报价，需要现在发给你吗？"
                ),
                AIRewriteOption(
                    id: "rw2",
                    strategy: "温柔体贴跟进",
                    badge: "亲和力",
                    foreignText: "¡Gracias por escribirnos! Estamos al pendiente de tu pedido y cualquier ajuste que necesites nos avisas con confianza.",
                    backTranslation: "感谢联系！我们一直在跟进你的需求，有任何需要调整的地方随时告诉我。"
                ),
                AIRewriteOption(
                    id: "rw3",
                    strategy: "阶梯加量促单",
                    badge: "提客单",
                    foreignText: "Si ampliamos un poco la cantidad de este lote, puedo conseguirte un mejor precio unitario y prioridad en el despacho.",
                    backTranslation: "如果这一批适当增加一点数量，我可以帮你申请更优单价并优先安排出货。"
                ),
            ]
        }
        return [
            AIRewriteOption(
                id: "rw1",
                strategy: "干脆高效回复",
                badge: "推荐",
                foreignText: "Hi! Just double-checked with our fulfillment team — everything is on track and I'll share the update as soon as it's dispatched.",
                backTranslation: "你好！刚跟出货组核实过，一切按计划推进，一发出我立刻把最新进展发你。"
            ),
            AIRewriteOption(
                id: "rw2",
                strategy: "热情顾问式",
                badge: "建立信任",
                foreignText: "Thanks for checking in! I'm keeping a close eye on your order and will make sure every detail matches your specifications.",
                backTranslation: "感谢询问！我会全程紧盯你的订单，确保每个细节都符合你的要求。"
            ),
            AIRewriteOption(
                id: "rw3",
                strategy: "顺带推进复购",
                badge: "促下一单",
                foreignText: "All set on our side! By the way, if you'd like to reserve stock for your next restock batch early, just let me know the quantity.",
                backTranslation: "我们这边都安排妥当了！顺便问下，如果下批补货想提前锁库存，随时告诉我数量。"
            ),
        ]
    }

    func updateCustomer(chatId: String, name: String, tier: String, status: String, tags: [String], notes: String) {
        mutateChat(chatId) {
            if !name.isEmpty { $0.name = name }
            $0.tier = tier
            $0.status = status
            $0.tags = tags
        }
        notesByChat[chatId] = notes
    }

    func addTask(customerId: String, title: String, due: String) {
        let task = FollowupTask(
            id: "t_\(UUID().uuidString.prefix(6))",
            customerId: customerId,
            title: title,
            due: due.isEmpty ? "今天 18:00" : due,
            done: false
        )
        tasksByCustomer[customerId, default: []].insert(task, at: 0)
    }

    func toggleTask(customerId: String, taskId: String) {
        guard var list = tasksByCustomer[customerId], let idx = list.firstIndex(where: { $0.id == taskId }) else { return }
        list[idx].done.toggle()
        tasksByCustomer[customerId] = list
    }

    func simulateIncomingMessage() -> InAppPushBanner {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let target = directChats.dropFirst().first ?? directChats.first
        let chatId = target?.chatId ?? "393471122334@c.us"
        let sender = target?.name ?? "新客户"
        let msg = ChatMessage(
            id: "m_sim_\(UUID().uuidString.prefix(8))",
            waId: "wa_sim_\(nowMs)",
            chatId: chatId,
            account: target?.account ?? "wa_main",
            side: "in",
            type: "text",
            text: "Hi! Could you confirm the latest tracking / quote update when you have a moment?",
            translation: "你好！方便的话麻烦确认一下最新的报价 / 物流进展？",
            translatedTo: "zh",
            senderName: sender,
            senderPhone: target?.phone ?? "",
            quotedId: "",
            quotedText: "",
            status: "delivered",
            hasMedia: false,
            media: nil,
            timestampMs: nowMs,
            at: ""
        )
        messagesByChat[chatId, default: []].append(msg)
        mutateChat(chatId) {
            $0.unread += 1
            $0.lastMessageText = msg.text
            $0.lastMessageSide = "in"
            $0.lastMessageAt = nowMs
        }
        return InAppPushBanner(
            chatId: chatId,
            isGroup: false,
            title: sender,
            body: "方便的话麻烦确认一下最新的报价 / 物流进展？"
        )
    }

    private func mutateChat(_ chatId: String, _ body: (inout ChatSummary) -> Void) {
        if let idx = directChats.firstIndex(where: { $0.chatId == chatId }) {
            body(&directChats[idx])
        } else if let idx = groupChats.firstIndex(where: { $0.chatId == chatId }) {
            body(&groupChats[idx])
        }
    }

    private func sortAndFilter(_ list: [ChatSummary], search: String) -> [ChatSummary] {
        let q = search.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let filtered = q.isEmpty ? list : list.filter {
            $0.name.lowercased().contains(q)
                || $0.phone.lowercased().contains(q)
                || $0.lastMessageText.lowercased().contains(q)
                || $0.tags.contains(where: { $0.lowercased().contains(q) })
        }
        return filtered.sorted { a, b in
            if a.pinned != b.pinned { return a.pinned && !b.pinned }
            return a.lastMessageAt > b.lastMessageAt
        }
    }
}
