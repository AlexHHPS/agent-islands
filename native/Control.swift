import Foundation
import SQLite3

struct ManagedSessionRecord {
    let id: String
    let jobId: String
    let projectRoot: String
    let harness: String
    let allowedTools: [String]
    let createdAt: Double
    var providerSessionId: String?
    var state: String
    var seq: Int
    /// The running harness's process group and its start time, so a relaunch can stop exactly that process.
    var processGroup: Int32? = nil
    var processStart: Double? = nil
    /// The profile the harness runs under; nil for the default environment. Fixed when the session starts.
    var profile: String? = nil
    var dictionary: [String: Any] {
        ["sessionId": id, "jobId": jobId, "projectRoot": projectRoot, "harness": harness, "providerSessionId": providerSessionId ?? NSNull(), "state": state, "seq": seq, "createdAt": createdAt, "profile": profile ?? NSNull()]
    }
}

private let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
private func controlJSON(_ value: Any) -> String {
    String(decoding: (try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .withoutEscapingSlashes])) ?? Data("{}".utf8), as: UTF8.self)
}

/// Sessions and their event logs, so a managed session survives quitting and reopening the app.
final class ManagedSessionStore {
    private var db: OpaquePointer?
    init(path: String) throws {
        guard sqlite3_open_v2(path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, nil) == SQLITE_OK,
              sqlite3_exec(db, "PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, project_root TEXT NOT NULL, harness TEXT NOT NULL, allowed_tools TEXT NOT NULL, created_at REAL NOT NULL, provider_session_id TEXT, state TEXT NOT NULL, seq INTEGER NOT NULL, process_group INTEGER, process_start REAL, profile TEXT); CREATE TABLE IF NOT EXISTS events (session_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL, ts REAL NOT NULL, PRIMARY KEY(session_id, seq));", nil, nil, nil) == SQLITE_OK
        else { throw ManagedSessionError(code: "internal", message: "The managed session database could not be opened.") }
        // Databases from before process tracking gain its two columns.
        if sqlite3_exec(db, "SELECT process_group FROM sessions LIMIT 0", nil, nil, nil) != SQLITE_OK,
           sqlite3_exec(db, "ALTER TABLE sessions ADD COLUMN process_group INTEGER; ALTER TABLE sessions ADD COLUMN process_start REAL;", nil, nil, nil) != SQLITE_OK {
            throw ManagedSessionError(code: "internal", message: "The managed session database could not be upgraded.")
        }
        // Databases from before profiles gain the column; their sessions keep the default environment.
        if sqlite3_exec(db, "SELECT profile FROM sessions LIMIT 0", nil, nil, nil) != SQLITE_OK,
           sqlite3_exec(db, "ALTER TABLE sessions ADD COLUMN profile TEXT;", nil, nil, nil) != SQLITE_OK {
            throw ManagedSessionError(code: "internal", message: "The managed session database could not be upgraded.")
        }
        chmod(path, 0o600)
    }
    deinit { sqlite3_close(db) }

    private func run(_ sql: String, _ values: [Any?]) throws {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK else { throw ManagedSessionError(code: "internal", message: "The managed session database is unavailable.") }
        defer { sqlite3_finalize(statement) }
        bind(statement, values)
        guard sqlite3_step(statement) == SQLITE_DONE else { throw ManagedSessionError(code: "internal", message: "The managed session could not be saved.") }
    }
    private func bind(_ statement: OpaquePointer?, _ values: [Any?]) {
        for (index, value) in values.enumerated() {
            let position = Int32(index + 1)
            switch value {
            case let text as String: sqlite3_bind_text(statement, position, text, -1, transient)
            case let number as Int: sqlite3_bind_int64(statement, position, Int64(number))
            case let number as Double: sqlite3_bind_double(statement, position, number)
            default: sqlite3_bind_null(statement, position)
            }
        }
    }
    private func text(_ statement: OpaquePointer?, _ column: Int32) -> String? { sqlite3_column_text(statement, column).map { String(cString: $0) } }

    func save(_ r: ManagedSessionRecord) throws {
        try run("INSERT INTO sessions (id, job_id, project_root, harness, allowed_tools, created_at, provider_session_id, state, seq, process_group, process_start, profile) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET provider_session_id=excluded.provider_session_id, state=excluded.state, seq=excluded.seq, process_group=excluded.process_group, process_start=excluded.process_start",
                [r.id, r.jobId, r.projectRoot, r.harness, controlJSON(r.allowedTools), r.createdAt, r.providerSessionId, r.state, r.seq, r.processGroup.map { Int($0) }, r.processStart, r.profile])
    }
    func append(_ sessionId: String, seq: Int, type: String, data: [String: Any], ts: Double) throws {
        try run("INSERT INTO events VALUES (?,?,?,?,?)", [sessionId, seq, type, controlJSON(data), ts])
    }
    func records() -> [ManagedSessionRecord] {
        var statement: OpaquePointer?, rows: [ManagedSessionRecord] = []
        guard sqlite3_prepare_v2(db, "SELECT id, job_id, project_root, harness, allowed_tools, created_at, provider_session_id, state, seq, process_group, process_start, profile FROM sessions ORDER BY created_at", -1, &statement, nil) == SQLITE_OK else { return [] }
        defer { sqlite3_finalize(statement) }
        while sqlite3_step(statement) == SQLITE_ROW {
            let tools = (try? JSONSerialization.jsonObject(with: Data((text(statement, 4) ?? "[]").utf8))) as? [String] ?? []
            rows.append(ManagedSessionRecord(id: text(statement, 0) ?? "", jobId: text(statement, 1) ?? "", projectRoot: text(statement, 2) ?? "", harness: text(statement, 3) ?? "", allowedTools: tools,
                                             createdAt: sqlite3_column_double(statement, 5), providerSessionId: text(statement, 6), state: text(statement, 7) ?? "detached", seq: Int(sqlite3_column_int64(statement, 8)),
                                             processGroup: sqlite3_column_type(statement, 9) == SQLITE_NULL ? nil : sqlite3_column_int(statement, 9),
                                             processStart: sqlite3_column_type(statement, 10) == SQLITE_NULL ? nil : sqlite3_column_double(statement, 10), profile: text(statement, 11)))
        }
        return rows
    }
    func events(_ sessionId: String, afterSeq: Int) -> [[String: Any]] {
        var statement: OpaquePointer?, rows: [[String: Any]] = []
        guard sqlite3_prepare_v2(db, "SELECT seq, type, data, ts FROM events WHERE session_id=? AND seq>? ORDER BY seq", -1, &statement, nil) == SQLITE_OK else { return [] }
        defer { sqlite3_finalize(statement) }
        bind(statement, [sessionId, afterSeq])
        while sqlite3_step(statement) == SQLITE_ROW {
            let data = (try? JSONSerialization.jsonObject(with: Data((text(statement, 2) ?? "{}").utf8))) ?? [:]
            rows.append(["event": "session.event", "sessionId": sessionId, "seq": Int(sqlite3_column_int64(statement, 0)), "type": text(statement, 1) ?? "", "data": data, "ts": sqlite3_column_double(statement, 3)])
        }
        return rows
    }
}

/// One control client. Writes never block the control queue: output waits in a bounded buffer.
final class ControlConnection {
    private let fd: Int32, queue: DispatchQueue
    private var reader: DispatchSourceRead?, writer: DispatchSourceWrite?
    private var input = Data(), output = Data()
    private(set) var closed = false
    var onClose: ((ControlConnection) -> Void)?

    init(fd: Int32, queue: DispatchQueue, onLine: @escaping (ControlConnection, Data) -> Void) {
        self.fd = fd; self.queue = queue
        let reader = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        reader.setEventHandler { [weak self] in
            guard let self else { return }
            var chunk = [UInt8](repeating: 0, count: 65_536)
            let n = read(fd, &chunk, chunk.count)
            if n < 0 && (errno == EAGAIN || errno == EINTR) { return }
            guard n > 0 else { self.close(); return }
            self.input.append(chunk, count: n)
            while let newline = self.input.firstIndex(of: 10), !self.closed {
                let line = Data(self.input[self.input.startIndex..<newline])
                self.input = Data(self.input[self.input.index(after: newline)...])
                onLine(self, line)
            }
            if self.input.count > 1_048_576 { self.close() }
        }
        self.reader = reader
        reader.resume()
    }

    func send(_ message: [String: Any]) {
        guard !closed else { return }
        output.append(Data((controlJSON(message) + "\n").utf8))
        if output.count > 16_777_216 { close(); return }
        flush()
    }

    private func flush() {
        while !output.isEmpty {
            let n = output.withUnsafeBytes { write(fd, $0.baseAddress!, $0.count) }
            if n > 0 { output.removeFirst(n); continue }
            if n < 0 && errno == EINTR { continue }
            if n < 0 && errno == EAGAIN {
                if writer == nil {
                    let source = DispatchSource.makeWriteSource(fileDescriptor: fd, queue: queue)
                    source.setEventHandler { [weak self] in self?.flush() }
                    writer = source; source.resume()
                }
                return
            }
            close(); return
        }
        writer?.cancel(); writer = nil
    }

    func close() {
        guard !closed else { return }
        closed = true
        writer?.cancel(); reader?.cancel()
        Darwin.close(fd)
        onClose?(self)
    }
}

/// Runs managed harness sessions for control clients. All state lives on its queue.
final class ManagedSessionController {
    let queue = DispatchQueue(label: "studio.agentislands.control")
    private let store: ManagedSessionStore
    private let registry: [String: HarnessRegistration]
    private let profiles: () -> [ManagedProfile]
    private var records: [String: ManagedSessionRecord] = [:]
    private var adapters: [String: HarnessAdapter] = [:]
    private var subscribers: [String: [ObjectIdentifier: ControlConnection]] = [:]
    private var pendingInterrupts: [String: [([String: Any]) -> Void]] = [:]
    private var pendingCloses: [String: [([String: Any]) -> Void]] = [:]
    private var latestText: [String: (prompt: String, response: String)] = [:]
    /// Called on the control queue after any session changes state.
    var onChange: (() -> Void)?
    /// Asks the app's window to open a feedback session; absent where there is no window.
    var onFeedbackOpen: (([String: Any]) throws -> [String: Any])?

    init(store: ManagedSessionStore, registry: [String: HarnessRegistration], profiles: @escaping () -> [ManagedProfile] = { [] }) {
        self.store = store; self.registry = registry; self.profiles = profiles
        for var record in store.records() {
            // No harness process outlives the app that started it: one left by a crash is killed here, but only while
            // its pid still names the process we started. Reopened sessions wait for session.resume.
            if let group = record.processGroup, let started = record.processStart, processStartTime(group) == started { kill(-group, SIGKILL) }
            if record.processGroup != nil || !["closed", "detached"].contains(record.state) {
                if record.state != "closed" { record.state = "detached" }
                record.processGroup = nil; record.processStart = nil
                try? store.save(record)
            }
            records[record.id] = record
        }
    }

    /// Open sessions with their latest prompt and reply, for the app's own interface.
    func summaries() -> [(record: ManagedSessionRecord, prompt: String, response: String)] {
        queue.sync { records.values.filter { $0.state != "closed" }.sorted { $0.createdAt < $1.createdAt }.map { ($0, latestText[$0.id]?.prompt ?? "", latestText[$0.id]?.response ?? "") } }
    }

    func health() -> [String: Any] {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "development"
        let harnesses = Dictionary(uniqueKeysWithValues: managedHarnessNames.map { ($0, registry[$0]?.isAvailable() == true ? "available" : "missing") })
        let available = profiles().filter { $0.enabled }.compactMap { profile in managedProfileHarness.first { $0.value == profile.harness }.map { ["id": profile.id, "name": profile.name, "harness": $0.key] } }
        return ["protocol": 1, "version": version, "sessions": records.values.filter { $0.state != "closed" }.count, "harnesses": harnesses, "profiles": available]
    }

    /// Handles one request on the control queue; the result reaches `reply`, failures are thrown.
    func handle(_ op: String, _ body: [String: Any], connection: ControlConnection, reply: @escaping ([String: Any]) -> Void) throws {
        switch op {
        case "health": reply(health())
        case "session.list": reply(["sessions": records.values.sorted { $0.createdAt < $1.createdAt }.map { $0.dictionary }])
        case "session.start": reply(try start(body))
        case "session.send":
            var record = try openRecord(body)
            guard let adapter = adapters[record.id] else { throw ManagedSessionError(code: "not_resumed", message: "Resume the session before sending to it.") }
            guard record.state != "running" else { throw ManagedSessionError(code: "busy", message: "The session is still working on a turn.") }
            let prompt = try validPrompt(body["prompt"])
            try adapter.send(prompt: prompt)
            latestText[record.id] = (prompt, "")
            record.state = "running"; track(&record, adapter); try update(record)
            reply(record.dictionary)
        case "session.subscribe":
            let record = try openRecord(body, allowClosed: true)
            let after = body["afterSeq"] as? Int ?? 0
            subscribers[record.id, default: [:]][ObjectIdentifier(connection)] = connection
            reply(["sessionId": record.id, "seq": record.seq])
            for event in store.events(record.id, afterSeq: after) { connection.send(event) }
        case "session.interrupt":
            let record = try openRecord(body)
            guard record.state == "running", let adapter = adapters[record.id] else { throw ManagedSessionError(code: "not_running", message: "The session has no turn to interrupt.") }
            pendingInterrupts[record.id, default: []].append(reply)
            adapter.interrupt()
        case "session.resume": reply(try resume(body))
        case "session.close":
            var record = try openRecord(body, allowClosed: true)
            if record.state == "running", let adapter = adapters[record.id] {
                // The turn's own result closes the session, so its outcome is recorded and pending interrupts are answered.
                pendingCloses[record.id, default: []].append(reply)
                adapter.close()
                return
            }
            adapters.removeValue(forKey: record.id)?.close()
            record.state = "closed"; try update(record)
            reply(record.dictionary)
        case "feedback.open":
            guard let open = onFeedbackOpen else { throw ManagedSessionError(code: "unavailable", message: "This app cannot open feedback sessions.") }
            reply(try open(body))
        default: throw ManagedSessionError(code: "unknown_op", message: "The control socket does not support this operation.")
        }
    }

    func disconnect(_ connection: ControlConnection) {
        for id in subscribers.keys { subscribers[id]?.removeValue(forKey: ObjectIdentifier(connection)) }
    }

    /// Stops every running harness when the app quits: SIGTERM, up to 3 s to exit, then SIGKILL. The sessions reopen as detached.
    func shutdown() {
        let running = queue.sync { () -> [ManagedProcess] in
            let processes = adapters.values.compactMap { $0.runningProcess }
            adapters.values.forEach { $0.close() }; adapters.removeAll()
            return processes
        }
        let deadline = Date().addingTimeInterval(3)
        while running.contains(where: { $0.isRunning }) && Date() < deadline { usleep(50_000) }
        running.forEach { $0.signalGroup(SIGKILL) }
    }

    private func start(_ body: [String: Any]) throws -> [String: Any] {
        guard let jobId = body["jobId"] as? String, jobId.range(of: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$", options: .regularExpression) != nil else { throw invalid("jobId must be a short identifier.") }
        guard let root = body["projectRoot"] as? String, root.hasPrefix("/") else { throw invalid("projectRoot must be an absolute path.") }
        let projectRoot = URL(fileURLWithPath: root).resolvingSymlinksInPath().path
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: projectRoot, isDirectory: &isDirectory), isDirectory.boolValue else { throw invalid("projectRoot must be an existing directory.") }
        guard let harness = body["harness"] as? String, managedHarnessNames.contains(harness) else { throw invalid("harness must be one of \(managedHarnessNames.joined(separator: ", ")).") }
        guard let tools = body["allowedTools"] as? [String], tools.count <= 64,
              tools.allSatisfy({ !$0.isEmpty && $0.count <= 200 && !$0.hasPrefix("-") && $0.unicodeScalars.allSatisfy { $0.value >= 32 } }) else { throw invalid("allowedTools must be a list of tool names.") }
        let prompt = try validPrompt(body["prompt"])
        var profileId: String?
        if let value = body["profile"], !(value is NSNull) {
            guard let id = value as? String, id.range(of: "^[a-z][a-z0-9-]{0,31}$", options: .regularExpression) != nil else { throw invalid("profile must be a profile id.") }
            guard managedProfileHarness[harness] != nil else { throw invalid("The \(harness) harness has no profiles.") }
            profileId = id
        }
        guard let registration = registry[harness], registration.isAvailable() else { throw ManagedSessionError(code: "harness_unavailable", message: "This harness is not installed on this Mac.") }
        let profile = try enabledProfile(profileId, harness: harness)
        var record = ManagedSessionRecord(id: UUID().uuidString.lowercased(), jobId: jobId, projectRoot: projectRoot, harness: harness, allowedTools: tools, createdAt: Date().timeIntervalSince1970, providerSessionId: nil, state: "running", seq: 0, profile: profileId)
        let adapter = attach(registration.make(HarnessContext(jobId: jobId, projectRoot: projectRoot, allowedTools: tools, providerSessionId: nil, profile: profile)), to: record.id)
        try adapter.start(prompt: prompt)
        record.providerSessionId = adapter.providerSessionId
        track(&record, adapter)
        records[record.id] = record; adapters[record.id] = adapter; latestText[record.id] = (prompt, "")
        try update(record)
        return record.dictionary.merging(["capabilities": adapter.capabilities.dictionary]) { $1 }
    }

    private func resume(_ body: [String: Any]) throws -> [String: Any] {
        var record = try openRecord(body)
        guard adapters[record.id] == nil else { return record.dictionary }
        guard let registration = registry[record.harness], registration.isAvailable() else { throw ManagedSessionError(code: "harness_unavailable", message: "This harness is not installed on this Mac.") }
        guard let providerId = record.providerSessionId else { throw ManagedSessionError(code: "not_resumable", message: "The harness never confirmed a conversation to resume.") }
        let profile = try enabledProfile(record.profile, harness: record.harness)
        let adapter = attach(registration.make(HarnessContext(jobId: record.jobId, projectRoot: record.projectRoot, allowedTools: record.allowedTools, providerSessionId: providerId, profile: profile)), to: record.id)
        guard adapter.capabilities.supportsResume else { throw ManagedSessionError(code: "not_resumable", message: "This harness cannot resume a conversation.") }
        try adapter.resume(providerSessionId: providerId)
        adapters[record.id] = adapter
        record.state = "idle"; try update(record)
        return record.dictionary.merging(["capabilities": adapter.capabilities.dictionary]) { $1 }
    }

    /// The profile a session asks for; nil when it asks for none. One that is missing, disabled or of another harness is refused.
    private func enabledProfile(_ id: String?, harness: String) throws -> ManagedProfile? {
        guard let id else { return nil }
        guard let wanted = managedProfileHarness[harness], let profile = profiles().first(where: { $0.id == id && $0.enabled && $0.harness == wanted }) else {
            throw ManagedSessionError(code: "profile_unavailable", message: "Agent Islands has no enabled \(harness) profile named \(id).")
        }
        return profile
    }

    private func attach(_ adapter: HarnessAdapter, to id: String) -> HarnessAdapter {
        adapter.onEvent = { [weak self, weak adapter] type, data in
            self?.queue.async { if let self, let adapter, self.adapters[id] === adapter { self.received(id, type, data, adapter: adapter) } }
        }
        return adapter
    }

    private func received(_ id: String, _ type: String, _ data: [String: Any], adapter: HarnessAdapter) {
        guard var record = records[id] else { return }
        record.seq += 1
        if let providerSessionId = adapter.providerSessionId { record.providerSessionId = providerSessionId }
        track(&record, adapter)
        if type == "message", data["role"] as? String == "assistant", let text = data["text"] as? String { latestText[id]?.response = text }
        if type == "result" {
            let status = data["status"] as? String
            record.state = status == "interrupted" ? "interrupted" : status == "completed" ? "idle" : "failed"
            if let text = data["text"] as? String, !text.isEmpty { latestText[id]?.response = text }
        }
        let ts = Date().timeIntervalSince1970
        try? store.append(id, seq: record.seq, type: type, data: data, ts: ts)
        try? update(record)
        let event: [String: Any] = ["event": "session.event", "sessionId": id, "seq": record.seq, "type": type, "data": data, "ts": ts]
        subscribers[id]?.values.forEach { $0.send(event) }
        if type == "result" {
            for reply in pendingInterrupts.removeValue(forKey: id) ?? [] { reply(record.dictionary.merging(["exitCode": data["exitCode"] ?? NSNull()]) { $1 }) }
            if let closes = pendingCloses.removeValue(forKey: id) {
                adapters.removeValue(forKey: id)?.close()
                record.state = "closed"; try? update(record)
                closes.forEach { $0(record.dictionary) }
            }
        }
    }

    /// Records the harness process group running now; a turn's end clears it once its process has exited.
    private func track(_ record: inout ManagedSessionRecord, _ adapter: HarnessAdapter) {
        let group = adapter.runningProcess?.pid
        guard group != record.processGroup else { return }
        record.processGroup = group; record.processStart = group.flatMap(processStartTime)
    }

    private func update(_ record: ManagedSessionRecord) throws {
        records[record.id] = record
        try store.save(record)
        onChange?()
    }

    private func openRecord(_ body: [String: Any], allowClosed: Bool = false) throws -> ManagedSessionRecord {
        guard let id = body["sessionId"] as? String, let record = records[id] else { throw ManagedSessionError(code: "not_found", message: "No managed session has this id.") }
        guard allowClosed || record.state != "closed" else { throw ManagedSessionError(code: "closed", message: "The session is closed.") }
        return record
    }

    private func validPrompt(_ value: Any?) throws -> String {
        guard let prompt = value as? String, !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, prompt.utf8.count <= 200_000 else { throw invalid("prompt must be non-empty text.") }
        return prompt
    }
    private func invalid(_ message: String) -> ManagedSessionError { ManagedSessionError(code: "invalid_request", message: message) }
}

/// The control socket: line-delimited JSON for clients running as the same user.
final class ControlServer {
    let controller: ManagedSessionController
    let socketPath: String
    private let directory: String
    private var listener: DispatchSourceRead?
    private var connections: [ObjectIdentifier: ControlConnection] = [:]

    init(directory: String, controller: ManagedSessionController) {
        self.directory = directory; self.controller = controller
        socketPath = (directory as NSString).appendingPathComponent("control.sock")
    }

    func start() throws {
        let failure = { (message: String) in ManagedSessionError(code: "internal", message: message) }
        try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        var info = stat()
        guard lstat(directory, &info) == 0, info.st_mode & S_IFMT == S_IFDIR, info.st_uid == getuid(), chmod(directory, 0o700) == 0 else { throw failure("The control directory is not private to this user.") }
        var address = sockaddr_un(), path = Array(socketPath.utf8CString)
        guard path.count <= MemoryLayout.size(ofValue: address.sun_path) else { throw failure("The control socket path is too long.") }
        address.sun_family = sa_family_t(AF_UNIX)
        withUnsafeMutableBytes(of: &address.sun_path) { target in path.withUnsafeBytes { target.copyMemory(from: $0) } }
        let length = socklen_t(MemoryLayout<sockaddr_un>.size)
        if lstat(socketPath, &info) == 0 {
            guard info.st_mode & S_IFMT == S_IFSOCK else { throw failure("Another file occupies the control socket path.") }
            let probe = socket(AF_UNIX, SOCK_STREAM, 0)
            let live = withUnsafePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(probe, $0, length) } } == 0
            close(probe)
            guard !live else { throw failure("Another Agent Islands is already serving the control socket.") }
            unlink(socketPath)
        }
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw failure("The control socket could not be created.") }
        let previous = umask(0o177)
        let bound = withUnsafePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, length) } }
        umask(previous)
        guard bound == 0, chmod(socketPath, 0o600) == 0, listen(fd, 16) == 0 else { close(fd); throw failure("The control socket could not be opened.") }
        _ = fcntl(fd, F_SETFD, FD_CLOEXEC); _ = fcntl(fd, F_SETFL, O_NONBLOCK)
        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: controller.queue)
        source.setEventHandler { [weak self] in self?.accept(fd) }
        source.setCancelHandler { close(fd) }
        listener = source
        source.resume()
    }

    func stop() {
        controller.queue.sync {
            listener?.cancel(); listener = nil
            connections.values.forEach { $0.close() }
            unlink(socketPath)
        }
        controller.shutdown()
    }

    private func accept(_ listenerFD: Int32) {
        while true {
            let fd = Darwin.accept(listenerFD, nil, nil)
            guard fd >= 0 else { return }
            var uid: uid_t = 0, gid: gid_t = 0
            guard getpeereid(fd, &uid, &gid) == 0, uid == getuid() else { close(fd); continue }
            var on: Int32 = 1
            setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
            _ = fcntl(fd, F_SETFD, FD_CLOEXEC); _ = fcntl(fd, F_SETFL, O_NONBLOCK)
            let connection = ControlConnection(fd: fd, queue: controller.queue) { [weak self] connection, line in self?.request(connection, line) }
            connection.onClose = { [weak self] closed in self?.connections.removeValue(forKey: ObjectIdentifier(closed)); self?.controller.disconnect(closed) }
            connections[ObjectIdentifier(connection)] = connection
        }
    }

    private func request(_ connection: ControlConnection, _ line: Data) {
        guard let body = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] else {
            connection.send(["id": NSNull(), "ok": false, "error": ["code": "invalid_request", "message": "Each line must be one JSON object."]]); return
        }
        let id = body["id"] ?? NSNull()
        let fail = { (error: ManagedSessionError) in connection.send(["id": id, "ok": false, "error": ["code": error.code, "message": error.message]]) }
        guard let op = body["op"] as? String else { fail(ManagedSessionError(code: "invalid_request", message: "The request has no op.")); return }
        if let version = body["protocol"] as? Int, version != 1 { fail(ManagedSessionError(code: "unsupported_protocol", message: "This app speaks control protocol 1.")); return }
        do { try controller.handle(op, body, connection: connection) { result in connection.send(["id": id, "ok": true, "result": result]) } }
        catch let error as ManagedSessionError { fail(error) }
        catch { fail(ManagedSessionError(code: "internal", message: "The request could not be completed.")) }
    }
}
