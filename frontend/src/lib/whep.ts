/** Minimal WHEP (WebRTC-HTTP Egress Protocol) client for MediaMTX. */

export class WhepError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
  /** 400 from MediaMTX usually means the browser can't decode the stream's codec (e.g. H.265). */
  get codecUnsupported() {
    return this.status === 400 && /codec/i.test(this.message);
  }
  get notFound() {
    return this.status === 404;
  }
}

function waitIceGathering(pc: RTCPeerConnection, timeoutMs: number): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(done, timeoutMs);
    function done() {
      clearTimeout(t);
      pc.removeEventListener("icegatheringstatechange", check);
      resolve();
    }
    function check() {
      if (pc.iceGatheringState === "complete") done();
    }
    pc.addEventListener("icegatheringstatechange", check);
  });
}

export class WhepClient {
  private pc: RTCPeerConnection | null = null;
  private sessionUrl: string | null = null;
  private closed = false;

  constructor(
    private url: string,
    private onStream: (s: MediaStream) => void,
    private onFailure: (e: Error) => void,
  ) {}

  async start(): Promise<void> {
    const pc = new RTCPeerConnection({ bundlePolicy: "max-bundle" });
    this.pc = pc;
    pc.addTransceiver("video", { direction: "recvonly" });
    pc.addTransceiver("audio", { direction: "recvonly" });

    pc.ontrack = (ev) => {
      const stream = ev.streams[0] ?? new MediaStream([ev.track]);
      this.onStream(stream);
    };
    pc.onconnectionstatechange = () => {
      if (this.closed) return;
      if (pc.connectionState === "failed" || pc.connectionState === "disconnected") {
        this.onFailure(new Error(`WebRTC ${pc.connectionState}`));
      }
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitIceGathering(pc, 1500);
    if (this.closed) return;

    const res = await fetch(this.url, {
      method: "POST",
      headers: { "Content-Type": "application/sdp" },
      body: pc.localDescription!.sdp,
    });
    if (!res.ok) {
      let msg = res.statusText;
      try {
        const j = await res.json();
        msg = j.error ?? msg;
      } catch {
        /* not JSON */
      }
      throw new WhepError(res.status, msg);
    }
    const loc = res.headers.get("Location");
    if (loc) this.sessionUrl = new URL(loc, this.url).toString();
    const answer = await res.text();
    if (this.closed) return;
    await pc.setRemoteDescription({ type: "answer", sdp: answer });
  }

  close() {
    this.closed = true;
    if (this.sessionUrl) fetch(this.sessionUrl, { method: "DELETE" }).catch(() => {});
    this.pc?.close();
    this.pc = null;
  }
}
