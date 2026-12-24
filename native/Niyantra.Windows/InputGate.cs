using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;

namespace Niyantra.Windows;

internal sealed class Denied(string reason) : Exception(reason);

// Hooks run on the STA dispatcher, separate from the potentially blocked UIA worker.
// They never suppress user input. No key values, pointer locations or text are logged.
internal sealed class InputGate : IDisposable
{
    private readonly Win32.InputHook keyboard, mouse;
    private readonly Win32.EventHook focus;
    private readonly Action<string, string> notify;
    private readonly nuint marker = (nuint)RandomNumberGenerator.GetInt32(1, int.MaxValue);
    private nint keyboardHandle, mouseHandle, focusHandle;
    private string? active;
    private string? watching;
    private bool escapeHeld;
    private long previousEscape;

    internal InputGate(Action<string, string> notify)
    {
        this.notify = notify;
        keyboard = OnKey;
        mouse = OnMouse;
        focus = (_, _, _, _, _, _, _) => {
            if (Volatile.Read(ref active) is string lease) notify("focus", lease);
        };
    }

    internal void Arm(string lease)
    {
        if (!Guid.TryParseExact(lease, "D", out _)) throw new Denied("invalid_lease");
        Disarm();
        var module = Win32.GetModuleHandle(null);
        keyboardHandle = Win32.SetWindowsHookEx(13, keyboard, module, 0);
        mouseHandle = Win32.SetWindowsHookEx(14, mouse, module, 0);
        focusHandle = Win32.SetWinEventHook(3, 3, 0, focus, 0, 0, 2);
        if (keyboardHandle == 0 || mouseHandle == 0 || focusHandle == 0)
        {
            Disarm();
            throw new Denied("monitor_unavailable");
        }
        watching = lease;
        Volatile.Write(ref active, lease);
    }

    internal void Disarm(bool keepEmergency = false)
    {
        Interlocked.Exchange(ref active, null);
        if (mouseHandle != 0) Win32.UnhookWindowsHookEx(mouseHandle);
        if (focusHandle != 0) Win32.UnhookWinEvent(focusHandle);
        mouseHandle = focusHandle = 0;
        if (keepEmergency) return;
        if (keyboardHandle != 0) Win32.UnhookWindowsHookEx(keyboardHandle);
        keyboardHandle = 0;
        watching = null;
        previousEscape = 0;
        escapeHeld = false;
    }

    internal void Demand(string lease)
    {
        if (lease != Volatile.Read(ref active)) throw new Denied("revoked");
        var desktop = Win32.OpenInputDesktop(0, false, 1);
        if (desktop == 0) throw new Denied("desktop_unavailable");
        Win32.CloseDesktop(desktop);
    }

    private void Takeover()
    {
        var lease = Interlocked.Exchange(ref active, null);
        if (lease != null) notify("takeover", lease);
    }

    private nint OnKey(int code, nint message, nint data)
    {
        if (code >= 0 && !OwnInput(data, 8, 0x10, 16))
        {
            var down = message == 0x100 || message == 0x104;
            if (Marshal.ReadInt32(data) == 0x1b)
            {
                var now = Environment.TickCount64;
                if (down && !escapeHeld)
                {
                    if (previousEscape > 0 && now - previousEscape <= 650 && watching is string lease)
                    {
                        Interlocked.Exchange(ref active, null);
                        notify("emergency", lease);
                    }
                    previousEscape = now;
                }
                escapeHeld = down;
            }
            if (down) Takeover();
        }
        return Win32.CallNextHookEx(0, code, message, data);
    }

    private nint OnMouse(int code, nint message, nint data)
    {
        if (code >= 0 && !OwnInput(data, 12, 1, 24)) Takeover();
        return Win32.CallNextHookEx(0, code, message, data);
    }

    private bool OwnInput(nint data, int flags, int injected, int extra)
        => (Marshal.ReadInt32(data, flags) & injected) != 0 && (nuint)Marshal.ReadIntPtr(data, extra) == marker;

    private void Inject(string lease, nint expected, Win32.Input[] input)
    {
        Demand(lease);
        if (Win32.GetForegroundWindow() != expected) throw new Denied("target_changed");
        if (new[] { 0x10, 0x11, 0x12, 0x5b, 0x5c, 1, 2 }.Any(k => Win32.GetAsyncKeyState(k) < 0))
            throw new Denied("input_busy");
        if (lease != Volatile.Read(ref active)) throw new Denied("revoked");
        var sent = Win32.SendInput((uint)input.Length, input, Marshal.SizeOf<Win32.Input>());
        if (sent == input.Length) return;
        // Never replay a partially submitted batch. Release only an agent-held input.
        if (sent > 0 && sent < input.Length && (input[sent - 1].MouseFlags == 2 ||
            (input[sent - 1].Type == 1 && (input[sent - 1].KeyFlags & 2) == 0)))
            Win32.SendInput(1, [input[sent]], Marshal.SizeOf<Win32.Input>());
        throw new Denied("input_uncertain");
    }

    // Only called for a newly opened, independently identified, blank Notepad editor.
    internal void Type(string lease, nint hwnd, string text, Func<bool> editorFocused)
    {
        foreach (var rune in text.EnumerateRunes())
        {
            if (!editorFocused()) throw new Denied("target_changed");
            var batch = new List<Win32.Input>(4);
            foreach (var ch in rune.ToString())
            {
                var input = new Win32.Input { Type = 1, Scan = ch, KeyFlags = 4, KeyMarker = marker };
                if (ch == '\n') { input.Scan = 0; input.Vk = 13; input.KeyFlags = 0; }
                batch.Add(input);
                input.KeyFlags |= 2;
                batch.Add(input);
            }
            Inject(lease, hwnd, batch.ToArray());
        }
    }

    // Only a fallback for a re-resolved Calculator key without the UIA Invoke pattern.
    internal void Click(string lease, nint hwnd, int x, int y)
    {
        var point = new Win32.Point(x, y);
        if (Win32.GetAncestor(Win32.WindowFromPoint(point), 2) != hwnd) throw new Denied("target_changed");
        var width = Win32.GetSystemMetrics(78);
        var height = Win32.GetSystemMetrics(79);
        var dx = x - Win32.GetSystemMetrics(76);
        var dy = y - Win32.GetSystemMetrics(77);
        if (dx < 0 || dy < 0 || dx >= width || dy >= height) throw new Denied("invalid_point");
        Inject(lease, hwnd, [
            new() { X = (int)((dx + 0.5) * 65536 / width), Y = (int)((dy + 0.5) * 65536 / height),
                    MouseFlags = 0xc001, MouseMarker = marker },
            new() { MouseFlags = 2, MouseMarker = marker },
            new() { MouseFlags = 4, MouseMarker = marker }
        ]);
    }

    public void Dispose() => Disarm();
}
