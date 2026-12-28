// Single-use capture. Only an explicit 'finish' on a live recording can
// produce a blob; cancellation, platform stop and late permission grants
// only release local resources.
export const VOICE_MAX_MS = 120_000;
export const VOICE_MAX_BYTES = 8 * 1024 * 1024;
export type DiscardReason = "cancelled" | "unavailable" | "interrupted" | "limit";
type Options = {
  current: () => boolean;
  acquire: () => Promise<MediaStream>;
  recorder: (stream: MediaStream) => MediaRecorder;
  now: () => number;
  tick: (callback: () => void) => () => void;
  recording: (seconds: number) => void;
  discarded: (why: DiscardReason) => void;
  finished: (blob: Blob, ext: string) => void;
};

function mediaType(raw: string): [string, string] | null {
  switch (raw.split(";")[0].trim().toLowerCase()) {
    case "audio/webm": return ["audio/webm", "webm"];
    case "audio/ogg": return ["audio/ogg", "ogg"];
    case "audio/mp4": return ["audio/mp4", "m4a"];
    default: return null;
  }
}

// A pagehide can precede visibilitychange. Discard the current gesture even
// while the document still reports visible; pageshow must never resume it.
export function bindVoiceNoteExit(
  doc: EventTarget & { readonly hidden: boolean }, page: EventTarget, abandon: () => void,
): () => void {
  const visibility = () => { if (doc.hidden) abandon(); };
  doc.addEventListener("visibilitychange", visibility);
  page.addEventListener("pagehide", abandon);
  return () => {
    doc.removeEventListener("visibilitychange", visibility);
    page.removeEventListener("pagehide", abandon);
  };
}

export function createVoiceNoteCapture(options: Options) {
  let phase: "idle" | "asking" | "recording" | "finishing" | "ended" = "idle";
  let stream: MediaStream | null = null, recorder: MediaRecorder | null = null;
  let chunks: Blob[] = [], size = 0, began = 0;
  let clearTick: (() => void) | undefined;
  const interrupted = () => discard("interrupted");
  function stopTracks() {
    const captured = stream;
    stream = null;
    captured?.getTracks().forEach(track => {
      track.removeEventListener("ended", interrupted);
      track.stop();
    });
  }
  function release() {
    phase = "ended";
    clearTick?.(); clearTick = undefined;
    const captured = recorder;
    recorder = null;
    if (captured) {
      captured.onstop = null; captured.ondataavailable = null; captured.onerror = null;
      try { if (captured.state !== "inactive") captured.stop(); } catch { /* release tracks regardless */ }
    }
    stopTracks();
    chunks = []; size = 0;
  }
  function discard(reason: DiscardReason = "cancelled") {
    if (phase === "ended") return;
    release();
    options.discarded(reason);
  }
  function allowed() {
    if (!options.current()) { discard("interrupted"); return false; }
    if (options.now() - began >= VOICE_MAX_MS) { discard("limit"); return false; }
    return true;
  }
  async function start() {
    if (phase !== "idle" || !options.current()) return;
    phase = "asking";
    try {
      const granted = await options.acquire();
      if (phase !== "asking" || !options.current()) {
        granted.getTracks().forEach(track => track.stop());
        discard("interrupted");
        return;
      }
      stream = granted;
      if (!stream.getAudioTracks().some(t => t.readyState === "live")) { discard("interrupted"); return; }
      stream.getTracks().forEach(track => track.addEventListener("ended", interrupted, { once: true }));
      const rec = options.recorder(stream);
      recorder = rec;
      rec.ondataavailable = event => {
        if ((phase !== "recording" && phase !== "finishing") || !allowed()) return;
        if (event.data.size > VOICE_MAX_BYTES - size) { discard("limit"); return; }
        if (event.data.size) { size += event.data.size; chunks.push(event.data); }
      };
      rec.onerror = interrupted;
      rec.onstop = () => {
        if (phase !== "finishing" || !allowed()) { discard("interrupted"); return; }
        const format = mediaType(rec.mimeType || chunks[0]?.type || "");
        if (!format || !size) { discard("unavailable"); return; }
        const blob = new Blob(chunks, { type: format[0] });
        release();
        options.finished(blob, format[1]);
      };
      began = options.now();
      phase = "recording";
      rec.start(1000);
      if (phase !== "recording") return;
      options.recording(0);
      clearTick = options.tick(() => {
        if (phase === "recording" && allowed())
          options.recording(Math.floor((options.now() - began) / 1000));
        else if (phase === "finishing") allowed();
      });
    } catch { discard("unavailable"); }
  }
  function finish() {
    if (phase !== "recording" || !allowed()) return;
    if (!recorder || recorder.state !== "recording" ||
        !stream?.getAudioTracks().some(track => track.readyState === "live")) {
      discard("interrupted"); return;
    }
    phase = "finishing";
    try {
      recorder.stop();
      // The final dataavailable and stop events are asynchronous. Keep their
      // handlers and buffered chunks, but not a live mic while waiting.
      stopTracks();
    } catch { discard("interrupted"); }
  }
  return { start, finish, discard };
}
