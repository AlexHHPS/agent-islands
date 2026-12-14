import Foundation

// Headless control server for tests/control.test.mjs: the app's control code without AppKit.
@main struct ControlServerMain {
    static func main() {
        let environment = ProcessInfo.processInfo.environment
        guard let directory = environment["AI_CONTROL_DIR"], let database = environment["AI_CONTROL_DB"] else { print("FAIL control server: AI_CONTROL_DIR and AI_CONTROL_DB are required"); exit(64) }
        signal(SIGPIPE, SIG_IGN); signal(SIGTERM, SIG_IGN)
        // AI_CLAUDE_BIN, AI_CODEX_BIN, AI_PI_BIN, AI_VIBE_BIN and AI_HERMES_BIN point each harness at a test double; an unset or absent one is missing.
        let binary = { (name: String) in environment["AI_\(name.uppercased())_BIN"].flatMap { FileManager.default.isExecutableFile(atPath: $0) ? $0 : nil } }
        let registry = managedHarnessRegistry(binary: binary, environment: { environment })
        // AI_PROFILES is a JSON list of profiles: id, name, harness, executable, configRoot and optionally defaultProfile, enabled.
        let listed = (try? JSONSerialization.jsonObject(with: Data((environment["AI_PROFILES"] ?? "[]").utf8))) as? [[String: Any]] ?? []
        let profiles = listed.map { ManagedProfile(id: $0["id"] as? String ?? "", name: $0["name"] as? String ?? "", harness: $0["harness"] as? String ?? "", executable: $0["executable"] as? String ?? "", configRoot: $0["configRoot"] as? String ?? "", defaultProfile: $0["defaultProfile"] as? Bool ?? false, enabled: $0["enabled"] as? Bool ?? true) }
        do {
            let server = ControlServer(directory: directory, controller: ManagedSessionController(store: try ManagedSessionStore(path: database), registry: registry, profiles: { profiles }))
            try server.start()
            let termination = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
            termination.setEventHandler { server.stop(); exit(0) }
            termination.resume()
            print("READY " + server.socketPath); fflush(stdout)
            dispatchMain()
        } catch let error as ManagedSessionError { print("FAIL control server: " + error.message); exit(1) }
        catch { print("FAIL control server: \(error)"); exit(1) }
    }
}
