using System.Diagnostics;
using System.IO;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media.Imaging;
using System.Windows.Threading;

namespace Niyantra.Windows;

// Explicit test mode. This fixture owns the only editable control used by the test.
internal static class SelfTest
{
    internal static int Run()
    {
        var editor = new TextBox { Margin = new Thickness(20) };
        AutomationProperties.SetAutomationId(editor, "fixture-editor");
        var window = new Window {
            Content = editor, Title = "Niyantra · Windows self-test", Width = 480, Height = 160,
            ShowActivated = false, ShowInTaskbar = false
        };
        var result = 1;
        var ui = Dispatcher.CurrentDispatcher;
        using var gate = new InputGate((_, _) => { });
        var stage = "control gate";
        window.ContentRendered += async (_, _) => {
            try
            {
                var hwnd = new WindowInteropHelper(window).Handle;
                var lease = Guid.NewGuid().ToString();
                gate.Arm(lease);
                gate.Demand(lease);
                gate.Disarm();
                try { gate.Type(lease, hwnd, "forbidden", () => true); throw new Exception("Revoked input allowed"); }
                catch (Denied ex) when (ex.Message == "revoked") { }
                if (editor.Text != "") throw new Exception("Unexpected input");
                Console.WriteLine("PASS: local input gate revoked before dispatch");
                const string expected = "Niyantra ready · नमस्ते";
                var timer = Stopwatch.StartNew();
                stage = "initializing UI Automation";
                await Task.Run(() => {
                    var root = AutomationElement.FromHandle(hwnd);
                    stage = "locating editor";
                    var field = root.FindFirst(TreeScope.Descendants,
                        new PropertyCondition(AutomationElement.AutomationIdProperty, "fixture-editor"));
                    if (field == null || Box.Of(field).Width < 10) throw new Exception("UIA fixture not found");
                    stage = "writing fixture";
                    ((ValuePattern)field.GetCurrentPattern(ValuePattern.Pattern)).SetValue(expected);
                    stage = "reading fixture";
                    if (Desktop.ReadEditor(field) != expected) throw new Exception("UIA readback mismatch");
                }).WaitAsync(TimeSpan.FromSeconds(25));
                if (editor.Text != expected) throw new Exception("Independent text check failed");
                Console.WriteLine($"PASS: Windows UI Automation discovery, Unicode write and independent readback ({timer.ElapsedMilliseconds} ms)");
                timer.Restart();
                stage = "window capture initialization";
                await Task.Run(async () => {
                    using var source = new WindowFrames(hwnd);
                    stage = "window frame";
                    using var timeout = new CancellationTokenSource(6000);
                    byte[]? frame;
                    while ((frame = await source.LatestAsync(timeout.Token)) == null) await Task.Delay(60, timeout.Token);
                    using var stream = new MemoryStream(frame);
                    var image = new JpegBitmapDecoder(stream, BitmapCreateOptions.None, BitmapCacheOption.OnLoad).Frames[0];
                    if (image.PixelWidth < 50 || image.PixelWidth > 1400 || image.PixelHeight < 20)
                        throw new Exception("Invalid fixture capture dimensions");
                }).WaitAsync(TimeSpan.FromSeconds(20));
                Console.WriteLine($"PASS: window-only capture and JPEG decode of this fixture ({timer.ElapsedMilliseconds} ms)");
                result = 0;
            }
            catch (Exception ex) { Console.Error.WriteLine($"Failed during {stage}: {ex}"); }
            finally { window.Close(); ui.BeginInvokeShutdown(DispatcherPriority.Normal); }
        };
        window.Show();
        Dispatcher.Run();
        return result;
    }
}
