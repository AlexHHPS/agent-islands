import Cocoa

/// The results inbox: reads the jobs of the local factory service and sends it the owner's decisions.
/// The service listens on this Mac only and its token never leaves the native side.
extension AppDelegate {
    func factoryCall(_ body: [String: Any]) {
        let requestID = body["requestId"] as? String ?? UUID().uuidString, method = body["method"] as? String ?? "list", job = body["job"] as? String ?? ""
        let finish: ([String: Any]) -> Void = { fields in
            DispatchQueue.main.async { self.emit("factoryResult", fields.merging(["requestId": requestID, "method": method, "job": job]) { _, new in new }) }
        }
        let token = (try? String(contentsOf: support.appendingPathComponent("factory/token"), encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !token.isEmpty else { finish(["error": L("La fábrica no está instalada en este Mac."), "unavailable": true]); return }
        guard method == "list" || job.range(of: "^JOB-[1-9][0-9]{0,15}$", options: .regularExpression) != nil else { finish(["error": L("Ese trabajo no existe.")]); return }
        let calls: [(String, String)]
        switch method {
        case "list": calls = [("GET", "/v1/jobs"), ("GET", "/v1/projects")]
        case "summary": calls = [("GET", "/v1/jobs/\(job)/artifacts?path=summary.md")]
        case "accept", "dismiss": calls = [("POST", "/v1/jobs/\(job)/\(method)")]
        default: finish(["error": L("Ese trabajo no existe.")]); return
        }
        DispatchQueue.global(qos: .userInitiated).async {
            var result: [String: Any] = [:]
            for (verb, path) in calls {
                let (status, bytes) = self.factoryFetch(verb, path, token: token)
                if status == 0 { finish(["error": L("La fábrica no responde. Comprueba que está en marcha."), "unavailable": true]); return }
                let object = (try? JSONSerialization.jsonObject(with: bytes)) as? [String: Any]
                if status != 200 {
                    if method == "summary" && status == 404 { finish(["result": ["text": ""]]); return }
                    finish(["error": (object?["error"] as? [String: Any])?["message"] as? String ?? L("La fábrica no pudo completar la petición.")]); return
                }
                if method == "summary" { result["text"] = String(String(decoding: bytes, as: UTF8.self).prefix(20000)) }
                else if let object { result.merge(object) { _, new in new } }
            }
            finish(["result": result])
        }
    }

    private func factoryFetch(_ verb: String, _ path: String, token: String) -> (Int, Data) {
        guard let url = URL(string: "http://127.0.0.1:8787" + path) else { return (0, Data()) }
        var request = URLRequest(url: url); request.httpMethod = verb; request.timeoutInterval = 120
        request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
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
