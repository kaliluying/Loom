import AppKit
import Foundation

enum ForbiddenTargets {
    /// Non-bypassable hard blocklist matching docs/cu-wire-contract.md (case-insensitive exact match).
    static let bundleIds: Set<String> = [
        // Privacy / Settings / TCC
        "com.apple.systempreferences",
        "com.apple.security.pluginkit",
        "com.apple.security-notification",
        "com.apple.preference.general",
        "com.apple.tccd",
        "com.apple.tcc.authorizationpromptservice",
        "com.apple.accessibility.universalaccessauthwarn",
        "com.apple.universalaccessauthwarn",
        "com.apple.security.keychain-circle-notification",
        // Login / Auth
        "com.apple.loginwindow",
        "com.apple.securityagent",
        "com.apple.passphraseagent",
        "com.apple.passwordbreachagent",
        // Password Managers
        "com.apple.passwords",
        "com.apple.keychainaccess",
        "com.1password.1password",
        "com.agilebits.onepassword7",
        "com.agilebits.onepassword-osx",
        "com.bitwarden.desktop",
        "com.lastpass.lastpass",
        "com.dashlane.dashlanephonefinal",
        "com.dashlane.dashlane",
        "org.keepassxc.keepassxc",
        "me.proton.pass.electron",
        "in.sinew.enpass-desktop",
        // OS Chrome / Screensaver
        "com.apple.windowserver",
        "com.apple.dock",
        "com.apple.launchpad",
        "com.apple.notificationcenterui",
        "com.apple.controlcenter",
        "com.apple.spotlight",
        "com.apple.screensaver.engine",
        "com.apple.screensaverengine",
    ]

    static func isForbidden(bundleId: String?) -> Bool {
        guard let raw = bundleId?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return false
        }
        return bundleIds.contains(raw.lowercased())
    }

    static func check(bundleId: String?) throws {
        guard let raw = bundleId?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return
        }
        let lower = raw.lowercased()
        if bundleIds.contains(lower) {
            throw CUError(
                .forbiddenTarget,
                "Target application '\(raw)' is on the hard security blocklist and cannot be controlled.",
                hint: "System Settings, TCC prompts, login/auth windows, password managers, and OS chrome are permanently blocked."
            )
        }
    }

    static func check(pid: pid_t) throws {
        if let app = NSRunningApplication(processIdentifier: pid) {
            try check(bundleId: app.bundleIdentifier)
        }
    }
}
