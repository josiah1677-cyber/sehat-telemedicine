// WebRTC call client + shared call UI.
//
// Media is peer-to-peer. The server only relays SDP/ICE over short-polled HTTP,
// so the call works on hospital Wi-Fi, mobile hotspots, tunnels and single-worker
// hosts such as PythonAnywhere's free tier.

import { $, avatarStyle, clock, escapeHtml, initials, toast } from "./common.js";

const DEFAULT_ICE = [
  { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
];

// Signaling transport tuning. A long-poll (holding the request open for up to
// 25s) is efficient on a threaded server, but it blocks hosts that run the
// whole app in a single worker (for example PythonAnywhere's free tier): while
// one person's poll is open, the other person's requests cannot be served, so
// SDP offers and ICE candidates trickle through too slowly and the call stays
// on "Connecting…". Short polling keeps every request tiny, so signaling works
// there too. On Render/self-hosted servers it simply costs a few extra small
// requests per second while a call is open.
const POLL_TIMEOUT_S = 0; // 0 = return immediately; >0 = long-poll seconds
const POLL_IDLE_MS = 500; // pause between empty polls (keeps CPU use low)

export class CallSession {
  constructor(options) {
    this.appointmentId = options.appointmentId;
    this.token = options.token || "";
    this.role = options.role; // "patient" | "doctor"
    this.iceServers = options.iceServers && options.iceServers.length ? options.iceServers : DEFAULT_ICE;

    this.pc = null;
    this.localStream = null;
    this.remoteStream = null;
    this.screenTrack = null;
    this.cameraTrack = null;

    this.running = false;
    this.ended = false;
    this.cursor = 0;
    this.makingOffer = false;
    this.offeredOnce = false;
    this.pendingIce = [];
    this.micOn = true;
    this.camOn = true;
    this.connected = false;
    this.polite = options.role === "doctor";
    this.ignoreOffer = false;

    this.abort = null;
    this.pollTask = null;

    this.onLocalStream = options.onLocalStream || (() => {});
    this.onRemoteStream = options.onRemoteStream || (() => {});
    this.onStatus = options.onStatus || (() => {});
    this.onPeer = options.onPeer || (() => {});
    this.onChat = options.onChat || (() => {});
    this.onEnded = options.onEnded || (() => {});
    this.onScreenShare = options.onScreenShare || (() => {});
    this.lastError = null;
  }

  async start() {
    if (!window.RTCPeerConnection) {
      throw new Error("This browser does not support video calls. Try Chrome, Edge, Safari or Firefox.");
    }
    this.running = true;
    this.abort = new AbortController();
    // Create the peer and start signaling immediately. Media arrives
    // asynchronously: waiting for a permission prompt must never block the
    // call from connecting (the other person may already be waiting).
    this._createPeer();
    this.pollTask = this._pollLoop();
    // A doctor may be (re)joining a room where the patient already has a
    // peer connection. This asks them to re-offer with fresh ICE.
    if (this.role === "doctor") this._send("hello", {}).catch(() => {});
    this._acquireMedia();
    return this;
  }

  async _acquireMedia() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.onStatus("Camera unavailable", "reconnecting");
      return;
    }
    const audio = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    };
    const attempts = [
      { video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: "user" }, audio },
      { video: false, audio },
    ];
    let lastError = null;
    for (const constraints of attempts) {
      let pending;
      try {
        pending = navigator.mediaDevices.getUserMedia(constraints);
      } catch (err) {
        lastError = err;
        continue;
      }
      // A permission prompt the user ignores can hang forever. Give it a
      // grace period, then continue without local media (still recv-only).
      const stream = await Promise.race([
        pending.catch((err) => {
          lastError = err;
          return null;
        }),
        new Promise((resolve) => window.setTimeout(() => resolve("timeout"), 8000)),
      ]);
      if (stream && stream !== "timeout") {
        this._useLocalStream(stream);
        return;
      }
      if (stream === "timeout") {
        this._noCameraStatus();
        // If access is granted later, add the tracks and renegotiate.
        pending.then((late) => {
          if (this.running) this._useLocalStream(late);
          else late.getTracks().forEach((track) => { try { track.stop(); } catch (err) { /* ignore */ } });
        }).catch(() => {});
        return;
      }
    }
    this._noCameraStatus();
    if (lastError && lastError.name === "NotAllowedError") {
      toast("Camera and microphone are blocked. Allow access, or you can still listen in.", "error", 6000);
    }
  }

  _noCameraStatus() {
    // A slow or blocked permission prompt must not hide the fact that the
    // peer connection itself is already up.
    if (!this.connected) this.onStatus("Joining without camera", "reconnecting");
  }

  _useLocalStream(stream) {
    if (!stream) return;
    this.localStream = stream;
    this.cameraTrack = stream.getVideoTracks()[0] || null;
    this.camOn = Boolean(this.cameraTrack);
    this.onLocalStream(stream);
    if (this.connected) this.onStatus("Connected", "connected");
    if (!this.pc) return;
    for (const track of stream.getTracks()) {
      const transceiver = this.pc.getTransceivers().find(
        (item) => item.receiver && item.receiver.track && item.receiver.track.kind === track.kind,
      );
      if (transceiver) {
        transceiver.sender.replaceTrack(track).catch(() => {});
        transceiver.direction = "sendrecv";
      } else {
        try { this.pc.addTrack(track, stream); } catch (err) { /* ignore */ }
      }
    }
  }

  _createPeer() {
    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      iceCandidatePoolSize: 2,
    });
    this.pc = pc;

    if (this.localStream) {
      this.localStream.getTracks().forEach((track) => {
        pc.addTrack(track, this.localStream);
      });
    } else {
      pc.addTransceiver("audio", { direction: "recvonly" });
      pc.addTransceiver("video", { direction: "recvonly" });
    }

    pc.ontrack = (event) => {
      const stream = event.streams && event.streams[0]
        ? event.streams[0]
        : new MediaStream([event.track]);
      this.remoteStream = stream;
      this.onRemoteStream(stream);
    };

    pc.onicecandidate = (event) => {
      if (!event.candidate) return;
      const candidate = event.candidate.toJSON ? event.candidate.toJSON() : event.candidate;
      this._send("ice", { candidate }).catch(() => {});
    };

    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      this.connected = state === "connected";
      if (state === "connected") {
        this.onStatus("Connected", "connected");
      } else if (state === "connecting" || state === "new") {
        this.onStatus("Connecting…", "");
      } else if (state === "disconnected") {
        this.onStatus("Reconnecting…", "reconnecting");
      } else if (state === "failed") {
        this.onStatus("Connection lost", "reconnecting");
        if (this.running) {
          try { pc.restartIce(); } catch (err) { /* older browsers */ }
          this._makeOffer().catch(() => {});
        }
      }
    };

    pc.onnegotiationneeded = () => {
      if (!this.running) return;
      // The patient opens negotiation. Either side may re-offer once the call
      // is connected (for example when camera access is granted late).
      if (this.role !== "patient" && !this.connected) return;
      this._makeOffer().catch(() => {});
    };

    // If the initial negotiation event never fires (rare), nudge it.
    window.setTimeout(() => {
      if (!this.running || this.role !== "patient" || this.offeredOnce) return;
      if (this.pc && this.pc.signalingState === "stable" && !this.pc.remoteDescription) {
        this._makeOffer().catch(() => {});
      }
    }, 1500);
  }

  async _makeOffer() {
    if (!this.pc || this.makingOffer || this.ignoreOffer || this.pc.signalingState !== "stable") return;
    this.makingOffer = true;
    try {
      const offer = await this.pc.createOffer();
      if (this.pc.signalingState !== "stable") return;
      await this.pc.setLocalDescription(offer);
      this.offeredOnce = true;
      await this._send("offer", {
        type: this.pc.localDescription.type,
        sdp: this.pc.localDescription.sdp,
      });
    } catch (err) {
      this.lastError = `offer: ${err && err.message ? err.message : err}`;
      console.warn("Could not create the call offer", err);
    } finally {
      this.makingOffer = false;
    }
  }

  async _pollLoop() {
    while (this.running) {
      let res;
      try {
        const params = new URLSearchParams({
          since: String(this.cursor),
          timeout: String(POLL_TIMEOUT_S),
        });
        if (this.token) params.set("token", this.token);
        const response = await fetch(
          `/api/appointments/${encodeURIComponent(this.appointmentId)}/signal?${params}`,
          { signal: this.abort.signal, credentials: "same-origin" },
        );
        if (response.status === 401 || response.status === 403) {
          this._finish("forbidden", "This consultation is no longer available.");
          return;
        }
        if (!response.ok) throw new Error(`signal ${response.status}`);
        res = await response.json();
      } catch (err) {
        if (!this.running || err.name === "AbortError") return;
        await new Promise((resolve) => window.setTimeout(resolve, 1500));
        continue;
      }

      this.cursor = res.cursor || this.cursor;
      this.onPeer(res.peers || {});

      for (const message of res.messages || []) {
        await this._handle(message);
        if (!this.running) return;
      }

      if (res.status === "completed" || res.status === "cancelled") {
        this._finish("completed", "This consultation has ended.");
        return;
      }

      if (!(res.messages || []).length && this.running) {
        await new Promise((resolve) => window.setTimeout(resolve, POLL_IDLE_MS));
      }
    }
  }

  async _handle(message) {
    const pc = this.pc;
    if (!pc) return;
    try {
      if (message.kind === "hello") {
        if (this.role === "patient") {
          try { pc.restartIce(); } catch (err) { /* older browsers */ }
          this._makeOffer().catch(() => {});
        }
      } else if (message.kind === "offer") {
        const collision = pc.signalingState !== "stable" || this.makingOffer;
        this.ignoreOffer = !this.polite && collision;
        if (this.ignoreOffer) return;
        if (collision) {
          await Promise.all([
            pc.setLocalDescription({ type: "rollback" }),
            pc.setRemoteDescription({ type: "offer", sdp: message.payload.sdp }),
          ]);
        } else {
          await pc.setRemoteDescription({ type: "offer", sdp: message.payload.sdp });
        }
        await this._flushIce();
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        await this._send("answer", {
          type: pc.localDescription.type,
          sdp: pc.localDescription.sdp,
        });
      } else if (message.kind === "answer") {
        if (pc.signalingState !== "have-local-offer") return;
        await pc.setRemoteDescription({ type: "answer", sdp: message.payload.sdp });
        await this._flushIce();
      } else if (message.kind === "ice") {
        await this._addIce(message.payload.candidate);
      } else if (message.kind === "chat") {
        const text = (message.payload && message.payload.text) || "";
        if (text) this.onChat({ text, at: message.payload.at, from: message.from });
      } else if (message.kind === "bye") {
        const payload = message.payload || {};
        if (payload.reason === "completed") {
          this._finish("completed", payload.message || "The consultation is complete.");
        } else {
          this._finish("peer", "The other person left the call.");
        }
      } else if (message.kind === "system" && message.payload && message.payload.state === "completed") {
        this._finish("completed", "The consultation is complete.");
      }
    } catch (err) {
      this.lastError = `handle ${message.kind}: ${err && err.message ? err.message : err}`;
      console.warn("Signaling message failed", message.kind, err);
    }
  }

  async _addIce(candidate) {
    if (!candidate) return;
    if (!this.pc || !this.pc.remoteDescription) {
      this.pendingIce.push(candidate);
      return;
    }
    try {
      await this.pc.addIceCandidate(candidate);
    } catch (err) {
      /* stale candidates after a reconnect are safe to ignore */
    }
  }

  async _flushIce() {
    const pending = this.pendingIce;
    this.pendingIce = [];
    for (const candidate of pending) {
      try {
        await this.pc.addIceCandidate(candidate);
      } catch (err) {
        /* ignore */
      }
    }
  }

  async _send(kind, payload) {
    const body = { token: this.token, kind, payload };
    const response = await fetch(
      `/api/appointments/${encodeURIComponent(this.appointmentId)}/signal`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    if (!response.ok) {
      if (response.status === 403 || response.status === 409) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || "The consultation is not active");
      }
      throw new Error(`Signal failed (${response.status})`);
    }
  }

  sendChat(text) {
    const clean = String(text || "").trim().slice(0, 2000);
    if (!clean) return false;
    this._send("chat", { text: clean }).catch((err) => {
      toast(err.message || "Could not send message", "error");
    });
    return true;
  }

  toggleMic() {
    if (!this.localStream) return null;
    this.micOn = !this.micOn;
    this.localStream.getAudioTracks().forEach((track) => { track.enabled = this.micOn; });
    return this.micOn;
  }

  toggleCam() {
    if (!this.cameraTrack) return null;
    this.camOn = !this.camOn;
    this.cameraTrack.enabled = this.camOn;
    return this.camOn;
  }

  async toggleScreen() {
    if (this.screenTrack) {
      this.stopScreen();
      return false;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
      toast("Screen sharing is not supported in this browser", "error");
      return null;
    }
    try {
      const display = await navigator.mediaDevices.getDisplayMedia({ video: true });
      const track = display.getVideoTracks()[0];
      const sender = this.pc.getSenders().find((item) => item.track && item.track.kind === "video");
      if (!sender) {
        track.stop();
        toast("Screen sharing is unavailable without a camera track", "error");
        return null;
      }
      await sender.replaceTrack(track);
      this.screenTrack = track;
      this.onScreenShare(display);
      track.onended = () => this.stopScreen();
      return true;
    } catch (err) {
      if (err.name !== "NotAllowedError") toast("Could not start screen sharing", "error");
      return null;
    }
  }

  stopScreen() {
    if (!this.screenTrack) return;
    const sender = this.pc && this.pc.getSenders().find((item) => item.track && item.track.kind === "video");
    if (sender && this.cameraTrack) {
      sender.replaceTrack(this.cameraTrack).catch(() => {});
    }
    this.screenTrack.stop();
    this.screenTrack = null;
    this.onScreenShare(null);
    if (this.cameraTrack) this.cameraTrack.enabled = this.camOn;
  }

  async quality() {
    if (!this.pc) return null;
    try {
      const stats = await this.pc.getStats();
      let received = 0;
      let lost = 0;
      stats.forEach((report) => {
        if (report.type === "inbound-rtp" && !report.isRemote) {
          received += report.packetsReceived || 0;
          lost += report.packetsLost || 0;
        }
      });
      if (!received) return "unknown";
      const rate = lost / (received + lost);
      return rate < 0.02 ? "good" : rate < 0.08 ? "weak" : "bad";
    } catch (err) {
      return null;
    }
  }

  hangup(reason = "local", message = "You left the call.") {
    if (this.ended) return;
    this._send("bye", { reason, message }).catch(() => {});
    this._finish(reason, message);
  }

  destroy() {
    this.running = false;
    this._cleanup();
  }

  _finish(reason, message) {
    if (this.ended) return;
    this.ended = true;
    this.running = false;
    this._cleanup();
    this.onEnded({ reason, message });
  }

  _cleanup() {
    if (this.abort) {
      try { this.abort.abort(); } catch (err) { /* ignore */ }
      this.abort = null;
    }
    if (this.pc) {
      try { this.pc.close(); } catch (err) { /* ignore */ }
      this.pc = null;
    }
    if (this.screenTrack) {
      try { this.screenTrack.stop(); } catch (err) { /* ignore */ }
      this.screenTrack = null;
    }
    if (this.localStream) {
      this.localStream.getTracks().forEach((track) => {
        try { track.stop(); } catch (err) { /* ignore */ }
      });
      this.localStream = null;
    }
  }
}

/* --------------------------------------------------------------------------
   Shared call UI: wires a call stage to a CallSession.
   -------------------------------------------------------------------------- */

export function mountCallUi(root, session, options = {}) {
  const $in = (selector) => $(selector, root);
  const videos = $in(".call-videos");
  const remote = $in("[data-call-remote]");
  const local = $in("[data-call-local]");
  const statusEl = $in("[data-call-status]");
  const timerEl = $in("[data-call-timer]");
  const placeholderText = $in("[data-call-placeholder-text]");
  const placeholderAvatar = $in("[data-call-placeholder-avatar]");
  const qualityEl = $in("[data-call-quality]");
  const qualityText = $in("[data-call-quality-text]");
  const ended = $in("[data-call-ended]");
  const endedTitle = $in("[data-call-ended-title]");
  const endedText = $in("[data-call-ended-text]");
  const chatPanel = $in("[data-chat-panel]");
  const chatMessages = $in("[data-chat-messages]");
  const chatForm = $in("[data-chat-form]");
  const chatInput = $in("[data-chat-input]");
  const nameEl = $in("[data-call-name]");
  const specEl = $in("[data-call-spec]");
  const avatarEl = $in("[data-call-avatar]");

  if (options.peerName) {
    nameEl.textContent = options.peerName;
    placeholderText.textContent = options.placeholderText || "Waiting for the other person…";
  }
  if (options.peerSpec) specEl.textContent = options.peerSpec;

  const peerInitials = initials(options.peerName || "Doctor");
  const peerStyle = options.avatarStyle || avatarStyle(options.peerName || "Doctor");
  if (avatarEl) {
    avatarEl.textContent = peerInitials;
    avatarEl.setAttribute("style", peerStyle);
  }
  if (placeholderAvatar) {
    placeholderAvatar.textContent = peerInitials;
    placeholderAvatar.setAttribute("style", peerStyle);
  }

  let seconds = 0;
  const startedAt = Date.now();
  const timer = window.setInterval(() => {
    seconds = Math.floor((Date.now() - startedAt) / 1000);
    timerEl.textContent = clock(seconds);
  }, 1000);

  // ?debug=1 writes live WebRTC state to the stage's data attribute so it can
  // be inspected from the browser console without a build step.
  let debugTimer = null;
  if (new URLSearchParams(location.search).has("debug")) {
    debugTimer = window.setInterval(() => {
      const pc = session.pc;
      root.dataset.callDebug = JSON.stringify({
        role: session.role,
        running: session.running,
        offered: session.offeredOnce,
        cursor: session.cursor,
        signaling: pc ? pc.signalingState : null,
        connection: pc ? pc.connectionState : null,
        ice: pc ? pc.iceConnectionState : null,
        hasLocal: Boolean(session.localStream),
        hasRemote: Boolean(session.remoteStream),
        lastError: session.lastError,
      });
    }, 1000);
  }

  const qualityTimer = window.setInterval(async () => {
    const level = await session.quality();
    if (!level || level === "unknown") return;
    qualityEl.hidden = false;
    qualityEl.classList.toggle("weak", level === "weak");
    qualityEl.classList.toggle("bad", level === "bad");
    qualityText.textContent = level === "good" ? "Good connection" : level === "weak" ? "Weak connection" : "Poor connection";
  }, 7000);

  session.onLocalStream = (stream) => {
    local.srcObject = stream;
    videos.classList.toggle("no-local", !stream || !stream.getVideoTracks().length);
    const micBtn = root.querySelector('[data-action="mic"]');
    if (micBtn) micBtn.classList.toggle("off", !session.micOn);
  };

  session.onRemoteStream = (stream) => {
    remote.srcObject = stream;
    videos.classList.add("has-remote");
    session.onStatus("Connected", "connected");
  };

  session.onStatus = (text, state) => {
    statusEl.textContent = text;
    statusEl.className = `call-status ${state || ""}`.trim();
  };

  session.onEnded = ({ reason, message }) => {
    window.clearInterval(timer);
    window.clearInterval(qualityTimer);
    if (debugTimer) window.clearInterval(debugTimer);
    root.classList.add("ended");
    ended.hidden = false;
    endedTitle.textContent = reason === "completed" ? "Consultation complete" : "Call ended";
    endedText.textContent = message || "";
    if (chatPanel) chatPanel.hidden = true;
    if (options.onEnded) options.onEnded({ reason, message, seconds });
  };

  const micBtn = $in('[data-action="mic"]');
  const camBtn = $in('[data-action="cam"]');
  const screenBtn = $in('[data-action="screen"]');
  const chatBtn = $in('[data-action="chat"]');
  const endBtn = $in('[data-action="end"]');

  const setIcon = (button, id) => {
    const use = button.querySelector("use");
    if (use) use.setAttribute("href", `#${id}`);
  };

  if (micBtn) {
    micBtn.addEventListener("click", () => {
      const on = session.toggleMic();
      if (on === null) return toast("No microphone is connected", "error");
      micBtn.classList.toggle("off", !on);
      setIcon(micBtn, on ? "i-mic" : "i-mic-off");
      micBtn.querySelector("span").textContent = on ? "Mute" : "Unmute";
    });
  }

  if (camBtn) {
    camBtn.addEventListener("click", () => {
      const on = session.toggleCam();
      if (on === null) return toast("No camera is connected", "error");
      camBtn.classList.toggle("off", !on);
      setIcon(camBtn, on ? "i-cam" : "i-cam-off");
      camBtn.querySelector("span").textContent = on ? "Camera" : "Camera off";
    });
  }

  if (screenBtn) {
    screenBtn.addEventListener("click", async () => {
      const sharing = await session.toggleScreen();
      if (sharing === null) return;
      screenBtn.classList.toggle("off", !sharing);
      screenBtn.querySelector("span").textContent = sharing ? "Stop" : "Share";
    });
  }

  session.onScreenShare = (stream) => {
    if (stream) {
      local.srcObject = stream;
      videos.classList.remove("no-local");
      if (screenBtn) {
        screenBtn.classList.add("off");
        screenBtn.querySelector("span").textContent = "Stop";
      }
    } else {
      local.srcObject = session.localStream;
      if (screenBtn) {
        screenBtn.classList.remove("off");
        screenBtn.querySelector("span").textContent = "Share";
      }
    }
  };

  const toggleChat = (open) => {
    if (!chatPanel) return;
    const shouldOpen = open === undefined ? chatPanel.hidden : open;
    chatPanel.hidden = !shouldOpen;
    if (shouldOpen) chatInput.focus();
  };

  if (chatBtn) chatBtn.addEventListener("click", () => toggleChat());
  $in("[data-chat-close]")?.addEventListener("click", () => toggleChat(false));

  const addChat = (text, who) => {
    const node = document.createElement("div");
    node.className = `chat-msg ${who}`;
    node.innerHTML = `${escapeHtml(text)}<span class="meta">${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>`;
    chatMessages.appendChild(node);
    chatMessages.scrollTop = chatMessages.scrollHeight;
  };

  session.onChat = ({ text }) => addChat(text, "them");

  if (chatForm) {
    chatForm.addEventListener("submit", (event) => {
      event.preventDefault();
      const text = chatInput.value.trim();
      if (!text) return;
      if (session.sendChat(text)) {
        addChat(text, "me");
        chatInput.value = "";
      }
    });
  }

  if (endBtn) {
    endBtn.addEventListener("click", async () => {
      if (endBtn.disabled) return;
      endBtn.disabled = true;
      if (options.onHangup) {
        try { await options.onHangup(); } catch (err) { /* end locally anyway */ }
      }
      session.hangup("completed", "The consultation is complete.");
    });
  }

  const closeBtn = $in("[data-call-close]");
  if (closeBtn) {
    closeBtn.addEventListener("click", () => {
      if (options.onClose) options.onClose();
    });
  }

  return {
    destroy() {
      window.clearInterval(timer);
      window.clearInterval(qualityTimer);
      if (debugTimer) window.clearInterval(debugTimer);
      session.destroy();
    },
    seconds: () => seconds,
  };
}
