import Foundation

private func parseArgs() -> (socketPath: String, idleTimeout: TimeInterval, showVersion: Bool) {
    var socketPath = "/tmp/loom-computer-use-\(getpid()).sock"
    var idleTimeout: TimeInterval = 600
    var showVersion = false

    var i = 1
    let args = CommandLine.arguments
    while i < args.count {
        let arg = args[i]
        switch arg {
        case "--socket":
            if i + 1 < args.count {
                socketPath = args[i + 1]
                i += 1
            }
        case "--idle-timeout":
            if i + 1 < args.count, let v = TimeInterval(args[i + 1]) {
                idleTimeout = v
                i += 1
            }
        case "--version":
            showVersion = true
        default:
            break
        }
        i += 1
    }
    return (socketPath, idleTimeout, showVersion)
}

let config = parseArgs()
if config.showVersion {
    print(CUProtocol.version)
    exit(0)
}

let daemon = Daemon(socketPath: config.socketPath, idleTimeoutSec: config.idleTimeout)
exit(daemon.run())
