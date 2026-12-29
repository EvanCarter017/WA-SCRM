import Foundation
@preconcurrency import Intents
import UIKit
@preconcurrency import UserNotifications

/// Enriches incoming WA Desk APNs pushes with customer avatars and native iOS Communication Notifications
/// (circular customer avatar + WA Desk App Logo badge in the bottom-right corner when the Communication
/// Notifications entitlement is active; gracefully falls back to a crisp avatar thumbnail attachment otherwise).
final class NotificationService: UNNotificationServiceExtension, @unchecked Sendable {
    private let lock = NSLock()
    private var contentHandler: ((UNNotificationContent) -> Void)?
    private var bestAttemptContent: UNMutableNotificationContent?
    private var finished = false

    private var communicationNotificationsEnabled: Bool {
        (Bundle.main.object(forInfoDictionaryKey: "WADeskCommunicationNotificationsEnabled") as? Bool) == true
    }

    override func didReceive(
        _ request: UNNotificationRequest,
        withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
    ) {
        lock.lock()
        self.contentHandler = contentHandler
        let mutable = (request.content.mutableCopy() as? UNMutableNotificationContent) ?? UNMutableNotificationContent()
        self.bestAttemptContent = mutable
        self.finished = false
        lock.unlock()

        let userInfo = request.content.userInfo
        let pushType = (userInfo["pushType"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if pushType == "app_update" {
            deliver(mutable)
            return
        }

        let senderNameRaw = (userInfo["senderName"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let senderName = senderNameRaw.isEmpty ? mutable.title : senderNameRaw
        let convIdRaw = (userInfo["conversationId"] as? String ?? userInfo["chatId"] as? String ?? userInfo["customerId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let convId = convIdRaw.isEmpty ? "wadesk_conv" : convIdRaw
        let isGroup = (userInfo["isGroup"] as? Bool) == true
        let avatarUrlStr = (userInfo["avatarUrl"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

        guard let avatarURL = validatedAvatarURL(avatarUrlStr) else {
            let fallbackPng = Self.renderMonogramAvatarPNG(name: senderName)
            let upgraded = applyAvatar(fallbackPng, to: mutable, senderName: senderName, conversationId: convId, isGroup: isGroup, isRealPhoto: false)
            deliver(upgraded)
            return
        }

        var urlReq = URLRequest(url: avatarURL)
        urlReq.timeoutInterval = 3.8
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 3.8
        cfg.timeoutIntervalForResource = 4.2
        let session = URLSession(configuration: cfg)
        let task = session.dataTask(with: urlReq) { [weak self] data, response, _ in
            defer { session.finishTasksAndInvalidate() }
            guard let self else { return }
            let httpStatus = (response as? HTTPURLResponse)?.statusCode ?? 0
            let downloadedImageData: Data?
            if httpStatus == 200, let data, !data.isEmpty, data.count <= 1_200_000, let img = UIImage(data: data) {
                downloadedImageData = Self.renderCircularAvatarPNG(from: img, size: 160)
            } else {
                downloadedImageData = nil
            }
            let finalPng = downloadedImageData ?? Self.renderMonogramAvatarPNG(name: senderName)
            let upgraded = self.applyAvatar(
                finalPng,
                to: mutable,
                senderName: senderName,
                conversationId: convId,
                isGroup: isGroup,
                isRealPhoto: downloadedImageData != nil
            )
            self.deliver(upgraded)
        }
        task.resume()
    }

    override func serviceExtensionTimeWillExpire() {
        lock.lock()
        let content = bestAttemptContent
        lock.unlock()
        if let content {
            deliver(content)
        }
    }

    private func deliver(_ content: UNNotificationContent) {
        lock.lock()
        if finished {
            lock.unlock()
            return
        }
        finished = true
        let handler = contentHandler
        contentHandler = nil
        lock.unlock()
        handler?(content)
    }

    private func validatedAvatarURL(_ raw: String) -> URL? {
        guard !raw.isEmpty, let url = URL(string: raw) else { return nil }
        guard url.scheme?.lowercased() == "https",
              let host = url.host?.lowercased(),
              host == "scrm.lunhuiyan.com" || host.hasSuffix(".lunhuiyan.com"),
              url.path.hasPrefix("/api/mobile/push/avatar") else {
            return nil
        }
        return url
    }

    private func applyAvatar(
        _ pngData: Data?,
        to content: UNMutableNotificationContent,
        senderName: String,
        conversationId: String,
        isGroup: Bool,
        isRealPhoto: Bool
    ) -> UNNotificationContent {
        guard let pngData, !pngData.isEmpty else { return content }

        // 1. Native Communication Notification (Customer circular avatar + WA Desk App Logo badge at bottom-right)
        if communicationNotificationsEnabled {
            let handle = INPersonHandle(value: conversationId, type: .unknown)
            let inImage = INImage(imageData: pngData)
            let sender = INPerson(
                personHandle: handle,
                nameComponents: nil,
                displayName: senderName.isEmpty ? "客户" : senderName,
                image: inImage,
                contactIdentifier: nil,
                customIdentifier: conversationId,
                isMe: false,
                suggestionType: .none
            )
            let groupTitle = isGroup ? INSpeakableString(spokenPhrase: senderName) : nil
            let intent = INSendMessageIntent(
                recipients: nil,
                outgoingMessageType: .outgoingMessageText,
                content: content.body,
                speakableGroupName: groupTitle,
                conversationIdentifier: conversationId,
                serviceName: "WA Desk",
                sender: sender,
                attachments: nil
            )
            if isGroup {
                intent.setImage(inImage, forParameterNamed: \.speakableGroupName)
            }
            let interaction = INInteraction(intent: intent, response: nil)
            interaction.direction = .incoming
            interaction.donate(completion: nil)
            if let upgraded = try? content.updating(from: intent) {
                return upgraded
            }
        }

        // 2. Fallback thumbnail attachment (shows real customer photo cleanly on right when Communication entitlement is pending)
        if isRealPhoto, let attachment = Self.makeImageAttachment(pngData: pngData, identifier: "customer_avatar") {
            content.attachments = [attachment]
        }
        return content
    }

    private static func makeImageAttachment(pngData: Data, identifier: String) -> UNNotificationAttachment? {
        let tmpDir = URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
        let fileURL = tmpDir.appendingPathComponent("\(identifier)_\(UUID().uuidString).png")
        do {
            try pngData.write(to: fileURL, options: .atomic)
            return try UNNotificationAttachment(identifier: identifier, url: fileURL, options: [
                UNNotificationAttachmentOptionsTypeHintKey: "public.png",
            ])
        } catch {
            return nil
        }
    }

    private static func renderCircularAvatarPNG(from image: UIImage, size: CGFloat) -> Data? {
        let target = CGSize(width: size, height: size)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = false
        let renderer = UIGraphicsImageRenderer(size: target, format: format)
        let img = renderer.image { ctx in
            let rect = CGRect(origin: .zero, size: target)
            UIBezierPath(ovalIn: rect).addClip()
            let scale = max(target.width / max(1, image.size.width), target.height / max(1, image.size.height))
            let drawW = image.size.width * scale
            let drawH = image.size.height * scale
            let drawRect = CGRect(x: (target.width - drawW) / 2, y: (target.height - drawH) / 2, width: drawW, height: drawH)
            image.draw(in: drawRect)
            ctx.cgContext.setStrokeColor(UIColor.white.withAlphaComponent(0.22).cgColor)
            ctx.cgContext.setLineWidth(2)
            ctx.cgContext.strokeEllipse(in: rect.insetBy(dx: 1, dy: 1))
        }
        return img.pngData()
    }

    private static func renderMonogramAvatarPNG(name: String) -> Data? {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let parts = trimmed.split(whereSeparator: { $0.isWhitespace })
        let initials: String
        if parts.count >= 2, let a = parts.first?.first, let b = parts.last?.first {
            initials = "\(a)\(b)".uppercased()
        } else if let first = trimmed.first {
            initials = String(first).uppercased()
        } else {
            initials = "W"
        }

        let palette: [UIColor] = [
            UIColor(red: 5 / 255, green: 150 / 255, blue: 105 / 255, alpha: 1),   // emerald
            UIColor(red: 37 / 255, green: 99 / 255, blue: 235 / 255, alpha: 1),   // royal blue
            UIColor(red: 217 / 255, green: 119 / 255, blue: 6 / 255, alpha: 1),   // amber
            UIColor(red: 13 / 255, green: 148 / 255, blue: 136 / 255, alpha: 1),  // teal
            UIColor(red: 79 / 255, green: 70 / 255, blue: 229 / 255, alpha: 1),   // indigo
        ]
        let hash = trimmed.unicodeScalars.reduce(0) { ($0 &* 31) &+ Int($1.value) }
        let bg = palette[abs(hash) % palette.count]

        let size: CGFloat = 160
        let target = CGSize(width: size, height: size)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = false
        let renderer = UIGraphicsImageRenderer(size: target, format: format)
        let img = renderer.image { _ in
            let rect = CGRect(origin: .zero, size: target)
            UIBezierPath(ovalIn: rect).addClip()
            bg.setFill()
            UIRectFill(rect)
            let font = UIFont.systemFont(ofSize: initials.count > 1 ? 58 : 68, weight: .bold)
            let attrs: [NSAttributedString.Key: Any] = [
                .font: font,
                .foregroundColor: UIColor.white,
            ]
            let textSize = (initials as NSString).size(withAttributes: attrs)
            let textRect = CGRect(
                x: (size - textSize.width) / 2,
                y: (size - textSize.height) / 2,
                width: textSize.width,
                height: textSize.height
            )
            (initials as NSString).draw(in: textRect, withAttributes: attrs)
        }
        return img.pngData()
    }
}
