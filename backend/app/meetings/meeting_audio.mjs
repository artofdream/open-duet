// Observe Meet's own streams. Never open a second microphone or override
// browser permissions. No audio graph is created before the verified notice.
export function registerAudio() {
  if (location.origin !== "https://meet.google.com" || window !== window.top) return;
  const tracks = new Set();
  const connections = new Set();
  const PeerConnection = window.RTCPeerConnection;
  if (!PeerConnection) return;
  window.RTCPeerConnection = new Proxy(PeerConnection, {
    construct(target, args, newTarget) {
      const pc = Reflect.construct(target, args, newTarget);
      connections.add(pc);
      pc.addEventListener("connectionstatechange", () => {
        if (pc.connectionState === "closed") connections.delete(pc);
      });
      pc.addEventListener("track", ({ track }) => {
        if (track.kind === "audio") {
          tracks.add(track);
          track.addEventListener("ended", () => tracks.delete(track), { once: true });
        }
      });
      return pc;
    },
  });

  window.openDotsStartAudio = async () => {
    const audio = new AudioContext({ sampleRate: 16000 });
    const mixer = audio.createGain();
    const processor = audio.createScriptProcessor(4096, 1, 1);
    const silence = audio.createGain();
    silence.gain.value = 0;
    mixer.connect(processor);
    processor.connect(silence).connect(audio.destination);
    const nodes = new Map();
    function connectTracks() {
      const available = new Set(tracks);
      for (const pc of connections) {
        for (const { track } of pc.getSenders()) {
          if (track?.kind === "audio" && track.readyState === "live" && track.enabled) available.add(track);
        }
      }
      for (const element of document.querySelectorAll("audio, video")) {
        if (!element.paused && !element.muted && element.srcObject instanceof MediaStream) {
          for (const track of element.srcObject.getAudioTracks()) {
            if (track.readyState === "live") available.add(track);
          }
        }
      }
      for (const [track, node] of nodes) {
        if (!available.has(track)) {
          node.disconnect();
          nodes.delete(track);
        }
      }
      for (const track of available) {
        if (!nodes.has(track)) {
          const node = audio.createMediaStreamSource(new MediaStream([track]));
          node.connect(mixer);
          nodes.set(track, node);
        }
      }
    }
    const frames = [];
    let busy = false;
    let trailingSilence = 0;
    let fault = null;
    async function flush() {
      if (!frames.length || busy) return;
      busy = true;
      const batch = frames.splice(0);
      try {
        const pcm = new Int16Array(batch.length * 4096);
        batch.forEach((frame, i) => pcm.set(frame, i * 4096));
        await window.openDotsAudio(Array.from(pcm));
      } catch (error) {
        fault = String(error);
      } finally {
        busy = false;
      }
    }
    const scan = setInterval(connectTracks, 200);
    processor.onaudioprocess = (event) => {
      const frame = event.inputBuffer.getChannelData(0);
      const voiced = frame.some((value) => Math.abs(value) > 0.008);
      if (!voiced && !frames.length) return;
      trailingSilence = voiced ? 0 : trailingSilence + 1;
      frames.push(Int16Array.from(frame, (value) => Math.round(Math.max(-1, Math.min(1, value)) * 32767)));
      if (frames.length >= 32 || trailingSilence >= 3) void flush();
      if (frames.length >= 64) fault = "Audio transcription is not keeping up.";
    };
    connectTracks();
    await audio.resume();
    if (audio.state !== "running") {
      clearInterval(scan);
      processor.onaudioprocess = null;
      await audio.close();
      throw new Error("Chrome blocked Google Meet audio capture. Restart the Browser workspace and try again.");
    }
    window.openDotsAudioFault = () => fault;
    window.openDotsStopAudio = async () => {
      clearInterval(scan);
      processor.onaudioprocess = null;
      while (busy) await new Promise((resolve) => setTimeout(resolve, 50));
      await flush();
      await audio.close();
    };
  };
}
