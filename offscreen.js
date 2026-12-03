let audioCtx = null;

async function playSingleChime(volume) {
  const Ctx = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!Ctx) return;
  if (!audioCtx) {
    audioCtx = new Ctx();
  }
  if (audioCtx.state === "suspended") {
    await audioCtx.resume();
  }

  const now = audioCtx.currentTime;
  const vol = Math.max(0.05, Math.min(1.0, Number(volume ?? 0.7))) * 0.35;
  const notes = [
    { freq: 880, start: 0, dur: 0.14 },
    { freq: 1174.66, start: 0.15, dur: 0.24 },
  ];

  for (const note of notes) {
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(note.freq, now + note.start);
    gain.gain.setValueAtTime(0.0001, now + note.start);
    gain.gain.exponentialRampToValueAtTime(vol, now + note.start + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + note.start + note.dur);
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start(now + note.start);
    osc.stop(now + note.start + note.dur + 0.02);
  }

  return new Promise((resolve) => setTimeout(resolve, 430));
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== "PLAY_CHIME") return false;
  const repeat = Math.max(1, Math.min(5, Number(message.repeat ?? 2)));
  const volume = Number(message.volume ?? 0.7);

  (async () => {
    for (let i = 0; i < repeat; i += 1) {
      if (i > 0) {
        await new Promise((r) => setTimeout(r, 220));
      }
      await playSingleChime(volume);
    }
    sendResponse({ ok: true });
  })().catch((err) => {
    sendResponse({ ok: false, error: String(err) });
  });
  return true;
});
