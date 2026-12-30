@preconcurrency import AVFoundation
import CryptoKit
import Foundation
import ImageIO
import Observation
import PDFKit
import UIKit
import UniformTypeIdentifiers

// MARK: - WhatsApp Media Layout Geometry (Matches WhatsApp Business iOS Card Proportions)

public enum WhatsAppMediaLayout {
    /// Standard WhatsApp media bubble inner width (matches ~68% of iPhone viewport).
    public static let cardWidth: CGFloat = 262
    /// Clamped preview aspect ratio bounds (width / height):
    /// Tall vertical screenshots clamp to 0.74 (~262 × 348pt) instead of shrinking into a skinny toothpick.
    public static let minAspectRatio: CGFloat = 0.74
    public static let maxAspectRatio: CGFloat = 1.85
    public static let minCardHeight: CGFloat = 148
    public static let maxCardHeight: CGFloat = 348
    public static let defaultPlaceholderHeight: CGFloat = 204
    /// Images taller than 2.15× their width show a subtle "长图" badge in chat stream.
    public static let longImageHeightRatioThreshold: CGFloat = 2.15

    public struct BubbleMediaSize: Equatable, Sendable {
        public let width: CGFloat
        public let height: CGFloat
        public let isLongImage: Bool
    }

    public static func displaySize(for pixelSize: CGSize?, maxWidth: CGFloat = cardWidth) -> BubbleMediaSize {
        guard let sz = pixelSize, sz.width > 1, sz.height > 1 else {
            return BubbleMediaSize(width: maxWidth, height: defaultPlaceholderHeight, isLongImage: false)
        }
        let rawRatio = sz.width / sz.height
        let isLong = (sz.height / sz.width) >= longImageHeightRatioThreshold
        let clampedRatio = min(max(rawRatio, minAspectRatio), maxAspectRatio)
        let rawHeight = maxWidth / clampedRatio
        let height = min(max(rawHeight, minCardHeight), maxCardHeight).rounded()
        return BubbleMediaSize(width: maxWidth, height: height, isLongImage: isLong)
    }

    public static func formatDuration(_ seconds: Double) -> String {
        guard seconds.isFinite && seconds >= 0 else { return "0:00" }
        let total = Int(seconds.rounded())
        let m = total / 60
        let s = total % 60
        return String(format: "%d:%02d", m, s)
    }

    public static func formatFileSize(_ bytes: Int64) -> String {
        guard bytes > 0 else { return "" }
        return ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file)
    }
}

// MARK: - Persistent Disk + Memory Media Cache (LRU + In-Flight Deduplication)

public struct CachedMediaFile: Sendable, Equatable {
    public let fileURL: URL
    public let contentType: String
    public let fileName: String
    public let fileSize: Int64
}

actor MediaDiskCache {
    static let shared = MediaDiskCache()

    private let maxDiskBytes: Int64 = 240 * 1024 * 1024 // 240 MB LRU budget inside Library/Caches
    private var inflight: [String: Task<CachedMediaFile, Error>] = [:]
    private let fm = FileManager.default

    private var cacheDirectory: URL {
        let base = fm.urls(for: .cachesDirectory, in: .userDomainMask).first ?? fm.temporaryDirectory
        let dir = base.appendingPathComponent("WADeskMediaCache", isDirectory: true)
        if !fm.fileExists(atPath: dir.path) {
            try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        }
        return dir
    }

    func clearAll() {
        inflight.values.forEach { $0.cancel() }
        inflight.removeAll()
        let dir = cacheDirectory
        if let items = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) {
            for item in items {
                try? fm.removeItem(at: item)
            }
        }
    }

    func storageStats() -> (fileCount: Int, totalBytes: Int64) {
        let dir = cacheDirectory
        guard let urls = try? fm.contentsOfDirectory(
            at: dir,
            includingPropertiesForKeys: [.fileSizeKey],
            options: [.skipsHiddenFiles]
        ) else {
            return (0, 0)
        }
        var total: Int64 = 0
        for u in urls {
            let sz = Int64((try? u.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
            total += sz
        }
        return (urls.count, total)
    }

    func existingFile(cacheKey: String, preferredFileName: String = "", preferredMime: String = "") -> CachedMediaFile? {
        let digest = sha256Hex(cacheKey)
        let dir = cacheDirectory
        // Fast path: check preferred extension first
        let ext = Self.resolveExtension(fileName: preferredFileName, contentType: preferredMime, data: nil)
        if !ext.isEmpty {
            let candidate = dir.appendingPathComponent("\(digest).\(ext)")
            if let meta = inspectFile(candidate, fallbackName: preferredFileName, fallbackMime: preferredMime) {
                touch(candidate)
                return meta
            }
        }
        // Fallback: scan matching digest prefix (handles server-discovered extension on earlier download)
        if let list = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.fileSizeKey]) {
            if let hit = list.first(where: { $0.lastPathComponent.hasPrefix("\(digest).") }) {
                if let meta = inspectFile(hit, fallbackName: preferredFileName, fallbackMime: preferredMime) {
                    touch(hit)
                    return meta
                }
            }
        }
        return nil
    }

    func fetchOrCache(
        cacheKey: String,
        fallbackFileName: String = "",
        fallbackMime: String = "",
        fetcher: @escaping @Sendable () async throws -> MobileAPIClient.DownloadedMediaPayload
    ) async throws -> CachedMediaFile {
        if let hit = existingFile(cacheKey: cacheKey, preferredFileName: fallbackFileName, preferredMime: fallbackMime) {
            return hit
        }
        if let running = inflight[cacheKey] {
            return try await running.value
        }
        let task = Task<CachedMediaFile, Error> {
            let payload = try await fetcher()
            guard !payload.data.isEmpty else {
                throw MobileAPIError.httpStatus(204, "空媒体文件")
            }
            return try self.writeToDisk(
                cacheKey: cacheKey,
                data: payload.data,
                contentType: payload.contentType.isEmpty ? fallbackMime : payload.contentType,
                fileName: payload.suggestedFilename.isEmpty ? fallbackFileName : payload.suggestedFilename
            )
        }
        inflight[cacheKey] = task
        defer { inflight.removeValue(forKey: cacheKey) }
        return try await task.value
    }

    func storeLocalData(
        cacheKey: String,
        data: Data,
        contentType: String,
        fileName: String
    ) throws -> CachedMediaFile {
        try writeToDisk(cacheKey: cacheKey, data: data, contentType: contentType, fileName: fileName)
    }

    /// Creates a clean human-named copy in temporary directory for UIActivityViewController / QuickLook display title.
    func exportShareableCopy(of cached: CachedMediaFile, displayName: String) -> URL {
        let safeBase = Self.sanitizeFileName(displayName.isEmpty ? cached.fileName : displayName)
        let ext = cached.fileURL.pathExtension
        let finalName: String
        if safeBase.isEmpty {
            finalName = "media.\(ext.isEmpty ? "bin" : ext)"
        } else if !ext.isEmpty && !safeBase.lowercased().hasSuffix(".\(ext.lowercased())") {
            finalName = "\(safeBase).\(ext)"
        } else {
            finalName = safeBase
        }
        let folder = fm.temporaryDirectory.appendingPathComponent("WADeskShare_\(UUID().uuidString.prefix(8))", isDirectory: true)
        try? fm.createDirectory(at: folder, withIntermediateDirectories: true)
        let dest = folder.appendingPathComponent(finalName)
        try? fm.removeItem(at: dest)
        do {
            try fm.copyItem(at: cached.fileURL, to: dest)
            return dest
        } catch {
            return cached.fileURL
        }
    }

    private func writeToDisk(cacheKey: String, data: Data, contentType: String, fileName: String) throws -> CachedMediaFile {
        let digest = sha256Hex(cacheKey)
        let ext = Self.resolveExtension(fileName: fileName, contentType: contentType, data: data)
        let resolvedName: String
        if !fileName.isEmpty {
            resolvedName = fileName
        } else {
            resolvedName = "media_\(digest.prefix(8)).\(ext)"
        }
        let target = cacheDirectory.appendingPathComponent("\(digest).\(ext)")
        let tmp = cacheDirectory.appendingPathComponent("\(digest)_\(UUID().uuidString.prefix(6)).tmp")
        try data.write(to: tmp, options: .atomic)
        try? fm.removeItem(at: target)
        try fm.moveItem(at: tmp, to: target)
        trimDiskCacheIfNeeded()
        return CachedMediaFile(
            fileURL: target,
            contentType: contentType.isEmpty ? Self.mimeType(forExtension: ext) : contentType,
            fileName: resolvedName,
            fileSize: Int64(data.count)
        )
    }

    private func inspectFile(_ url: URL, fallbackName: String, fallbackMime: String) -> CachedMediaFile? {
        guard fm.fileExists(atPath: url.path) else { return nil }
        let attrs = try? fm.attributesOfItem(atPath: url.path)
        let size = (attrs?[.size] as? NSNumber)?.int64Value ?? 0
        guard size > 0 else { return nil }
        let ext = url.pathExtension.lowercased()
        let mime = fallbackMime.isEmpty ? Self.mimeType(forExtension: ext) : fallbackMime
        let name = fallbackName.isEmpty ? url.lastPathComponent : fallbackName
        return CachedMediaFile(fileURL: url, contentType: mime, fileName: name, fileSize: size)
    }

    private func touch(_ url: URL) {
        try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: url.path)
    }

    private func trimDiskCacheIfNeeded() {
        let dir = cacheDirectory
        guard let urls = try? fm.contentsOfDirectory(
            at: dir,
            includingPropertiesForKeys: [.fileSizeKey, .contentModificationDateKey],
            options: [.skipsHiddenFiles]
        ) else { return }

        var entries: [(url: URL, size: Int64, mtime: Date)] = []
        var total: Int64 = 0
        for u in urls {
            let vals = try? u.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey])
            let sz = Int64(vals?.fileSize ?? 0)
            let dt = vals?.contentModificationDate ?? .distantPast
            total += sz
            entries.append((u, sz, dt))
        }
        guard total > maxDiskBytes else { return }
        entries.sort { $0.mtime < $1.mtime }
        let target = Int64(Double(maxDiskBytes) * 0.78)
        for item in entries {
            if total <= target { break }
            try? fm.removeItem(at: item.url)
            total -= item.size
        }
    }

    private func sha256Hex(_ input: String) -> String {
        let digest = SHA256.hash(data: Data(input.utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    static func sanitizeFileName(_ raw: String) -> String {
        let cleaned = raw.replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: ":", with: "_")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return String(cleaned.prefix(120))
    }

    static func resolveExtension(fileName: String, contentType: String, data: Data?) -> String {
        let fromName = URL(fileURLWithPath: fileName).pathExtension.lowercased()
        if !fromName.isEmpty && fromName.count <= 6 && fromName.allSatisfy({ $0.isLetter || $0.isNumber }) {
            return fromName
        }
        let mime = contentType.split(separator: ";").first.map { String($0).trimmingCharacters(in: .whitespacesAndNewlines).lowercased() } ?? ""
        switch mime {
        case "image/jpeg", "image/jpg": return "jpg"
        case "image/png": return "png"
        case "image/webp": return "webp"
        case "image/gif": return "gif"
        case "image/heic": return "heic"
        case "video/mp4": return "mp4"
        case "video/quicktime": return "mov"
        case "video/webm": return "webm"
        case "audio/ogg": return "ogg"
        case "audio/mpeg": return "mp3"
        case "audio/mp4", "audio/x-m4a": return "m4a"
        case "audio/aac": return "aac"
        case "audio/wav": return "wav"
        case "audio/x-caf": return "caf"
        case "application/pdf": return "pdf"
        case "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": return "xlsx"
        case "application/vnd.ms-excel": return "xls"
        case "application/vnd.openxmlformats-officedocument.wordprocessingml.document": return "docx"
        case "application/msword": return "doc"
        case "application/zip": return "zip"
        case "text/csv": return "csv"
        case "text/plain": return "txt"
        default: break
        }
        if let bytes = data, bytes.count >= 12 {
            let head = Array(bytes.prefix(12))
            if head[0] == 0xFF && head[1] == 0xD8 { return "jpg" }
            if head[0] == 0x89 && head[1] == 0x50 && head[2] == 0x4E && head[3] == 0x47 { return "png" }
            if head[0] == 0x52 && head[1] == 0x49 && head[2] == 0x46 && head[3] == 0x46 &&
                head[8] == 0x57 && head[9] == 0x45 && head[10] == 0x42 && head[11] == 0x50 { return "webp" }
            if head[0] == 0x25 && head[1] == 0x50 && head[2] == 0x44 && head[3] == 0x46 { return "pdf" }
            if head[0] == 0x4F && head[1] == 0x67 && head[2] == 0x67 && head[3] == 0x53 { return "ogg" }
            if head[4] == 0x66 && head[5] == 0x74 && head[6] == 0x79 && head[7] == 0x70 { return "mp4" }
        }
        if !mime.isEmpty, let ut = UTType(mimeType: mime), let ext = ut.preferredFilenameExtension {
            return ext.lowercased()
        }
        return "bin"
    }

    static func mimeType(forExtension ext: String) -> String {
        switch ext.lowercased() {
        case "jpg", "jpeg": return "image/jpeg"
        case "png": return "image/png"
        case "webp": return "image/webp"
        case "gif": return "image/gif"
        case "mp4": return "video/mp4"
        case "mov": return "video/quicktime"
        case "ogg", "opus": return "audio/ogg"
        case "mp3": return "audio/mpeg"
        case "m4a": return "audio/mp4"
        case "aac": return "audio/aac"
        case "wav": return "audio/wav"
        case "caf": return "audio/x-caf"
        case "pdf": return "application/pdf"
        case "xlsx": return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        case "xls": return "application/vnd.ms-excel"
        case "docx": return "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        case "doc": return "application/msword"
        case "csv": return "text/csv"
        case "txt": return "text/plain"
        case "zip": return "application/zip"
        default:
            if let ut = UTType(filenameExtension: ext), let m = ut.preferredMIMEType {
                return m
            }
            return "application/octet-stream"
        }
    }
}

// MARK: - Media Thumbnail & Full-Res Image Loader

enum MediaPreviewHelper {
    /// Reads image pixel dimensions without decoding the bitmap into memory.
    static func imagePixelSize(at url: URL) -> CGSize? {
        guard let src = CGImageSourceCreateWithURL(url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary),
              let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
              let w = props[kCGImagePropertyPixelWidth] as? CGFloat,
              let h = props[kCGImagePropertyPixelHeight] as? CGFloat,
              w > 0, h > 0 else {
            return nil
        }
        if let orient = props[kCGImagePropertyOrientation] as? UInt32, (5 ... 8).contains(orient) {
            return CGSize(width: h, height: w)
        }
        return CGSize(width: w, height: h)
    }

    /// Loads full-resolution image for fullscreen lightbox (capped cleanly at 4200px so ultra-long packing sheets remain crisp without OOM).
    static func loadFullResolutionImage(at url: URL) -> UIImage? {
        if let size = imagePixelSize(at: url) {
            let maxEdge = max(size.width, size.height)
            if maxEdge <= 4200 {
                return UIImage(contentsOfFile: url.path)
            }
        }
        return LocalMediaResolver.downsampleImage(at: url, maxPixelSize: 4200)
    }

    /// Generates an oriented video poster frame + duration seconds from a local video file.
    static func extractVideoPosterAndDuration(at url: URL, maxPixelSize: CGFloat = 960) async -> (poster: UIImage?, duration: Double) {
        let asset = AVURLAsset(url: url)
        let dur: Double
        if let cmDur = try? await asset.load(.duration) {
            let s = CMTimeGetSeconds(cmDur)
            dur = s.isFinite && s > 0 ? s : 0
        } else {
            dur = 0
        }

        let gen = AVAssetImageGenerator(asset: asset)
        gen.appliesPreferredTrackTransform = true
        gen.maximumSize = CGSize(width: maxPixelSize, height: maxPixelSize)
        gen.requestedTimeToleranceBefore = CMTime(seconds: 0.4, preferredTimescale: 600)
        gen.requestedTimeToleranceAfter = CMTime(seconds: 0.4, preferredTimescale: 600)

        let targetTime = CMTime(seconds: min(0.2, max(0, dur * 0.05)), preferredTimescale: 600)
        let cgImg: CGImage? = await withCheckedContinuation { cont in
            gen.generateCGImageAsynchronously(for: targetTime) { cg, _, _ in
                cont.resume(returning: cg)
            }
        }
        let poster = cgImg.map { UIImage(cgImage: $0) }
        return (poster, dur)
    }

    /// Renders page 1 of a cached PDF into a crisp preview card thumbnail.
    static func renderPDFThumbnail(at url: URL, targetWidth: CGFloat = 520) -> (image: UIImage?, pageCount: Int) {
        guard let doc = PDFDocument(url: url), let page = doc.page(at: 0) else {
            return (nil, 0)
        }
        let rect = page.bounds(for: .mediaBox)
        guard rect.width > 0, rect.height > 0 else { return (nil, doc.pageCount) }
        let scale = targetWidth / rect.width
        let outSize = CGSize(width: targetWidth, height: min(targetWidth * 1.4, rect.height * scale))
        let img = page.thumbnail(of: outSize, for: .mediaBox)
        return (img, doc.pageCount)
    }
}

// MARK: - WhatsApp-Safe Client Media Transcoder (JPEG <= 12MB, H.264 MP4 <= 15MB)

public struct PreparedUploadMedia: Sendable {
    public let data: Data
    public let fileName: String
    public let mimeType: String
    public let kind: String // image | video | pdf | document
    public let durationSec: Double
}

enum MediaTranscoder {
    static let maxUploadBytes = 15 * 1024 * 1024 // Stay safely beneath OpenWA's 16 MB hard ceiling

    /// Normalizes HEIC / PNG / portrait / ultra-long vertical screenshots into crisp WhatsApp-compatible JPEG.
    /// Keeps short edge <= 1440px and long edge <= 4096px so long packing sheets stay completely legible.
    static func prepareImage(_ image: UIImage, preferredName: String = "") -> PreparedUploadMedia? {
        let normalized = normalizeOrientationAndResize(image, maxShortEdge: 1440, maxLongEdge: 4096)
        var jpegData: Data?
        for q in [CGFloat(0.84), 0.74, 0.62, 0.48] {
            if let d = normalized.jpegData(compressionQuality: q), d.count <= 12 * 1024 * 1024 {
                jpegData = d
                break
            }
        }
        if jpegData == nil {
            let smaller = normalizeOrientationAndResize(normalized, maxShortEdge: 1080, maxLongEdge: 2560)
            jpegData = smaller.jpegData(compressionQuality: 0.68)
        }
        guard let bytes = jpegData, !bytes.isEmpty else { return nil }
        let cleanBase = preferredName
            .replacingOccurrences(of: ".heic", with: "", options: .caseInsensitive)
            .replacingOccurrences(of: ".png", with: "", options: .caseInsensitive)
            .replacingOccurrences(of: ".jpg", with: "", options: .caseInsensitive)
            .replacingOccurrences(of: ".jpeg", with: "", options: .caseInsensitive)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let fname = cleanBase.isEmpty ? "photo_\(Int(Date().timeIntervalSince1970)).jpg" : "\(cleanBase).jpg"
        return PreparedUploadMedia(data: bytes, fileName: fname, mimeType: "image/jpeg", kind: "image", durationSec: 0)
    }

    /// Exports any iOS video (.mov / HEVC / H.265 / 4K) into WhatsApp-compatible H.264 MP4 <= 15 MB.
    static func prepareVideo(sourceURL: URL, preferredName: String = "") async throws -> PreparedUploadMedia {
        let asset = AVURLAsset(url: sourceURL)
        let cmDur = (try? await asset.load(.duration)) ?? .zero
        let durationSec = max(0, CMTimeGetSeconds(cmDur).isFinite ? CMTimeGetSeconds(cmDur) : 0)

        // Fast pass-through if already H.264 MP4 within 15 MB
        if sourceURL.pathExtension.lowercased() == "mp4",
           let raw = try? Data(contentsOf: sourceURL),
           raw.count <= maxUploadBytes,
           isWhatsAppCompatibleH264MP4(raw) {
            let fname = preferredName.isEmpty ? sourceURL.lastPathComponent : ensureMP4Extension(preferredName)
            return PreparedUploadMedia(data: raw, fileName: fname, mimeType: "video/mp4", kind: "video", durationSec: durationSec)
        }

        // Export H.264 MP4 with progressive preset fallback so it always fits <= 15 MB
        let presets = [
            AVAssetExportPreset1280x720,
            AVAssetExportPreset960x540,
            AVAssetExportPresetMediumQuality,
            AVAssetExportPresetLowQuality,
        ]
        var lastError: Error = MobileAPIError.httpStatus(413, "视频转码失败")
        for preset in presets {
            guard AVAssetExportSession.exportPresets(compatibleWith: asset).contains(preset),
                  let exporter = AVAssetExportSession(asset: asset, presetName: preset) else {
                continue
            }
            let outURL = FileManager.default.temporaryDirectory
                .appendingPathComponent("wa_vid_\(UUID().uuidString.prefix(8)).mp4")
            try? FileManager.default.removeItem(at: outURL)
            exporter.outputURL = outURL
            exporter.outputFileType = .mp4
            exporter.shouldOptimizeForNetworkUse = true

            do {
                await exporter.export()
                guard exporter.status == .completed else {
                    lastError = exporter.error ?? MobileAPIError.httpStatus(500, "视频导出失败")
                    try? FileManager.default.removeItem(at: outURL)
                    continue
                }
                let data = try Data(contentsOf: outURL)
                try? FileManager.default.removeItem(at: outURL)
                if data.count <= maxUploadBytes {
                    let fname = ensureMP4Extension(preferredName.isEmpty ? "video_\(Int(Date().timeIntervalSince1970)).mp4" : preferredName)
                    return PreparedUploadMedia(data: data, fileName: fname, mimeType: "video/mp4", kind: "video", durationSec: durationSec)
                }
                lastError = MobileAPIError.httpStatus(413, "视频超过 16 MB 发送上限，请裁剪后重试")
            } catch {
                lastError = error
                try? FileManager.default.removeItem(at: outURL)
            }
        }
        throw lastError
    }

    static func isWhatsAppCompatibleH264MP4(_ data: Data) -> Bool {
        guard data.count > 16 else { return false }
        let brand = String(data: data.subdata(in: 8 ..< 12), encoding: .isoLatin1) ?? ""
        let validBrands: Set<String> = ["isom", "iso2", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1", "M4V ", "mmp4"]
        guard validBrands.contains(brand) else { return false }
        // Reject HEVC/H.265/AV1/VP9 codecs that OpenWA downgrades to document
        for bad in ["hvc1", "hev1", "av01", "vp09"] {
            if data.range(of: Data(bad.utf8)) != nil { return false }
        }
        return true
    }

    private static func ensureMP4Extension(_ name: String) -> String {
        let base = URL(fileURLWithPath: name).deletingPathExtension().lastPathComponent
        let clean = base.isEmpty ? "video_\(Int(Date().timeIntervalSince1970))" : base
        return "\(clean).mp4"
    }

    private static func normalizeOrientationAndResize(_ image: UIImage, maxShortEdge: CGFloat, maxLongEdge: CGFloat) -> UIImage {
        let w = image.size.width
        let h = image.size.height
        guard w > 0, h > 0 else { return image }
        let shortEdge = min(w, h)
        let longEdge = max(w, h)
        var scale: CGFloat = 1.0
        if shortEdge > maxShortEdge {
            scale = min(scale, maxShortEdge / shortEdge)
        }
        if longEdge * scale > maxLongEdge {
            scale = min(scale, maxLongEdge / longEdge)
        }
        let targetSize = CGSize(width: max(1, (w * scale).rounded()), height: max(1, (h * scale).rounded()))
        if scale >= 0.999 && image.imageOrientation == .up {
            return image
        }
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1.0
        format.opaque = true
        let renderer = UIGraphicsImageRenderer(size: targetSize, format: format)
        return renderer.image { _ in
            image.draw(in: CGRect(origin: .zero, size: targetSize))
        }
    }
}

// MARK: - Pure-Swift Lossless Ogg/Opus -> Apple CAF Remuxer (Enables Native AVAudioPlayer for WhatsApp .ogg Voice Notes)

public enum OggOpusToCAFRemuxer {
    public struct ParsedOggOpus: Sendable {
        public let channels: UInt32
        public let preSkip: UInt16
        public let packets: [Data]
        public let framesPerPacket: UInt32
    }

    /// Returns true if bytes begin with "OggS" magic signature.
    public static func isOggContainer(_ data: Data) -> Bool {
        data.count >= 28
            && data[data.startIndex] == 0x4F
            && data[data.startIndex + 1] == 0x67
            && data[data.startIndex + 2] == 0x67
            && data[data.startIndex + 3] == 0x53
    }

    /// Losslessly repackages a WhatsApp Ogg/Opus voice note into an Apple Core Audio Format (.caf) container
    /// so iOS native AVAudioPlayer can play it with zero transcoding and full scrubbing/rate control.
    public static func remux(_ oggData: Data) -> Data? {
        guard let parsed = parseOggOpus(oggData), !parsed.packets.isEmpty else {
            return nil
        }
        return buildCAF(parsed)
    }

    public static func parseOggOpus(_ data: Data) -> ParsedOggOpus? {
        guard isOggContainer(data) else { return nil }
        let bytes = [UInt8](data)
        let count = bytes.count
        var offset = 0
        var packets: [Data] = []
        var currentPacket = Data()

        while offset + 27 <= count {
            // Find next OggS sync marker
            guard bytes[offset] == 0x4F, bytes[offset + 1] == 0x67, bytes[offset + 2] == 0x67, bytes[offset + 3] == 0x53 else {
                offset += 1
                continue
            }
            let segCount = Int(bytes[offset + 26])
            let tableStart = offset + 27
            let bodyStart = tableStart + segCount
            guard bodyStart <= count else { break }

            var bodyCursor = bodyStart
            for s in 0 ..< segCount {
                let segLen = Int(bytes[tableStart + s])
                guard bodyCursor + segLen <= count else {
                    bodyCursor = count
                    break
                }
                if segLen > 0 {
                    currentPacket.append(contentsOf: bytes[bodyCursor ..< (bodyCursor + segLen)])
                }
                bodyCursor += segLen
                if segLen < 255 {
                    packets.append(currentPacket)
                    currentPacket = Data()
                }
            }
            offset = bodyCursor
        }
        if !currentPacket.isEmpty {
            packets.append(currentPacket)
        }
        guard packets.count >= 3 else { return nil }

        // Packet 0 must be "OpusHead" (19+ bytes)
        let head = [UInt8](packets[0])
        guard head.count >= 19,
              String(bytes: head[0 ..< 8], encoding: .ascii) == "OpusHead" else {
            return nil
        }
        let channels = UInt32(max(1, head[9]))
        let preSkip = UInt16(head[10]) | (UInt16(head[11]) << 8)

        // Packet 1 is "OpusTags"; audio frames start at index 2
        let audioPackets = Array(packets.dropFirst(2)).filter { !$0.isEmpty }
        guard !audioPackets.isEmpty else { return nil }

        // Inspect first audio packet TOC byte to determine Opus frame size in 48 kHz samples (WhatsApp uses 960 = 20ms)
        let fpp = opusPacketSampleCount48k(audioPackets[0]) ?? 960
        return ParsedOggOpus(channels: channels, preSkip: preSkip, packets: audioPackets, framesPerPacket: fpp)
    }

    /// Computes exact 48 kHz PCM frame count of a single RFC 6716 Opus packet from its TOC byte.
    static func opusPacketSampleCount48k(_ packet: Data) -> UInt32? {
        guard let toc = packet.first else { return nil }
        let config = Int((toc >> 3) & 0x1F)
        let frameSamples: UInt32
        switch config {
        case 16, 20, 24, 28: frameSamples = 120    // 2.5 ms
        case 17, 21, 25, 29: frameSamples = 240    // 5 ms
        case 0, 4, 8, 12, 14, 18, 22, 26, 30: frameSamples = 480 // 10 ms
        case 1, 5, 9, 13, 15, 19, 23, 27, 31: frameSamples = 960 // 20 ms
        case 2, 6, 10: frameSamples = 1920         // 40 ms
        case 3, 7, 11: frameSamples = 2880         // 60 ms
        default: frameSamples = 960
        }
        let code = toc & 0x03
        switch code {
        case 0: return frameSamples
        case 1, 2: return frameSamples * 2
        case 3:
            guard packet.count >= 2 else { return frameSamples }
            let frameCount = UInt32(packet[packet.startIndex + 1] & 0x3F)
            return frameSamples * max(1, frameCount)
        default:
            return frameSamples
        }
    }

    private static func buildCAF(_ parsed: ParsedOggOpus) -> Data {
        var out = Data()
        // 1. CAF File Header ('caff', version 1, flags 0)
        out.append(contentsOf: [0x63, 0x61, 0x66, 0x66]) // 'caff'
        appendBE16(&out, 1)
        appendBE16(&out, 0)

        // 2. Audio Description Chunk ('desc', 32 bytes)
        out.append(contentsOf: [0x64, 0x65, 0x73, 0x63]) // 'desc'
        appendBE64(&out, 32)
        appendBE64(&out, Double(48000.0).bitPattern)     // mSampleRate (48 kHz for Opus)
        out.append(contentsOf: [0x6F, 0x70, 0x75, 0x73]) // mFormatID = 'opus'
        appendBE32(&out, 0)                              // mFormatFlags
        appendBE32(&out, 0)                              // mBytesPerPacket (0 = VBR)
        appendBE32(&out, parsed.framesPerPacket)         // mFramesPerPacket (960 for 20ms)
        appendBE32(&out, parsed.channels)                // mChannelsPerFrame
        appendBE32(&out, 0)                              // mBitsPerChannel

        // 3. Packet Table Chunk ('pakt')
        var paktEntries = Data()
        var totalFrames: UInt64 = 0
        for pkt in parsed.packets {
            appendCAFVarInt(&paktEntries, UInt64(pkt.count))
            totalFrames += UInt64(opusPacketSampleCount48k(pkt) ?? parsed.framesPerPacket)
        }
        let priming = UInt32(parsed.preSkip)
        let validFrames = totalFrames > UInt64(priming) ? Int64(totalFrames - UInt64(priming)) : Int64(totalFrames)
        let paktSize = UInt64(24 + paktEntries.count)
        out.append(contentsOf: [0x70, 0x61, 0x6B, 0x74]) // 'pakt'
        appendBE64(&out, paktSize)
        appendBE64(&out, UInt64(parsed.packets.count))   // mNumberPackets
        appendBE64(&out, UInt64(bitPattern: validFrames))// mNumberValidFrames
        appendBE32(&out, priming)                        // mPrimingFrames
        appendBE32(&out, 0)                              // mRemainderFrames
        out.append(paktEntries)

        // 4. Audio Data Chunk ('data')
        let payloadLen = parsed.packets.reduce(0) { $0 + $1.count }
        out.append(contentsOf: [0x64, 0x61, 0x74, 0x61]) // 'data'
        appendBE64(&out, UInt64(4 + payloadLen))         // 4-byte editCount + audio payload
        appendBE32(&out, 0)                              // mEditCount
        for pkt in parsed.packets {
            out.append(pkt)
        }
        return out
    }

    private static func appendBE16(_ data: inout Data, _ v: UInt16) {
        var be = v.bigEndian
        withUnsafeBytes(of: &be) { data.append(contentsOf: $0) }
    }

    private static func appendBE32(_ data: inout Data, _ v: UInt32) {
        var be = v.bigEndian
        withUnsafeBytes(of: &be) { data.append(contentsOf: $0) }
    }

    private static func appendBE64(_ data: inout Data, _ v: UInt64) {
        var be = v.bigEndian
        withUnsafeBytes(of: &be) { data.append(contentsOf: $0) }
    }

    private static func appendCAFVarInt(_ data: inout Data, _ value: UInt64) {
        var v = value
        var buf: [UInt8] = [UInt8(v & 0x7F)]
        v >>= 7
        while v > 0 {
            buf.append(UInt8((v & 0x7F) | 0x80))
            v >>= 7
        }
        data.append(contentsOf: buf.reversed())
    }
}

// MARK: - Singleton Native Voice Message Player (Single Active Stream + Scrubbing + Speed Control)

@MainActor
@Observable
final class VoicePlaybackController: NSObject, AVAudioPlayerDelegate {
    static let shared = VoicePlaybackController()

    var activeMessageId: String?
    var loadingMessageId: String?
    var isPlaying: Bool = false
    var currentTime: TimeInterval = 0
    var duration: TimeInterval = 0
    var playbackRate: Float = 1.0
    var cachedDurations: [String: TimeInterval] = [:]
    var errorMessageById: [String: String] = [:]

    private var player: AVAudioPlayer?
    private var progressTimer: Timer?

    private override init() {
        super.init()
    }

    func togglePlay(
        message: ChatMessage,
        api: MobileAPIClient
    ) async {
        let msgKey = message.id
        if activeMessageId == msgKey, let p = player {
            if p.isPlaying {
                p.pause()
                isPlaying = false
                stopTimer()
            } else {
                configureAudioSession()
                p.enableRate = true
                p.rate = playbackRate
                p.play()
                isPlaying = true
                startTimer()
            }
            return
        }

        stop()
        errorMessageById.removeValue(forKey: msgKey)
        loadingMessageId = msgKey
        defer { if loadingMessageId == msgKey { loadingMessageId = nil } }

        let waMsgId = message.waId.isEmpty ? message.id : message.waId
        let mediaAcc = message.effectiveMediaAccount
        let mediaChat = message.effectiveMediaChatId
        let cacheKey = "\(message.mediaDiskKeyPrefix)_\(mediaAcc)_\(mediaChat)_\(waMsgId)"
        do {
            let cached = try await MediaDiskCache.shared.fetchOrCache(
                cacheKey: cacheKey,
                fallbackFileName: message.media?.filename ?? "voice.ogg",
                fallbackMime: message.media?.mime ?? "audio/ogg"
            ) {
                try await api.fetchChatMediaWithMeta(account: mediaAcc, chatId: mediaChat, messageId: waMsgId, site: message.site)
            }
            try startPlayback(from: cached.fileURL, messageId: msgKey)
        } catch {
            errorMessageById[msgKey] = "语音加载失败，轻点重试"
        }
    }

    func seek(to fraction: Double, for messageId: String) {
        guard activeMessageId == messageId, let p = player, p.duration > 0 else { return }
        let clamped = min(max(0, fraction), 1)
        p.currentTime = p.duration * clamped
        currentTime = p.currentTime
    }

    func cycleRate() {
        let next: Float = playbackRate < 1.25 ? 1.5 : (playbackRate < 1.75 ? 2.0 : 1.0)
        playbackRate = next
        if let p = player {
            p.enableRate = true
            p.rate = next
        }
    }

    func stop() {
        stopTimer()
        player?.stop()
        player = nil
        activeMessageId = nil
        isPlaying = false
        currentTime = 0
        duration = 0
    }

    private func startPlayback(from fileURL: URL, messageId: String) throws {
        configureAudioSession()
        let rawData = try Data(contentsOf: fileURL)
        let playablePlayer: AVAudioPlayer
        if OggOpusToCAFRemuxer.isOggContainer(rawData) {
            if let cafData = OggOpusToCAFRemuxer.remux(rawData) {
                playablePlayer = try AVAudioPlayer(data: cafData, fileTypeHint: AVFileType.caf.rawValue)
            } else {
                playablePlayer = try AVAudioPlayer(data: rawData)
            }
        } else {
            playablePlayer = try AVAudioPlayer(contentsOf: fileURL)
        }
        playablePlayer.delegate = self
        playablePlayer.enableRate = true
        playablePlayer.rate = playbackRate
        playablePlayer.prepareToPlay()

        player = playablePlayer
        activeMessageId = messageId
        duration = playablePlayer.duration
        cachedDurations[messageId] = playablePlayer.duration
        currentTime = 0
        isPlaying = playablePlayer.play()
        if isPlaying {
            startTimer()
        }
    }

    private func configureAudioSession() {
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, mode: .default, options: [])
        try? session.setActive(true)
    }

    private func startTimer() {
        stopTimer()
        let t = Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, let p = self.player else { return }
                self.currentTime = p.currentTime
                if self.duration <= 0 && p.duration > 0 {
                    self.duration = p.duration
                }
            }
        }
        progressTimer = t
    }

    private func stopTimer() {
        progressTimer?.invalidate()
        progressTimer = nil
    }

    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        Task { @MainActor [weak self] in
            self?.stopTimer()
            self?.isPlaying = false
            self?.currentTime = 0
        }
    }
}
