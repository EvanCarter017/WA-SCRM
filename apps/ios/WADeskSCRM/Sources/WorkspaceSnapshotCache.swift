import CryptoKit
import Foundation

/// Compact cold-start workspace snapshot persisted per authenticated account inside `Library/Caches`.
/// Enables 0ms cold-launch hydration before the splash animation finishes, while live Stage-1/Stage-2
/// API calls refresh silently in the background.
public struct WorkspaceColdStartSnapshot: Codable, Sendable, Equatable {
    public static let currentSchemaVersion = 1

    public let schemaVersion: Int
    public let site: String
    public let username: String
    public let savedAtMs: Int64
    public let directChats: [ChatSummary]
    public let archivedDirectChats: [ChatSummary]
    public let groupChats: [ChatSummary]
    public let waAccounts: [WAAccountStatus]
    public let tags: [CustomerTagDef]
    public let chatGroups: [ChatGroupDef]
    public let directUnreadCount: Int
    public let groupUnreadCount: Int
    public let crmNotifPendingCount: Int
    public let emailCounts: EmailCounts
    public let lastEventSeq: Int

    public init(
        schemaVersion: Int = WorkspaceColdStartSnapshot.currentSchemaVersion,
        site: String,
        username: String,
        savedAtMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
        directChats: [ChatSummary],
        archivedDirectChats: [ChatSummary],
        groupChats: [ChatSummary],
        waAccounts: [WAAccountStatus],
        tags: [CustomerTagDef],
        chatGroups: [ChatGroupDef],
        directUnreadCount: Int,
        groupUnreadCount: Int,
        crmNotifPendingCount: Int,
        emailCounts: EmailCounts,
        lastEventSeq: Int
    ) {
        self.schemaVersion = schemaVersion
        self.site = site
        self.username = username
        self.savedAtMs = savedAtMs
        self.directChats = directChats
        self.archivedDirectChats = archivedDirectChats
        self.groupChats = groupChats
        self.waAccounts = waAccounts
        self.tags = tags
        self.chatGroups = chatGroups
        self.directUnreadCount = directUnreadCount
        self.groupUnreadCount = groupUnreadCount
        self.crmNotifPendingCount = crmNotifPendingCount
        self.emailCounts = emailCounts
        self.lastEventSeq = lastEventSeq
    }
}

public final class WorkspaceSnapshotCache: Sendable {
    public static let shared = WorkspaceSnapshotCache()
    private static let maxAgeMs: Int64 = 7 * 24 * 60 * 60 * 1000

    private let directory: URL
    private let writeQueue = DispatchQueue(label: "com.lunhuiyan.wadesk.snapshot-cache", qos: .utility)

    public init(directory: URL? = nil) {
        if let directory {
            self.directory = directory
        } else {
            let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
                ?? FileManager.default.temporaryDirectory
            self.directory = base.appendingPathComponent("WADeskWorkspaceSnapshots", isDirectory: true)
        }
    }

    /// Fast synchronous load intended for `AppState.init()` before Frame 1 renders (<15ms).
    public func load(site: String, username: String, nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> WorkspaceColdStartSnapshot? {
        let url = fileURL(site: site, username: username)
        guard let data = try? Data(contentsOf: url), !data.isEmpty else { return nil }
        guard let snap = try? JSONDecoder().decode(WorkspaceColdStartSnapshot.self, from: data) else {
            try? FileManager.default.removeItem(at: url)
            return nil
        }
        guard snap.schemaVersion == WorkspaceColdStartSnapshot.currentSchemaVersion,
              snap.site.lowercased() == site.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              snap.username.lowercased() == username.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() else {
            return nil
        }
        if snap.savedAtMs > 0 && nowMs > snap.savedAtMs && (nowMs - snap.savedAtMs) > Self.maxAgeMs {
            try? FileManager.default.removeItem(at: url)
            return nil
        }
        return snap
    }

    /// Persists snapshot atomically off the main actor.
    public func saveAsync(_ snapshot: WorkspaceColdStartSnapshot) {
        let url = fileURL(site: snapshot.site, username: snapshot.username)
        let dir = directory
        writeQueue.async {
            Self.writeSync(snapshot, to: url, directory: dir)
        }
    }

    /// Synchronous save primarily for deterministic unit tests.
    public func saveSync(_ snapshot: WorkspaceColdStartSnapshot) {
        let url = fileURL(site: snapshot.site, username: snapshot.username)
        Self.writeSync(snapshot, to: url, directory: directory)
    }

    /// Removes all cached workspace snapshots immediately (invoked on logout / account switch).
    public func clearAll() {
        let dir = directory
        writeQueue.sync {
            if let items = try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) {
                for item in items {
                    try? FileManager.default.removeItem(at: item)
                }
            }
        }
    }

    private func fileURL(site: String, username: String) -> URL {
        let key = "\(site.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())|\(username.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())"
        let digest = SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
        return directory.appendingPathComponent("snapshot_\(digest.prefix(24)).json")
    }

    private static func writeSync(_ snapshot: WorkspaceColdStartSnapshot, to url: URL, directory: URL) {
        let fm = FileManager.default
        if !fm.fileExists(atPath: directory.path) {
            try? fm.createDirectory(at: directory, withIntermediateDirectories: true)
        }
        guard let data = try? JSONEncoder().encode(snapshot) else { return }
        try? data.write(to: url, options: .atomic)
    }
}
