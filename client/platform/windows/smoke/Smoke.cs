using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Win32;

// Separate executable. None of the fake pairing data or test paths ships with the tray.
static class Smoke
{
    [STAThread]
    static void Main(string[] args)
    {
        if (Environment.GetEnvironmentVariable("GITHUB_ACTIONS") != "true" || args.Length != 2)
            throw new InvalidOperationException("Run through test-windows.ps1 on a disposable Windows runner.");
        ApplicationConfiguration.Initialize();
        InspectUI(args[0]);
        RunInstalledTray(args[0], args[1]);
    }

    static void Check(bool ok, string message)
    {
        if (!ok) throw new InvalidOperationException(message);
    }

    static void InspectUI(string app)
    {
        using var logo = Icon.ExtractAssociatedIcon(app) ?? throw new IOException("Installed icon missing.");
        using var pixels = logo.ToBitmap();
        var center = pixels.GetPixel(pixels.Width / 2, pixels.Height / 2);
        Check(center.B > center.R && center.R > pixels.GetPixel(2, 2).R, "Unexpected tray logo.");
        using var setup = new Setup(false);
        var fields = setup.Controls.OfType<TableLayoutPanel>().Single().Controls;
        var text = fields.OfType<TextBox>().ToDictionary(box => box.AccessibleName!);
        Check(setup.Icon != null && text.Count == 4 && text["Website URL"].Text == "" &&
            text["One-time code"].UseSystemPasswordChar && text["Computer name"].Text == Environment.MachineName &&
            Path.IsPathFullyQualified(text["Default folder"].Text), "Invalid setup form.");
        Check(!setup.AutoStart && fields.OfType<Button>().Any(b => b.Text.StartsWith("Browse")), "Setup controls missing.");
        fields.OfType<CheckBox>().Single().Checked = true;
        Check(setup.AutoStart, "Setup did not register the startup selection.");

        using var run = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run");
        Check(run.GetValue(Program.Title) == null, "Unexpected existing startup entry.");
        using var tray = new Tray();
        var menu = tray.Menu.Items.OfType<ToolStripMenuItem>().ToArray();
        Check(menu.Select(i => i.Text).SequenceEqual(["Auto start", "Disable Auto mode", "Close"]) &&
            !menu[0].Checked && !menu[1].Checked, "Incorrect tray actions.");
        try
        {
            menu[0].PerformClick();
            Check(menu[0].Checked && (string?)run.GetValue(Program.Title) == $"\"{Application.ExecutablePath}\"",
                "Auto start did not register its per-user command.");
            menu[0].PerformClick();
            Check(!menu[0].Checked && run.GetValue(Program.Title) == null, "Auto start did not unregister.");
            menu[2].PerformClick();
        }
        finally { run.DeleteValue(Program.Title, false); }
        Console.WriteLine("Setup controls, packaged icon, tray actions and startup registration passed.");
    }

    [DllImport("user32.dll")]
    static extern bool PostThreadMessageW(uint thread, uint message, nuint wParam, nint lParam);

    static void RunInstalledTray(string app, string profile)
    {
        // A loopback server accepts a handshake and sends no tasks. No interactive
        // desktop, online account, sandbox provisioning or admin access is needed.
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        string origin = $"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}";
        string state = Directory.CreateDirectory(Path.Combine(profile, "AI Karilaa")).FullName;
        File.WriteAllText(Path.Combine(state, "connection.json"), JsonSerializer.Serialize(
            new { Origin = origin, Folder = profile, Token = new string('x', 43) }));
        File.WriteAllText(Path.Combine(state, "sandbox.txt"), "mxc");
        var start = new ProcessStartInfo(app) { UseShellExecute = false };
        start.Environment["LOCALAPPDATA"] = profile;
        using var tray = Process.Start(start) ?? throw new IOException("Cannot start installed tray.");
        try
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(45));
            using var client = listener.AcceptTcpClientAsync(timeout.Token).AsTask().GetAwaiter().GetResult();
            using var input = new StreamReader(client.GetStream());
            var request = new List<string>();
            while (input.ReadLineAsync(timeout.Token).AsTask().GetAwaiter().GetResult() is { Length: > 0 } line)
                request.Add(line);
            Check(request[0].StartsWith("GET /api/device/live ") &&
                request.Contains("X-Device-Auto: 1", StringComparer.OrdinalIgnoreCase),
                "The packaged client did not connect in Auto mode.");
            Check(tray.MainWindowHandle == IntPtr.Zero, "Paired tray unexpectedly displayed a window.");
            using var daemon = Process.GetProcessesByName("ka-client").Single();
            using var adapter = Process.GetProcessesByName("ka-io").Single();
            // WM_QUIT exits the actual WinForms loop without clicking the shell's
            // notification area, which may not exist in the runner's desktop.
            tray.Refresh();
            bool posted = false;
            foreach (ProcessThread thread in tray.Threads)
                posted |= PostThreadMessageW((uint)thread.Id, 0x0012, 0, 0);
            Check(posted && tray.WaitForExit(10000) && tray.ExitCode == 0, "Tray did not exit cleanly.");
            Check(daemon.WaitForExit(5000) && adapter.WaitForExit(5000), "Tray left a worker running.");
        }
        finally
        {
            if (!tray.HasExited) { tray.Kill(entireProcessTree: true); tray.WaitForExit(5000); }
        }
        Console.WriteLine("Installed tray, outbound loopback connection and child cleanup passed.");
    }
}
