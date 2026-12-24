using System.Runtime.InteropServices;
using Windows.Graphics;
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX;
using Windows.Graphics.DirectX.Direct3D11;
using Windows.Graphics.Imaging;
using Windows.Storage.Streams;
using WinRT;

namespace Niyantra.Windows;

// The caller authorizes this HWND before construction and revokes it by disposing.
// Keep one pending GPU frame, one read in flight and only a thumbnail for comparison.
internal sealed class WindowFrames : IDisposable
{
    private const DirectXPixelFormat Format = DirectXPixelFormat.B8G8R8A8UIntNormalized;
    private const int BufferCount = 2;
    private const int MaxEdge = 1400;
    private const int MaxJpegBytes = 2_000_000;
    private readonly Lock sync = new();
    private readonly IDirect3DDevice device;
    private readonly GraphicsCaptureItem item;
    private readonly Direct3D11CaptureFramePool pool;
    private readonly GraphicsCaptureSession session;
    private SizeInt32 size;
    private SizeInt32? resize;
    private Direct3D11CaptureFrame? newest;
    private Task? reading;
    private CancellationTokenSource? interrupt;
    private Task? cancellation;
    private byte[]? previous;
    private bool closed;

    public WindowFrames(nint hwnd)
    {
        if (hwnd == 0 || hwnd == GetDesktopWindow() || hwnd == GetShellWindow())
            throw new ArgumentException("A single application window is required.", nameof(hwnd));
        if (!GraphicsCaptureSession.IsSupported()) throw new NotSupportedException("Capture unavailable.");
        item = CreateItem(hwnd);
        size = item.Size;
        CheckSize(size);
        device = CreateDevice();
        try
        {
            pool = Direct3D11CaptureFramePool.CreateFreeThreaded(device, Format, BufferCount, size);
            session = pool.CreateCaptureSession(item);
            // Suppress pointer-only changes. Leave the system capture border intact.
            session.IsCursorCaptureEnabled = false;
            item.Closed += OnClosed;
            pool.FrameArrived += OnFrame;
            session.StartCapture();
        }
        catch
        {
            Dispose();
            throw;
        }
    }

    private static void CheckSize(SizeInt32 value)
    {
        // WGC allocates full-size BGRA surfaces before we can downscale them.
        if (value.Width is <= 0 or > 8192 || value.Height is <= 0 or > 8192 ||
            (long)value.Width * value.Height > 4096 * 2304)
            throw new NotSupportedException("Window outside capture size limits.");
    }

    private void OnClosed(GraphicsCaptureItem _, object args) => Dispose();

    private void OnFrame(Direct3D11CaptureFramePool sender, object args)
    {
        try
        {
            lock (sync)
            {
                if (closed) return;
                var frame = sender.TryGetNextFrame();
                if (frame == null) return;
                try
                {
                    newest?.Dispose();
                    newest = null;
                    var content = frame.ContentSize;
                    if (resize == null && content.Equals(size))
                    {
                        newest = frame;
                        frame = null;
                        return;
                    }
                    // A resized frame can contain padding or clipped content. Never encode it.
                    resize = content;
                    CancelRead();
                }
                finally { frame?.Dispose(); }
                ResizeIfIdle();
            }
        }
        catch (Exception) { Dispose(); }
    }

    // Called under sync. Only recreate once every old surface has been returned.
    private void ResizeIfIdle()
    {
        if (closed || reading != null || resize is not { Width: > 0, Height: > 0 } next) return;
        try
        {
            CheckSize(next);
            pool.Recreate(device, Format, BufferCount, next);
            if (!size.Equals(next)) previous = null;
            size = next;
            resize = null;
        }
        catch (Exception) { Dispose(); }
    }

    private void CancelRead()
    {
        if (interrupt != null) cancellation ??= interrupt.CancelAsync();
    }

    public Task<byte[]?> LatestAsync(CancellationToken token)
    {
        if (token.IsCancellationRequested) return Task.FromCanceled<byte[]?>(token);
        lock (sync)
        {
            ObjectDisposedException.ThrowIf(closed, this);
            if (reading != null || newest == null) return Task.FromResult<byte[]?>(null);
            var frame = newest;
            newest = null;
            var stop = CancellationTokenSource.CreateLinkedTokenSource(token);
            interrupt = stop;
            var baseline = previous;
            // Always enter the worker, even if canceled before scheduling: it owns the frame.
            var work = Task.Run(() => ReadAsync(frame, baseline, stop, token));
            reading = work;
            return work;
        }
    }

    private async Task<byte[]?> ReadAsync(Direct3D11CaptureFrame frame, byte[]? baseline,
        CancellationTokenSource stop, CancellationToken caller)
    {
        var token = stop.Token;
        try
        {
            SoftwareBitmap bitmap;
            using (frame)
            {
                token.ThrowIfCancellationRequested();
                bitmap = await SoftwareBitmap.CreateCopyFromSurfaceAsync(frame.Surface, BitmapAlphaMode.Ignore)
                    .AsTask(token).ConfigureAwait(false);
            }
            using (bitmap)
            {
                var sample = ChangedTiles(bitmap, baseline, token);
                if (sample == null) return null;
                var jpeg = await EncodeAsync(bitmap, token).ConfigureAwait(false);
                lock (sync)
                {
                    token.ThrowIfCancellationRequested();
                    if (closed || resize != null) return null;
                    previous = sample;
                    return jpeg;
                }
            }
        }
        catch (OperationCanceledException) when (!caller.IsCancellationRequested) { return null; }
        catch (OperationCanceledException) { throw; }
        catch
        {
            Dispose();
            throw;
        }
        finally
        {
            Task? canceled;
            lock (sync)
            {
                canceled = cancellation;
                cancellation = null;
                interrupt = null;
                reading = null;
                ResizeIfIdle();
            }
            if (canceled != null) await canceled.ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
            stop.Dispose();
        }
    }

    // Average the BGRA surface directly, respecting row padding. The reference is at most
    // 128 x 128 RGB tiles, compared to the last delivered frame so small changes accumulate.
    private static unsafe byte[]? ChangedTiles(SoftwareBitmap bitmap, byte[]? baseline, CancellationToken token)
    {
        using var buffer = bitmap.LockBuffer(BitmapBufferAccessMode.Read);
        using var reference = buffer.CreateReference();
        reference.As<IMemoryBufferByteAccess>().GetBuffer(out var address, out var capacity);
        var plane = buffer.GetPlaneDescription(0);
        int width = bitmap.PixelWidth, height = bitmap.PixelHeight;
        if (bitmap.BitmapPixelFormat != BitmapPixelFormat.Bgra8 || address == 0 || plane.Stride < width * 4)
            throw new InvalidOperationException("Unexpected capture surface.");
        var pixels = new ReadOnlySpan<byte>((void*)address, checked((int)capacity)).Slice(plane.StartIndex);
        int tile = (Math.Max(width, height) + 127) / 128;
        int columns = (width + tile - 1) / tile, rows = (height + tile - 1) / tile;
        var sample = new byte[columns * rows * 3];
        // Reject low-amplitude noise and roughly a caret's worth of high-contrast change.
        int remaining = baseline?.Length == sample.Length ? Math.Min(48 * 255, width * height * 16) : 0;
        int index = 0;
        for (int top = 0; top < height; top += tile)
        {
            token.ThrowIfCancellationRequested();
            int bottom = Math.Min(top + tile, height);
            for (int left = 0; left < width; left += tile)
            {
                int right = Math.Min(left + tile, width);
                int blue = 0, green = 0, red = 0;
                for (int y = top; y < bottom; y++)
                {
                    var line = pixels.Slice(y * plane.Stride + left * 4, (right - left) * 4);
                    for (int i = 0; i < line.Length; i += 4)
                    {
                        blue += line[i];
                        green += line[i + 1];
                        red += line[i + 2];
                    }
                }
                int count = (right - left) * (bottom - top);
                sample[index] = (byte)(blue / count);
                sample[index + 1] = (byte)(green / count);
                sample[index + 2] = (byte)(red / count);
                if (remaining > 0 && baseline != null)
                {
                    int delta = 0;
                    for (int c = index; c < index + 3; c++)
                        delta = Math.Max(delta, Math.Abs(sample[c] - baseline[c]));
                    if (delta >= 8) remaining -= delta * count;
                }
                index += 3;
            }
        }
        return remaining > 0 ? null : sample;
    }

    private static async Task<byte[]> EncodeAsync(SoftwareBitmap bitmap, CancellationToken token)
    {
        int edge = Math.Max(bitmap.PixelWidth, bitmap.PixelHeight);
        for (int limit = Math.Min(MaxEdge, edge); limit > 0; limit /= 2)
        {
            token.ThrowIfCancellationRequested();
            using var stream = new InMemoryRandomAccessStream();
            var encoder = await BitmapEncoder.CreateAsync(BitmapEncoder.JpegEncoderId, stream).AsTask(token);
            encoder.SetSoftwareBitmap(bitmap);
            encoder.BitmapTransform.ScaledWidth = (uint)Math.Max(1, bitmap.PixelWidth * limit / edge);
            encoder.BitmapTransform.ScaledHeight = (uint)Math.Max(1, bitmap.PixelHeight * limit / edge);
            await encoder.FlushAsync().AsTask(token);
            if (stream.Size >= MaxJpegBytes) continue;
            using var reader = new DataReader(stream.GetInputStreamAt(0));
            var length = (uint)stream.Size;
            if (length == 0 || await reader.LoadAsync(length).AsTask(token) != length)
                throw new InvalidOperationException("Incomplete JPEG.");
            var result = new byte[length];
            reader.ReadBytes(result);
            return result;
        }
        throw new InvalidOperationException("JPEG exceeds capture limit.");
    }

    public void Dispose()
    {
        Task? pending;
        Direct3D11CaptureFrame? frame;
        lock (sync)
        {
            if (closed) return;
            closed = true;
            CancelRead();
            pending = reading;
            frame = newest;
            newest = null;
            previous = null;
        }
        // Closing WGC can drain callbacks. Never do it inside one, on the UI thread,
        // or under sync. Stop the session before waiting for a checked-out surface.
        _ = Task.Run(async () =>
        {
            Release(() => item.Closed -= OnClosed);
            if (pool != null) Release(() => pool.FrameArrived -= OnFrame);
            Release(() => frame?.Dispose());
            Release(() => session?.Dispose());
            if (pending != null) await pending.ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
            Release(() => pool?.Dispose());
            Release(device.Dispose);
        });
    }

    private static void Release(Action release)
    {
        // A lost capture can already be closed. Still release every other owner.
        try { release(); } catch (Exception) { }
    }

    [DllImport("user32.dll")]
    private static extern nint GetDesktopWindow();
    [DllImport("user32.dll")]
    private static extern nint GetShellWindow();

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("5B0D3235-4DBA-4D44-865E-8F1D0E4FD04D")]
    private interface IMemoryBufferByteAccess
    {
        void GetBuffer(out nint data, out uint capacity);
    }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("3628E81B-3CAC-4C60-B7F4-23CE0E0C3356")]
    private interface IGraphicsCaptureItemInterop
    {
        nint CreateForWindow(nint hwnd, in Guid iid);
    }

    private static GraphicsCaptureItem CreateItem(nint hwnd)
    {
        var factory = GraphicsCaptureItem.As<IGraphicsCaptureItemInterop>();
        var iid = new Guid("79C3F95B-31F7-4EC2-A464-632EF5D30760");
        var item = factory.CreateForWindow(hwnd, in iid);
        try { return GraphicsCaptureItem.FromAbi(item); }
        finally { Marshal.Release(item); }
    }

    [DllImport("d3d11.dll")]
    private static extern int D3D11CreateDevice(nint adapter, int type, nint software, uint flags, nint levels,
        uint count, uint version, out nint result, nint level, nint context);
    [DllImport("d3d11.dll")]
    private static extern int CreateDirect3D11DeviceFromDXGIDevice(nint dxgi, out nint result);

    private static IDirect3DDevice CreateDevice()
    {
        const int hardware = 1, warp = 5;
        const uint bgra = 0x20, sdk = 7;
        if (D3D11CreateDevice(0, hardware, 0, bgra, 0, 0, sdk, out var d3d, 0, 0) < 0)
            Marshal.ThrowExceptionForHR(D3D11CreateDevice(0, warp, 0, bgra, 0, 0, sdk, out d3d, 0, 0));
        nint dxgi = 0, inspectable = 0;
        try
        {
            var iid = new Guid("54EC77FA-1377-44E6-8C32-88FD5F44C84C");
            Marshal.ThrowExceptionForHR(Marshal.QueryInterface(d3d, in iid, out dxgi));
            Marshal.ThrowExceptionForHR(CreateDirect3D11DeviceFromDXGIDevice(dxgi, out inspectable));
            return MarshalInterface<IDirect3DDevice>.FromAbi(inspectable);
        }
        finally
        {
            if (inspectable != 0) Marshal.Release(inspectable);
            if (dxgi != 0) Marshal.Release(dxgi);
            Marshal.Release(d3d);
        }
    }
}
