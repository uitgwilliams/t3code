import Darwin
import Foundation
import Security

enum HaloWatchTrust {
    static let channel: Int32 = 3
    static let parentIdentifier = "com.uitgwilliams.g3code"
    static let helperIdentifier = "com.uitgwilliams.g3code.halo-watch"

    private static func requirement(_ identifier: String) -> SecRequirement? {
        guard !HaloWatchConfiguration.certificate.isEmpty else { return nil }
        let text = "identifier \"\(identifier)\" and certificate leaf = H\"\(HaloWatchConfiguration.certificate)\""
        var result: SecRequirement?
        guard SecRequirementCreateWithString(text as CFString, [], &result) == errSecSuccess else {
            return nil
        }
        return result
    }

    // Authenticate the kernel's socket peer by audit token, which includes process identity
    // across PID reuse. The process must also be the live parent of this child.
    static func verify() -> Bool {
        guard let parentRequirement = requirement(parentIdentifier),
              let ownRequirement = requirement(helperIdentifier),
              !HaloWatchConfiguration.origin.isEmpty,
              !HaloWatchConfiguration.clientID.isEmpty,
              CommandLine.arguments.count == 1 else { return false }

        var token = audit_token_t()
        var length = socklen_t(MemoryLayout<audit_token_t>.size)
        guard getsockopt(channel, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &length) == 0,
              length == socklen_t(MemoryLayout<audit_token_t>.size) else { return false }
        let parentPID = getppid()
        // Darwin's audit_token_to_pid reads the sixth word of audit_token_t.
        let peerPID = withUnsafeBytes(of: token) { $0.load(fromByteOffset: 20, as: pid_t.self) }
        guard peerPID > 1, peerPID == parentPID else { return false }

        let attributes = [kSecGuestAttributeAudit as String: withUnsafeBytes(of: token) { Data($0) }]
        var parent: SecCode?
        guard SecCodeCopyGuestWithAttributes(nil, attributes as CFDictionary, [], &parent) == errSecSuccess,
              let parent,
              SecCodeCheckValidity(parent, [], parentRequirement) == errSecSuccess,
              getppid() == parentPID else { return false }

        var own: SecCode?
        var staticCode: SecStaticCode?
        var information: CFDictionary?
        guard SecCodeCopySelf([], &own) == errSecSuccess,
              let own,
              SecCodeCheckValidity(own, [], ownRequirement) == errSecSuccess,
              SecCodeCopyStaticCode(own, [], &staticCode) == errSecSuccess,
              let staticCode,
              SecCodeCopySigningInformation(staticCode, SecCSFlags(rawValue: kSecCSSigningInformation), &information)
                  == errSecSuccess,
              let fields = information as? [String: Any],
              let flags = fields[kSecCodeInfoFlags as String] as? NSNumber,
              flags.uint32Value & 0x10000 != 0 else { return false } // CS_RUNTIME
        guard let entitlements = fields[kSecCodeInfoEntitlementsDict as String] else { return true }
        return (entitlements as? [String: Any])?.isEmpty == true
    }
}
