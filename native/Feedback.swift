import Cocoa

/// Feedback sessions: the window shows the product and keeps the owner's notes through the QA service;
/// here a finished session goes to the local factory, and a session someone asked for reaches the window.
extension AppDelegate {
    /// Someone the owner trusts asked for a feedback session through the factory. The window opens it; the owner does the rest.
    func feedbackRequested(_ body: [String: Any]) throws -> [String: Any] {
        guard let id = body["requestId"] as? String, UUID(uuidString: id) != nil, let project = body["projectId"] as? String, !project.isEmpty, project.count <= 200,
              let platform = body["platform"] as? String, ["web", "ios", "android"].contains(platform) else {
            throw ManagedSessionError(code: "invalid_request", message: "A feedback session needs requestId, projectId and platform.")
        }
        var request: [String: Any] = ["requestId": id, "projectId": project, "projectName": String((body["projectName"] as? String ?? project).prefix(200)), "platform": platform]
        for key in ["url", "device", "app", "mode", "implementer", "profile"] { if let value = body[key] as? String, !value.isEmpty, value.count <= 2000 { request[key] = value } }
        DispatchQueue.main.async {
            self.showWindow()
            // A request that arrives while the window is still loading is delivered once it can listen.
            if self.pageReady { self.emit("feedbackRequest", request) } else { self.pendingFeedbackRequests.append(request) }
        }
        return ["accepted": true]
    }

    func deliverPendingFeedbackRequests() {
        let waiting = pendingFeedbackRequests; pendingFeedbackRequests = []
        for request in waiting { emit("feedbackRequest", request) }
    }

    /// The body the factory expects for a finished session, or nil when the window sent something else.
    func factoryFeedbackPayload(_ body: [String: Any]) -> Data? {
        guard let project = body["project"] as? String, !project.isEmpty, let dir = body["dir"] as? String else { return nil }
        // Only a folder the QA service wrote for a session is sent; the factory checks it again.
        let root = support.appendingPathComponent("qa/feedback").resolvingSymlinksInPath().path, folder = URL(fileURLWithPath: dir).resolvingSymlinksInPath()
        guard folder.path.hasPrefix(root + "/"), UUID(uuidString: folder.lastPathComponent) != nil else { return nil }
        var fields: [String: Any] = ["project_id": project, "dir": folder.path]
        if let title = body["title"] as? String, !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { fields["title"] = String(title.prefix(200)) }
        if let session = body["session"] as? String, UUID(uuidString: session) != nil { fields["session_id"] = session.lowercased() }
        if let mode = body["mode"] as? String, ["rounds", "live"].contains(mode) { fields["mode"] = mode }
        // Who does the work, as chosen when the session started; the factory checks it against the project.
        if let implementer = body["implementer"] as? String, !implementer.isEmpty, implementer.count <= 40 {
            var execution = ["implementer": implementer]
            if let profile = body["profile"] as? String, !profile.isEmpty, profile.count <= 80 { execution["profile"] = profile }
            fields["execution"] = execution
        }
        return try? JSONSerialization.data(withJSONObject: fields)
    }
}
