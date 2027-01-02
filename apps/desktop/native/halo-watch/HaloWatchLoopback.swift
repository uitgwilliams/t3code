import Darwin
import Foundation

@MainActor
final class HaloWatchLoopback {
    static let redirect = "http://127.0.0.1:47831/halo/callback"
    enum Failure: Error { case portInUse, listener }
    enum Callback { case code(String), rejected }

    private let fd: Int32
    private let listener: DispatchSourceRead
    private struct Client {
        let reader: DispatchSourceRead
        let timeout: DispatchSourceTimer
        var data = Data()
    }
    private var clients: [Int32: Client] = [:]
    private var running = true
    private var completion: (() -> Void)?
    private let state: String
    private let onCallback: (Callback) -> Void

    init(state: String, onCallback: @escaping (Callback) -> Void) throws {
        self.state = state
        self.onCallback = onCallback
        let fd = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP)
        guard fd >= 0 else { throw Failure.listener }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = UInt16(47831).bigEndian
        address.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bound == 0 else {
            let failure: Failure = errno == EADDRINUSE ? .portInUse : .listener
            close(fd)
            throw failure
        }
        guard fcntl(fd, F_SETFL, O_NONBLOCK) == 0,
              fcntl(fd, F_SETFD, FD_CLOEXEC) == 0,
              listen(fd, 8) == 0 else {
            close(fd)
            throw Failure.listener
        }
        self.fd = fd
        listener = DispatchSource.makeReadSource(fileDescriptor: fd, queue: .main)
        listener.setCancelHandler { [weak self] in
            close(fd)
            MainActor.assumeIsolated {
                let callback = self?.completion
                self?.completion = nil
                callback?()
            }
        }
        listener.setEventHandler { [weak self] in
            MainActor.assumeIsolated { self?.acceptClient(fd) }
        }
        listener.resume()
    }

    func stop(then: (() -> Void)? = nil) {
        guard running else {
            if then == nil { completion = nil }
            return
        }
        running = false
        completion = then
        shutdown(fd, SHUT_RDWR)
        listener.cancel()
        for fd in Array(clients.keys) { closeClient(fd) }
    }

    private func closeClient(_ fd: Int32) {
        guard let client = clients.removeValue(forKey: fd) else { return }
        client.timeout.cancel()
        client.reader.cancel()
    }

    private func acceptClient(_ listenerFD: Int32) {
        guard running else { return }
        let fd = accept(listenerFD, nil, nil)
        guard fd >= 0 else { return }
        var enabled: Int32 = 1
        guard clients.count < 8,
              fcntl(fd, F_SETFL, O_NONBLOCK) == 0,
              fcntl(fd, F_SETFD, FD_CLOEXEC) == 0,
              setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &enabled, socklen_t(MemoryLayout<Int32>.size)) == 0 else {
            close(fd)
            return
        }
        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: .main)
        let timeout = DispatchSource.makeTimerSource(queue: .main)
        clients[fd] = Client(reader: source, timeout: timeout)
        source.setCancelHandler { close(fd) }
        source.setEventHandler { [weak self] in
            MainActor.assumeIsolated { self?.readClient(fd) }
        }
        source.resume()
        timeout.schedule(deadline: .now() + 2)
        timeout.setEventHandler { [weak self] in
            MainActor.assumeIsolated { self?.closeClient(fd) }
        }
        timeout.resume()
    }

    private func readClient(_ fd: Int32) {
        guard running, let client = clients[fd] else { return }
        var bytes = [UInt8](repeating: 0, count: 2048)
        let size = bytes.withUnsafeMutableBytes { recv(fd, $0.baseAddress, $0.count, 0) }
        if size < 0 && (errno == EAGAIN || errno == EINTR) { return }
        guard size > 0, client.data.count + size <= 8192 else {
            closeClient(fd)
            return
        }
        var data = client.data
        data.append(contentsOf: bytes.prefix(size))
        guard let boundary = data.range(of: Data([13, 10, 13, 10])) else {
            clients[fd]?.data = data
            return
        }
        let result = boundary.upperBound == data.endIndex
            ? parse(data.prefix(upTo: boundary.lowerBound)) : nil
        Self.respond(fd, terminal: result != nil)
        closeClient(fd)
        if let result { stop { [onCallback] in onCallback(result) } }
    }

    private static func respond(_ fd: Int32, terminal: Bool) {
        let body = "<!doctype html><meta charset=utf-8><title>Halo sign-in</title><p>Return to G3 Code.</p>"
        let status = terminal ? "200 OK" : "400 Bad Request"
        let response = "HTTP/1.1 \(status)\r\nContent-Type: text/html; charset=utf-8\r\n"
            + "Cache-Control: no-store\r\nContent-Security-Policy: default-src 'none'; frame-ancestors 'none'\r\n"
            + "Referrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\n"
            + "Connection: close\r\nContent-Length: \(body.utf8.count)\r\n\r\n\(body)"
        let bytes = Array(response.utf8)
        bytes.withUnsafeBytes { buffer in
            var sent = 0
            while sent < buffer.count {
                let size = send(fd, buffer.baseAddress?.advanced(by: sent), buffer.count - sent, 0)
                guard size > 0 else { break }
                sent += size
            }
        }
    }

    private func parse(_ data: Data) -> Callback? {
        guard let request = String(data: data, encoding: .ascii) else { return nil }
        let lines = request.components(separatedBy: "\r\n")
        guard let first = lines.first else { return nil }
        let start = first.split(separator: " ", omittingEmptySubsequences: false)
        guard start.count == 3, start[0] == "GET", start[2] == "HTTP/1.1" || start[2] == "HTTP/1.0",
              !start[1].contains("#") else { return nil }
        let target = start[1].split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        guard target.count == 2, target[0] == "/halo/callback" else { return nil }
        var hosts = 0
        for line in lines.dropFirst() {
            let parts = line.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
            guard parts.count == 2, !parts[0].contains(where: \.isWhitespace) else { return nil }
            switch parts[0].lowercased() {
            case "host":
                guard parts[1].trimmingCharacters(in: .whitespaces) == "127.0.0.1:47831" else { return nil }
                hosts += 1
            case "transfer-encoding": return nil
            case "content-length":
                guard parts[1].trimmingCharacters(in: .whitespaces) == "0" else { return nil }
            default: break
            }
        }
        guard hosts == 1 else { return nil }

        var query: [String: String] = [:]
        for field in target[1].split(separator: "&", omittingEmptySubsequences: false) {
            let parts = field.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard parts.count == 2,
                  let name = parts[0].removingPercentEncoding, !name.isEmpty, query[name] == nil,
                  let value = parts[1].replacingOccurrences(of: "+", with: " ").removingPercentEncoding else {
                return nil
            }
            query[name] = value
        }
        guard query["state"] == state else { return nil }
        if let code = query["code"], query["error"] == nil, !code.isEmpty,
           code.utf8.count <= 2048, code.utf8.allSatisfy({ (0x21...0x7e).contains($0) }) {
            return .code(code)
        }
        if let error = query["error"], !error.isEmpty, query["code"] == nil { return .rejected }
        return nil
    }
}
