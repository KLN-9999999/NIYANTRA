using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media;

namespace Niyantra.Windows;

// Only this app's fixed, per-user generic credential. No enumeration or renderer access.
internal static class Credentials
{
    private const string Target = "Niyantra/Sarvam";
    private const uint Generic = 1, LocalMachine = 2;
    private const int NotFound = 1168;
    private const int MaxBlobBytes = 2560; // CRED_MAX_CREDENTIAL_BLOB_SIZE
    private const int MaxChars = MaxBlobBytes / sizeof(char);
    private static readonly byte[] Zeros = new byte[MaxBlobBytes];

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct Credential
    {
        public uint Flags, Type;
        public string? TargetName;
        public nint Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public uint Size;
        public nint Blob;
        public uint Persist, AttributeCount;
        public nint Attributes, Alias;
        public string? UserName;
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredRead(string name, uint type, uint flags, out nint pointer);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredWrite(ref Credential credential, uint flags);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredDelete(string name, uint type, uint flags);

    [DllImport("advapi32.dll")]
    private static extern void CredFree(nint pointer);

    [DllImport("user32.dll")]
    private static extern bool IsWindow(nint hwnd);

    public static bool Exists() => TryRead(includeValue: false, out _);

    public static string Read() => TryRead(includeValue: true, out var key)
        ? key : throw new Denied("key_unavailable");

    private static bool TryRead(bool includeValue, out string key)
    {
        key = string.Empty;
        if (!CredRead(Target, Generic, 0, out var pointer)) return false;
        try
        {
            var item = Marshal.PtrToStructure<Credential>(pointer);
            if (item.Blob == 0 || item.Size is 0 or > MaxBlobBytes) return false;
            try
            {
                int length = (int)item.Size / sizeof(char);
                if (item.Size % sizeof(char) != 0 || !ValidKey(item.Blob, length)) return false;
                // Status checks must never create a managed string containing the key.
                if (includeValue) key = Marshal.PtrToStringUni(item.Blob, length);
                return true;
            }
            finally { Marshal.Copy(Zeros, 0, item.Blob, (int)item.Size); }
        }
        finally { CredFree(pointer); }
    }

    private static bool ValidKey(nint blob, int length)
    {
        if (length is <= 0 or > MaxChars) return false;
        for (int i = 0; i < length; i++)
        {
            var c = (char)Marshal.ReadInt16(blob, i * sizeof(char));
            if (char.IsControl(c) || char.IsWhiteSpace(c)) return false;
        }
        return true;
    }

    public static void Remove()
    {
        if (!CredDelete(Target, Generic, 0) && Marshal.GetLastPInvokeError() != NotFound)
            throw new Denied("key_unavailable");
    }

    public static bool Configure(nint owner)
    {
        if (owner == 0 || !IsWindow(owner)) return false;
        var content = new StackPanel { Margin = new Thickness(24) };
        var dialog = new Window {
            Title = "Niyantra · Sarvam AI", Content = content, Width = 450, SizeToContent = SizeToContent.Height,
            ShowInTaskbar = false, ResizeMode = ResizeMode.NoResize, WindowStartupLocation = WindowStartupLocation.CenterOwner,
            Background = new SolidColorBrush(Color.FromRgb(21, 24, 32)), Foreground = Brushes.White, FontSize = 14
        };
        new WindowInteropHelper(dialog).Owner = owner;
        // An extra character makes an overlong paste detectable instead of saving a truncated key.
        var key = new PasswordBox { MaxLength = MaxChars + 1, Padding = new Thickness(8), Margin = new Thickness(0, 12, 0, 6) };
        var label = new Label { Content = "_Sarvam API key", Target = key, Foreground = Brushes.White, Padding = new Thickness(0) };
        AutomationProperties.SetLabeledBy(key, label);
        const string disclosure = "Save or replace the key in Windows Credential Manager for your account on this PC.";
        var hint = new TextBlock {
            Text = disclosure,
            TextWrapping = TextWrapping.Wrap, Foreground = Brushes.LightGray, FontSize = 13
        };
        content.Children.Add(label);
        content.Children.Add(key);
        content.Children.Add(hint);
        var actions = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Right, Margin = new Thickness(0, 22, 0, 0) };
        var save = new Button { Content = "Save key", Width = 96, Height = 32, IsEnabled = false, IsDefault = true };
        actions.Children.Add(new Button { Content = "Cancel", Width = 82, IsCancel = true, Margin = new Thickness(0, 0, 8, 0) });
        actions.Children.Add(save);
        content.Children.Add(actions);
        dialog.Loaded += (_, _) => key.Focus();
        key.PasswordChanged += (_, _) => {
            using var secret = key.SecurePassword;
            save.IsEnabled = secret.Length is > 0 and <= MaxChars;
            hint.Text = secret.Length > MaxChars ? "The key is too long. Check the pasted value." : disclosure;
        };
        save.Click += (_, _) => {
            using var secret = key.SecurePassword;
            var pointer = Marshal.SecureStringToBSTR(secret);
            bool saved;
            try
            {
                if (!ValidKey(pointer, secret.Length))
                {
                    hint.Text = "Enter a key without spaces or control characters.";
                    return;
                }
                var credential = new Credential {
                    TargetName = Target, Type = Generic, Persist = LocalMachine, UserName = "Niyantra",
                    Size = checked((uint)secret.Length * sizeof(char)), Blob = pointer
                };
                saved = CredWrite(ref credential, 0);
            }
            finally { Marshal.ZeroFreeBSTR(pointer); }
            if (saved) dialog.DialogResult = true;
            else hint.Text = "Windows could not save this key. Check Credential Manager.";
        };
        try { return dialog.ShowDialog() == true; }
        finally { key.Clear(); }
    }
}
