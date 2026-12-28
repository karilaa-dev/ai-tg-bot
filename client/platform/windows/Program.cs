using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

static class Program
{
    public const string Title = "AI KaRiLaA";
    public static readonly string Core = Path.Combine(AppContext.BaseDirectory, "core");
    public static readonly string State = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "AI Karilaa");

    [STAThread]
    static void Main()
    {
        using var instance = new Mutex(true, @"Local\AI-KaRiLaA-Tray", out bool first);
        if (!first) return;
        ApplicationConfiguration.Initialize();
        try
        {
            Directory.CreateDirectory(State);
            using var tray = new Tray();
            Application.Run(tray);
        }
        catch (Exception ex)
        {
            MessageBox.Show(ex.Message, Title, MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    public static ProcessStartInfo Command(string name, params string[] args)
    {
        var info = new ProcessStartInfo(Path.Combine(Core, name))
        {
            WorkingDirectory = Core, CreateNoWindow = true, UseShellExecute = false
        };
        foreach (string arg in args) info.ArgumentList.Add(arg);
        return info;
    }

    public static async Task<int> Invoke(ProcessStartInfo info, string? input = null)
    {
        if (input != null)
        {
            info.RedirectStandardInput = true;
            info.StandardInputEncoding = new System.Text.UTF8Encoding(false);
        }
        using var process = Process.Start(info) ?? throw new IOException("Cannot start the client.");
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(info.UseShellExecute ? 180 : 60));
        try
        {
            if (input != null)
            {
                using var writer = process.StandardInput;
                await writer.WriteAsync(input.AsMemory(), timeout.Token);
            }
            await process.WaitForExitAsync(timeout.Token);
            return process.ExitCode;
        }
        finally
        {
            if (!process.HasExited && !info.UseShellExecute) process.Kill(entireProcessTree: true);
        }
    }
}

sealed class Tray : ApplicationContext
{
    const string LoginKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    const string SettingsKey = @"Software\AI Karilaa";
    readonly NotifyIcon icon = new() { Text = Program.Title, Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath) };
    readonly ToolStripMenuItem startup = new("Auto start");
    readonly ToolStripMenuItem disable = new("Disable Auto mode");
    readonly System.Windows.Forms.Timer monitor = new() { Interval = 1000 };
    internal ContextMenuStrip Menu { get; } = new();
    Process? client;
    SafeFileHandle? job;

    public Tray()
    {
        using var settings = Registry.CurrentUser.CreateSubKey(SettingsKey);
        disable.Checked = settings.GetValue("DisableAuto") is 1;
        using var run = Registry.CurrentUser.OpenSubKey(LoginKey);
        startup.Checked = run?.GetValue(Program.Title) is string;
        startup.Click += (_, _) => SetStartup(!startup.Checked);
        disable.Click += (_, _) =>
        {
            using var prefs = Registry.CurrentUser.CreateSubKey(SettingsKey);
            prefs.SetValue("DisableAuto", disable.Checked ? 0 : 1);
            disable.Checked = !disable.Checked;
            Stop();
            Start();
        };
        Menu.Items.AddRange(new ToolStripItem[] {
            startup, disable, new ToolStripSeparator(), new ToolStripMenuItem("Close", null, (_, _) => ExitThread())
        });
        icon.ContextMenuStrip = Menu;
        // The first tick runs after the WinForms synchronization context is ready.
        monitor.Tick += async (_, _) =>
        {
            if (client is { HasExited: false }) return;
            monitor.Stop();
            int? exit = client?.ExitCode;
            Stop();
            if (exit == 42 || (exit == null && await Program.Invoke(Program.Command("ka-client.exe", "status")) != 0))
            {
                icon.Visible = false;
                using var setup = new Setup(startup.Checked);
                if (setup.ShowDialog() != DialogResult.OK) { ExitThread(); return; }
                SetStartup(setup.AutoStart);
            }
            else if (exit != null)
            {
                icon.ShowBalloonTip(4000, Program.Title, "Client stopped. Reconnecting…", ToolTipIcon.Warning);
                monitor.Interval = 10000;
            }
            Start();
        };
        monitor.Start();
    }

    void SetStartup(bool value)
    {
        using var key = Registry.CurrentUser.CreateSubKey(LoginKey);
        if (value) key.SetValue(Program.Title, $"\"{Application.ExecutablePath}\"");
        else key.DeleteValue(Program.Title, false);
        startup.Checked = value;
    }

    void Start()
    {
        var run = Program.Command("ka-client.exe", "run");
        if (disable.Checked) run.ArgumentList.Add("--disable-auto");
        client = Process.Start(run) ?? throw new IOException("Failed to launch the client.");
        try { job = Job.Track(client); }
        catch { Stop(); throw; }
        icon.Visible = true;
        monitor.Start();
    }

    void Stop()
    {
        job?.Dispose();
        job = null;
        if (client == null) return;
        if (!client.HasExited)
        {
            if (!client.WaitForExit(1500)) client.Kill(entireProcessTree: true);
        }
        client.Dispose();
        client = null;
    }

    protected override void ExitThreadCore()
    {
        monitor.Stop();
        Stop();
        icon.Visible = false;
        icon.Dispose();
        Menu.Dispose();
        monitor.Dispose();
        base.ExitThreadCore();
    }
}

// A job also stops child executors if the tray crashes or is killed at logout.
static class Job
{
    [StructLayout(LayoutKind.Sequential)]
    struct Limits
    {
        public long ProcessTime, JobTime;
        public uint Flags;
        public nuint MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcessLimit;
        public nuint Affinity;
        public uint PriorityClass, SchedulingClass;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public nuint ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern SafeFileHandle CreateJobObjectW(nint attributes, nint name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(SafeFileHandle job, int kind, ref Limits limits, int length);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(SafeFileHandle job, nint process);

    public static SafeFileHandle Track(Process process)
    {
        var job = CreateJobObjectW(0, 0);
        var limits = new Limits { Flags = 0x2000 }; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if (!job.IsInvalid && SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf<Limits>()) &&
            (process.HasExited || AssignProcessToJobObject(job, process.Handle))) return job;
        var error = new System.ComponentModel.Win32Exception();
        job.Dispose();
        throw error;
    }
}
