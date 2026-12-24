using System.Text;
using System.Text.Json;
using System.Threading.Channels;
using System.Windows.Threading;

namespace Niyantra.Windows;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        Win32.SetProcessDpiAwarenessContext(-4);
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);
        if (args is ["--self-test"]) return SelfTest.Run();
        if (args.Length != 0 || !Console.IsInputRedirected || !Console.IsOutputRedirected) return 2;
        var dispatcher = Dispatcher.CurrentDispatcher;
        using var host = new Host(dispatcher);
        _ = Task.Run(host.Read);
        Dispatcher.Run();
        return 0;
    }
}

// The only transport is the anonymous stdio pair inherited from the Electron parent.
// Keep disarm and audio control independent of potentially slow automation providers.
internal sealed class Host : IDisposable
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private readonly Channel<object> outgoing = Channel.CreateBounded<object>(256);
    private readonly Dispatcher dispatcher;
    private readonly InputGate gate;
    private readonly AudioDevices audio = new();
    private readonly SemaphoreSlim desktopQueue = new(1, 1);
    private readonly Lock frameLock = new();
    private WindowFrames? frames;
    private string? frameTarget;
    private Session? session;
    private volatile bool listening;
    private volatile bool configuring;
    private record Session(string Lease, Desktop Desktop, bool Capture);

    internal Host(Dispatcher dispatcher)
    {
        this.dispatcher = dispatcher;
        gate = new InputGate((kind, lease) => {
            Send(new { kind, lease });
            if (kind is "takeover" or "emergency") _ = Task.Run(EndFrames);
        });
    }

    private void Send(object value)
    {
        // Losing the supervision channel must never leave automation running.
        if (!outgoing.Writer.TryWrite(value)) Environment.Exit(3);
    }

    private async Task Write()
    {
        try
        {
            await foreach (var item in outgoing.Reader.ReadAllAsync())
                await Console.Out.WriteLineAsync(JsonSerializer.Serialize(item, Json));
        }
        catch (Exception) { Environment.Exit(3); }
    }

    internal async Task Read()
    {
        _ = Task.Run(Write);
        try
        {
            while (await Console.In.ReadLineAsync() is { Length: <= 262144 } line)
            {
                using var message = JsonDocument.Parse(line, new JsonDocumentOptions { MaxDepth = 8 });
                var root = message.RootElement;
                var id = root.GetProperty("id").GetInt32();
                var op = root.GetProperty("op").GetString()!;
                var data = root.GetProperty("data").Clone();
                // Start commands in pipe order. All dispatch permits are checked again on the worker.
                if (op is "arm" or "pause" or "stop")
                    await Reply(id, () => dispatcher.InvokeAsync(() => Control(op, data), DispatcherPriority.Send).Task);
                else
                    _ = Reply(id, () => Run(op, data));
            }
        }
        finally
        {
            await dispatcher.InvokeAsync(() => { gate.Disarm(); dispatcher.BeginInvokeShutdown(DispatcherPriority.Send); });
        }
    }

    private async Task Reply(int id, Func<Task<object?>> run)
    {
        try { Send(new { id, value = await run() }); }
        catch (Denied failure) { Send(new { id, error = failure.Message }); }
        catch (OperationCanceledException) { Send(new { id, error = "revoked" }); }
        catch (Exception) { Send(new { id, error = "operation_failed" }); }
    }

    private object? Control(string op, JsonElement args)
    {
        gate.Disarm(op == "pause");
        Volatile.Write(ref session, null);
        EndFrames();
        if (op == "arm")
        {
            if (configuring) throw new Denied("credential_dialog_open");
            var lease = args.GetProperty("lease").GetString()!;
            var apps = args.GetProperty("apps").Deserialize<string[]>() ?? [];
            var desktop = new Desktop(gate, lease, apps, args.GetProperty("control").GetBoolean());
            gate.Arm(lease);
            Volatile.Write(ref session, new Session(lease, desktop, args.GetProperty("capture").GetBoolean()));
        }
        return true;
    }

    private async Task<object?> Run(string op, JsonElement data)
    {
        string Field(string key) => data.GetProperty(key).GetString() ?? throw new Denied("missing_value");
        switch (op)
        {
            case "hello": return new { protocol = 1, configured = Credentials.Exists() };
            case "configure":
                return await dispatcher.InvokeAsync(() => {
                    if (session != null || listening || configuring) throw new Denied("session_active");
                    configuring = true;
                    try { return Credentials.Configure((nint)long.Parse(Field("owner"))); }
                    finally { configuring = false; }
                });
            case "forget":
                if (session != null || listening || configuring) throw new Denied("session_active");
                Credentials.Remove();
                return true;
            case "credential":
                if (configuring) throw new Denied("credential_dialog_open");
                return Credentials.Read();
            case "microphones": return AudioDevices.Microphones();
            case "micStart":
                if (configuring || listening) throw new Denied("session_active");
                audio.Start(data.GetProperty("index").GetInt32(),
                    pcm => Send(new { kind = "audio", pcm = Convert.ToBase64String(pcm) }),
                    () => { listening = false; Send(new { kind = "micLost" }); });
                listening = true;
                return true;
            case "micStop": listening = false; audio.Stop(); return true;
            case "play": audio.Play(Convert.FromBase64String(Field("pcm"))); return true;
            case "silence": audio.Silence(); return true;
        }

        var current = Volatile.Read(ref session);
        if (current == null || current.Lease != Field("lease")) throw new Denied("revoked");
        if (!await desktopQueue.WaitAsync(3000)) throw new Denied("desktop_busy");
        try
        {
            return await Task.Run<object?>(async () => {
                gate.Demand(current.Lease);
                var desktop = current.Desktop;
                switch (op)
                {
                    case "check": return true;
                    case "observe": return desktop.Observe();
                    case "launch": desktop.Launch(Field("app")); return true;
                    case "focus": desktop.Focus(Field("app")); return true;
                    case "newNote": return await desktop.NewNote();
                    case "writeNote": desktop.WriteNote(Field("target"), Field("text")); return true;
                    case "verifyNote": return desktop.VerifyNote(Field("target"), Field("text"));
                    case "press": desktop.Press(Field("target"), Field("key")); return true;
                    case "frame": return await Frame(current, Field("target"));
                    case "endFrames": EndFrames(); return true;
                    default: throw new Denied("unknown_operation");
                }
            });
        }
        finally { desktopQueue.Release(); }
    }

    private async Task<string?> Frame(Session current, string id)
    {
        if (!current.Capture) throw new Denied("not_permitted");
        var target = current.Desktop.CaptureTarget(id);
        WindowFrames source;
        lock (frameLock)
        {
            gate.Demand(current.Lease);
            if (id != frameTarget)
            {
                EndFrames();
                frames = new WindowFrames(target.Hwnd);
                frameTarget = id;
            }
            source = frames!;
        }
        using var deadline = new CancellationTokenSource(1800);
        var jpeg = await source.LatestAsync(deadline.Token);
        current.Desktop.CaptureTarget(id);
        return jpeg == null ? null : Convert.ToBase64String(jpeg);
    }

    private void EndFrames()
    {
        lock (frameLock)
        {
            frames?.Dispose();
            frames = null;
            frameTarget = null;
        }
    }

    public void Dispose()
    {
        gate.Dispose();
        audio.Dispose();
        EndFrames();
        outgoing.Writer.TryComplete();
    }
}
