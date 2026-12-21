import SwiftUI
import UIKit

// MARK: - Storefront / HQ Read-Only Catalog Snapshot Models (1:1 with /api/crm/catalog/snapshot & fidelity-pricelist.js)

private extension KeyedDecodingContainer {
    func decodeFlexibleDouble(forKey key: Key) -> Double? {
        if let d = try? decode(Double.self, forKey: key), d.isFinite {
            return d
        }
        if let i = try? decode(Int.self, forKey: key) {
            return Double(i)
        }
        if let s = try? decode(String.self, forKey: key) {
            let clean = s.trimmingCharacters(in: .whitespacesAndNewlines)
                .replacingOccurrences(of: ",", with: "")
                .replacingOccurrences(of: "$", with: "")
            if !clean.isEmpty, let d = Double(clean), d.isFinite {
                return d
            }
        }
        return nil
    }
}

public enum CatalogTextHelper {
    public static func decodeEntities(_ raw: String) -> String {
        raw
            .replacingOccurrences(of: "&amp;", with: "&")
            .replacingOccurrences(of: "&quot;", with: "\"")
            .replacingOccurrences(of: "&#39;", with: "'")
            .replacingOccurrences(of: "&lt;", with: "<")
            .replacingOccurrences(of: "&gt;", with: ">")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public static func fold(_ raw: String) -> String {
        raw.lowercased().replacingOccurrences(of: #"[\s\-_./]+"#, with: "", options: .regularExpression)
    }

    public static func formatFigure(_ value: Double) -> String {
        guard value.isFinite else { return "—" }
        if value > 0 && value < 0.01 {
            return String(format: "%.4f", value)
        }
        let rounded = (value * 100).rounded() / 100
        if abs(rounded - rounded.rounded()) < 1e-6 {
            return String(Int(rounded.rounded()))
        }
        return String(format: "%.2f", rounded)
    }

    public static func formatMoney(_ value: Double, currency: String = "USD") -> String {
        guard value.isFinite else { return "—" }
        let sym = currencySymbol(currency)
        return "\(sym)\(formatFigure(value))"
    }

    public static func currencySymbol(_ code: String) -> String {
        switch code.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() {
        case "USD", "$", "": return "$"
        case "EUR", "€": return "€"
        case "GBP", "£": return "£"
        case "CNY", "RMB", "¥": return "¥"
        case "HKD": return "HK$"
        case "AUD": return "A$"
        case "CAD": return "C$"
        default: return "\(code.uppercased()) "
        }
    }
}

public struct CatalogPriceTier: Codable, Sendable, Equatable, Hashable {
    public let minSubtotal: Double?
    public let maxSubtotal: Double?
    public let fee: Double

    enum CodingKeys: String, CodingKey {
        case minSubtotal, maxSubtotal, fee
    }

    public init(minSubtotal: Double? = nil, maxSubtotal: Double? = nil, fee: Double) {
        self.minSubtotal = minSubtotal
        self.maxSubtotal = maxSubtotal
        self.fee = fee
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        minSubtotal = c.decodeFlexibleDouble(forKey: .minSubtotal)
        maxSubtotal = c.decodeFlexibleDouble(forKey: .maxSubtotal)
        fee = c.decodeFlexibleDouble(forKey: .fee) ?? 0
    }

    public var summaryText: String {
        let feeStr = fee == 0 ? "免邮" : "$\(CatalogTextHelper.formatFigure(fee))"
        if let lo = minSubtotal, let hi = maxSubtotal {
            return "$\(CatalogTextHelper.formatFigure(lo))–$\(CatalogTextHelper.formatFigure(hi)): \(feeStr)"
        }
        if let lo = minSubtotal {
            return "≥$\(CatalogTextHelper.formatFigure(lo)): \(feeStr)"
        }
        if let hi = maxSubtotal {
            return "≤$\(CatalogTextHelper.formatFigure(hi)): \(feeStr)"
        }
        return feeStr
    }
}

public struct CatalogShippingRule: Codable, Sendable, Identifiable, Equatable, Hashable {
    public var id: String { code }
    public let code: String
    public let label: String
    public let fee: Double
    public let freeThreshold: Double?
    public let isDefault: Bool
    public let regions: [String]
    public let tiers: [CatalogPriceTier]

    enum CodingKeys: String, CodingKey {
        case code, id, label, name, fee, freeThreshold, isDefault, `default`, regions, region, tiers
    }

    public init(
        code: String,
        label: String,
        fee: Double,
        freeThreshold: Double? = nil,
        isDefault: Bool = false,
        regions: [String] = ["US"],
        tiers: [CatalogPriceTier] = []
    ) {
        self.code = code
        self.label = label
        self.fee = fee
        self.freeThreshold = freeThreshold
        self.isDefault = isDefault
        self.regions = regions
        self.tiers = tiers
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawCode = (try? c.decodeIfPresent(String.self, forKey: .code)) ?? (try? c.decodeIfPresent(String.self, forKey: .id)) ?? ""
        code = rawCode.trimmingCharacters(in: .whitespacesAndNewlines)
        let rawLabel = (try? c.decodeIfPresent(String.self, forKey: .label)) ?? (try? c.decodeIfPresent(String.self, forKey: .name)) ?? rawCode
        label = CatalogTextHelper.decodeEntities(rawLabel)
        fee = c.decodeFlexibleDouble(forKey: .fee) ?? 0
        freeThreshold = c.decodeFlexibleDouble(forKey: .freeThreshold)
        isDefault = (try? c.decodeIfPresent(Bool.self, forKey: .isDefault))
            ?? (try? c.decodeIfPresent(Bool.self, forKey: .default))
            ?? false
        if let arr = try? c.decodeIfPresent([String].self, forKey: .regions), !arr.isEmpty {
            regions = arr.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() }
        } else if let one = try? c.decodeIfPresent(String.self, forKey: .region), !one.isEmpty {
            regions = [one.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()]
        } else {
            regions = []
        }
        tiers = (try? c.decodeIfPresent([CatalogPriceTier].self, forKey: .tiers)) ?? []
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(code, forKey: .code)
        try c.encode(label, forKey: .label)
        try c.encode(fee, forKey: .fee)
        try c.encodeIfPresent(freeThreshold, forKey: .freeThreshold)
        try c.encode(isDefault, forKey: .isDefault)
        try c.encode(regions, forKey: .regions)
        try c.encode(tiers, forKey: .tiers)
    }
}

public struct CatalogProtectionRule: Codable, Sendable, Equatable, Hashable {
    public let enabled: Bool
    public let label: String
    public let mode: String
    public let minFee: Double
    public let maxFee: Double
    public let defaultSelected: Bool
    public let tiers: [CatalogPriceTier]

    enum CodingKeys: String, CodingKey {
        case enabled, label, mode, minFee, maxFee, defaultSelected, tiers
    }

    public init(
        enabled: Bool = true,
        label: String = "Shipping & Customs Protection",
        mode: String = "tiered",
        minFee: Double = 9.90,
        maxFee: Double = 24.90,
        defaultSelected: Bool = false,
        tiers: [CatalogPriceTier] = []
    ) {
        self.enabled = enabled
        self.label = label
        self.mode = mode
        self.minFee = minFee
        self.maxFee = maxFee
        self.defaultSelected = defaultSelected
        self.tiers = tiers
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        enabled = (try? c.decodeIfPresent(Bool.self, forKey: .enabled)) ?? true
        label = CatalogTextHelper.decodeEntities((try? c.decodeIfPresent(String.self, forKey: .label)) ?? "Shipping & Customs Protection")
        mode = (try? c.decodeIfPresent(String.self, forKey: .mode)) ?? "tiered"
        minFee = c.decodeFlexibleDouble(forKey: .minFee) ?? 0
        maxFee = c.decodeFlexibleDouble(forKey: .maxFee) ?? 0
        defaultSelected = (try? c.decodeIfPresent(Bool.self, forKey: .defaultSelected)) ?? false
        tiers = (try? c.decodeIfPresent([CatalogPriceTier].self, forKey: .tiers)) ?? []
    }
}

public struct CatalogGiftRule: Codable, Sendable, Identifiable, Equatable, Hashable {
    public let id: String
    public let label: String
    public let regions: [String]
    public let minSubtotal: Double
    public let giftSku: String
    public let giftSkus: [String]
    public let giftQty: Int

    enum CodingKeys: String, CodingKey {
        case id, label, regions, region, minSubtotal, giftSku, giftSkus, giftQty
    }

    public init(
        id: String,
        label: String,
        regions: [String],
        minSubtotal: Double,
        giftSku: String,
        giftSkus: [String] = [],
        giftQty: Int = 1
    ) {
        self.id = id
        self.label = label
        self.regions = regions
        self.minSubtotal = minSubtotal
        self.giftSku = giftSku
        self.giftSkus = giftSkus
        self.giftQty = giftQty
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let sku = (try? c.decodeIfPresent(String.self, forKey: .giftSku)) ?? ""
        id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? "gift_\(sku)_\(Int(c.decodeFlexibleDouble(forKey: .minSubtotal) ?? 0))"
        label = CatalogTextHelper.decodeEntities((try? c.decodeIfPresent(String.self, forKey: .label)) ?? "")
        if let arr = try? c.decodeIfPresent([String].self, forKey: .regions), !arr.isEmpty {
            regions = arr.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() }
        } else if let one = try? c.decodeIfPresent(String.self, forKey: .region), !one.isEmpty {
            regions = [one.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()]
        } else {
            regions = []
        }
        minSubtotal = c.decodeFlexibleDouble(forKey: .minSubtotal) ?? 0
        giftSku = sku
        giftSkus = (try? c.decodeIfPresent([String].self, forKey: .giftSkus)) ?? []
        giftQty = max(1, (try? c.decodeIfPresent(Int.self, forKey: .giftQty)) ?? 1)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(label, forKey: .label)
        try c.encode(regions, forKey: .regions)
        try c.encode(minSubtotal, forKey: .minSubtotal)
        try c.encode(giftSku, forKey: .giftSku)
        try c.encode(giftSkus, forKey: .giftSkus)
        try c.encode(giftQty, forKey: .giftQty)
    }

    public var quoteGiftFragment: String {
        if giftSkus.count > 1 {
            return "\(giftSkus.joined(separator: " or ")) x\(giftQty)"
        }
        return "\(giftSku) x\(giftQty)"
    }
}

public struct CatalogCouponPreset: Codable, Sendable, Identifiable, Equatable, Hashable {
    public var id: String { code }
    public let code: String
    public let label: String
    public let type: String // "fixed" | "percent"
    public let value: Double
    public let minSubtotal: Double
    public let expiresAt: String?

    enum CodingKeys: String, CodingKey {
        case code, label, type, value, minSubtotal, expiresAt
    }

    public init(
        code: String,
        label: String,
        type: String,
        value: Double,
        minSubtotal: Double = 0,
        expiresAt: String? = nil
    ) {
        self.code = code
        self.label = label
        self.type = type
        self.value = value
        self.minSubtotal = minSubtotal
        self.expiresAt = expiresAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        code = ((try? c.decodeIfPresent(String.self, forKey: .code)) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        label = CatalogTextHelper.decodeEntities((try? c.decodeIfPresent(String.self, forKey: .label)) ?? "")
        type = ((try? c.decodeIfPresent(String.self, forKey: .type)) ?? "fixed").lowercased()
        value = c.decodeFlexibleDouble(forKey: .value) ?? 0
        minSubtotal = c.decodeFlexibleDouble(forKey: .minSubtotal) ?? 0
        expiresAt = try? c.decodeIfPresent(String.self, forKey: .expiresAt)
    }

    public var chipDescription: String {
        let desc = type == "percent" ? "\(CatalogTextHelper.formatFigure(value))% off" : "-$\(CatalogTextHelper.formatFigure(value))"
        let minNote = minSubtotal > 0 ? " 满$\(CatalogTextHelper.formatFigure(minSubtotal))" : ""
        return "\(code) (\(desc)\(minNote))"
    }
}

public struct CatalogProductItem: Codable, Sendable, Identifiable, Equatable, Hashable {
    public var id: String { "\(sku)|\(spu)|\(spec)" }
    public let sku: String
    public let spu: String
    public let productName: String
    public let spec: String
    public let displayTitle: String
    public let category: String
    public let imageUrl: String
    public let unitPrice: Double
    public let compareAtPrice: Double?
    public let currency: String
    public let status: String
    public let stockStatus: String // in_stock | low_stock | out_of_stock
    public let aliases: [String]
    public let sortOrder: Int

    enum CodingKeys: String, CodingKey {
        case sku, shortCode, spu, productName, name, spec, displayTitle, category, imageUrl
        case unitPrice, compareAtPrice, currency, status, stockStatus, aliases, sortOrder
    }

    public init(
        sku: String,
        spu: String = "",
        productName: String,
        spec: String = "",
        displayTitle: String = "",
        category: String = "Bestselling",
        imageUrl: String = "",
        unitPrice: Double,
        compareAtPrice: Double? = nil,
        currency: String = "USD",
        status: String = "active",
        stockStatus: String = "in_stock",
        aliases: [String] = [],
        sortOrder: Int = 0
    ) {
        self.sku = sku
        self.spu = spu
        self.productName = CatalogTextHelper.decodeEntities(productName)
        self.spec = CatalogTextHelper.decodeEntities(spec)
        self.displayTitle = displayTitle.isEmpty ? "\(productName) \(spec)".trimmingCharacters(in: .whitespaces) : CatalogTextHelper.decodeEntities(displayTitle)
        self.category = CatalogTextHelper.decodeEntities(category)
        self.imageUrl = imageUrl
        self.unitPrice = unitPrice
        self.compareAtPrice = compareAtPrice
        self.currency = currency.uppercased()
        self.status = status
        self.stockStatus = stockStatus
        self.aliases = aliases
        self.sortOrder = sortOrder
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawSku = (try? c.decodeIfPresent(String.self, forKey: .sku))
            ?? (try? c.decodeIfPresent(String.self, forKey: .shortCode))
            ?? ""
        sku = rawSku.trimmingCharacters(in: .whitespacesAndNewlines)
        spu = ((try? c.decodeIfPresent(String.self, forKey: .spu)) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let rawName = (try? c.decodeIfPresent(String.self, forKey: .productName))
            ?? (try? c.decodeIfPresent(String.self, forKey: .name))
            ?? (try? c.decodeIfPresent(String.self, forKey: .displayTitle))
            ?? sku
        productName = CatalogTextHelper.decodeEntities(rawName)
        spec = CatalogTextHelper.decodeEntities((try? c.decodeIfPresent(String.self, forKey: .spec)) ?? "")
        let rawTitle = (try? c.decodeIfPresent(String.self, forKey: .displayTitle)) ?? ""
        displayTitle = rawTitle.isEmpty ? "\(productName) \(spec)".trimmingCharacters(in: .whitespaces) : CatalogTextHelper.decodeEntities(rawTitle)
        category = CatalogTextHelper.decodeEntities((try? c.decodeIfPresent(String.self, forKey: .category)) ?? "")
        imageUrl = (try? c.decodeIfPresent(String.self, forKey: .imageUrl)) ?? ""
        unitPrice = c.decodeFlexibleDouble(forKey: .unitPrice) ?? 0
        compareAtPrice = c.decodeFlexibleDouble(forKey: .compareAtPrice)
        currency = (((try? c.decodeIfPresent(String.self, forKey: .currency)) ?? "USD").trimmingCharacters(in: .whitespacesAndNewlines).uppercased())
        status = ((try? c.decodeIfPresent(String.self, forKey: .status)) ?? "active").lowercased()
        stockStatus = ((try? c.decodeIfPresent(String.self, forKey: .stockStatus)) ?? "in_stock").lowercased()
        aliases = (try? c.decodeIfPresent([String].self, forKey: .aliases)) ?? []
        sortOrder = (try? c.decodeIfPresent(Int.self, forKey: .sortOrder)) ?? 0
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(sku, forKey: .sku)
        try c.encode(spu, forKey: .spu)
        try c.encode(productName, forKey: .productName)
        try c.encode(spec, forKey: .spec)
        try c.encode(displayTitle, forKey: .displayTitle)
        try c.encode(category, forKey: .category)
        try c.encode(imageUrl, forKey: .imageUrl)
        try c.encode(unitPrice, forKey: .unitPrice)
        try c.encodeIfPresent(compareAtPrice, forKey: .compareAtPrice)
        try c.encode(currency, forKey: .currency)
        try c.encode(status, forKey: .status)
        try c.encode(stockStatus, forKey: .stockStatus)
        try c.encode(aliases, forKey: .aliases)
        try c.encode(sortOrder, forKey: .sortOrder)
    }
}

public struct CatalogSnapshot: Codable, Sendable, Equatable {
    public let available: Bool
    public let snapshotVersion: String
    public let currency: String
    public let source: String
    public let syncedAt: String
    public let generatedAt: String
    public let stale: Bool
    public let lastError: String
    public let items: [CatalogProductItem]
    public let shippingRules: [CatalogShippingRule]
    public let protectionRule: CatalogProtectionRule?
    public let giftRules: [CatalogGiftRule]
    public let couponPresets: [CatalogCouponPreset]

    enum CodingKeys: String, CodingKey {
        case available, snapshotVersion, currency, source, syncedAt, generatedAt, stale, lastError
        case items, shippingRules, protectionRule, giftRules, couponPresets
    }

    public init(
        available: Bool = true,
        snapshotVersion: String = "",
        currency: String = "USD",
        source: String = "vialcove-hq",
        syncedAt: String = "",
        generatedAt: String = "",
        stale: Bool = false,
        lastError: String = "",
        items: [CatalogProductItem],
        shippingRules: [CatalogShippingRule],
        protectionRule: CatalogProtectionRule?,
        giftRules: [CatalogGiftRule],
        couponPresets: [CatalogCouponPreset]
    ) {
        self.available = available
        self.snapshotVersion = snapshotVersion
        self.currency = currency.uppercased()
        self.source = source
        self.syncedAt = syncedAt
        self.generatedAt = generatedAt
        self.stale = stale
        self.lastError = lastError
        self.items = items.filter { $0.status != "inactive" && (!$0.sku.isEmpty || !$0.productName.isEmpty) }
        self.shippingRules = shippingRules
        self.protectionRule = protectionRule
        self.giftRules = giftRules
        self.couponPresets = couponPresets
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawItems = (try? c.decodeIfPresent([CatalogProductItem].self, forKey: .items)) ?? []
        let activeItems = rawItems.filter { $0.status != "inactive" && (!$0.sku.isEmpty || !$0.productName.isEmpty) }
        available = (try? c.decodeIfPresent(Bool.self, forKey: .available)) ?? !activeItems.isEmpty
        snapshotVersion = (try? c.decodeIfPresent(String.self, forKey: .snapshotVersion)) ?? ""
        currency = (((try? c.decodeIfPresent(String.self, forKey: .currency)) ?? "USD").trimmingCharacters(in: .whitespacesAndNewlines).uppercased())
        source = (try? c.decodeIfPresent(String.self, forKey: .source)) ?? "vialcove-hq"
        syncedAt = (try? c.decodeIfPresent(String.self, forKey: .syncedAt)) ?? ""
        generatedAt = (try? c.decodeIfPresent(String.self, forKey: .generatedAt)) ?? ""
        stale = (try? c.decodeIfPresent(Bool.self, forKey: .stale)) ?? false
        lastError = (try? c.decodeIfPresent(String.self, forKey: .lastError)) ?? ""
        items = activeItems
        shippingRules = (try? c.decodeIfPresent([CatalogShippingRule].self, forKey: .shippingRules)) ?? []
        protectionRule = try? c.decodeIfPresent(CatalogProtectionRule.self, forKey: .protectionRule)
        giftRules = (try? c.decodeIfPresent([CatalogGiftRule].self, forKey: .giftRules)) ?? []
        couponPresets = (try? c.decodeIfPresent([CatalogCouponPreset].self, forKey: .couponPresets)) ?? []
    }

    /// Clean empty catalog snapshot prior to live `/api/crm/catalog/snapshot` hydration (zero demo items).
    public static let empty = CatalogSnapshot(
        available: false,
        snapshotVersion: "",
        currency: "USD",
        source: "",
        syncedAt: "",
        generatedAt: "",
        stale: false,
        lastError: "",
        items: [],
        shippingRules: [],
        protectionRule: nil,
        giftRules: [],
        couponPresets: []
    )

    /// Rule-set fixture used solely by unit tests (never loaded into production app state).
    public static let fallbackDefault = CatalogSnapshot(
        available: true,
        snapshotVersion: "offline_default",
        currency: "USD",
        source: "vialcove-hq",
        syncedAt: "",
        generatedAt: "",
        stale: false,
        lastError: "",
        items: [
            CatalogProductItem(sku: "TR10", spu: "11002", productName: "Tirzepatide", spec: "10mg*10vials", category: "Bestselling", unitPrice: 58, compareAtPrice: 72),
            CatalogProductItem(sku: "TR30", spu: "11002", productName: "Tirzepatide", spec: "30mg*10vials", category: "Bestselling", unitPrice: 109, compareAtPrice: 135),
            CatalogProductItem(sku: "TR60", spu: "11002", productName: "Tirzepatide", spec: "60mg*10vials", category: "Bestselling", unitPrice: 199, compareAtPrice: 249),
            CatalogProductItem(sku: "RT10", spu: "11006", productName: "Retatrutide", spec: "10mg*10vials", category: "Bestselling", unitPrice: 75, compareAtPrice: 95),
            CatalogProductItem(sku: "RT30", spu: "11006", productName: "Retatrutide", spec: "30mg*10vials", category: "Bestselling", unitPrice: 165, compareAtPrice: 199),
            CatalogProductItem(sku: "SM10", spu: "11001", productName: "Semaglutide", spec: "10mg*10vials", category: "Bestselling", unitPrice: 52, compareAtPrice: 65),
            CatalogProductItem(sku: "TSM10", spu: "11332", productName: "Tesamorelin", spec: "10mg*10vials", category: "Bestselling", unitPrice: 169, compareAtPrice: 209),
            CatalogProductItem(sku: "BC5", spu: "11015", productName: "BPC-157", spec: "5mg*10vials", category: "Anti-Aging & Longevity", unitPrice: 45, compareAtPrice: 58),
            CatalogProductItem(sku: "CU50", spu: "11022", productName: "GHK-Cu", spec: "50mg*10vials", category: "Anti-Aging & Longevity", unitPrice: 52, compareAtPrice: 65),
            CatalogProductItem(sku: "BA10", spu: "11091", productName: "Bacteriostatic Water", spec: "10ml*10vials", category: "Bestselling", unitPrice: 15, compareAtPrice: 19),
        ],
        shippingRules: [
            CatalogShippingRule(
                code: "standard_air_fedex_us",
                label: "Standard Tracked Air · FedEx (5–6 Business Days)",
                fee: 39,
                freeThreshold: 380,
                isDefault: true,
                regions: ["US"],
                tiers: [
                    CatalogPriceTier(maxSubtotal: 57.99, fee: 49),
                    CatalogPriceTier(minSubtotal: 58, maxSubtotal: 219.99, fee: 39),
                    CatalogPriceTier(minSubtotal: 220, maxSubtotal: 379.99, fee: 19),
                    CatalogPriceTier(minSubtotal: 380, fee: 0),
                ]
            ),
            CatalogShippingRule(
                code: "express_ups_us",
                label: "Express Air · UPS (4–5 Business Days)",
                fee: 54,
                freeThreshold: 600,
                isDefault: false,
                regions: ["US"],
                tiers: [
                    CatalogPriceTier(maxSubtotal: 219.99, fee: 54),
                    CatalogPriceTier(minSubtotal: 220, maxSubtotal: 379.99, fee: 34),
                    CatalogPriceTier(minSubtotal: 380, maxSubtotal: 599.99, fee: 15),
                    CatalogPriceTier(minSubtotal: 600, fee: 0),
                ]
            ),
            CatalogShippingRule(
                code: "vip_direct_fedex_us",
                label: "VIP Direct · FedEx (3–4 Business Days)",
                fee: 69,
                freeThreshold: 850,
                isDefault: false,
                regions: ["US"],
                tiers: [
                    CatalogPriceTier(maxSubtotal: 219.99, fee: 69),
                    CatalogPriceTier(minSubtotal: 220, maxSubtotal: 379.99, fee: 49),
                    CatalogPriceTier(minSubtotal: 380, maxSubtotal: 599.99, fee: 29),
                    CatalogPriceTier(minSubtotal: 600, maxSubtotal: 849.99, fee: 19),
                    CatalogPriceTier(minSubtotal: 850, fee: 0),
                ]
            ),
            CatalogShippingRule(
                code: "island_priority_fedex_pr",
                label: "Island Priority Air · FedEx (5–6 Business Days)",
                fee: 45,
                freeThreshold: 285,
                isDefault: true,
                regions: ["PR"],
                tiers: [
                    CatalogPriceTier(maxSubtotal: 67.99, fee: 55),
                    CatalogPriceTier(minSubtotal: 68, maxSubtotal: 184.99, fee: 45),
                    CatalogPriceTier(minSubtotal: 185, maxSubtotal: 284.99, fee: 22),
                    CatalogPriceTier(minSubtotal: 285, fee: 0),
                ]
            ),
        ],
        protectionRule: CatalogProtectionRule(
            enabled: true,
            label: "Shipping & Customs Protection",
            mode: "tiered",
            minFee: 9.90,
            maxFee: 24.90,
            defaultSelected: false,
            tiers: [
                CatalogPriceTier(maxSubtotal: 159.99, fee: 9.90),
                CatalogPriceTier(minSubtotal: 160, maxSubtotal: 319.99, fee: 14.90),
                CatalogPriceTier(minSubtotal: 320, maxSubtotal: 599.99, fee: 19.90),
                CatalogPriceTier(minSubtotal: 600, fee: 24.90),
            ]
        ),
        giftRules: [
            CatalogGiftRule(id: "gift_us_t1_ba10", label: "[US] 满 $220 赠 BA10 ×1", regions: ["US"], minSubtotal: 220, giftSku: "BA10", giftQty: 1),
            CatalogGiftRule(id: "gift_us_t2_cu50", label: "[US] 满 $380 任选赠 CU50 / BC5 ×1", regions: ["US"], minSubtotal: 380, giftSku: "CU50", giftSkus: ["CU50", "BC5"], giftQty: 1),
            CatalogGiftRule(id: "gift_us_t3_gtt600", label: "[US] 满 $600 赠 GTT600 ×1", regions: ["US"], minSubtotal: 600, giftSku: "GTT600", giftQty: 1),
            CatalogGiftRule(id: "gift_pr_t1_ba10", label: "[PR] 满 $185 赠 BA10 ×1", regions: ["PR"], minSubtotal: 185, giftSku: "BA10", giftQty: 1),
            CatalogGiftRule(id: "gift_pr_t2_cu50", label: "[PR] 满 $285 任选赠 CU50 / BC5 ×1", regions: ["PR"], minSubtotal: 285, giftSku: "CU50", giftSkus: ["CU50", "BC5"], giftQty: 1),
            CatalogGiftRule(id: "gift_pr_t3_gtt600", label: "[PR] 满 $500 赠 GTT600 ×1", regions: ["PR"], minSubtotal: 500, giftSku: "GTT600", giftQty: 1),
        ],
        couponPresets: [
            CatalogCouponPreset(code: "ADDON5", label: "Cart add-on recommendation coupon ($5 off, stacks with promotions).", type: "fixed", value: 5, minSubtotal: 0),
            CatalogCouponPreset(code: "VIPFIRST10", label: "VIP Welcome First-Order Offer ($10 off first $75+ order)", type: "fixed", value: 10, minSubtotal: 75),
            CatalogCouponPreset(code: "WELCOME5", label: "5% off eligible items on a first order.", type: "percent", value: 5, minSubtotal: 0),
        ]
    )
}

// MARK: - 1:1 Desktop Quote Calculator Engine (fidelity-pricelist.js parity)

public struct QuotePickedItem: Identifiable, Sendable, Equatable {
    public let id: String
    public let sku: String
    public let name: String
    public let spec: String
    public var qty: Int
    public var unitPriceText: String

    public init(product: CatalogProductItem, qty: Int = 1) {
        self.id = product.id
        self.sku = product.sku
        self.name = product.productName
        self.spec = product.spec
        self.qty = max(1, qty)
        self.unitPriceText = CatalogTextHelper.formatFigure(product.unitPrice)
    }

    public init(id: String, sku: String, name: String, spec: String, qty: Int, unitPriceText: String) {
        self.id = id
        self.sku = sku
        self.name = name
        self.spec = spec
        self.qty = qty
        self.unitPriceText = unitPriceText
    }

    public var unitPrice: Double? {
        let clean = unitPriceText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard clean.range(of: #"^\d+(\.\d+)?$"#, options: .regularExpression) != nil,
              let val = Double(clean), val.isFinite else { return nil }
        return val
    }

    public var isValid: Bool {
        qty >= 1 && unitPrice != nil
    }

    public var lineAmount: Double? {
        guard qty >= 1, let p = unitPrice else { return nil }
        let raw = Double(qty) * p
        guard raw.isFinite else { return nil }
        let scale = (raw > 0 && raw < 0.01) ? 10000.0 : 100.0
        return (raw * scale).rounded() / scale
    }
}

public enum QuoteCouponMode: String, Sendable, CaseIterable {
    case amount
    case percent

    public var label: String {
        switch self {
        case .amount: return "立减金额"
        case .percent: return "折扣 (%)"
        }
    }
}

public struct QuoteCouponDraft: Identifiable, Sendable, Equatable {
    public let id: UUID
    public var name: String
    public var mode: QuoteCouponMode
    public var valueText: String

    public init(id: UUID = UUID(), name: String = "", mode: QuoteCouponMode = .amount, valueText: String = "") {
        self.id = id
        self.name = name
        self.mode = mode
        self.valueText = valueText
    }

    public var isValid: Bool {
        let clean = valueText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard clean.range(of: #"^\d+(\.\d+)?$"#, options: .regularExpression) != nil,
              let v = Double(clean), v.isFinite else { return false }
        if mode == .percent && v > 100 { return false }
        return true
    }

    public func discountAmount(on subtotal: Double) -> Double? {
        guard isValid, subtotal.isFinite, let v = Double(valueText.trimmingCharacters(in: .whitespacesAndNewlines)) else { return nil }
        if mode == .percent {
            return ((subtotal * v / 100.0) * 100.0).rounded() / 100.0
        }
        return (v * 100.0).rounded() / 100.0
    }
}

public struct GiftEvaluation: Sendable, Equatable {
    public let unlocked: [CatalogGiftRule]
    public let next: CatalogGiftRule?
    public let gap: Double
}

public struct QuoteCalculationSummary: Sendable, Equatable {
    public let valid: Bool
    public let subtotal: Double
    public let shipping: Double
    public let protection: Double
    public let discount: Double
    public let total: Double
    public let clamped: Bool
    public let hasAdjust: Bool
    public let couponBreakdown: [(coupon: QuoteCouponDraft, amount: Double)]

    public static func == (lhs: QuoteCalculationSummary, rhs: QuoteCalculationSummary) -> Bool {
        lhs.valid == rhs.valid
            && abs(lhs.subtotal - rhs.subtotal) < 1e-6
            && abs(lhs.shipping - rhs.shipping) < 1e-6
            && abs(lhs.protection - rhs.protection) < 1e-6
            && abs(lhs.discount - rhs.discount) < 1e-6
            && abs(lhs.total - rhs.total) < 1e-6
            && lhs.clamped == rhs.clamped
            && lhs.hasAdjust == rhs.hasAdjust
    }
}

public enum CatalogQuoteEngine {
    /// 1:1 with fidelity-pricelist.js `priceDetectCustomerRegion(c)`
    public static func detectRegion(phone: String, waChat: String = "", language: String = "", country: String = "") -> String {
        let digits = (phone.isEmpty ? waChat : phone).filter(\.isNumber)
        if digits.range(of: #"^1?(?:787|939)\d{7}$"#, options: .regularExpression) != nil {
            return "PR"
        }
        let lang = language.lowercased()
        if lang.contains("es-pr") || lang.contains("波多黎各") || lang.contains("puerto rico") {
            return "PR"
        }
        let cUp = country.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        if cUp == "PR" || cUp.contains("PUERTO RICO") || country.contains("波多黎各") {
            return "PR"
        }
        return "US"
    }

    /// 1:1 with fidelity-pricelist.js `priceMatches(query, list, category)`
    public static func filterProducts(_ items: [CatalogProductItem], query: String, category: String = "all") -> [CatalogProductItem] {
        let base: [CatalogProductItem]
        if category == "all" || category == "全部" || category.isEmpty {
            base = items
        } else {
            base = items.filter { $0.category == category }
        }
        let words = query
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .split(whereSeparator: \.isWhitespace)
            .map { CatalogTextHelper.fold(String($0)) }
            .filter { !$0.isEmpty }
        guard !words.isEmpty else { return base }
        let whole = words.joined()
        let found = base.filter { item in
            let parts = [item.sku, item.spu, item.productName, item.spec, item.category] + item.aliases
            let hay = parts.map(CatalogTextHelper.fold).joined(separator: " ")
            return words.allSatisfy { hay.contains($0) }
        }
        let prefixHits = found.filter { CatalogTextHelper.fold($0.sku).hasPrefix(whole) }
        let others = found.filter { !CatalogTextHelper.fold($0.sku).hasPrefix(whole) }
        return prefixHits + others
    }

    public static func shippingRules(for region: String, in snapshot: CatalogSnapshot) -> [CatalogShippingRule] {
        let rUp = region.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        let filtered = snapshot.shippingRules.filter { rule in
            rule.regions.isEmpty || rule.regions.contains(rUp)
        }
        return filtered.isEmpty ? snapshot.shippingRules : filtered
    }

    public static func defaultShippingRule(for region: String, in snapshot: CatalogSnapshot) -> CatalogShippingRule? {
        let rules = shippingRules(for: region, in: snapshot)
        return rules.first(where: \.isDefault) ?? rules.first
    }

    /// 1:1 with fidelity-pricelist.js `priceMatchTierFee(tiers, subtotal, fallbackFee)`
    public static func matchTierFee(tiers: [CatalogPriceTier], subtotal: Double, fallbackFee: Double = 0) -> Double {
        guard subtotal.isFinite else { return 0 }
        if !tiers.isEmpty {
            for t in tiers {
                let minV = t.minSubtotal ?? -.infinity
                let maxV = t.maxSubtotal ?? .infinity
                if subtotal >= minV - 1e-6 && subtotal <= maxV + 1e-6 {
                    return (t.fee * 100.0).rounded() / 100.0
                }
            }
            if let last = tiers.last {
                return (last.fee * 100.0).rounded() / 100.0
            }
        }
        return (fallbackFee * 100.0).rounded() / 100.0
    }

    public static func protectionFee(subtotal: Double, rule: CatalogProtectionRule?) -> Double {
        guard let rule, rule.enabled, subtotal.isFinite, subtotal > 0 else { return 0 }
        return matchTierFee(tiers: rule.tiers, subtotal: subtotal, fallbackFee: rule.minFee)
    }

    /// 1:1 with fidelity-pricelist.js `priceEvaluateGifts(subtotal, region)`
    public static func evaluateGifts(subtotal: Double, region: String, rules: [CatalogGiftRule]) -> GiftEvaluation {
        let rUp = region.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        let regRules = rules
            .filter { $0.regions.isEmpty || $0.regions.contains(rUp) }
            .sorted { $0.minSubtotal < $1.minSubtotal }
        guard !regRules.isEmpty, subtotal.isFinite else {
            return GiftEvaluation(unlocked: [], next: nil, gap: 0)
        }
        let unlocked = regRules.filter { subtotal + 1e-6 >= $0.minSubtotal }
        let next = regRules.first { subtotal + 1e-6 < $0.minSubtotal }
        let gap = next.map { max(0, (($0.minSubtotal - subtotal) * 100.0).rounded() / 100.0) } ?? 0
        return GiftEvaluation(unlocked: unlocked, next: next, gap: gap)
    }

    public static func subtotal(for items: [QuotePickedItem]) -> Double? {
        guard !items.isEmpty else { return nil }
        var totalTenThousandths: Int64 = 0
        for item in items {
            guard let amt = item.lineAmount else { return nil }
            totalTenThousandths += Int64((amt * 10000.0).rounded())
        }
        return Double(totalTenThousandths) / 10000.0
    }

    /// 1:1 with fidelity-pricelist.js `priceQuoteSummary`
    public static func summarize(
        items: [QuotePickedItem],
        shippingRuleCode: String,
        shippingText: String,
        protectionOn: Bool,
        coupons: [QuoteCouponDraft],
        snapshot: CatalogSnapshot
    ) -> QuoteCalculationSummary {
        guard let sub = subtotal(for: items) else {
            return QuoteCalculationSummary(valid: false, subtotal: 0, shipping: 0, protection: 0, discount: 0, total: 0, clamped: false, hasAdjust: false, couponBreakdown: [])
        }
        let cleanShip = shippingText.trimmingCharacters(in: .whitespacesAndNewlines)
        let shipVal: Double
        if cleanShip.isEmpty {
            shipVal = 0
        } else if cleanShip.range(of: #"^\d+(\.\d+)?$"#, options: .regularExpression) != nil, let d = Double(cleanShip), d.isFinite {
            shipVal = (d * 100.0).rounded() / 100.0
        } else {
            return QuoteCalculationSummary(valid: false, subtotal: sub, shipping: 0, protection: 0, discount: 0, total: 0, clamped: false, hasAdjust: false, couponBreakdown: [])
        }

        let protVal = protectionOn ? protectionFee(subtotal: sub, rule: snapshot.protectionRule) : 0
        var breakdown: [(QuoteCouponDraft, Double)] = []
        var discountTenThousandths: Int64 = 0
        for c in coupons {
            guard let amt = c.discountAmount(on: sub) else {
                return QuoteCalculationSummary(valid: false, subtotal: sub, shipping: shipVal, protection: protVal, discount: 0, total: 0, clamped: false, hasAdjust: false, couponBreakdown: [])
            }
            breakdown.append((c, amt))
            discountTenThousandths += Int64((amt * 10000.0).rounded())
        }

        let discountVal = Double(discountTenThousandths) / 10000.0
        let rawTotal10k = Int64((sub * 10000.0).rounded())
            + Int64((shipVal * 10000.0).rounded())
            + Int64((protVal * 10000.0).rounded())
            - discountTenThousandths
        let clamped = rawTotal10k < 0
        let finalTotal = clamped ? 0 : Double(rawTotal10k) / 10000.0
        let hasAdjust = shipVal > 0 || (!shippingRuleCode.isEmpty && shipVal == 0) || protVal > 0 || breakdown.contains { $0.1 > 0 }
        return QuoteCalculationSummary(
            valid: true,
            subtotal: sub,
            shipping: shipVal,
            protection: protVal,
            discount: discountVal,
            total: finalTotal,
            clamped: clamped,
            hasAdjust: hasAdjust,
            couponBreakdown: breakdown
        )
    }

    /// 1:1 with fidelity-pricelist.js `priceInsert()` text output (never sends automatically)
    public static func formatQuoteText(
        items: [QuotePickedItem],
        region: String,
        shippingRule: CatalogShippingRule?,
        shippingText: String,
        protectionOn: Bool,
        includeGifts: Bool,
        coupons: [QuoteCouponDraft],
        snapshot: CatalogSnapshot
    ) -> String {
        let cur = snapshot.currency
        let fmt: (Double) -> String = { CatalogTextHelper.formatMoney($0, currency: cur) }
        let sum = summarize(
            items: items,
            shippingRuleCode: shippingRule?.code ?? "",
            shippingText: shippingText,
            protectionOn: protectionOn,
            coupons: coupons,
            snapshot: snapshot
        )
        guard sum.valid else { return "" }

        var lines: [String] = []
        for item in items {
            guard let unit = item.unitPrice, let amount = item.lineAmount else { continue }
            let title = [item.name, item.sku].filter { !$0.isEmpty }.joined(separator: " ")
            let specPart = item.spec.isEmpty ? "" : " (\(item.spec))"
            lines.append("\(title)\(specPart): \(fmt(unit)) x \(item.qty) = \(fmt(amount))")
        }

        if sum.hasAdjust {
            lines.append("Subtotal: \(fmt(sum.subtotal))")
            if sum.shipping > 0 {
                if let r = shippingRule, !r.label.isEmpty {
                    lines.append("Shipping (\(r.label)): \(fmt(sum.shipping))")
                } else {
                    lines.append("Shipping: \(fmt(sum.shipping))")
                }
            } else if let r = shippingRule {
                lines.append("Shipping (\(r.label.isEmpty ? r.code : r.label)): FREE (\(fmt(0)))")
            }
            if sum.protection > 0 {
                let pLabel = snapshot.protectionRule?.label ?? "Shipping & Customs Protection"
                lines.append("\(pLabel): \(fmt(sum.protection))")
            }
            for entry in sum.couponBreakdown where entry.amount > 0 {
                let tag = entry.coupon.name.trimmingCharacters(in: .whitespacesAndNewlines)
                let pct = entry.coupon.mode == .percent ? "\(entry.coupon.valueText.trimmingCharacters(in: .whitespacesAndNewlines))% off" : ""
                let detail = [tag, pct].filter { !$0.isEmpty }.joined(separator: ", ")
                lines.append("\(detail.isEmpty ? "Coupon" : "Coupon (\(detail))"): -\(fmt(entry.amount))")
            }
        }

        if includeGifts {
            let ge = evaluateGifts(subtotal: sum.subtotal, region: region, rules: snapshot.giftRules)
            if !ge.unlocked.isEmpty {
                let giftNames = ge.unlocked.map(\.quoteGiftFragment).joined(separator: ", ")
                lines.append("Free Gift Included: \(giftNames)")
            }
        }

        lines.append("Total: \(fmt(sum.total))")
        return lines.joined(separator: "\n")
    }
}

// MARK: - Shared 2-Step Native Mobile Quote Workbench Sheet (1:1 Desktop fidelity-pricelist.js)

struct CatalogQuoteFlowSheet: View {
    enum ActionMode {
        case fillComposer((String) -> Void)
        case workbenchActions(onCopy: (String) -> Void, onPickCustomer: (String) -> Void)
    }

    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss

    let customer: ChatSummary?
    let initialPicked: [QuotePickedItem]
    let startAtConfirm: Bool
    let actionMode: ActionMode

    @State private var stepConfirm: Bool
    @State private var searchQuery = ""
    @State private var selectedCategory = "all"
    @State private var picked: [QuotePickedItem]

    @State private var region: String
    @State private var shippingRuleCode: String = ""
    @State private var shippingAuto: Bool = true
    @State private var shippingText: String = ""
    @State private var protectionOn: Bool = false
    @State private var includeGifts: Bool = false
    @State private var coupons: [QuoteCouponDraft] = []
    @State private var isSyncing = false

    init(
        customer: ChatSummary? = nil,
        initialPicked: [QuotePickedItem] = [],
        startAtConfirm: Bool = false,
        actionMode: ActionMode
    ) {
        self.customer = customer
        self.initialPicked = initialPicked
        self.startAtConfirm = startAtConfirm
        self.actionMode = actionMode
        _stepConfirm = State(initialValue: startAtConfirm && !initialPicked.isEmpty)
        _picked = State(initialValue: initialPicked)
        let detected = customer.map {
            CatalogQuoteEngine.detectRegion(phone: $0.phone, waChat: $0.chatId, language: $0.language)
        } ?? "US"
        _region = State(initialValue: detected)
    }

    private var snapshot: CatalogSnapshot {
        let _ = appState.storeRevision
        return appState.mockStore.catalogSnapshot
    }

    private var categories: [(id: String, title: String, count: Int)] {
        var order: [String] = []
        var counts: [String: Int] = [:]
        for it in snapshot.items where !it.category.isEmpty {
            if counts[it.category] == nil { order.append(it.category) }
            counts[it.category, default: 0] += 1
        }
        return [("all", "全部", snapshot.items.count)] + order.map { ($0, $0, counts[$0] ?? 0) }
    }

    private var filteredProducts: [CatalogProductItem] {
        CatalogQuoteEngine.filterProducts(snapshot.items, query: searchQuery, category: selectedCategory)
    }

    private var regionShippingRules: [CatalogShippingRule] {
        CatalogQuoteEngine.shippingRules(for: region, in: snapshot)
    }

    private var activeShippingRule: CatalogShippingRule? {
        guard !shippingRuleCode.isEmpty else { return nil }
        return regionShippingRules.first(where: { $0.code == shippingRuleCode })
    }

    private var summary: QuoteCalculationSummary {
        CatalogQuoteEngine.summarize(
            items: picked,
            shippingRuleCode: shippingRuleCode,
            shippingText: shippingText,
            protectionOn: protectionOn,
            coupons: coupons,
            snapshot: snapshot
        )
    }

    private var giftEval: GiftEvaluation {
        CatalogQuoteEngine.evaluateGifts(subtotal: summary.subtotal, region: region, rules: snapshot.giftRules)
    }

    var body: some View {
        NavigationStack {
            Group {
                if stepConfirm {
                    confirmStepView
                } else {
                    pickStepView
                }
            }
            .navigationTitle(stepConfirm ? "确认报价" : "独立站实时报价")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    if stepConfirm && !startAtConfirm {
                        Button("返回选品") { stepConfirm = false }
                    } else {
                        Button("取消") { dismiss() }
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    if !stepConfirm {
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
                                Image(systemName: "arrow.clockwise")
                            }
                        }
                        .accessibilityLabel("同步最新报价")
                    }
                }
            }
            .onAppear {
                if shippingRuleCode.isEmpty && shippingAuto {
                    applyDefaultShipping(for: region)
                }
                recalcAutoShippingIfNeeded()
            }
            .onChange(of: picked) { _, _ in
                recalcAutoShippingIfNeeded()
            }
        }
    }

    // MARK: Step 1: Multi-select SKU picker

    private var pickStepView: some View {
        VStack(spacing: 0) {
            // Source metadata bar
            HStack(spacing: 6) {
                Text("独立站只读快照")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(WADeskTheme.primaryBlue)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(WADeskTheme.primaryBlue.opacity(0.12), in: Capsule())
                Text("共 \(snapshot.items.count) 款 · \(snapshot.currency)")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
                Spacer()
                if let c = customer {
                    Text(region == "PR" ? "自动识别：PR 波多黎各" : "自动识别：US 美国本土")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(WADeskTheme.waGreen)
                        .lineLimit(1)
                        .accessibilityLabel("客户 \(c.name) 收件地区 \(region)")
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .background(Color(.secondarySystemBackground))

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
            }

            Divider().opacity(0.45)

            if filteredProducts.isEmpty {
                ContentUnavailableView(
                    "没有匹配的产品",
                    systemImage: "magnifyingglass",
                    description: Text("支持输入 SKU、SPU、名称或规格查找，如 TR30、RT10、TSM20。")
                )
            } else {
                List(filteredProducts) { item in
                    let isPicked = picked.contains(where: { $0.id == item.id })
                    Button {
                        togglePick(item)
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: isPicked ? "checkmark.circle.fill" : "circle")
                                .font(.title3)
                                .foregroundStyle(isPicked ? WADeskTheme.primaryBlue : Color(.tertiaryLabel))

                            VStack(alignment: .leading, spacing: 3) {
                                HStack(spacing: 6) {
                                    Text(item.sku)
                                        .font(.caption.weight(.bold).monospaced())
                                        .foregroundStyle(WADeskTheme.primaryBlue)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(WADeskTheme.primaryBlue.opacity(0.1), in: RoundedRectangle(cornerRadius: 4))
                                    stockPill(item.stockStatus)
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
            }

            // Sticky bottom confirm bar
            VStack(spacing: 0) {
                Divider()
                HStack(spacing: 12) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("已选 \(picked.count) 项")
                            .font(.subheadline.weight(.semibold).monospacedDigit())
                        Text("搜索其他产品时已选保留，放入消息框不自动发送")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    Spacer()
                    Button {
                        recalcAutoShippingIfNeeded()
                        stepConfirm = true
                    } label: {
                        Text("确认报价 →")
                            .font(.subheadline.weight(.semibold))
                            .padding(.horizontal, 14)
                            .padding(.vertical, 8)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(WADeskTheme.primaryBlue)
                    .disabled(picked.isEmpty)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(.bar)
            }
        }
        .searchable(text: $searchQuery, placement: .navigationBarDrawer(displayMode: .always), prompt: "搜索 SKU / 名称 / 规格（如 TR30、RT10）")
    }

    // MARK: Step 2: Confirm & Desktop Rules Calculator

    private var confirmStepView: some View {
        VStack(spacing: 0) {
            Form {
                Section("已选产品（数量与本次单价可微调，不改官网价）") {
                    ForEach($picked) { $line in
                        VStack(alignment: .leading, spacing: 8) {
                            HStack(alignment: .top) {
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 6) {
                                        Text(line.sku)
                                            .font(.caption2.weight(.bold).monospaced())
                                            .foregroundStyle(WADeskTheme.primaryBlue)
                                            .padding(.horizontal, 5)
                                            .padding(.vertical, 2)
                                            .background(WADeskTheme.primaryBlue.opacity(0.1), in: RoundedRectangle(cornerRadius: 4))
                                        Text(line.name)
                                            .font(.subheadline.weight(.semibold))
                                            .lineLimit(1)
                                    }
                                    if !line.spec.isEmpty {
                                        Text(line.spec)
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                    }
                                }
                                Spacer()
                                Button(role: .destructive) {
                                    picked.removeAll { $0.id == line.id }
                                    if picked.isEmpty && !startAtConfirm { stepConfirm = false }
                                } label: {
                                    Image(systemName: "trash")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                                .buttonStyle(.plain)
                            }

                            HStack(spacing: 10) {
                                HStack(spacing: 6) {
                                    Button {
                                        line.qty = max(1, line.qty - 1)
                                    } label: {
                                        Image(systemName: "minus.circle")
                                            .font(.body)
                                            .foregroundStyle(line.qty > 1 ? .primary : .tertiary)
                                    }
                                    .buttonStyle(.plain)
                                    .disabled(line.qty <= 1)

                                    Text("\(line.qty)")
                                        .font(.subheadline.weight(.bold).monospacedDigit())
                                        .frame(minWidth: 24)

                                    Button {
                                        line.qty += 1
                                    } label: {
                                        Image(systemName: "plus.circle.fill")
                                            .font(.body)
                                            .foregroundStyle(WADeskTheme.primaryBlue)
                                    }
                                    .buttonStyle(.plain)
                                }

                                Text("× $")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)

                                TextField("单价", text: $line.unitPriceText)
                                    .keyboardType(.decimalPad)
                                    .font(.subheadline.monospacedDigit())
                                    .frame(width: 72)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                                    .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 6))

                                Spacer()

                                Text(line.lineAmount.map { CatalogTextHelper.formatMoney($0, currency: snapshot.currency) } ?? "—")
                                    .font(.subheadline.weight(.semibold).monospacedDigit())
                            }
                        }
                        .padding(.vertical, 3)
                    }

                    HStack {
                        Text("商品小计")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(.secondary)
                        Spacer()
                        Text(summary.valid ? CatalogTextHelper.formatMoney(summary.subtotal, currency: snapshot.currency) : "—")
                            .font(.subheadline.weight(.bold).monospacedDigit())
                    }
                }

                // Region & Tiered Shipping Rules
                Section("收件地区与阶梯运费") {
                    Picker("收件地区", selection: $region) {
                        Text("US 美国本土").tag("US")
                        Text("PR 波多黎各").tag("PR")
                    }
                    .pickerStyle(.segmented)
                    .onChange(of: region) { _, newReg in
                        applyDefaultShipping(for: newReg)
                        recalcAutoShippingIfNeeded()
                    }

                    if !regionShippingRules.isEmpty {
                        Picker("物流渠道", selection: $shippingRuleCode) {
                            ForEach(regionShippingRules) { r in
                                Text(r.label).tag(r.code)
                            }
                            Text("手动输入 / 不套用规则").tag("")
                        }
                        .onChange(of: shippingRuleCode) { _, newCode in
                            shippingAuto = !newCode.isEmpty
                            if newCode.isEmpty {
                                shippingText = ""
                            } else {
                                recalcAutoShippingIfNeeded()
                            }
                        }
                    }

                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("运费金额 ($)")
                                .font(.subheadline)
                            Text(shippingAuto && !shippingRuleCode.isEmpty ? "已按独立站阶梯自动计算，可手改" : "留空或填 0 不计入")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        TextField("0", text: $shippingText)
                            .keyboardType(.decimalPad)
                            .multilineTextAlignment(.trailing)
                            .font(.subheadline.monospacedDigit())
                            .frame(width: 78)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 6))
                            .onChange(of: shippingText) { _, newVal in
                                if let r = activeShippingRule {
                                    let expected = CatalogQuoteEngine.matchTierFee(tiers: r.tiers, subtotal: summary.subtotal, fallbackFee: r.fee)
                                    let expStr = expected == 0 ? "0" : CatalogTextHelper.formatFigure(expected)
                                    if newVal.trimmingCharacters(in: .whitespaces) != expStr {
                                        shippingAuto = false
                                    }
                                }
                            }
                        if summary.valid && summary.shipping == 0 && !shippingRuleCode.isEmpty {
                            Text("免邮")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(WADeskTheme.waGreen)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(WADeskTheme.waGreen.opacity(0.14), in: Capsule())
                        }
                    }

                    // 4-Tier Shipping & Customs Protection
                    if let pr = snapshot.protectionRule, pr.enabled {
                        let liveProt = CatalogQuoteEngine.protectionFee(subtotal: summary.subtotal, rule: pr)
                        Toggle(isOn: $protectionOn) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(pr.label)
                                    .font(.subheadline)
                                Text("按小计自动匹配 \(pr.tiers.count) 档阶梯（当前 \(CatalogTextHelper.formatMoney(liveProt, currency: snapshot.currency))）")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .tint(WADeskTheme.primaryBlue)
                    }
                }

                // Live Gift Tiers Banner
                if !giftEval.unlocked.isEmpty || giftEval.next != nil {
                    Section("满赠门槛（\(region)）") {
                        VStack(alignment: .leading, spacing: 6) {
                            if !giftEval.unlocked.isEmpty {
                                HStack(alignment: .top, spacing: 6) {
                                    Image(systemName: "gift.fill")
                                        .foregroundStyle(WADeskTheme.waGreen)
                                    Text("已达满赠：" + giftEval.unlocked.map { $0.label.isEmpty ? $0.quoteGiftFragment : $0.label }.joined(separator: "；"))
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(WADeskTheme.waGreen)
                                }
                            }
                            if let next = giftEval.next {
                                Text("再凑 \(CatalogTextHelper.formatMoney(giftEval.gap, currency: snapshot.currency)) 可解锁：\(next.label.isEmpty ? next.quoteGiftFragment : next.label)")
                                    .font(.caption)
                                    .foregroundStyle(WADeskTheme.warningAmber)
                            }
                        }
                        if !giftEval.unlocked.isEmpty {
                            Toggle("报价单附带满赠说明", isOn: $includeGifts)
                                .font(.subheadline)
                                .tint(WADeskTheme.waGreen)
                        }
                    }
                }

                // Public Coupon Presets & Custom Coupons
                Section("优惠券") {
                    if !snapshot.couponPresets.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 7) {
                                ForEach(snapshot.couponPresets) { cp in
                                    let added = coupons.contains { $0.name.trimmingCharacters(in: .whitespaces).uppercased() == cp.code.uppercased() }
                                    Button {
                                        addPresetCoupon(cp)
                                    } label: {
                                        HStack(spacing: 4) {
                                            Image(systemName: added ? "checkmark.circle.fill" : "plus.circle")
                                                .font(.caption2)
                                            Text(cp.chipDescription)
                                                .font(.caption2.weight(.semibold))
                                        }
                                        .padding(.horizontal, 9)
                                        .padding(.vertical, 5)
                                        .background(added ? WADeskTheme.waGreen.opacity(0.14) : WADeskTheme.primaryBlue.opacity(0.1), in: Capsule())
                                        .foregroundStyle(added ? WADeskTheme.waGreen : WADeskTheme.primaryBlue)
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                            .padding(.vertical, 2)
                        }
                    }

                    ForEach($coupons) { $cp in
                        VStack(spacing: 8) {
                            HStack(spacing: 8) {
                                TextField("券名/码（如 VIPFIRST10）", text: $cp.name)
                                    .font(.subheadline)
                                Button(role: .destructive) {
                                    coupons.removeAll { $0.id == cp.id }
                                } label: {
                                    Image(systemName: "xmark.circle.fill")
                                        .foregroundStyle(.secondary)
                                }
                                .buttonStyle(.plain)
                            }
                            HStack(spacing: 8) {
                                Picker("方式", selection: $cp.mode) {
                                    ForEach(QuoteCouponMode.allCases, id: \.self) { m in
                                        Text(m.label).tag(m)
                                    }
                                }
                                .pickerStyle(.segmented)

                                TextField(cp.mode == .percent ? "折扣%" : "金额", text: $cp.valueText)
                                    .keyboardType(.decimalPad)
                                    .multilineTextAlignment(.trailing)
                                    .font(.subheadline.monospacedDigit())
                                    .frame(width: 72)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                                    .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 6))

                                if let amt = cp.discountAmount(on: summary.subtotal), amt > 0 {
                                    Text("-\(CatalogTextHelper.formatMoney(amt, currency: snapshot.currency))")
                                        .font(.caption.weight(.semibold).monospacedDigit())
                                        .foregroundStyle(WADeskTheme.dangerRed)
                                }
                            }
                        }
                        .padding(.vertical, 3)
                    }

                    Button {
                        coupons.append(QuoteCouponDraft())
                    } label: {
                        Label("添加自定义优惠券", systemImage: "plus.circle")
                            .font(.subheadline.weight(.medium))
                    }
                }
            }

            // Sticky Quote Total & Action Dock
            VStack(spacing: 8) {
                Divider()
                HStack(alignment: .bottom) {
                    VStack(alignment: .leading, spacing: 2) {
                        if summary.valid && summary.hasAdjust {
                            Text(breakdownLine)
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(.secondary)
                                .lineLimit(2)
                        }
                        if summary.clamped {
                            Text("优惠总额已超订单金额，合计按 $0 计")
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(WADeskTheme.warningAmber)
                        }
                    }
                    Spacer(minLength: 8)
                    VStack(alignment: .trailing, spacing: 1) {
                        Text("报价合计 (\(snapshot.currency))")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                        Text(summary.valid ? CatalogTextHelper.formatMoney(summary.total, currency: snapshot.currency) : "—")
                            .font(.title3.bold().monospacedDigit())
                            .foregroundStyle(WADeskTheme.waGreen)
                    }
                }

                switch actionMode {
                case let .fillComposer(onFill):
                    Button {
                        let text = buildQuoteText()
                        if !text.isEmpty { onFill(text) }
                    } label: {
                        Label("放入消息框（不自动发送）", systemImage: "text.insert")
                            .font(.subheadline.weight(.semibold))
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(WADeskTheme.primaryBlue)
                    .disabled(!summary.valid || picked.isEmpty)

                case let .workbenchActions(onCopy, onPickCustomer):
                    HStack(spacing: 10) {
                        Button {
                            let text = buildQuoteText()
                            if !text.isEmpty { onCopy(text) }
                        } label: {
                            Label("复制报价", systemImage: "doc.on.doc")
                                .font(.subheadline.weight(.semibold))
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.bordered)
                        .disabled(!summary.valid || picked.isEmpty)

                        Button {
                            let text = buildQuoteText()
                            if !text.isEmpty { onPickCustomer(text) }
                        } label: {
                            Label("填入客户聊天框", systemImage: "message.fill")
                                .font(.subheadline.weight(.semibold))
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(WADeskTheme.primaryBlue)
                        .disabled(!summary.valid || picked.isEmpty)
                    }
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(.bar)
        }
    }

    private var breakdownLine: String {
        let fmt: (Double) -> String = { CatalogTextHelper.formatMoney($0, currency: snapshot.currency) }
        var parts = ["小计 \(fmt(summary.subtotal))"]
        if summary.shipping > 0 {
            parts.append("运费 +\(fmt(summary.shipping))")
        } else if !shippingRuleCode.isEmpty {
            parts.append("运费 免邮")
        }
        if summary.protection > 0 {
            parts.append("保障 +\(fmt(summary.protection))")
        }
        if summary.discount > 0 {
            parts.append("优惠 -\(fmt(summary.discount))")
        }
        return parts.joined(separator: " · ")
    }

    @ViewBuilder
    private func stockPill(_ status: String) -> some View {
        switch status.lowercased() {
        case "out_of_stock":
            Text("缺货")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(WADeskTheme.dangerRed)
                .padding(.horizontal, 5)
                .padding(.vertical, 1.5)
                .background(WADeskTheme.dangerRed.opacity(0.12), in: Capsule())
        case "low_stock":
            Text("低库存")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(WADeskTheme.warningAmber)
                .padding(.horizontal, 5)
                .padding(.vertical, 1.5)
                .background(WADeskTheme.warningAmber.opacity(0.14), in: Capsule())
        default:
            Text("现货")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(WADeskTheme.waGreen)
                .padding(.horizontal, 5)
                .padding(.vertical, 1.5)
                .background(WADeskTheme.waGreen.opacity(0.12), in: Capsule())
        }
    }

    private func togglePick(_ item: CatalogProductItem) {
        if let idx = picked.firstIndex(where: { $0.id == item.id }) {
            picked.remove(at: idx)
        } else {
            picked.append(QuotePickedItem(product: item, qty: 1))
        }
    }

    private func applyDefaultShipping(for reg: String) {
        if let def = CatalogQuoteEngine.defaultShippingRule(for: reg, in: snapshot) {
            shippingRuleCode = def.code
            shippingAuto = true
        } else {
            shippingRuleCode = ""
            shippingAuto = false
            shippingText = ""
        }
    }

    private func recalcAutoShippingIfNeeded() {
        guard shippingAuto, let rule = activeShippingRule,
              let sub = CatalogQuoteEngine.subtotal(for: picked) else { return }
        let fee = CatalogQuoteEngine.matchTierFee(tiers: rule.tiers, subtotal: sub, fallbackFee: rule.fee)
        shippingText = fee == 0 ? "0" : CatalogTextHelper.formatFigure(fee)
    }

    private func addPresetCoupon(_ cp: CatalogCouponPreset) {
        if coupons.contains(where: { $0.name.trimmingCharacters(in: .whitespaces).uppercased() == cp.code.uppercased() }) {
            appState.showToast("已添加优惠券 \(cp.code)")
            return
        }
        if cp.minSubtotal > 0 && summary.subtotal < cp.minSubtotal {
            appState.showToast("\(cp.code) 需满 $\(CatalogTextHelper.formatFigure(cp.minSubtotal))（仍已加入供参考）")
        }
        coupons.append(
            QuoteCouponDraft(
                name: cp.code,
                mode: cp.type == "percent" ? .percent : .amount,
                valueText: CatalogTextHelper.formatFigure(cp.value)
            )
        )
    }

    private func buildQuoteText() -> String {
        CatalogQuoteEngine.formatQuoteText(
            items: picked,
            region: region,
            shippingRule: activeShippingRule,
            shippingText: shippingText,
            protectionOn: protectionOn,
            includeGifts: includeGifts,
            coupons: coupons,
            snapshot: snapshot
        )
    }
}
