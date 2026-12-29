import Foundation

// MARK: - V2 Unified CRM Hub Models (1:1 Single Source of Truth with /api/crm/* & crm.db)

public struct CRMOrderItem: Codable, Sendable, Hashable, Identifiable {
    public var id: String { "\(sku)|\(title)|\(qty)|\(isGift)" }
    public let spu: String
    public let sku: String
    public let productName: String
    public let spec: String
    public let title: String
    public let imageUrl: String
    public let qty: Int
    public let unitPrice: String
    public let lineTotal: String
    public let isGift: Bool
    public let giftLabel: String
    public let variant: String
    public let priceEstimated: Bool

    enum CodingKeys: String, CodingKey {
        case spu, sku, productName, spec, title, name, imageUrl, qty, quantity, unitPrice, price, lineTotal, isGift, giftLabel, variant, priceEstimated
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        spu = (try? c.decodeIfPresent(String.self, forKey: .spu)) ?? ""
        sku = (try? c.decodeIfPresent(String.self, forKey: .sku)) ?? ""
        productName = (try? c.decodeIfPresent(String.self, forKey: .productName)) ?? ""
        spec = (try? c.decodeIfPresent(String.self, forKey: .spec)) ?? ""
        let rawTitle = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? ""
        let rawName = (try? c.decodeIfPresent(String.self, forKey: .name)) ?? ""
        title = rawTitle.isEmpty ? rawName : rawTitle
        imageUrl = (try? c.decodeIfPresent(String.self, forKey: .imageUrl)) ?? ""
        qty = (try? c.decodeIfPresent(Int.self, forKey: .qty))
            ?? (try? c.decodeIfPresent(Int.self, forKey: .quantity))
            ?? 1
        let rawUnit = Self.decodeMoneyString(c, key: .unitPrice)
        unitPrice = rawUnit.isEmpty ? Self.decodeMoneyString(c, key: .price) : rawUnit
        lineTotal = Self.decodeMoneyString(c, key: .lineTotal)
        isGift = (try? c.decodeIfPresent(Bool.self, forKey: .isGift)) ?? false
        giftLabel = (try? c.decodeIfPresent(String.self, forKey: .giftLabel)) ?? ""
        variant = (try? c.decodeIfPresent(String.self, forKey: .variant)) ?? ""
        priceEstimated = (try? c.decodeIfPresent(Bool.self, forKey: .priceEstimated)) ?? false
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(spu, forKey: .spu)
        try c.encode(sku, forKey: .sku)
        try c.encode(productName, forKey: .productName)
        try c.encode(spec, forKey: .spec)
        try c.encode(title, forKey: .title)
        try c.encode(imageUrl, forKey: .imageUrl)
        try c.encode(qty, forKey: .qty)
        try c.encode(unitPrice, forKey: .unitPrice)
        try c.encode(lineTotal, forKey: .lineTotal)
        try c.encode(isGift, forKey: .isGift)
        try c.encode(giftLabel, forKey: .giftLabel)
        try c.encode(variant, forKey: .variant)
        try c.encode(priceEstimated, forKey: .priceEstimated)
    }

    public var displayName: String {
        if !title.isEmpty { return title }
        if !productName.isEmpty { return spec.isEmpty ? productName : "\(productName) · \(spec)" }
        return sku.isEmpty ? "商品" : sku
    }

    private static func decodeMoneyString(_ c: KeyedDecodingContainer<CodingKeys>, key: CodingKeys) -> String {
        if let s = try? c.decodeIfPresent(String.self, forKey: key) { return s }
        if let d = try? c.decodeIfPresent(Double.self, forKey: key) { return String(format: "%.2f", d) }
        return ""
    }
}

public struct CRMShipmentEvent: Codable, Sendable, Hashable, Identifiable {
    public var id: String { "\(time)|\(location)|\(description)" }
    public let time: String
    public let location: String
    public let description: String
    public let stage: String

    enum CodingKeys: String, CodingKey { case time, location, description, stage }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        time = (try? c.decodeIfPresent(String.self, forKey: .time)) ?? ""
        location = (try? c.decodeIfPresent(String.self, forKey: .location)) ?? ""
        description = (try? c.decodeIfPresent(String.self, forKey: .description)) ?? ""
        stage = (try? c.decodeIfPresent(String.self, forKey: .stage)) ?? ""
    }
}

public struct CRMShipment: Codable, Sendable, Hashable, Identifiable {
    public var id: String { trackingNumber.isEmpty ? "\(carrier)|\(lastEventAt)|\(status)" : trackingNumber }
    public let trackingNumber: String
    public let carrier: String
    public let status: String
    public let subStatus: String
    public let lastEventText: String
    public let lastEventAt: String
    public let events: [CRMShipmentEvent]

    enum CodingKeys: String, CodingKey {
        case trackingNumber, carrier, status, subStatus, lastEventText, lastEventAt, events
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        trackingNumber = (try? c.decodeIfPresent(String.self, forKey: .trackingNumber)) ?? ""
        carrier = (try? c.decodeIfPresent(String.self, forKey: .carrier)) ?? ""
        status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? ""
        subStatus = (try? c.decodeIfPresent(String.self, forKey: .subStatus)) ?? ""
        lastEventText = (try? c.decodeIfPresent(String.self, forKey: .lastEventText)) ?? ""
        lastEventAt = (try? c.decodeIfPresent(String.self, forKey: .lastEventAt)) ?? ""
        events = (try? c.decodeIfPresent([CRMShipmentEvent].self, forKey: .events)) ?? []
    }

    public var isException: Bool {
        let s = "\(status) \(subStatus)".lowercased()
        return s.contains("exception") || s.contains("return") || s.contains("expired") || s.contains("undeliver")
    }
}

public struct CRMRecoveryMail: Codable, Sendable, Hashable {
    public let status: String
    public let stage: Int
    public let sentCount: Int
    public let lastSentAt: String
    public let clickedAt: String
    public let paidAt: String

    enum CodingKeys: String, CodingKey { case status, stage, sentCount, lastSentAt, clickedAt, paidAt }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? ""
        stage = (try? c.decodeIfPresent(Int.self, forKey: .stage)) ?? 0
        sentCount = (try? c.decodeIfPresent(Int.self, forKey: .sentCount)) ?? 0
        lastSentAt = (try? c.decodeIfPresent(String.self, forKey: .lastSentAt)) ?? ""
        clickedAt = (try? c.decodeIfPresent(String.self, forKey: .clickedAt)) ?? ""
        paidAt = (try? c.decodeIfPresent(String.self, forKey: .paidAt)) ?? ""
    }

    public var displayLabel: String {
        switch status.lowercased() {
        case "recovered": return "自动挽回已成交（已发 \(max(1, sentCount)) 封）"
        case "clicked": return "客户已点击挽回邮件（已发 \(max(1, sentCount)) 封）"
        case "sent": return "已发 \(max(1, sentCount)) 封自动挽回邮件"
        case "suppressed": return "客户已退订挽回邮件"
        default: return sentCount > 0 ? "已发 \(sentCount) 封挽回邮件" : ""
        }
    }
}

public struct CRMOrderPricing: Codable, Sendable, Hashable {
    public let subtotal: String
    public let shippingFee: String
    public let protectionFee: String
    public let discount: String
    public let shippingMethod: String

    enum CodingKeys: String, CodingKey { case subtotal, shippingFee, protectionFee, discount, shippingMethod }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        subtotal = Self.decodeMoney(c, key: .subtotal)
        shippingFee = Self.decodeMoney(c, key: .shippingFee)
        protectionFee = Self.decodeMoney(c, key: .protectionFee)
        discount = Self.decodeMoney(c, key: .discount)
        shippingMethod = (try? c.decodeIfPresent(String.self, forKey: .shippingMethod)) ?? ""
    }

    private static func decodeMoney(_ c: KeyedDecodingContainer<CodingKeys>, key: CodingKeys) -> String {
        if let s = try? c.decodeIfPresent(String.self, forKey: key) { return s }
        if let d = try? c.decodeIfPresent(Double.self, forKey: key) { return String(format: "%.2f", d) }
        return ""
    }
}

public struct CRMOrderRecord: Codable, Sendable, Identifiable, Hashable {
    public var id: String { omsOrderId }
    public let omsOrderId: String
    public let recordKind: String // order | abandoned
    public let storeId: String
    public let storeDomain: String
    public let orderNumber: String
    public let orderRelationType: String // normal | reship | split | ...
    public let parentOrderNumber: String
    public let convertedOrderId: String
    public let checkoutUrl: String
    public let orderStatus: String // paid | abandoned | refunded | partially_refunded | pending | cancelled
    public let fulfillmentStatus: String // delivered | in_transit | out_for_delivery | label_created | unfulfilled | exception | expired | archived
    public let amount: String
    public let amountEstimated: Bool
    public let refundedAmount: String
    public let currency: String
    public let paymentMethod: String
    public let mediaBuyer: String
    public let placedAt: String
    public let paidAt: String
    public let shippedAt: String
    public let deliveredAt: String
    public let items: [CRMOrderItem]
    public let pricing: CRMOrderPricing?
    public let shipments: [CRMShipment]
    public let recoveryMail: CRMRecoveryMail?
    public let note: String
    public let updatedAt: String

    enum CodingKeys: String, CodingKey {
        case omsOrderId, recordKind, storeId, storeDomain, orderNumber, orderRelationType
        case parentOrderNumber, convertedOrderId, checkoutUrl, orderStatus, fulfillmentStatus
        case amount, amountEstimated, refundedAmount, currency, paymentMethod, mediaBuyer
        case placedAt, paidAt, shippedAt, deliveredAt, items, pricing, shipments, recoveryMail, note, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        omsOrderId = (try? c.decode(String.self, forKey: .omsOrderId)) ?? UUID().uuidString
        recordKind = (try? c.decodeIfPresent(String.self, forKey: .recordKind)) ?? "order"
        storeId = (try? c.decodeIfPresent(String.self, forKey: .storeId)) ?? ""
        storeDomain = (try? c.decodeIfPresent(String.self, forKey: .storeDomain)) ?? ""
        orderNumber = (try? c.decodeIfPresent(String.self, forKey: .orderNumber)) ?? omsOrderId
        orderRelationType = (try? c.decodeIfPresent(String.self, forKey: .orderRelationType)) ?? "normal"
        parentOrderNumber = (try? c.decodeIfPresent(String.self, forKey: .parentOrderNumber)) ?? ""
        convertedOrderId = (try? c.decodeIfPresent(String.self, forKey: .convertedOrderId)) ?? ""
        checkoutUrl = (try? c.decodeIfPresent(String.self, forKey: .checkoutUrl)) ?? ""
        orderStatus = (try? c.decodeIfPresent(String.self, forKey: .orderStatus)) ?? ""
        fulfillmentStatus = (try? c.decodeIfPresent(String.self, forKey: .fulfillmentStatus)) ?? "unfulfilled"
        amount = Self.decodeMoney(c, key: .amount)
        amountEstimated = (try? c.decodeIfPresent(Bool.self, forKey: .amountEstimated)) ?? false
        refundedAmount = Self.decodeMoney(c, key: .refundedAmount)
        currency = (try? c.decodeIfPresent(String.self, forKey: .currency)) ?? "USD"
        paymentMethod = (try? c.decodeIfPresent(String.self, forKey: .paymentMethod)) ?? ""
        mediaBuyer = (try? c.decodeIfPresent(String.self, forKey: .mediaBuyer)) ?? ""
        placedAt = (try? c.decodeIfPresent(String.self, forKey: .placedAt)) ?? ""
        paidAt = (try? c.decodeIfPresent(String.self, forKey: .paidAt)) ?? ""
        shippedAt = (try? c.decodeIfPresent(String.self, forKey: .shippedAt)) ?? ""
        deliveredAt = (try? c.decodeIfPresent(String.self, forKey: .deliveredAt)) ?? ""
        items = (try? c.decodeIfPresent([CRMOrderItem].self, forKey: .items)) ?? []
        pricing = try? c.decodeIfPresent(CRMOrderPricing.self, forKey: .pricing)
        shipments = (try? c.decodeIfPresent([CRMShipment].self, forKey: .shipments)) ?? []
        recoveryMail = try? c.decodeIfPresent(CRMRecoveryMail.self, forKey: .recoveryMail)
        note = (try? c.decodeIfPresent(String.self, forKey: .note)) ?? ""
        updatedAt = (try? c.decodeIfPresent(String.self, forKey: .updatedAt)) ?? ""
    }

    public var isAbandoned: Bool { recordKind == "abandoned" || orderStatus == "abandoned" }
    public var isReship: Bool { orderRelationType == "reship" }
    public var isManualOrder: Bool {
        omsOrderId.hasPrefix("manual_")
            || omsOrderId.hasPrefix("manual:")
            || storeId == "chat_sale"
            || storeId == "legacy_site"
    }
    public var hasTracking: Bool { shipments.contains(where: { !$0.trackingNumber.isEmpty }) }
    public var supportsFulfillmentPoster: Bool {
        let st = orderStatus.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return !isManualOrder && !isAbandoned && st != "cancelled" && st != "refunded"
    }
    public var hasLogisticsException: Bool {
        fulfillmentStatus == "exception" || fulfillmentStatus == "expired" || shipments.contains(where: \.isException)
    }

    public var displayAmount: String {
        let num = Double(amount) ?? 0
        if isReship && num <= 0 { return "补发 ($0)" }
        let sym = currency == "EUR" ? "€" : (currency == "GBP" ? "£" : "$")
        return "\(sym)\(amount.isEmpty ? "0.00" : amount)"
    }

    public var statusBadgeLabel: String {
        if isAbandoned {
            return convertedOrderId.isEmpty ? "待挽回弃单" : "弃单已转化"
        }
        if orderStatus == "refunded" { return "已退款" }
        if orderStatus == "cancelled" { return "已取消" }
        switch fulfillmentStatus.lowercased() {
        case "delivered": return "已签收"
        case "out_for_delivery": return "派送中"
        case "in_transit": return "运输中"
        case "label_created": return "已出单号"
        case "exception": return "物流异常"
        case "expired": return "物流超时"
        case "archived": return "历史已成交"
        default: return orderStatus == "paid" ? "已付款 · 待发货" : "处理中"
        }
    }

    private static func decodeMoney(_ c: KeyedDecodingContainer<CodingKeys>, key: CodingKeys) -> String {
        if let s = try? c.decodeIfPresent(String.self, forKey: key) { return s }
        if let d = try? c.decodeIfPresent(Double.self, forKey: key) { return String(format: "%.2f", d) }
        return "0.00"
    }
}

public struct CRMOrderSummary: Codable, Sendable, Equatable {
    public let paidCount: Int
    public let totalSpent: String
    public let activeAbandonedCount: Int
    public let inTransitOrExceptionCount: Int
    public let cartAmount: String
    public let abandonedAmount: String
    public let potentialAmount: String

    public static let empty = CRMOrderSummary(
        paidCount: 0, totalSpent: "0.00", activeAbandonedCount: 0,
        inTransitOrExceptionCount: 0, cartAmount: "0.00", abandonedAmount: "0.00", potentialAmount: "0.00"
    )

    enum CodingKeys: String, CodingKey {
        case paidCount, totalSpent, activeAbandonedCount, inTransitOrExceptionCount
        case cartAmount, abandonedAmount, potentialAmount
    }

    public init(paidCount: Int, totalSpent: String, activeAbandonedCount: Int, inTransitOrExceptionCount: Int, cartAmount: String, abandonedAmount: String, potentialAmount: String) {
        self.paidCount = paidCount
        self.totalSpent = totalSpent
        self.activeAbandonedCount = activeAbandonedCount
        self.inTransitOrExceptionCount = inTransitOrExceptionCount
        self.cartAmount = cartAmount
        self.abandonedAmount = abandonedAmount
        self.potentialAmount = potentialAmount
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        paidCount = (try? c.decodeIfPresent(Int.self, forKey: .paidCount)) ?? 0
        totalSpent = Self.decodeMoney(c, key: .totalSpent)
        activeAbandonedCount = (try? c.decodeIfPresent(Int.self, forKey: .activeAbandonedCount)) ?? 0
        inTransitOrExceptionCount = (try? c.decodeIfPresent(Int.self, forKey: .inTransitOrExceptionCount)) ?? 0
        cartAmount = Self.decodeMoney(c, key: .cartAmount)
        abandonedAmount = Self.decodeMoney(c, key: .abandonedAmount)
        potentialAmount = Self.decodeMoney(c, key: .potentialAmount)
    }

    private static func decodeMoney(_ c: KeyedDecodingContainer<CodingKeys>, key: CodingKeys) -> String {
        if let s = try? c.decodeIfPresent(String.self, forKey: key), !s.isEmpty { return s }
        if let d = try? c.decodeIfPresent(Double.self, forKey: key) { return String(format: "%.2f", d) }
        return "0.00"
    }
}

public struct CRMProductTouch: Codable, Sendable, Hashable, Identifiable {
    public var id: String { "\(sku)|\(title)|\(qty)" }
    public let sku: String
    public let title: String
    public let qty: Int
    public let unitPrice: String
    public let viewedAt: String
    public let lastPurchasedAt: String

    enum CodingKeys: String, CodingKey {
        case sku, title, name, productName, qty, quantity, unitPrice, price, viewedAt, lastPurchasedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        sku = (try? c.decodeIfPresent(String.self, forKey: .sku)) ?? ""
        let t1 = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? ""
        let t2 = (try? c.decodeIfPresent(String.self, forKey: .name)) ?? ""
        let t3 = (try? c.decodeIfPresent(String.self, forKey: .productName)) ?? ""
        title = !t1.isEmpty ? t1 : (!t2.isEmpty ? t2 : t3)
        qty = (try? c.decodeIfPresent(Int.self, forKey: .qty))
            ?? (try? c.decodeIfPresent(Int.self, forKey: .quantity))
            ?? 1
        if let s = try? c.decodeIfPresent(String.self, forKey: .unitPrice), !s.isEmpty {
            unitPrice = s
        } else if let d = try? c.decodeIfPresent(Double.self, forKey: .unitPrice) {
            unitPrice = String(format: "%.2f", d)
        } else if let s = try? c.decodeIfPresent(String.self, forKey: .price), !s.isEmpty {
            unitPrice = s
        } else if let d = try? c.decodeIfPresent(Double.self, forKey: .price) {
            unitPrice = String(format: "%.2f", d)
        } else {
            unitPrice = ""
        }
        viewedAt = (try? c.decodeIfPresent(String.self, forKey: .viewedAt)) ?? ""
        lastPurchasedAt = (try? c.decodeIfPresent(String.self, forKey: .lastPurchasedAt)) ?? ""
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(sku, forKey: .sku)
        try c.encode(title, forKey: .title)
        try c.encode(qty, forKey: .qty)
        try c.encode(unitPrice, forKey: .unitPrice)
        try c.encode(viewedAt, forKey: .viewedAt)
        try c.encode(lastPurchasedAt, forKey: .lastPurchasedAt)
    }

    public var displayLabel: String {
        let base = title.isEmpty ? (sku.isEmpty ? "商品" : sku) : title
        return qty > 1 ? "\(base) ×\(qty)" : base
    }
}

public struct CRMFingerprint: Codable, Sendable, Identifiable, Hashable {
    public var id: String { "\(storeId)|\(storeDomain)|\(storeCustomerId)" }
    public let storeId: String
    public let storeDomain: String
    public let storeCustomerId: String
    public let mediaBuyer: String
    public let firstVisitedAt: String
    public let lastVisitedAt: String
    public let dwellSeconds: Int
    public let viewedProducts: [CRMProductTouch]
    public let cartItems: [CRMProductTouch]
    public let purchasedProducts: [CRMProductTouch]
    public let tags: [String]

    enum CodingKeys: String, CodingKey {
        case storeId, storeDomain, storeCustomerId, mediaBuyer, firstVisitedAt, lastVisitedAt
        case dwellSeconds, viewedProducts, cartItems, purchasedProducts, tags
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        storeId = (try? c.decodeIfPresent(String.self, forKey: .storeId)) ?? ""
        storeDomain = (try? c.decodeIfPresent(String.self, forKey: .storeDomain)) ?? ""
        storeCustomerId = (try? c.decodeIfPresent(String.self, forKey: .storeCustomerId)) ?? ""
        mediaBuyer = (try? c.decodeIfPresent(String.self, forKey: .mediaBuyer)) ?? ""
        firstVisitedAt = (try? c.decodeIfPresent(String.self, forKey: .firstVisitedAt)) ?? ""
        lastVisitedAt = (try? c.decodeIfPresent(String.self, forKey: .lastVisitedAt)) ?? ""
        dwellSeconds = (try? c.decodeIfPresent(Int.self, forKey: .dwellSeconds)) ?? 0
        viewedProducts = (try? c.decodeIfPresent([CRMProductTouch].self, forKey: .viewedProducts)) ?? []
        cartItems = (try? c.decodeIfPresent([CRMProductTouch].self, forKey: .cartItems)) ?? []
        purchasedProducts = (try? c.decodeIfPresent([CRMProductTouch].self, forKey: .purchasedProducts)) ?? []
        tags = (try? c.decodeIfPresent([String].self, forKey: .tags)) ?? []
    }

    public var dwellLabel: String {
        guard dwellSeconds > 0 else { return "" }
        let m = dwellSeconds / 60
        let s = dwellSeconds % 60
        return m > 0 ? "\(m)分\(s)秒" : "\(s)秒"
    }
}

public struct CRMTimelineEntry: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let storeId: String
    public let category: String
    public let title: String
    public let detail: String
    public let actor: String
    public let occurredAt: String

    enum CodingKeys: String, CodingKey { case id, storeId, category, title, detail, actor, occurredAt }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = (try? c.decode(String.self, forKey: .id)) ?? UUID().uuidString
        storeId = (try? c.decodeIfPresent(String.self, forKey: .storeId)) ?? ""
        category = (try? c.decodeIfPresent(String.self, forKey: .category)) ?? "event"
        title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? ""
        detail = (try? c.decodeIfPresent(String.self, forKey: .detail)) ?? ""
        actor = (try? c.decodeIfPresent(String.self, forKey: .actor)) ?? ""
        occurredAt = (try? c.decodeIfPresent(String.self, forKey: .occurredAt)) ?? ""
    }
}

public struct CRMInitiationInfo: Codable, Sendable, Hashable {
    public let initiatedBy: String
    public let channel: String
    public let label: String
    public let shortLabel: String
    public let tone: String

    enum CodingKeys: String, CodingKey { case initiatedBy, channel, label, shortLabel, tone }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        initiatedBy = (try? c.decodeIfPresent(String.self, forKey: .initiatedBy)) ?? ""
        channel = (try? c.decodeIfPresent(String.self, forKey: .channel)) ?? ""
        label = (try? c.decodeIfPresent(String.self, forKey: .label)) ?? ""
        shortLabel = (try? c.decodeIfPresent(String.self, forKey: .shortLabel)) ?? ""
        tone = (try? c.decodeIfPresent(String.self, forKey: .tone)) ?? ""
    }
}

public struct CRMBadgeItem: Codable, Sendable, Hashable {
    public let kind: String
    public let text: String

    enum CodingKeys: String, CodingKey { case kind, text }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = (try? c.decodeIfPresent(String.self, forKey: .kind)) ?? ""
        text = (try? c.decodeIfPresent(String.self, forKey: .text)) ?? ""
    }
}

public struct CRMWATouchpoint: Codable, Sendable, Hashable {
    public let siteId: String
    public let waChatId: String
    public let legacyCustomerId: String
    public let lastMessageAt: String

    enum CodingKeys: String, CodingKey { case siteId, waChatId, legacyCustomerId, lastMessageAt }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        siteId = (try? c.decodeIfPresent(String.self, forKey: .siteId)) ?? ""
        waChatId = (try? c.decodeIfPresent(String.self, forKey: .waChatId)) ?? ""
        legacyCustomerId = (try? c.decodeIfPresent(String.self, forKey: .legacyCustomerId)) ?? ""
        lastMessageAt = (try? c.decodeIfPresent(String.self, forKey: .lastMessageAt)) ?? ""
    }
}

// MARK: - V2 Automated Follow-up Todos (/api/crm/todos)

public struct CRMTodoDetail: Codable, Sendable, Hashable {
    public let orderNumber: String
    public let trackingNumber: String
    public let returnTrackingNumber: String
    public let severityKey: String
    public let severityLabel: String
    public let subStatus: String
    public let lastEventText: String
    public let storeDomain: String
    public let checkoutUrl: String
    public let amount: String
    public let subject: String
    public let threadId: String

    public static let empty = CRMTodoDetail(
        orderNumber: "", trackingNumber: "", returnTrackingNumber: "",
        severityKey: "", severityLabel: "", subStatus: "", lastEventText: "",
        storeDomain: "", checkoutUrl: "", amount: "", subject: "", threadId: ""
    )

    enum CodingKeys: String, CodingKey {
        case orderNumber, trackingNumber, returnTrackingNumber, severityKey, severityLabel
        case subStatus, lastEventText, storeDomain, checkoutUrl, amount, subject, threadId
    }

    public init(orderNumber: String, trackingNumber: String, returnTrackingNumber: String, severityKey: String, severityLabel: String, subStatus: String, lastEventText: String, storeDomain: String, checkoutUrl: String, amount: String, subject: String, threadId: String) {
        self.orderNumber = orderNumber
        self.trackingNumber = trackingNumber
        self.returnTrackingNumber = returnTrackingNumber
        self.severityKey = severityKey
        self.severityLabel = severityLabel
        self.subStatus = subStatus
        self.lastEventText = lastEventText
        self.storeDomain = storeDomain
        self.checkoutUrl = checkoutUrl
        self.amount = amount
        self.subject = subject
        self.threadId = threadId
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        orderNumber = (try? c.decodeIfPresent(String.self, forKey: .orderNumber)) ?? ""
        trackingNumber = (try? c.decodeIfPresent(String.self, forKey: .trackingNumber)) ?? ""
        returnTrackingNumber = (try? c.decodeIfPresent(String.self, forKey: .returnTrackingNumber)) ?? ""
        severityKey = (try? c.decodeIfPresent(String.self, forKey: .severityKey)) ?? ""
        severityLabel = (try? c.decodeIfPresent(String.self, forKey: .severityLabel)) ?? ""
        subStatus = (try? c.decodeIfPresent(String.self, forKey: .subStatus)) ?? ""
        lastEventText = (try? c.decodeIfPresent(String.self, forKey: .lastEventText)) ?? ""
        storeDomain = (try? c.decodeIfPresent(String.self, forKey: .storeDomain)) ?? ""
        checkoutUrl = (try? c.decodeIfPresent(String.self, forKey: .checkoutUrl)) ?? ""
        if let s = try? c.decodeIfPresent(String.self, forKey: .amount) {
            amount = s
        } else if let d = try? c.decodeIfPresent(Double.self, forKey: .amount) {
            amount = String(format: "%.2f", d)
        } else {
            amount = ""
        }
        subject = (try? c.decodeIfPresent(String.self, forKey: .subject)) ?? ""
        threadId = (try? c.decodeIfPresent(String.self, forKey: .threadId)) ?? ""
    }
}

public struct CRMTodoItem: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let customerId: String
    public let customerName: String
    public let customerPhone: String
    public let customerEmail: String
    public let storeId: String
    public let assignedSite: String
    public let kind: String // logistics_exception | logistics_expired | abandoned_checkout | email_reply | delivered_care | ...
    public let status: String // active | resolved | dismissed | auto_resolved_by_payment
    public let priority: String // urgent | high | normal
    public let badge: String
    public let refOrderId: String
    public let refTrackingNumber: String
    public let dueAt: String
    public let title: String
    public let detail: CRMTodoDetail
    public let recoveryMail: CRMRecoveryMail?
    public let createdAt: String

    enum CodingKeys: String, CodingKey {
        case id, customerId, customerName, customerPhone, customerEmail, storeId, assignedSite
        case kind, status, priority, badge, refOrderId, refTrackingNumber, dueAt, title, detail, recoveryMail, createdAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = (try? c.decode(String.self, forKey: .id)) ?? UUID().uuidString
        customerId = (try? c.decodeIfPresent(String.self, forKey: .customerId)) ?? ""
        customerName = (try? c.decodeIfPresent(String.self, forKey: .customerName)) ?? ""
        customerPhone = (try? c.decodeIfPresent(String.self, forKey: .customerPhone)) ?? ""
        customerEmail = (try? c.decodeIfPresent(String.self, forKey: .customerEmail)) ?? ""
        storeId = (try? c.decodeIfPresent(String.self, forKey: .storeId)) ?? ""
        assignedSite = (try? c.decodeIfPresent(String.self, forKey: .assignedSite)) ?? ""
        kind = (try? c.decodeIfPresent(String.self, forKey: .kind)) ?? ""
        status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? "active"
        priority = (try? c.decodeIfPresent(String.self, forKey: .priority)) ?? "normal"
        badge = (try? c.decodeIfPresent(String.self, forKey: .badge)) ?? ""
        refOrderId = (try? c.decodeIfPresent(String.self, forKey: .refOrderId)) ?? ""
        refTrackingNumber = (try? c.decodeIfPresent(String.self, forKey: .refTrackingNumber)) ?? ""
        dueAt = (try? c.decodeIfPresent(String.self, forKey: .dueAt)) ?? ""
        title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? ""
        detail = (try? c.decodeIfPresent(CRMTodoDetail.self, forKey: .detail)) ?? .empty
        recoveryMail = try? c.decodeIfPresent(CRMRecoveryMail.self, forKey: .recoveryMail)
        createdAt = (try? c.decodeIfPresent(String.self, forKey: .createdAt)) ?? ""
    }

    public var isUrgent: Bool { priority == "urgent" || kind == "logistics_exception" || kind == "logistics_expired" }
    public var isLogistics: Bool { kind == "logistics_exception" || kind == "logistics_expired" }
    public var isAbandoned: Bool { kind.contains("abandoned") }
    public var isEmailReply: Bool { kind == "email_reply" }
    public var isDeliveredCare: Bool { kind.contains("delivered") }

    public var displayBadge: String {
        if !badge.isEmpty { return badge }
        if isLogistics { return "物流异常" }
        if isAbandoned { return "弃单追单" }
        if isEmailReply { return "邮件待回" }
        if isDeliveredCare { return "签收关怀" }
        return "待跟进"
    }

    public var displayCustomerTitle: String {
        let clean = customerName.trimmingCharacters(in: .whitespacesAndNewlines)
        if !clean.isEmpty { return clean }
        if !customerPhone.isEmpty { return customerPhone }
        return customerEmail.isEmpty ? "客户" : customerEmail
    }
}

public struct CRMTodosResponse: Decodable, Sendable {
    public let ok: Bool
    public let items: [CRMTodoItem]

    enum CodingKeys: String, CodingKey { case ok, items }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? true
        items = (try? c.decodeIfPresent([CRMTodoItem].self, forKey: .items)) ?? []
    }
}

// MARK: - V2 Customer Directory Item (/api/crm/customers)

public struct CRMCustomerListItem: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let name: String
    public let primaryPhone: String
    public let primaryEmail: String
    public let tier: String
    public let customerStatus: String
    public let notes: String
    public let hasWhatsApp: Bool
    public let waAvatarChat: String
    public let waTouchpoints: [CRMWATouchpoint]
    public let mediaBuyerLabel: String
    public let initiation: CRMInitiationInfo?
    public let tags: [String]
    public let isEmailOnly: Bool
    public let storeDomains: [String]
    public let ordersCount: Int
    public let paidCount: Int
    public let totalSpent: String
    public let latestOrderNumber: String
    public let latestOrderAt: String
    public let latestFulfillmentStatus: String
    public let activeAbandonedCount: Int
    public let activeTodoCount: Int
    public let badges: [CRMBadgeItem]
    public let updatedAt: String

    enum CodingKeys: String, CodingKey {
        case id, name, primaryPhone, primaryEmail, tier, customerStatus, notes
        case hasWhatsApp, waAvatarChat, waTouchpoints, mediaBuyerLabel, initiation
        case tags, isEmailOnly, storeDomains, ordersCount, paidCount, totalSpent
        case latestOrderNumber, latestOrderAt, latestFulfillmentStatus
        case activeAbandonedCount, activeTodoCount, badges, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = (try? c.decode(String.self, forKey: .id)) ?? UUID().uuidString
        name = (try? c.decodeIfPresent(String.self, forKey: .name)) ?? ""
        primaryPhone = (try? c.decodeIfPresent(String.self, forKey: .primaryPhone)) ?? ""
        primaryEmail = (try? c.decodeIfPresent(String.self, forKey: .primaryEmail)) ?? ""
        tier = (try? c.decodeIfPresent(String.self, forKey: .tier)) ?? "D"
        customerStatus = (try? c.decodeIfPresent(String.self, forKey: .customerStatus)) ?? "organic"
        notes = (try? c.decodeIfPresent(String.self, forKey: .notes)) ?? ""
        hasWhatsApp = (try? c.decodeIfPresent(Bool.self, forKey: .hasWhatsApp)) ?? false
        waAvatarChat = (try? c.decodeIfPresent(String.self, forKey: .waAvatarChat)) ?? ""
        waTouchpoints = (try? c.decodeIfPresent([CRMWATouchpoint].self, forKey: .waTouchpoints)) ?? []
        mediaBuyerLabel = (try? c.decodeIfPresent(String.self, forKey: .mediaBuyerLabel)) ?? ""
        initiation = try? c.decodeIfPresent(CRMInitiationInfo.self, forKey: .initiation)
        tags = (try? c.decodeIfPresent([String].self, forKey: .tags)) ?? []
        isEmailOnly = (try? c.decodeIfPresent(Bool.self, forKey: .isEmailOnly)) ?? false
        storeDomains = (try? c.decodeIfPresent([String].self, forKey: .storeDomains)) ?? []
        ordersCount = (try? c.decodeIfPresent(Int.self, forKey: .ordersCount)) ?? 0
        paidCount = (try? c.decodeIfPresent(Int.self, forKey: .paidCount)) ?? 0
        totalSpent = (try? c.decodeIfPresent(String.self, forKey: .totalSpent)) ?? "0.00"
        latestOrderNumber = (try? c.decodeIfPresent(String.self, forKey: .latestOrderNumber)) ?? ""
        latestOrderAt = (try? c.decodeIfPresent(String.self, forKey: .latestOrderAt)) ?? ""
        latestFulfillmentStatus = (try? c.decodeIfPresent(String.self, forKey: .latestFulfillmentStatus)) ?? ""
        activeAbandonedCount = (try? c.decodeIfPresent(Int.self, forKey: .activeAbandonedCount)) ?? 0
        activeTodoCount = (try? c.decodeIfPresent(Int.self, forKey: .activeTodoCount)) ?? 0
        badges = (try? c.decodeIfPresent([CRMBadgeItem].self, forKey: .badges)) ?? []
        updatedAt = (try? c.decodeIfPresent(String.self, forKey: .updatedAt)) ?? ""
    }

    public var displayName: String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        if !primaryPhone.isEmpty { return primaryPhone }
        return primaryEmail.isEmpty ? id : primaryEmail
    }

    public var hasLogisticsException: Bool {
        latestFulfillmentStatus == "exception"
            || latestFulfillmentStatus == "expired"
            || badges.contains(where: { $0.kind == "exception" || $0.text.contains("异常") })
    }
}

public struct CRMCustomerListResponse: Decodable, Sendable {
    public let ok: Bool
    public let total: Int
    public let items: [CRMCustomerListItem]

    enum CodingKeys: String, CodingKey { case ok, total, items }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? true
        items = (try? c.decodeIfPresent([CRMCustomerListItem].self, forKey: .items)) ?? []
        total = (try? c.decodeIfPresent(Int.self, forKey: .total)) ?? items.count
    }
}

// MARK: - V2 Customer 360 Dossier (/api/crm/customers/lookup & /api/crm/customers/:id)

public struct CRMCustomer360: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let name: String
    public let displayName: String
    public let primaryPhone: String
    public let primaryEmail: String
    public let birthday: String
    public let language: String
    public let regionHint: String
    public let mediaBuyer: String
    public let tier: String
    public let customerStatus: String
    public let tags: [String]
    public let systemTags: [String]
    public let notes: String
    public let collisionBanner: String
    public let lastContactBy: String
    public let lastContactChannel: String
    public let lastContactAt: String
    public let sourceChannel: String
    public let attributionSummary: String
    public let initiation: CRMInitiationInfo?
    public let orderSummary: CRMOrderSummary
    public let orders: [CRMOrderRecord]
    public let fingerprints: [CRMFingerprint]
    public let todos: [CRMTodoItem]
    public let timeline: [CRMTimelineEntry]
    public let waTouchpoints: [CRMWATouchpoint]
    public let updatedAt: String

    enum CodingKeys: String, CodingKey {
        case id, name, displayName, primaryPhone, primaryEmail, birthday, language, regionHint
        case mediaBuyer, tier, customerStatus, tags, systemTags, notes, collisionBanner
        case lastContactBy, lastContactChannel, lastContactAt, sourceChannel, attributionSummary
        case initiation, orderSummary, orders, fingerprints, todos, timeline, waTouchpoints, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = (try? c.decode(String.self, forKey: .id)) ?? ""
        name = (try? c.decodeIfPresent(String.self, forKey: .name)) ?? ""
        let rawDisplay = (try? c.decodeIfPresent(String.self, forKey: .displayName)) ?? ""
        displayName = rawDisplay.isEmpty ? name : rawDisplay
        primaryPhone = (try? c.decodeIfPresent(String.self, forKey: .primaryPhone)) ?? ""
        primaryEmail = (try? c.decodeIfPresent(String.self, forKey: .primaryEmail)) ?? ""
        birthday = (try? c.decodeIfPresent(String.self, forKey: .birthday)) ?? ""
        language = (try? c.decodeIfPresent(String.self, forKey: .language)) ?? ""
        regionHint = (try? c.decodeIfPresent(String.self, forKey: .regionHint)) ?? ""
        mediaBuyer = (try? c.decodeIfPresent(String.self, forKey: .mediaBuyer)) ?? ""
        tier = (try? c.decodeIfPresent(String.self, forKey: .tier)) ?? "D"
        customerStatus = (try? c.decodeIfPresent(String.self, forKey: .customerStatus)) ?? "organic"
        tags = (try? c.decodeIfPresent([String].self, forKey: .tags)) ?? []
        systemTags = (try? c.decodeIfPresent([String].self, forKey: .systemTags)) ?? []
        notes = (try? c.decodeIfPresent(String.self, forKey: .notes)) ?? ""
        struct CollisionBannerObject: Decodable {
            let text: String?
        }
        if let s = try? c.decodeIfPresent(String.self, forKey: .collisionBanner) {
            collisionBanner = s
        } else if let obj = try? c.decodeIfPresent(CollisionBannerObject.self, forKey: .collisionBanner), let txt = obj.text {
            collisionBanner = txt
        } else {
            collisionBanner = ""
        }
        lastContactBy = (try? c.decodeIfPresent(String.self, forKey: .lastContactBy)) ?? ""
        lastContactChannel = (try? c.decodeIfPresent(String.self, forKey: .lastContactChannel)) ?? ""
        lastContactAt = (try? c.decodeIfPresent(String.self, forKey: .lastContactAt)) ?? ""
        sourceChannel = (try? c.decodeIfPresent(String.self, forKey: .sourceChannel)) ?? ""
        attributionSummary = (try? c.decodeIfPresent(String.self, forKey: .attributionSummary)) ?? ""
        initiation = try? c.decodeIfPresent(CRMInitiationInfo.self, forKey: .initiation)
        orderSummary = (try? c.decodeIfPresent(CRMOrderSummary.self, forKey: .orderSummary)) ?? .empty
        orders = (try? c.decodeIfPresent([CRMOrderRecord].self, forKey: .orders)) ?? []
        fingerprints = (try? c.decodeIfPresent([CRMFingerprint].self, forKey: .fingerprints)) ?? []
        todos = (try? c.decodeIfPresent([CRMTodoItem].self, forKey: .todos)) ?? []
        timeline = (try? c.decodeIfPresent([CRMTimelineEntry].self, forKey: .timeline)) ?? []
        waTouchpoints = (try? c.decodeIfPresent([CRMWATouchpoint].self, forKey: .waTouchpoints)) ?? []
        updatedAt = (try? c.decodeIfPresent(String.self, forKey: .updatedAt)) ?? ""
    }

    public var activeTodos: [CRMTodoItem] {
        todos.filter { $0.status == "active" }
    }
}

public struct CRMCustomer360Response: Decodable, Sendable {
    public let ok: Bool
    public let customer: CRMCustomer360?

    enum CodingKeys: String, CodingKey { case ok, customer }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? true
        customer = try? c.decodeIfPresent(CRMCustomer360.self, forKey: .customer)
    }
}

public struct CRMManualOrderResponse: Decodable, Sendable {
    public let ok: Bool
    public let omsOrderId: String
    public let orderNumber: String
    public let customer: CRMCustomer360?

    enum CodingKeys: String, CodingKey { case ok, omsOrderId, orderNumber, customer }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? true
        omsOrderId = (try? c.decodeIfPresent(String.self, forKey: .omsOrderId)) ?? ""
        orderNumber = (try? c.decodeIfPresent(String.self, forKey: .orderNumber)) ?? ""
        customer = try? c.decodeIfPresent(CRMCustomer360.self, forKey: .customer)
    }
}

public struct CRMRefreshTrackingResponse: Decodable, Sendable {
    public let ok: Bool
    public let message: String
    public let refreshed: [String]
    public let skippedCooldown: Bool
    public let fulfillmentStatus: String
    public let customer: CRMCustomer360?

    enum CodingKeys: String, CodingKey { case ok, message, refreshed, skippedCooldown, fulfillmentStatus, customer }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? false
        message = (try? c.decodeIfPresent(String.self, forKey: .message)) ?? ""
        refreshed = (try? c.decodeIfPresent([String].self, forKey: .refreshed)) ?? []
        skippedCooldown = (try? c.decodeIfPresent(Bool.self, forKey: .skippedCooldown)) ?? false
        fulfillmentStatus = (try? c.decodeIfPresent(String.self, forKey: .fulfillmentStatus)) ?? ""
        customer = try? c.decodeIfPresent(CRMCustomer360.self, forKey: .customer)
    }
}

public struct CRMResolveTodoResponse: Decodable, Sendable {
    public let ok: Bool
    public let id: String
    public let status: String

    enum CodingKeys: String, CodingKey { case ok, id, status }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? true
        id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? ""
        status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? "resolved"
    }
}

// MARK: - Order Fulfillment Poster (/api/crm/orders/poster & /api/crm/orders/poster/image)

public struct OrderPosterPhotoCounts: Decodable, Sendable, Equatable {
    public let supplier: Int
    public let forwarder: Int

    enum CodingKeys: String, CodingKey { case supplier, forwarder }

    public init(supplier: Int = 0, forwarder: Int = 0) {
        self.supplier = supplier
        self.forwarder = forwarder
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        supplier = (try? c.decodeIfPresent(Int.self, forKey: .supplier)) ?? 0
        forwarder = (try? c.decodeIfPresent(Int.self, forKey: .forwarder)) ?? 0
    }
}

public struct OrderPosterRecentOrder: Identifiable, Decodable, Sendable, Equatable {
    public var id: String { "\(storeId)|\(orderNo)" }
    public let orderNo: String
    public let storeId: String
    public let status: String
    public let isPaid: Bool
    public let total: String
    public let createdAt: String

    enum CodingKeys: String, CodingKey { case orderNo, storeId, status, isPaid, total, createdAt }

    public init(
        orderNo: String,
        storeId: String = "",
        status: String = "paid",
        isPaid: Bool = true,
        total: String = "",
        createdAt: String = ""
    ) {
        self.orderNo = orderNo
        self.storeId = storeId
        self.status = status
        self.isPaid = isPaid
        self.total = total
        self.createdAt = createdAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        orderNo = (try? c.decodeIfPresent(String.self, forKey: .orderNo)) ?? ""
        storeId = (try? c.decodeIfPresent(String.self, forKey: .storeId)) ?? ""
        status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? ""
        isPaid = (try? c.decodeIfPresent(Bool.self, forKey: .isPaid)) ?? true
        total = (try? c.decodeIfPresent(String.self, forKey: .total)) ?? ""
        createdAt = (try? c.decodeIfPresent(String.self, forKey: .createdAt)) ?? ""
    }

    public var pickerLabel: String {
        var parts = [orderNo]
        if !total.isEmpty { parts.append(total) }
        if createdAt.count >= 10 {
            let mmdd = String(createdAt.dropFirst(5).prefix(5))
            parts.append(mmdd)
        }
        return parts.joined(separator: " · ")
    }
}

public struct OrderPosterMeta: Decodable, Sendable, Equatable {
    public let ok: Bool
    public let customerId: String
    public let posterToken: String
    public let imageProxyUrl: String
    public let downloadUrl: String
    public let cacheHit: Bool
    public let renderMs: Int
    public let orderNo: String
    public let storeId: String
    public let storeDomain: String
    public let lang: String
    public let langSource: String
    public let maskPrivacy: Bool
    public let maskPrivacyLocked: Bool
    public let width: Int
    public let height: Int
    public let sizeBytes: Int
    public let mimeType: String
    public let filename: String
    public let expiresAt: String
    public let trackingNumber: String
    public let trackingState: String
    public let photoCounts: OrderPosterPhotoCounts
    public let recentOrders: [OrderPosterRecentOrder]

    enum CodingKeys: String, CodingKey {
        case ok, customerId, posterToken, imageProxyUrl, downloadUrl, cacheHit, renderMs
        case orderNo, storeId, storeDomain, lang, langSource
        case maskPrivacy, maskPrivacyLocked, width, height, sizeBytes
        case mimeType, filename, expiresAt, trackingNumber, trackingState
        case photoCounts, recentOrders
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? true
        customerId = (try? c.decodeIfPresent(String.self, forKey: .customerId)) ?? ""
        posterToken = (try? c.decodeIfPresent(String.self, forKey: .posterToken)) ?? ""
        imageProxyUrl = (try? c.decodeIfPresent(String.self, forKey: .imageProxyUrl)) ?? ""
        downloadUrl = (try? c.decodeIfPresent(String.self, forKey: .downloadUrl)) ?? ""
        cacheHit = (try? c.decodeIfPresent(Bool.self, forKey: .cacheHit)) ?? false
        renderMs = (try? c.decodeIfPresent(Int.self, forKey: .renderMs)) ?? 0
        orderNo = (try? c.decodeIfPresent(String.self, forKey: .orderNo)) ?? ""
        storeId = (try? c.decodeIfPresent(String.self, forKey: .storeId)) ?? ""
        storeDomain = (try? c.decodeIfPresent(String.self, forKey: .storeDomain)) ?? ""
        lang = (try? c.decodeIfPresent(String.self, forKey: .lang)) ?? "auto"
        langSource = (try? c.decodeIfPresent(String.self, forKey: .langSource)) ?? ""
        maskPrivacy = (try? c.decodeIfPresent(Bool.self, forKey: .maskPrivacy)) ?? false
        maskPrivacyLocked = (try? c.decodeIfPresent(Bool.self, forKey: .maskPrivacyLocked)) ?? false
        width = (try? c.decodeIfPresent(Int.self, forKey: .width)) ?? 0
        height = (try? c.decodeIfPresent(Int.self, forKey: .height)) ?? 0
        sizeBytes = (try? c.decodeIfPresent(Int.self, forKey: .sizeBytes)) ?? 0
        mimeType = (try? c.decodeIfPresent(String.self, forKey: .mimeType)) ?? "image/jpeg"
        filename = (try? c.decodeIfPresent(String.self, forKey: .filename)) ?? "VialCove_Order_Poster.jpg"
        expiresAt = (try? c.decodeIfPresent(String.self, forKey: .expiresAt)) ?? ""
        trackingNumber = (try? c.decodeIfPresent(String.self, forKey: .trackingNumber)) ?? ""
        trackingState = (try? c.decodeIfPresent(String.self, forKey: .trackingState)) ?? ""
        photoCounts = (try? c.decodeIfPresent(OrderPosterPhotoCounts.self, forKey: .photoCounts)) ?? OrderPosterPhotoCounts()
        recentOrders = (try? c.decodeIfPresent([OrderPosterRecentOrder].self, forKey: .recentOrders)) ?? []
    }

    public var trackingStateLabel: String {
        switch trackingState.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "delivered": return "已签收"
        case "out_for_delivery": return "派送中"
        case "in_transit": return "运输中"
        case "label_created", "info_received", "pending": return "已出单号"
        case "exception", "delivery_failure", "undelivered": return "物流异常"
        case "expired": return "物流超时"
        case "unfulfilled": return "待发货"
        default: return trackingState
        }
    }

    public var formattedSize: String {
        guard sizeBytes > 0 else { return "" }
        if sizeBytes < 1024 { return "\(sizeBytes) B" }
        if sizeBytes < 1024 * 1024 { return "\(sizeBytes / 1024) KB" }
        return String(format: "%.1f MB", Double(sizeBytes) / 1_048_576.0)
    }

    public var dimensionsAndSizeLabel: String {
        if width > 0 && height > 0 {
            return formattedSize.isEmpty ? "\(width)×\(height)" : "\(width)×\(height) · \(formattedSize)"
        }
        return formattedSize
    }
}

public struct OrderPosterRequest: Identifiable, Sendable, Equatable {
    public let id: UUID
    public let omsOrderId: String
    public let orderNo: String
    public let customerId: String
    public let storeId: String
    public let phone: String
    public let email: String
    public let customerName: String
    public let preferredChatId: String
    public let preferredEmailThreadId: String

    public init(
        id: UUID = UUID(),
        omsOrderId: String = "",
        orderNo: String = "",
        customerId: String = "",
        storeId: String = "",
        phone: String = "",
        email: String = "",
        customerName: String = "",
        preferredChatId: String = "",
        preferredEmailThreadId: String = ""
    ) {
        self.id = id
        self.omsOrderId = omsOrderId
        self.orderNo = orderNo
        self.customerId = customerId
        self.storeId = storeId
        self.phone = phone
        self.email = email
        self.customerName = customerName
        self.preferredChatId = preferredChatId
        self.preferredEmailThreadId = preferredEmailThreadId
    }
}

public struct PendingPosterMedia: Identifiable, Sendable {
    public let id: UUID
    public let data: Data
    public let filename: String
    public let mimeType: String

    public init(id: UUID = UUID(), data: Data, filename: String, mimeType: String = "image/jpeg") {
        self.id = id
        self.data = data
        self.filename = filename
        self.mimeType = mimeType
    }
}
