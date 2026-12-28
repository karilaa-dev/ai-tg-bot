import AppKit
import CoreImage
import ServiceManagement

private let title = "AI KaRiLaA"
private let files = FileManager.default
private let executable = Bundle.main.bundleURL.appendingPathComponent("Contents/Resources/core/ka-client")

private func invoke(_ action: String, fields: [String] = []) throws -> Int32 {
    let process = Process()
    process.executableURL = executable
    process.arguments = [action]
    let pipe = Pipe()
    process.standardInput = pipe
    process.standardOutput = FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice
    try process.run()
    let input = pipe.fileHandleForWriting
    _ = fcntl(input.fileDescriptor, F_SETNOSIGPIPE, 1)
    do {
        if !fields.isEmpty {
            try input.write(contentsOf: Data((fields.joined(separator: "\n") + "\n").utf8))
        }
        try input.close()
    } catch {
        process.terminate()
        throw error
    }
    process.waitUntilExit()
    return process.terminationStatus
}

// Render the same logo as a single-channel template. AppKit supplies the tint
// for the active menu bar, including selected and high-contrast appearances.
private func templateLogo() -> NSImage? {
    guard let path = Bundle.main.url(forResource: "Tray", withExtension: "png"),
          let source = CIImage(contentsOf: path) else { return nil }
    let black = CIVector(x: 0, y: 0, z: 0, w: 0)
    let mask = source.applyingFilter("CIColorMatrix", parameters: [
        "inputRVector": black, "inputGVector": black, "inputBVector": black,
        "inputAVector": CIVector(x: 2.8, y: 0, z: 0.25, w: -0.04)
    ])
    let image = NSImage(size: source.extent.size)
    image.addRepresentation(NSCIImageRep(ciImage: mask))
    image.size = NSSize(width: 20, height: 20)
    image.isTemplate = true
    return image
}

final class Tray: NSObject, NSApplicationDelegate {
    private let server = NSTextField()
    private let code = NSSecureTextField()
    private let name = NSTextField()
    private let folder = NSTextField()
    private let login = SMAppService.mainApp
    private let startup = NSMenuItem(title: "Auto start", action: #selector(Tray.toggleStartup), keyEquivalent: "")
    private let disable = NSMenuItem(title: "Disable Auto mode", action: #selector(Tray.toggleAuto), keyEquivalent: "")
    private var item: NSStatusItem?
    private var child: pid_t = 0
    private var timer: Timer?

    func applicationDidFinishLaunching(_ notification: Notification) {
        _ = files.changeCurrentDirectoryPath(executable.deletingLastPathComponent().path)
        server.placeholderString = "https://…"
        name.stringValue = Host.current().localizedName ?? "My Mac"
        folder.stringValue = files.homeDirectoryForCurrentUser.appendingPathComponent(title).path
        disable.state = UserDefaults.standard.bool(forKey: "disableAuto") ? .on : .off
        startup.state = login.status == .enabled ? .on : .off
        // Accessory apps need an Edit menu for keyboard shortcuts in setup fields.
        let edit = NSMenu(title: "Edit")
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        let bar = NSMenu()
        bar.addItem(NSMenuItem())
        let editItem = NSMenuItem()
        editItem.submenu = edit
        bar.addItem(editItem)
        NSApp.mainMenu = bar
        let status = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        status.button?.image = templateLogo()
        status.button?.toolTip = title
        let menu = NSMenu()
        startup.target = self
        disable.target = self
        menu.addItem(startup)
        menu.addItem(disable)
        menu.addItem(.separator())
        menu.addItem(withTitle: "Close", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        status.menu = menu
        item = status
        do {
            if try invoke("status") != 0 && !setup() { NSApp.terminate(nil); return }
            start()
        } catch {
            NSAlert(error: error).runModal()
            NSApp.terminate(nil)
        }
    }

    @objc private func browse() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.canCreateDirectories = true
        panel.allowsMultipleSelection = false
        panel.prompt = "Use folder"
        if panel.runModal() == .OK, let url = panel.url { folder.stringValue = url.path }
    }

    private func setup() -> Bool {
        item?.isVisible = false
        defer { item?.isVisible = true }
        NSApp.activate()
        let dialog = NSAlert()
        dialog.messageText = "Connect to " + title
        dialog.informativeText = "In New chat on your website, choose Connect a computer. Only use a code from your own account."
        let panel = NSView(frame: NSRect(x: 0, y: 0, width: 440, height: 238))
        let labels = ["Website URL", "One-time code", "Computer name", "Default folder"]
        let fields = [server, code, name, folder]
        for (index, field) in fields.enumerated() {
            let y = CGFloat(206 - 33 * index)
            let label = NSTextField(labelWithString: labels[index])
            label.frame = NSRect(x: 0, y: y, width: 112, height: 22)
            panel.addSubview(label)
            field.frame = NSRect(x: 114, y: y, width: index == 3 ? 232 : 326, height: 25)
            panel.addSubview(field)
        }
        let button = NSButton(title: "Browse…", target: self, action: #selector(browse))
        button.frame = NSRect(x: 346, y: 104, width: 96, height: 30)
        panel.addSubview(button)
        let autostart = NSButton(checkboxWithTitle: "Start automatically when I sign in", target: nil, action: nil)
        autostart.state = startup.state
        autostart.frame = NSRect(x: 0, y: 70, width: 440, height: 24)
        panel.addSubview(autostart)
        let note = NSTextField(wrappingLabelWithString: "Allow this account to run commands and read files. Auto uses the Codex sandbox. Full access from the website can change any file your user can write, without individual prompts.")
        note.frame = NSRect(x: 0, y: 0, width: 440, height: 63)
        panel.addSubview(note)
        dialog.accessoryView = panel
        dialog.addButton(withTitle: "Connect")
        dialog.addButton(withTitle: "Cancel")
        dialog.window.initialFirstResponder = server
        while dialog.runModal() == .alertFirstButtonReturn {
            var values = fields.map { $0.stringValue.trimmingCharacters(in: .whitespacesAndNewlines) }
            guard values.allSatisfy({ !$0.isEmpty && $0.rangeOfCharacter(from: .controlCharacters) == nil }),
                  let url = URLComponents(string: values[0]), url.scheme == "https", url.host?.isEmpty == false,
                  url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
                  ["", "/"].contains(url.path), values[3].hasPrefix("/") else {
                dialog.informativeText = "Check the HTTPS address, code, computer name and absolute folder path."
                continue
            }
            do {
                let directory = URL(fileURLWithPath: values[3], isDirectory: true)
                try files.createDirectory(at: directory, withIntermediateDirectories: true)
                let probe = directory.appendingPathComponent(".ka-" + UUID().uuidString)
                try Data().write(to: probe, options: .withoutOverwriting)
                try files.removeItem(at: probe)
                values[3] = directory.resolvingSymlinksInPath().path
                guard try invoke("setup", fields: values) == 0 else {
                    dialog.informativeText = "Could not connect. Check the address and generate a new code."
                    continue
                }
                code.stringValue = ""
                if autostart.state != startup.state { toggleStartup() }
                return true
            } catch {
                dialog.informativeText = error.localizedDescription
            }
        }
        return false
    }

    @objc private func toggleStartup() {
        do {
            if login.status == .enabled { try login.unregister() }
            else { try login.register() }
            if login.status == .requiresApproval { SMAppService.openSystemSettingsLoginItems() }
        } catch { NSAlert(error: error).runModal() }
        startup.state = login.status == .enabled ? .on : .off
    }

    @objc private func toggleAuto() {
        disable.state = disable.state == .on ? .off : .on
        UserDefaults.standard.set(disable.state == .on, forKey: "disableAuto")
        stop()
        start()
    }

    private func start() {
        child = ka_launch(executable.path, disable.state == .on ? 1 : 0)
        if child <= 0 {
            let error = NSAlert()
            error.messageText = "Could not start the client. Reinstall " + title + "."
            error.runModal()
            NSApp.terminate(nil)
            return
        }
        timer = Timer.scheduledTimer(timeInterval: 1, target: self, selector: #selector(poll(_:)),
                                     userInfo: nil, repeats: true)
    }

    @objc private func poll(_ source: Timer) {
        if child == 0 { start(); return }
        let exit = ka_poll(child)
        if exit < 0 { return }
        child = 0
        source.invalidate()
        if exit == 42 {
            if setup() { start() } else { NSApp.terminate(nil) }
        } else {
            timer = Timer.scheduledTimer(timeInterval: 10, target: self, selector: #selector(poll(_:)),
                                         userInfo: nil, repeats: false)
        }
    }

    private func stop() {
        timer?.invalidate()
        ka_stop(child)
        child = 0
    }

    func applicationWillTerminate(_ notification: Notification) { stop() }
}

let application = NSApplication.shared
let tray = Tray()
application.setActivationPolicy(.accessory)
application.delegate = tray
application.run()
