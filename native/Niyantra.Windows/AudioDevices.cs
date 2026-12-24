using NAudio.CoreAudioApi;
using NAudio.Wave;

namespace Niyantra.Windows;

internal sealed class AudioDevices : IDisposable
{
    private const int CaptureChunkBytes = 16_000 * sizeof(short) * 40 / 1000;
    private static volatile string[]? microphoneIds;
    private readonly Lock captureGate = new();
    private readonly Lock playbackGate = new();
    private volatile bool disposed;
    private Recording? recording;
    private WaveOutEvent? player;
    private SpeechBuffer? buffer;

    public static string[] Microphones()
    {
        using var devices = new MMDeviceEnumerator();
        var active = devices.EnumerateAudioEndPoints(DataFlow.Capture, DeviceState.Active);
        var names = new string[active.Count];
        var ids = new string[names.Length];
        for (int i = 0; i < names.Length; i++)
        {
            using var device = active[i];
            names[i] = device.FriendlyName;
            ids[i] = device.ID;
        }
        // A hot unplug must not silently select the next endpoint at the same index.
        microphoneIds = ids;
        return names;
    }

    private static MMDevice SelectMicrophone(int index)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(index, -1);
        using var devices = new MMDeviceEnumerator();
        if (index == -1) return devices.GetDefaultAudioEndpoint(DataFlow.Capture, Role.Multimedia);
        if (microphoneIds is null) Microphones();
        var ids = microphoneIds!;
        ArgumentOutOfRangeException.ThrowIfGreaterThanOrEqual(index, ids.Length);
        return devices.GetDevice(ids[index]);
    }

    private sealed class VoiceCapture(MMDevice endpoint) : WasapiCapture(endpoint, true, 40)
    {
        // Ask the shared Windows audio engine to downmix and resample the endpoint.
        protected override AudioClientStreamFlags GetAudioClientStreamFlags() =>
            base.GetAudioClientStreamFlags() | AudioClientStreamFlags.AutoConvertPcm | AudioClientStreamFlags.SrcDefaultQuality;
    }

    private sealed record Recording(VoiceCapture Source, Action<byte[]> Send, Action Lost);

    public void Start(int deviceIndex, Action<byte[]> onPcm, Action onUnexpectedStop)
    {
        ArgumentNullException.ThrowIfNull(onPcm);
        ArgumentNullException.ThrowIfNull(onUnexpectedStop);
        lock (captureGate)
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            if (recording != null) throw new InvalidOperationException("Already recording.");

            using var endpoint = SelectMicrophone(deviceIndex);
            var input = new VoiceCapture(endpoint) {
                ShareMode = AudioClientShareMode.Shared, WaveFormat = new WaveFormat(16_000, 16, 1)
            };
            recording = new Recording(input, onPcm, onUnexpectedStop);
            input.DataAvailable += Captured;
            input.RecordingStopped += RecordingStopped;
            try { input.StartRecording(); }
            catch
            {
                Detach(input);
                input.Dispose();
                throw;
            }
        }
    }

    private void Captured(object? sender, WaveInEventArgs args)
    {
        var pcm = args.Buffer.AsSpan(0, args.BytesRecorded);
        if (pcm.Length % sizeof(short) != 0) throw new InvalidOperationException("Incomplete capture sample.");
        while (!pcm.IsEmpty)
        {
            int count = Math.Min(CaptureChunkBytes, pcm.Length);
            // Serialize delivery with revocation, never with speaker interruption.
            lock (captureGate)
            {
                if (disposed || recording is not { } current || current.Source != sender) return;
                current.Send(pcm[..count].ToArray()); // WASAPI reuses its input buffer.
            }
            pcm = pcm[count..];
        }
    }

    private void Detach(VoiceCapture input)
    {
        recording = null;
        input.DataAvailable -= Captured;
        input.RecordingStopped -= RecordingStopped;
    }

    private void RecordingStopped(object? sender, StoppedEventArgs args)
    {
        lock (captureGate)
        {
            if (recording is not { } current || current.Source != sender) return;
            Detach(current.Source);
            try { current.Source.Dispose(); }
            finally { if (!disposed) current.Lost(); }
        }
    }

    public void Stop()
    {
        bool fromCallback = captureGate.IsHeldByCurrentThread;
        VoiceCapture input;
        lock (captureGate)
        {
            if (recording is null) return;
            input = recording.Source;
            Detach(input);
        }
        // Dispose joins the capture thread. Never join it under the gate or from onPcm.
        if (fromCallback)
        {
            input.RecordingStopped += static (sender, _) => ((VoiceCapture)sender!).Dispose();
            input.StopRecording();
            return;
        }
        try { input.StopRecording(); }
        finally { input.Dispose(); }
    }

    public void Play(byte[] pcm)
    {
        ArgumentNullException.ThrowIfNull(pcm);
        if (pcm.Length == 0 || pcm.Length % sizeof(short) != 0)
            throw new ArgumentException("Expected complete 16-bit samples.", nameof(pcm));
        lock (playbackGate)
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            if (player != null)
            {
                if (player.PlaybackState != PlaybackState.Playing)
                {
                    Silence();
                    throw new InvalidOperationException("Playback stopped unexpectedly.");
                }
                buffer!.Enqueue(pcm);
                return;
            }

            var source = new SpeechBuffer();
            source.Enqueue(pcm);
            var output = new WaveOutEvent { DeviceNumber = -1, DesiredLatency = 60, NumberOfBuffers = 3 };
            try
            {
                output.Init(source);
                output.Play();
            }
            catch { output.Dispose(); throw; }
            buffer = source;
            player = output;
        }
    }

    public void Silence()
    {
        lock (playbackGate)
        {
            if (player is not { } output) return;
            player = null;
            buffer!.Clear();
            buffer = null;
            try { output.Stop(); } // Reset already-submitted device buffers too.
            finally { output.Dispose(); }
        }
    }

    public void Dispose()
    {
        disposed = true;
        try { Silence(); }
        finally { Stop(); }
    }

    // Bound an entire speech response without allocating ten minutes of audio for every prompt.
    private sealed class SpeechBuffer : IWaveProvider
    {
        private const int MaxBytes = 600 * 24_000 * sizeof(short);
        private const int MaxChunks = 60_000;
        private readonly Lock gate = new();
        private readonly Queue<byte[]> chunks = new();
        private int headOffset, buffered;

        public WaveFormat WaveFormat { get; } = new(24_000, 16, 1);

        public void Enqueue(byte[] pcm)
        {
            lock (gate)
            {
                // Reject the whole packet before touching any queued samples.
                if (pcm.Length > MaxBytes - buffered || chunks.Count >= MaxChunks)
                    throw new InvalidOperationException("Playback queue is full.");
                chunks.Enqueue((byte[])pcm.Clone());
                buffered += pcm.Length;
            }
        }

        public int Read(byte[] buffer, int offset, int count)
        {
            var destination = buffer.AsSpan(offset, count);
            lock (gate)
            {
                while (!destination.IsEmpty && chunks.TryPeek(out var head))
                {
                    int n = Math.Min(head.Length - headOffset, destination.Length);
                    head.AsSpan(headOffset, n).CopyTo(destination);
                    buffered -= n;
                    destination = destination[n..];
                    headOffset += n;
                    if (headOffset != head.Length) continue;
                    chunks.Dequeue();
                    headOffset = 0;
                }
            }
            // Network gaps are not end-of-stream; keep the device running until Silence().
            destination.Clear();
            return count;
        }

        public void Clear()
        {
            lock (gate)
            {
                chunks.Clear();
                headOffset = buffered = 0;
            }
        }
    }
}
