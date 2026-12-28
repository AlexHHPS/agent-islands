import Cocoa

/// The results inbox: reads the jobs of the local factory service and sends it the owner's decisions.
/// The service listens on this Mac only and its token never leaves the native side.
extension AppDelegate {
    func factoryCall(_ body: [String: Any]) {
        let requestID = body["requestId"] as? String ?? UUID().uuidString, method = body["method"] as? String ?? "list", job = body["job"] as? String ?? "", project = body["project"] as? String ?? ""
        let finish: ([String: Any]) -> Void = { fields in
            DispatchQueue.main.async { self.emit("factoryResult", fields.merging(["requestId": requestID, "method": method, "job": job]) { _, new in new }) }
        }
        let token = (try? String(contentsOf: support.appendingPathComponent("factory/token"), encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !token.isEmpty else { finish(["error": L("La fábrica no está instalada en este Mac."), "unavailable": true]); return }
        if method == "pickFolder" { factoryPickFolder(finish); return }
        let forProject = ["addProject", "removeProject"].contains(method), forFeedback = ["feedback", "feedbackOptions", "feedbackClose", "feedbackProgress", "feedbackFinish"].contains(method)
        guard method == "list" || forProject || forFeedback || job.range(of: "^JOB-[1-9][0-9]{0,15}$", options: .regularExpression) != nil else { finish(["error": L("Ese trabajo no existe.")]); return }
        var payload: Data?
        let calls: [(String, String)]
        switch method {
        case "list": calls = [("GET", "/v1/jobs"), ("GET", "/v1/projects")]
        // What a feedback session can choose from: the projects, and the harnesses and profiles that can run now.
        case "feedbackOptions": calls = [("GET", "/v1/projects"), ("GET", "/v1/health")]
        case "summary": calls = [("GET", "/v1/jobs/\(job)/artifacts?path=summary.md")]
        case "evidence": calls = []
        case "accept", "dismiss": calls = [("POST", "/v1/jobs/\(job)/\(method)")]
        case "addProject":
            var fields: [String: Any] = ["repo": body["repo"] as? String ?? "", "test": body["test"] as? String ?? ""]
            if let name = body["name"] as? String, !name.trimmingCharacters(in: .whitespaces).isEmpty { fields["name"] = name }
            payload = try? JSONSerialization.data(withJSONObject: fields); calls = [("POST", "/v1/projects")]
        case "feedback":
            guard let fields = factoryFeedbackPayload(body) else { finish(["error": L("La sesión de feedback no está disponible.")]); return }
            payload = fields; calls = [("POST", "/v1/feedback")]
        case "feedbackClose":
            guard let session = body["session"] as? String, UUID(uuidString: session) != nil else { finish(["error": L("La sesión de feedback no está disponible.")]); return }
            calls = [("POST", "/v1/feedback-sessions/" + session.lowercased() + "/close")]
        case "feedbackProgress", "feedbackFinish":
            // Where the rounds of a feedback session stand, and the end of a live one.
            guard let id = body["feedback"] as? String, UUID(uuidString: id) != nil else { finish(["error": L("La sesión de feedback no está disponible.")]); return }
            calls = method == "feedbackProgress" ? [("GET", "/v1/feedback/" + id.lowercased())] : [("POST", "/v1/feedback/" + id.lowercased() + "/finish")]
        case "removeProject":
            guard !project.isEmpty, let id = project.addingPercentEncoding(withAllowedCharacters: .alphanumerics) else { finish(["error": L("Ese proyecto no existe.")]); return }
            calls = [("DELETE", "/v1/projects/" + id)]
        default: finish(["error": L("Ese trabajo no existe.")]); return
        }
        DispatchQueue.global(qos: .userInitiated).async {
            var result: [String: Any] = [:]
            if method == "evidence" { finish(self.factoryEvidence(job, token: token)); return }
            for (verb, path) in calls {
                let (status, bytes) = self.factoryFetch(verb, path, token: token, body: payload)
                if status == 0 { finish(["error": L("La fábrica no responde. Comprueba que está en marcha."), "unavailable": true]); return }
                let object = (try? JSONSerialization.jsonObject(with: bytes)) as? [String: Any]
                if !(200...299).contains(status) {
                    if method == "summary" && status == 404 { finish(["result": ["text": ""]]); return }
                    finish(["error": (object?["error"] as? [String: Any])?["message"] as? String ?? L("La fábrica no pudo completar la petición.")]); return
                }
                if method == "summary" { result["text"] = String(String(decoding: bytes, as: UTF8.self).prefix(20000)) }
                else if let object { result.merge(object) { _, new in new } }
            }
            finish(["result": result])
        }
    }

    /// The report and the screenshots an agent left with a job, bounded in number and size so they fit the window.
    private func factoryEvidence(_ job: String, token: String) -> [String: Any] {
        let (status, bytes) = factoryFetch("GET", "/v1/jobs/\(job)/artifacts", token: token)
        guard status == 200, let listed = ((try? JSONSerialization.jsonObject(with: bytes)) as? [String: Any])?["artifacts"] as? [[String: Any]] else {
            return status == 0 ? ["error": L("La fábrica no responde. Comprueba que está en marcha."), "unavailable": true] : ["error": L("La fábrica no pudo completar la petición.")]
        }
        var report = "", images: [[String: String]] = []
        for artifact in listed {
            guard let path = artifact["path"] as? String, path.hasPrefix("report/"), let size = artifact["bytes"] as? Int,
                  let query = path.addingPercentEncoding(withAllowedCharacters: .alphanumerics) else { continue }
            let kind = (path as NSString).pathExtension.lowercased(), isImage = ["png", "jpg", "jpeg"].contains(kind)
            guard path == "report/REPORT.md" || (isImage && images.count < 6 && size <= 4_000_000) else { continue }
            let (code, data) = factoryFetch("GET", "/v1/jobs/\(job)/artifacts?path=" + query, token: token)
            guard code == 200 else { continue }
            if isImage { images.append(["name": (path as NSString).lastPathComponent, "data": "data:image/" + (kind == "png" ? "png" : "jpeg") + ";base64," + data.base64EncodedString()]) }
            else { report = String(String(decoding: data, as: UTF8.self).prefix(20000)) }
        }
        return ["result": ["report": report, "images": images]]
    }

    /// The owner picks the folder of a project; only its path goes back to the window.
    private func factoryPickFolder(_ finish: @escaping ([String: Any]) -> Void) {
        let panel = NSOpenPanel(); panel.canChooseDirectories = true; panel.canChooseFiles = false; panel.allowsMultipleSelection = false; panel.prompt = L("Elegir carpeta")
        panel.beginSheetModal(for: window) { response in
            let url = response == .OK ? panel.url?.resolvingSymlinksInPath() : nil
            finish(["result": ["repo": url?.path ?? "", "name": url?.lastPathComponent ?? ""]])
        }
    }

    private func factoryFetch(_ verb: String, _ path: String, token: String, body: Data? = nil) -> (Int, Data) {
        guard let url = URL(string: "http://127.0.0.1:8787" + path) else { return (0, Data()) }
        var request = URLRequest(url: url); request.httpMethod = verb; request.timeoutInterval = 120
        request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        if let body { request.httpBody = body; request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        let config = URLSessionConfiguration.ephemeral; config.httpShouldSetCookies = false
        let client = URLSession(configuration: config), done = DispatchSemaphore(value: 0)
        var status = 0, bytes = Data()
        client.dataTask(with: request) { data, response, _ in
            status = (response as? HTTPURLResponse)?.statusCode ?? 0; bytes = data ?? Data(); done.signal()
        }.resume()
        done.wait(); client.finishTasksAndInvalidate()
        return (status, bytes)
    }
}
