/* Copyright (C) 2026 Sean O'Neill. SPDX-License-Identifier: AGPL-3.0-or-later. See the LICENSE file. */
/* Range Book app: Longshot Hawk video in the page.
   The app reads the camera's RTSP stream (HawkBridge.swift) and sends fragmented MP4; this plays it in a <video>
   through (Managed)MediaSource, kept at the live edge so the picture is as fresh as possible.
   RB_HAWK.start({stream:"main"|"sub", video, onstate}) returns a session: {video, stats, stop()}.
   RB_HAWK.available() says whether a Hawk answers on this Wi-Fi. */
(function () {
  "use strict";
  var H = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.rbHawk;
  var MS = window.ManagedMediaSource || window.MediaSource;
  if (!H || !MS) return;
  var cur = null, nextId = 1;

  function bytes(s) {
    if (Uint8Array.fromBase64) return Uint8Array.fromBase64(s);
    var bin = atob(s), n = bin.length, u = new Uint8Array(n);
    for (var i = 0; i < n; i++) u[i] = bin.charCodeAt(i);
    return u;
  }

  function Session(opts) {
    var s = this;
    s.id = nextId++;
    s.onstate = opts.onstate || function () {};
    var v = s.video = opts.video || document.createElement("video");
    v.muted = true; v.playsInline = true; v.autoplay = true;
    v.setAttribute("playsinline", ""); v.setAttribute("muted", "");
    v.disableRemotePlayback = true;
    s.q = []; s.sb = null; s.busy = null; s.closed = false;
    s.stats = { segs: 0, keys: 0, bytes: 0, jumps: 0, startedAt: performance.now(), firstAt: null, width: 0, height: 0, codec: "" };
    s.ms = new MS();
    s.ready = new Promise(function (res) { s.ms.addEventListener("sourceopen", function () { res(); }, { once: true }); });
    v.src = URL.createObjectURL(s.ms);
  }
  Session.prototype.pump = function () {
    var s = this;
    if (s.closed || !s.sb || s.sb.updating || !s.q.length) return;
    var job = s.q.shift();
    s.busy = job;
    try {
      if (job.remove) s.sb.remove(job.remove[0], job.remove[1]);
      else s.sb.appendBuffer(job);
    } catch (e) {
      s.busy = null;
      s.onstate("Video error: " + (e && e.message || e));
    }
  };
  // stay at the live edge: speed up a little to catch up (a jump makes the decoder wait for the next keyframe);
  // jump only when far behind
  Session.prototype.live = function () {
    var v = this.video, b = v.buffered;
    if (!b.length) return;
    var start = b.start(b.length - 1), end = b.end(b.length - 1), behind = end - v.currentTime;
    if (behind > 1.5 || v.currentTime < start) { v.currentTime = Math.max(start, end - 0.1); this.stats.jumps++; behind = 0.1; }
    var rate = behind > 0.6 ? 1.5 : behind > 0.3 ? 1.2 : behind > 0.15 ? 1.05 : 1;
    if (v.playbackRate !== rate) v.playbackRate = rate;
    if (v.paused) v.play().catch(function () {});
    // keep only the last few seconds in memory
    if (!this.pruning && v.currentTime - b.start(0) > 20) { this.pruning = true; this.q.push({ remove: [b.start(0), v.currentTime - 8] }); }
  };
  Session.prototype.init = function (codec, w, h, data) {
    var s = this;
    s.stats.codec = codec; s.stats.width = w; s.stats.height = h;
    s.ready.then(function () {
      if (s.closed) return;
      try {
        s.sb = s.ms.addSourceBuffer('video/mp4; codecs="' + codec + '"');
      } catch (e) { s.onstate("This device can't play the camera's video (" + codec + ")."); return; }
      s.sb.mode = "segments";
      s.sb.addEventListener("updateend", function () {
        if (s.busy && s.busy.remove) s.pruning = false;
        s.busy = null;
        s.live();
        s.pump();
      });
      s.q.unshift(bytes(data));
      s.pump();
    });
  };
  Session.prototype.seg = function (data, key) {
    var u = bytes(data);
    this.stats.segs++; this.stats.bytes += u.length; if (key) this.stats.keys++;
    if (this.stats.firstAt === null) this.stats.firstAt = performance.now();
    // if the player is backed up, drop waiting frames up to this keyframe
    if (key && this.sb && this.q.length > 4) this.q = this.q.filter(function (j) { return j.remove; });
    this.q.push(u);
    this.pump();
  };
  Session.prototype.stop = function () {
    if (this.closed) return;
    this.closed = true;
    H.postMessage({ op: "stop", id: this.id }).catch(function () {});
    try { if (this.ms.readyState === "open") this.ms.endOfStream(); } catch (e) {}
    try { URL.revokeObjectURL(this.video.src); } catch (e) {}
    this.video.removeAttribute("src");
    try { this.video.load(); } catch (e) {}
    if (cur === this) cur = null;
  };

  window.RB_HAWK = {
    available: function () { return H.postMessage({ op: "probe" }).then(Boolean, function () { return false; }); },
    start: function (opts) {
      opts = opts || {};
      if (cur) cur.stop();
      var s = cur = new Session(opts);
      var msg = { op: "start", id: s.id, stream: opts.stream || "main" };
      if (opts.host) msg.host = opts.host;
      H.postMessage(msg).catch(function (e) { s.onstate(String(e && e.message || e)); });
      return s;
    },
    log: function (text) { return H.postMessage({ op: "log", text: String(text) }).catch(function () {}); }
  };
  window.__rbHawk = {
    init: function (id, a) { if (cur && cur.id === id) cur.init(a[0], a[1], a[2], a[3]); },
    seg: function (id, a) { if (cur && cur.id === id) cur.seg(a[0], a[1]); },
    state: function (id, a) { if (cur && cur.id === id) cur.onstate(a[0]); },
    closed: function (id, a) { if (cur && cur.id === id) cur.onstate(a[0] ? a[0] : "The camera stream ended."); }
  };
})();
