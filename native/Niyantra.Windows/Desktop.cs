using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Automation;

namespace Niyantra.Windows;

internal record Box(int X, int Y, int Width, int Height)
{
    public static Box Of(AutomationElement element)
    {
        var r = element.Current.BoundingRectangle;
        if (r.IsEmpty || r.Width < 1 || r.Height < 1) throw new Denied("target_changed");
        return new((int)r.Left, (int)r.Top, (int)r.Width, (int)r.Height);
    }
}

internal record Control(string Id, string Role, string Name, bool Enabled, Box Bounds);
internal record Observation(string App, string Target, Box Bounds, Control[] Controls, string? Display);
internal record Target(nint Hwnd, string App, string Id);

internal sealed class Desktop(InputGate gate, string lease, string[] apps, bool control)
{
    private static readonly Dictionary<string, string> Launchers = new() {
        ["notepad"] = "notepad.exe", ["calculator"] = "calc.exe", ["paint"] = "mspaint.exe"
    };
    private static readonly HashSet<string> CalculatorKeys = [
        "clearButton", "plusButton", "minusButton", "multiplyButton", "equalButton",
        "num0Button", "num1Button", "num2Button", "num3Button", "num4Button",
        "num5Button", "num6Button", "num7Button", "num8Button", "num9Button"
    ];
    private static readonly string WindowsApps = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "WindowsApps");
    private (string Target, string Editor)? blankNote;

    [DllImport("user32.dll")]
    private static extern bool EnumChildWindows(nint parent, Win32.WindowCallback callback, nint data);

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(nint hwnd);

    private static string? Identity(int pid)
    {
        try
        {
            using var process = Process.GetProcessById(pid);
            var executable = process.MainModule?.FileName;
            if (executable == null) return null;
            var name = Path.GetFileName(executable).ToLowerInvariant();
            if (Path.GetDirectoryName(executable)!.Equals(Environment.SystemDirectory, StringComparison.OrdinalIgnoreCase))
                return name switch { "notepad.exe" => "notepad", "mspaint.exe" => "paint", "applicationframehost.exe" => "frame", _ => null };
            if (!executable.StartsWith(WindowsApps + "\\", StringComparison.OrdinalIgnoreCase)) return null;
            var package = Path.GetRelativePath(WindowsApps, executable).Split('\\')[0];
            if (!package.EndsWith("__8wekyb3d8bbwe", StringComparison.OrdinalIgnoreCase)) return null;
            return name switch {
                "notepad.exe" when package.StartsWith("Microsoft.WindowsNotepad_", StringComparison.OrdinalIgnoreCase) => "notepad",
                "calculatorapp.exe" when package.StartsWith("Microsoft.WindowsCalculator_", StringComparison.OrdinalIgnoreCase) => "calculator",
                "mspaint.exe" when package.StartsWith("Microsoft.Paint_", StringComparison.OrdinalIgnoreCase) => "paint",
                _ => null
            };
        }
        catch (Exception ex) when (ex is ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception) { return null; }
    }

    private static Target? Resolve(nint hwnd)
    {
        if (hwnd == 0 || !Win32.IsWindowVisible(hwnd) || Win32.IsIconic(hwnd)) return null;
        Win32.GetWindowThreadProcessId(hwnd, out var pid);
        var app = Identity(pid);
        if (app == "frame")
        {
            app = null;
            EnumChildWindows(hwnd, (child, _) => {
                Win32.GetWindowThreadProcessId(child, out var childPid);
                if (pid == childPid || Identity(childPid) != "calculator") return true;
                app = "calculator";
                pid = childPid;
                return false;
            }, 0);
        }
        if (app == null) return null;
        var className = new StringBuilder(128);
        Win32.GetClassName(hwnd, className, className.Capacity);
        if (className.ToString() == "#32770" || (app == "notepad" && className.ToString() != "Notepad")) return null;
        return new(hwnd, app, $"{pid}-{hwnd}");
    }

    internal Target? Current()
    {
        gate.Demand(lease);
        var t = Resolve(Win32.GetForegroundWindow());
        return t != null && apps.Contains(t.App) ? t : null;
    }

    internal Target Require(string target, string? app = null)
    {
        var t = Current();
        if (t == null || t.Id != target || (app != null && t.App != app)) throw new Denied("target_changed");
        return t;
    }

    private void CheckControl(string app)
    {
        gate.Demand(lease);
        if (!control || !apps.Contains(app) || !Launchers.ContainsKey(app)) throw new Denied("not_permitted");
    }

    private static AutomationElement Root(nint hwnd)
    {
        var root = AutomationElement.FromHandle(hwnd);
        var modal = root.FindFirst(TreeScope.Children, new PropertyCondition(WindowPattern.IsModalProperty, true));
        if (modal != null || !root.Current.IsEnabled) throw new Denied("dialog_present");
        return root;
    }

    private static AutomationElement? FindEditor(AutomationElement root)
    {
        var candidates = root.FindAll(TreeScope.Descendants, new OrCondition(
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Document),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit)));
        var visible = candidates.Cast<AutomationElement>()
            .Where(e => e.Current.IsEnabled && !e.Current.IsOffscreen && !e.Current.IsPassword &&
                e.Current.ClassName is "Edit" or "RichEditD2DPT" or "RichEditD2D" or "RICHEDIT50W")
            .ToArray();
        return visible.Length == 1 ? visible[0] : null;
    }

    internal static string ReadEditor(AutomationElement editor)
    {
        if (editor.Current.IsPassword) throw new Denied("not_permitted");
        string value;
        if (editor.TryGetCurrentPattern(TextPattern.Pattern, out var text))
            value = ((TextPattern)text).DocumentRange.GetText(2048);
        else if (editor.TryGetCurrentPattern(ValuePattern.Pattern, out var v))
            value = ((ValuePattern)v).Current.Value;
        else throw new Denied("readback_unavailable");
        // RichEdit can expose its final paragraph marker even for an empty document.
        if (value.EndsWith('\r')) value = value[..^1];
        return value.Replace("\r\n", "\n").Replace('\r', '\n');
    }

    private static string EditorId(AutomationElement editor) => string.Join('.', editor.GetRuntimeId());

    private static AutomationElement? ById(AutomationElement root, string id) =>
        root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.AutomationIdProperty, id));

    internal Observation? Observe()
    {
        var t = Current();
        if (t == null) return null;
        var root = Root(t.Hwnd);
        var controls = new List<Control>();
        string? display = null;
        if (t.App == "notepad" && FindEditor(root) is { } editor)
            controls.Add(new("editor", "document", "Notepad editor", true, Box.Of(editor)));
        if (t.App == "calculator")
        {
            display = ById(root, "CalculatorResults")?.Current.Name;
            if (display?.Length > 128) display = null;
        }
        // Never expose document contents, input values or arbitrary window titles.
        var buttons = root.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button));
        foreach (AutomationElement button in buttons)
        {
            if (controls.Count >= 48) break;
            var item = button.Current;
            if (item.IsOffscreen || item.IsPassword || item.BoundingRectangle.IsEmpty ||
                item.AutomationId.Length is 0 or > 80 || item.Name.Length is 0 or > 80) continue;
            if (t.App == "calculator" && !CalculatorKeys.Contains(item.AutomationId)) continue;
            if (item.BoundingRectangle.Width < 1 || item.BoundingRectangle.Height < 1) continue;
            controls.Add(new(item.AutomationId, "button", item.Name, item.IsEnabled, Box.Of(button)));
        }
        Require(t.Id);
        return new(t.App, t.Id, Box.Of(root), controls.ToArray(), display);
    }

    internal void Launch(string app)
    {
        CheckControl(app);
        using var process = Process.Start(new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, Launchers[app])) {
            UseShellExecute = false, WorkingDirectory = Environment.SystemDirectory
        });
        if (process == null) throw new Denied("launch_failed");
    }

    internal void Focus(string app)
    {
        CheckControl(app);
        var matches = new List<nint>();
        Win32.EnumWindows((hwnd, _) => {
            if (Resolve(hwnd)?.App == app) matches.Add(hwnd);
            return matches.Count < 2;
        }, 0);
        if (matches.Count != 1 || Resolve(matches[0])?.App != app) throw new Denied("ambiguous_window");
        gate.Demand(lease);
        if (!SetForegroundWindow(matches[0])) throw new Denied("target_changed");
    }

    internal Target CaptureTarget(string id)
    {
        var target = Require(id);
        var root = Root(target.Hwnd);
        if (root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.IsPasswordProperty, true)) != null)
            throw new Denied("not_permitted");
        return Require(id);
    }

    internal async Task<Observation> NewNote()
    {
        CheckControl("notepad");
        blankNote = null;
        // A blank existing document might be backed by a file. Only grant a write if a
        // new window (or, on tabbed Notepad, a new document control) can be proven.
        var old = new Dictionary<nint, string?>();
        Win32.EnumWindows((hwnd, _) => {
            var kind = new StringBuilder(64);
            Win32.GetClassName(hwnd, kind, kind.Capacity);
            if (kind.ToString() == "Notepad") old[hwnd] = null;
            return true;
        }, 0);
        foreach (var hwnd in old.Keys.ToArray())
        {
            gate.Demand(lease);
            if (Resolve(hwnd)?.App != "notepad") continue;
            if (FindEditor(Root(hwnd)) is { } existing) old[hwnd] = EditorId(existing);
        }
        Launch("notepad");
        var until = Environment.TickCount64 + 6500;
        while (Environment.TickCount64 < until)
        {
            await Task.Delay(120);
            if (Current() is not { App: "notepad" } t) continue;
            var editor = FindEditor(Root(t.Hwnd));
            if (editor == null) continue;
            var id = EditorId(editor);
            if (old.TryGetValue(t.Hwnd, out var before) && (before == null || before == id)) continue;
            if (ReadEditor(editor) != "") continue;
            var snapshot = Observe();
            if (snapshot?.Target != t.Id) throw new Denied("target_changed");
            blankNote = (t.Id, id);
            return snapshot;
        }
        throw new Denied("fresh_editor_required");
    }

    internal void WriteNote(string target, string text)
    {
        CheckControl("notepad");
        var permission = blankNote;
        blankNote = null;
        if (text.Length is 0 or > 1000 || text.Any(ch => char.IsControl(ch) && ch != '\n'))
            throw new Denied("invalid_text");
        var t = Require(target, "notepad");
        var editor = FindEditor(Root(t.Hwnd)) ?? throw new Denied("editor_missing");
        if (permission != (target, EditorId(editor)) || ReadEditor(editor) != "") throw new Denied("fresh_editor_required");
        Require(target);
        if (editor.TryGetCurrentPattern(ValuePattern.Pattern, out var value) && !((ValuePattern)value).Current.IsReadOnly)
        {
            gate.Demand(lease);
            ((ValuePattern)value).SetValue(text.Replace("\n", "\r\n"));
            return;
        }
        editor.SetFocus();
        gate.Type(lease, t.Hwnd, text, () => editor.Current.HasKeyboardFocus);
    }

    internal bool VerifyNote(string target, string expected)
    {
        var t = Require(target, "notepad");
        var editor = FindEditor(Root(t.Hwnd)) ?? throw new Denied("editor_missing");
        var matches = ReadEditor(editor) == expected;
        Require(target);
        return matches;
    }

    internal void Press(string target, string id)
    {
        CheckControl("calculator");
        if (!CalculatorKeys.Contains(id)) throw new Denied("not_permitted");
        var t = Require(target, "calculator");
        var root = Root(t.Hwnd);
        var key = ById(root, id);
        if (key == null || key.Current.ControlType != ControlType.Button || !key.Current.IsEnabled ||
            key.Current.IsOffscreen || key.Current.IsPassword) throw new Denied("key_missing");
        var box = Box.Of(key);
        var canInvoke = key.TryGetCurrentPattern(InvokePattern.Pattern, out var pattern);
        Require(target);
        if (canInvoke) ((InvokePattern)pattern).Invoke();
        else gate.Click(lease, t.Hwnd, box.X + box.Width / 2, box.Y + box.Height / 2);
    }
}
