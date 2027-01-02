import AppKit
import CryptoKit
import Darwin
import Foundation
import Security

private struct Request: Decodable, Sendable {
    let serial: Int
    let operation: Operation
    let ticketId: Int?

    enum Operation: String, Decodable, Sendable { case status, signIn, signOut, readTicket }
}

private struct Result: Encodable {
    struct Ticket: Encodable { let id: Int; let summary: String; let details: String; let openUrl: String }
    enum Status: String, Encodable {
        case signedOut, signingIn, signedIn, portInUse, signInTimedOut, signInRejected, scopeRejected
        case notFound, requestFailed, ticket
    }
    let status: Status
    let ticket: Ticket?
    let displayLifetimeMs: Int?
    init(_ status: Status, ticket: Ticket? = nil, displayLifetimeMs: Int? = nil) {
        self.status = status
        self.ticket = ticket
        self.displayLifetimeMs = displayLifetimeMs
    }
}

private final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

@MainActor
private final class HaloWatch {
    private struct TokenResponse: Decodable {
        let access_token: String
        let token_type: String
        let scope: String?
        let expires_in: Double
        // No refresh credential field. The response bytes are released after this exchange.
    }
    private struct HaloTicket: Decodable {
        let id: Int
        let summary: String?
        let details: String?
    }
    private struct Attempt {
        let listener: HaloWatchLoopback
        let deadline: ContinuousClock.Instant
    }

    private let clock = ContinuousClock()
    private let http: URLSession
    private var generation = 0
    private var attempt: Attempt?
    private var prompt: HaloWatchPrompt?
    private var token: (value: String, expiry: ContinuousClock.Instant)?
    private var status: Result.Status = .signedOut
    private var resetTimer: Task<Void, Never>?
    private var exchangeTask: Task<Void, Never>?
    private var readTask: Task<Void, Never>?

    init() {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        config.timeoutIntervalForRequest = 15
        config.timeoutIntervalForResource = 20
        http = URLSession(configuration: config, delegate: NoRedirects(), delegateQueue: nil)
    }

    private func reset(_ next: Result.Status) {
        generation += 1
        prompt?.dismiss()
        prompt = nil
        attempt?.listener.stop()
        attempt = nil
        token = nil
        status = next
        resetTimer?.cancel()
        resetTimer = nil
        exchangeTask?.cancel()
        exchangeTask = nil
        readTask?.cancel()
        readTask = nil
    }

    func receive(_ request: Request) {
        if let token, clock.now >= token.expiry { reset(.signedOut) }
        switch request.operation {
        case .signIn: signIn()
        case .status: break
        case .signOut: reset(.signedOut)
        case .readTicket:
            read(request)
            return
        }
        Channel.reply(request.serial, Result(status))
    }

    private func scheduleReset(at deadline: ContinuousClock.Instant, to status: Result.Status) {
        resetTimer?.cancel()
        let current = generation
        resetTimer = Task {
            do {
                try await clock.sleep(until: deadline)
                guard !Task.isCancelled, generation == current else { return }
                reset(status)
            } catch {}
        }
    }

    private func signIn() {
        guard status != .signingIn else { return }
        reset(.signedOut)
        status = .signingIn
        let current = generation
        scheduleReset(at: clock.now + .seconds(120), to: .signInTimedOut)
        prompt = HaloWatchPrompt { [weak self] accepted in
            guard let self, self.generation == current else { return }
            self.prompt = nil
            if accepted { self.openBrowser() } else { self.reset(.signedOut) }
        }
    }

    private func openBrowser() {
        guard let verifier = randomString(), let state = randomString(),
              var authorization = URLComponents(string: HaloWatchConfiguration.origin + "/auth/authorize")
        else {
            reset(.signInRejected)
            return
        }
        authorization.queryItems = [
            .init(name: "client_id", value: HaloWatchConfiguration.clientID),
            .init(name: "response_type", value: "code"),
            .init(name: "redirect_uri", value: HaloWatchLoopback.redirect),
            .init(name: "scope", value: "read:tickets"),
            .init(name: "code_challenge_method", value: "S256"),
            .init(name: "code_challenge", value: base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))),
            .init(name: "state", value: state),
        ]
        let current = generation
        do {
            let listener = try HaloWatchLoopback(state: state) { [weak self] callback in
                self?.complete(callback, verifier: verifier, generation: current)
            }
            let deadline = clock.now + .seconds(120)
            attempt = Attempt(listener: listener, deadline: deadline)
            status = .signingIn
            scheduleReset(at: deadline, to: .signInTimedOut)
            guard let url = authorization.url, NSWorkspace.shared.open(url) else {
                reset(.signInRejected)
                return
            }
        } catch HaloWatchLoopback.Failure.portInUse {
            reset(.portInUse)
        } catch {
            reset(.signInRejected)
        }
    }

    private func complete(_ callback: HaloWatchLoopback.Callback, verifier: String, generation current: Int) {
        guard generation == current, let attempt else { return }
        self.attempt = nil
        guard clock.now < attempt.deadline else {
            reset(.signInTimedOut)
            return
        }
        guard case let .code(code) = callback,
              let url = URL(string: HaloWatchConfiguration.origin + "/auth/token") else {
            reset(.signInRejected)
            return
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        request.httpBody = form([
            ("grant_type", "authorization_code"),
            ("client_id", HaloWatchConfiguration.clientID),
            ("redirect_uri", HaloWatchLoopback.redirect),
            ("code", code),
            ("code_verifier", verifier),
        ])
        exchangeTask = Task {
            do {
                let (response, data) = try await fetch(request, limit: 32_768)
                guard generation == current, !Task.isCancelled else { return }
                guard response == 200,
                      let value = try? JSONDecoder().decode(TokenResponse.self, from: data),
                      value.token_type.lowercased() == "bearer",
                      value.expires_in.isFinite, value.expires_in > 0,
                      validBearer(value.access_token) else {
                    reset(.signInRejected)
                    return
                }
                guard let scope = value.scope, scope == "read:tickets" else {
                    reset(.scopeRejected)
                    return
                }
                guard clock.now < attempt.deadline else {
                    reset(.signInTimedOut)
                    return
                }
                let expiry = clock.now + .seconds(min(value.expires_in, 3600))
                token = (value.access_token, expiry)
                status = .signedIn
                exchangeTask = nil
                scheduleReset(at: expiry, to: .signedOut)
            } catch {
                if generation == current { reset(.signInRejected) }
            }
        }
    }

    private func read(_ request: Request) {
        guard let id = request.ticketId, (1...2_147_483_647).contains(id), readTask == nil,
              let url = URL(string: HaloWatchConfiguration.origin + "/api/Tickets/\(id)") else {
            Channel.reply(request.serial, Result(.requestFailed))
            return
        }
        guard let token, clock.now < token.expiry else {
            Channel.reply(request.serial, Result(status))
            return
        }
        var query = URLRequest(url: url)
        query.httpMethod = "GET"
        query.setValue("Bearer " + token.value, forHTTPHeaderField: "Authorization")
        query.setValue("application/json", forHTTPHeaderField: "Accept")
        let current = generation
        readTask = Task {
            let result: Result
            do {
                let (response, data) = try await fetch(query, limit: 262_144)
                if generation != current || Task.isCancelled {
                    Channel.reply(request.serial, Result(.signedOut))
                    return
                }
                switch response {
                case 401:
                    reset(.signedOut)
                    Channel.reply(request.serial, Result(.signedOut))
                    return
                case 404: result = Result(.notFound)
                case 200:
                    if let ticket = try? JSONDecoder().decode(HaloTicket.self, from: data), ticket.id == id {
                        let remaining = clock.now.duration(to: token.expiry).components
                        let displayLifetimeMs = remaining.seconds * 1000 + remaining.attoseconds / 1_000_000_000_000_000
                        guard displayLifetimeMs > 0 else {
                            reset(.signedOut)
                            Channel.reply(request.serial, Result(.signedOut))
                            return
                        }
                        result = Result(.ticket, ticket: .init(
                            id: id, summary: display(ticket.summary, limit: 240),
                            details: display(ticket.details, limit: 4_000),
                            openUrl: HaloWatchConfiguration.origin + "/ticket?id=\(id)"
                        ), displayLifetimeMs: Int(min(displayLifetimeMs, 3_600_000)))
                    } else {
                        result = Result(.requestFailed)
                    }
                default: result = Result(.requestFailed)
                }
            } catch {
                result = Result(.requestFailed)
            }
            guard generation == current, !Task.isCancelled else {
                Channel.reply(request.serial, Result(.signedOut))
                return
            }
            readTask = nil
            if clock.now >= token.expiry {
                reset(.signedOut)
                Channel.reply(request.serial, Result(.signedOut))
            } else {
                Channel.reply(request.serial, result)
            }
        }
    }

    private func fetch(_ request: URLRequest, limit: Int) async throws -> (Int, Data) {
        let (bytes, response) = try await http.bytes(for: request)
        defer { bytes.task.cancel() }
        guard let response = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        // Error responses, including 401s, need no body.
        guard response.statusCode == 200 else { return (response.statusCode, Data()) }
        guard response.expectedContentLength <= Int64(limit) else { throw URLError(.dataLengthExceedsMaximum) }
        var data = Data()
        for try await byte in bytes {
            guard data.count < limit else { throw URLError(.dataLengthExceedsMaximum) }
            data.append(byte)
        }
        return (response.statusCode, data)
    }

    private func validBearer(_ value: String) -> Bool {
        guard value.utf8.count <= 8192 else { return false }
        let core = value.prefix(while: { $0 != "=" })
        return !core.isEmpty && core.utf8.allSatisfy {
            (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0)
                || [45, 46, 95, 126, 43, 47].contains($0)
        } && value.dropFirst(core.count).allSatisfy { $0 == "=" }
    }

    private func randomString() -> String? {
        var bytes = [UInt8](repeating: 0, count: 32)
        let status = bytes.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, $0.count, $0.baseAddress!) }
        return status == errSecSuccess ? base64URL(Data(bytes)) : nil
    }

    private func base64URL(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    private func form(_ fields: [(String, String)]) -> Data {
        let safe = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~")
        return Data(fields.map { $0.0 + "=" + ($0.1.addingPercentEncoding(withAllowedCharacters: safe) ?? "") }
            .joined(separator: "&").utf8)
    }

    private func display(_ text: String?, limit: Int) -> String {
        var result = ""
        var length = 0
        for scalar in (text ?? "").unicodeScalars {
            let value = scalar.value
            if value == 13 { continue }
            if value != 9 && value != 10 && (value < 32 || (127...159).contains(value)) { continue }
            let width = value > 0xffff ? 2 : 1
            guard length + width <= limit else { break }
            result.unicodeScalars.append(value == 60 ? "‹" : value == 62 ? "›" : scalar)
            length += width
        }
        return result
    }
}

private enum Channel {
    struct Reply: Encodable { let serial: Int; let result: Result }
    static let fd = HaloWatchTrust.channel

    static func reply(_ serial: Int, _ result: Result) {
        guard let data = try? JSONEncoder().encode(Reply(serial: serial, result: result)) else { _exit(1) }
        writeLine(data)
    }

    static func writeLine(_ data: Data) {
        var line = data
        line.append(10)
        let succeeded = line.withUnsafeBytes { buffer in
            let deadline = (DispatchTime.now() + .seconds(5)).uptimeNanoseconds
            var writable = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
            var sent = 0
            while sent < buffer.count {
                guard DispatchTime.now().uptimeNanoseconds < deadline else { return false }
                let size = send(fd, buffer.baseAddress?.advanced(by: sent), buffer.count - sent, MSG_DONTWAIT)
                if size > 0 {
                    sent += size
                    continue
                }
                guard size < 0 else { return false }
                if errno == EINTR { continue }
                guard errno == EAGAIN || errno == EWOULDBLOCK else { return false }

                let now = DispatchTime.now().uptimeNanoseconds
                guard now < deadline else { return false }
                let remaining = deadline - now
                let milliseconds = Int32((remaining + 999_999) / 1_000_000)
                let ready = poll(&writable, 1, milliseconds)
                if ready < 0 && errno == EINTR { continue }
                guard ready > 0,
                      writable.revents & Int16(POLLERR | POLLHUP | POLLNVAL) == 0,
                      writable.revents & Int16(POLLOUT) != 0 else { return false }
            }
            return true
        }
        if !succeeded { _exit(1) }
    }

    static func receive(_ enqueue: (Request) -> Void) -> Never {
        var line = Data()
        var storage = [UInt8](repeating: 0, count: 512)
        while true {
            let size = storage.withUnsafeMutableBytes { read(fd, $0.baseAddress, $0.count) }
            if size < 0 && errno == EINTR { continue }
            if size == 0 { _exit(0) }
            guard size > 0 else { _exit(1) }
            for byte in storage.prefix(size) {
                if byte == 10 {
                    guard let request = try? JSONDecoder().decode(Request.self, from: line),
                          request.serial > 0,
                          (request.operation == .readTicket) == (request.ticketId != nil) else { _exit(1) }
                    enqueue(request)
                    line.removeAll(keepingCapacity: true)
                } else {
                    guard line.count < 256 else { _exit(1) }
                    line.append(byte)
                }
            }
        }
    }
}

@main
private enum HaloWatchHelper {
    @MainActor
    static func main() {
        var core = rlimit(rlim_cur: 0, rlim_max: 0)
        var enabled: Int32 = 1
        guard setrlimit(RLIMIT_CORE, &core) == 0,
              fcntl(Channel.fd, F_SETFD, FD_CLOEXEC) == 0,
              setsockopt(Channel.fd, SOL_SOCKET, SO_NOSIGPIPE, &enabled, socklen_t(MemoryLayout<Int32>.size)) == 0,
              HaloWatchTrust.verify() else { _exit(1) }
        let application = NSApplication.shared
        application.setActivationPolicy(.accessory)
        let watch = HaloWatch()
        Channel.writeLine(Data(#"{"ready":1}"#.utf8))
        DispatchQueue.global().async {
            Channel.receive { request in
                DispatchQueue.main.async { watch.receive(request) }
            }
        }
        application.run()
    }
}
