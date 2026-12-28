using System.Security.Principal;
using System.Text;

sealed class Setup : Form
{
    readonly TextBox server = new() { PlaceholderText = "https://…", MaxLength = 512 };
    readonly TextBox code = new() { UseSystemPasswordChar = true, MaxLength = 128 };
    readonly TextBox name = new() { Text = Environment.MachineName, MaxLength = 64 };
    readonly TextBox folder = new()
    {
        Text = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), Program.Title)
    };
    readonly CheckBox startup = new() { Text = "Start automatically when I sign in", AutoSize = true };
    readonly Button connect = new() { Text = "Connect", AutoSize = true };
    bool working;
    public bool AutoStart => startup.Checked;

    public Setup(bool startAtLogin)
    {
        Text = "Connect to " + Program.Title;
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MinimizeBox = MaximizeBox = false;
        AutoSize = true;
        AutoSizeMode = AutoSizeMode.GrowAndShrink;
        startup.Checked = startAtLogin;
        var fields = new TableLayoutPanel
        {
            Padding = new Padding(16), AutoSize = true, ColumnCount = 3,
            AutoSizeMode = AutoSizeMode.GrowAndShrink
        };
        fields.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        fields.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 300));
        fields.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        Controls.Add(fields);

        void Line(Control control, int row)
        {
            fields.Controls.Add(control, 0, row);
            fields.SetColumnSpan(control, 3);
        }
        void Field(string title, TextBox box, int row)
        {
            box.AccessibleName = title;
            fields.Controls.Add(new Label { Text = title, AutoSize = true, Anchor = AnchorStyles.Left }, 0, row);
            fields.Controls.Add(box, 1, row);
            fields.SetColumnSpan(box, row == 4 ? 1 : 2);
            box.Dock = DockStyle.Fill;
        }
        Line(Note("In New chat on your website, choose Connect a computer. Use a code from your own account only."), 0);
        Field("Website URL", server, 1);
        Field("One-time code", code, 2);
        Field("Computer name", name, 3);
        Field("Default folder", folder, 4);
        var browse = new Button { Text = "Browse…", AutoSize = true };
        browse.Click += (_, _) =>
        {
            using var dialog = new FolderBrowserDialog { InitialDirectory = folder.Text, Description = "Default chat folder" };
            if (dialog.ShowDialog(this) == DialogResult.OK) folder.Text = dialog.SelectedPath;
        };
        fields.Controls.Add(browse, 2, 4);
        Line(startup, 5);
        Line(Note("Allow this account to run commands and read files on this computer. Auto uses the Codex sandbox. Full access selected on the website can change any file your user can write, without individual prompts."), 6);
        var buttons = new FlowLayoutPanel { AutoSize = true, Anchor = AnchorStyles.Right };
        var cancel = new Button { Text = "Cancel", AutoSize = true, DialogResult = DialogResult.Cancel };
        buttons.Controls.AddRange(new Control[] { cancel, connect });
        Line(buttons, 7);
        AcceptButton = connect;
        CancelButton = cancel;
        FormClosing += (_, e) => e.Cancel = working && e.CloseReason == CloseReason.UserClosing;
        connect.Click += async (_, _) =>
        {
            if (working) return;
            working = true;
            fields.Enabled = false;
            connect.Text = "Connecting…";
            try
            {
                var input = new[] { server.Text.Trim(), code.Text.Trim(), name.Text.Trim(), folder.Text.Trim() };
                if (input.Any(value => value.Length == 0 || value.Contains('\n') || value.Contains('\r')) ||
                    !Path.IsPathFullyQualified(input[3]) || input[3].StartsWith(@"\\") ||
                    !Uri.TryCreate(input[0], UriKind.Absolute, out var url) || url.Scheme != "https" ||
                    url.UserInfo != "" || url.PathAndQuery != "/" || url.Fragment != "")
                    throw new IOException("Check the HTTPS website address, code, computer name and local folder.");
                input[3] = Directory.CreateDirectory(input[3]).FullName;
                using (new FileStream(Path.Combine(input[3], Path.GetRandomFileName()), FileMode.CreateNew,
                    FileAccess.Write, FileShare.None, 1, FileOptions.DeleteOnClose)) {}
                await PrepareSandbox();
                if (await Program.Invoke(Program.Command("ka-client.exe", "setup"), string.Join("\n", input) + "\n") != 0)
                    throw new IOException("Could not connect. Check the address and generate a new code.");
                working = false;
                DialogResult = DialogResult.OK;
            }
            catch (Exception error)
            {
                MessageBox.Show(this, error.Message, Text, MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
            finally
            {
                working = false;
                fields.Enabled = true;
                connect.Text = "Connect";
            }
        };
    }

    static Label Note(string text) => new()
    {
        Text = text, MaximumSize = new Size(480, 0), AutoSize = true,
        Margin = new Padding(3, 8, 3, 12)
    };

    async Task PrepareSandbox()
    {
        string home = Directory.CreateDirectory(Path.Combine(Program.State, "executor")).FullName;
        async Task<bool> Probe(string mode)
        {
            var info = Program.Command("codex.exe", "-c", $"windows.sandbox={mode}",
                "sandbox", "--include-managed-config", "--permission-profile", ":workspace",
                "--", Path.Combine(Environment.SystemDirectory, "cmd.exe"), "/d", "/c", "exit", "0");
            info.Environment["CODEX_HOME"] = home;
            return await Program.Invoke(info) == 0;
        }
        string mode = "mxc";
        if (!await Probe(mode))
        {
            mode = "elevated";
            if (!await Probe(mode))
            {
                if (MessageBox.Show(this, "This version of Windows needs administrator approval to set up the Codex sandbox. Windows will create restricted sandbox users and firewall rules. The client itself runs as your regular user. Continue?",
                    "Set up Auto mode", MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) != DialogResult.Yes)
                    throw new IOException("Sandbox setup cancelled. No connection was made.");
                using var identity = WindowsIdentity.GetCurrent();
                var setup = Program.Command("codex.exe", "sandbox", "setup", "--elevated",
                    "--user", identity.Name, "--codex-home", home);
                setup.UseShellExecute = true;
                setup.Verb = "runas";
                if (await Program.Invoke(setup) != 0 || !await Probe(mode))
                    throw new IOException("The Windows sandbox is unavailable. Check your system policy and try again.");
            }
        }
        File.WriteAllText(Path.Combine(Program.State, "sandbox.txt"), mode, new UTF8Encoding(false));
    }
}
