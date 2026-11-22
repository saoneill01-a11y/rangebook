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
  // a line in the app's Longshot notes (Documents/hawk-test.log)
  function L(t) { try { H.postMessage({ op: "log", text: "page: " + t }).catch(function () {}); } catch (e) {} }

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
    v.addEventListener("error", function () { var e = v.error; L("video error " + (e ? e.code + " " + (e.message || "") : "")); });
    s.ms = new MS();
    s.ready = new Promise(function (res) { s.ms.addEventListener("sourceopen", function () { res(); }, { once: true }); });
    // hand the player the MediaSource itself, not a blob: address. A Range Book server's security rules (CSP) don't
    // list blob: for video, so a blob: address is refused at once (error 4, seen on 2.47.54); the object isn't a URL,
    // so it isn't checked. Older systems without it get the blob: address.
    s.obj = false;
    if ("srcObject" in v) { try { v.srcObject = s.ms; s.obj = true; } catch (e) {} }
    if (!s.obj) v.src = URL.createObjectURL(s.ms);
    L("player: " + (s.obj ? "srcObject" : "blob"));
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
      L("append: " + (e && e.name) + " " + (e && e.message || e));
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
      } catch (e) { L("addSourceBuffer " + codec + ": " + (e && e.message || e)); s.onstate("This device can't play the camera's video (" + codec + ")."); return; }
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
    if (this.obj) { try { this.video.srcObject = null; } catch (e) {} }
    else { try { URL.revokeObjectURL(this.video.src); } catch (e) {} }
    this.video.removeAttribute("src");
    try { this.video.load(); } catch (e) {}
    if (cur === this) cur = null;
  };

  window.RB_HAWK = {
    available: function () { return H.postMessage({ op: "probe" }).then(Boolean, function () { return false; }); },
    // join the Hawk's Wi-Fi (iOS asks once); true once the camera answers. Rejects with a plain message if it can't.
    join: function () { return H.postMessage({ op: "join" }).then(function (ok) { here = !!ok; return !!ok; }); },
    // forget the Hawk's Wi-Fi, so the device goes back to its usual network (and syncs)
    leave: function () { here = false; return H.postMessage({ op: "leave" }).then(function () { return true; }, function () { return false; }); },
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
  /* ----- the Hawk as a camera, for Live target -----
     navigator.mediaDevices lists "Longshot" (deviceId "rb-hawk") while a Hawk answers on this Wi-Fi, and
     getUserMedia for that device gives a normal camera stream: the Hawk's video drawn into a canvas and captured.
     So Live target (and its remote view, which sends the stream on) treats it like any other lens. */
  var HAWK_ID = "rb-hawk", here = false, lastProbe = 0;
  function probe() {
    lastProbe = Date.now();
    return window.RB_HAWK.available().then(function (ok) { here = ok; return ok; });
  }
  probe();
  setInterval(function () { if (document.visibilityState === "visible") probe(); }, 15000);
  document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible") probe(); });

  function wantsHawk(c) {
    var v = c && c.video;
    if (!v || typeof v !== "object") return false;
    var d = v.deviceId;
    if (d && typeof d === "object") d = d.exact || d.ideal;
    if (Array.isArray(d)) d = d[0];
    return d === HAWK_ID;
  }

  // the Longshot sends its picture to one device at a time: a phone still connected in the Longshot app gets it, not us
  var TIP = "The Longshot camera didn't send a picture. It sends it to only one device at a time: close the Longshot app " +
            "on your phone (or turn off that phone's Wi-Fi), then try again. Also check the camera is on and close by.";
  function hawkStream(which) {
    return new Promise(function (resolve, reject) {
      var v = document.createElement("video");
      v.style.cssText = "position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none;z-index:-1";
      document.body.appendChild(v);
      var cv = document.createElement("canvas"), cx = null, stream = null, stopped = false, sess = null, retry = null;
      var done = false, timer = setTimeout(function () { fail(TIP); }, 12000);
      function fail(msg) {
        if (done) return; done = true; clearTimeout(timer);
        L("no picture: " + msg + " (segments " + (sess ? sess.stats.segs : 0) + ", video " + v.videoWidth + "x" + v.videoHeight + ", ready " + v.readyState + ", buffered " + v.buffered.length + ", paused " + v.paused + ")");
        cleanup();
        var e = new DOMException(msg, "NotReadableError"); reject(e);
      }
      function cleanup() {
        stopped = true; clearTimeout(retry);
        if (sess) sess.stop();
        v.remove();
      }
      function open() {
        sess = window.RB_HAWK.start({ stream: which, video: v, onstate: function (t) {
          // the stream dropped (out of Wi-Fi range, camera off): try again in a moment; Live target restarts if it stays frozen
          L("state: " + t);
          if (/ended|Lost|closed|Couldn't/i.test(t) && !stopped) { clearTimeout(retry); retry = setTimeout(function () { if (!stopped) open(); }, 2000); }
        } });
      }
      function draw() {
        if (stopped) return;
        if (v.videoWidth) {
          if (cv.width !== v.videoWidth || cv.height !== v.videoHeight) { cv.width = v.videoWidth; cv.height = v.videoHeight; }
          if (!cx) cx = cv.getContext("2d");
          cx.drawImage(v, 0, 0);
          if (!stream) {
            stream = cv.captureStream();
            var tr = stream.getVideoTracks()[0], realStop = tr.stop.bind(tr);
            tr.stop = function () { cleanup(); realStop(); };
            var realSettings = tr.getSettings ? tr.getSettings.bind(tr) : function () { return {}; };
            tr.getSettings = function () { return Object.assign({}, realSettings(), { deviceId: HAWK_ID, groupId: HAWK_ID, width: cv.width, height: cv.height, frameRate: 24 }); };
            try { Object.defineProperty(tr, "label", { value: "Longshot" }); } catch (e) {}
            done = true; clearTimeout(timer); L("picture " + cv.width + "x" + cv.height); resolve(stream);
          }
        }
        if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(draw); else requestAnimationFrame(draw);
      }
      open();
      if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(draw); else requestAnimationFrame(draw);
    });
  }

  var md = navigator.mediaDevices;
  if (md && md.enumerateDevices && md.getUserMedia) {
    var realEnum = md.enumerateDevices.bind(md), realGUM = md.getUserMedia.bind(md);
    md.enumerateDevices = function () {
      var check = Date.now() - lastProbe > 5000 ? probe() : Promise.resolve(here);
      return Promise.all([realEnum(), check]).then(function (r) {
        var list = Array.prototype.slice.call(r[0]);
        if (r[1]) list.push({ deviceId: HAWK_ID, groupId: HAWK_ID, kind: "videoinput", label: "Longshot",
                              toJSON: function () { return { deviceId: HAWK_ID, groupId: HAWK_ID, kind: "videoinput", label: "Longshot" }; } });
        return list;
      });
    };
    md.getUserMedia = function (c) {
      if (!wantsHawk(c)) return realGUM(c);
      return probe().then(function (ok) {
        L("getUserMedia: camera " + (ok ? "found" : "not found"));
        if (!ok) throw new DOMException("The Longshot camera isn't on this Wi-Fi.", "NotFoundError");
        return hawkStream("main");
      }).then(function (s) {
        if (!c.audio) return s;
        return realGUM({ audio: c.audio }).then(function (a) { a.getAudioTracks().forEach(function (t) { s.addTrack(t); }); return s; });
      });
    };
  }

  window.__rbHawk = {
    init: function (id, a) { if (cur && cur.id === id) cur.init(a[0], a[1], a[2], a[3]); },
    seg: function (id, a) { if (cur && cur.id === id) cur.seg(a[0], a[1]); },
    state: function (id, a) { if (cur && cur.id === id) cur.onstate(a[0]); },
    closed: function (id, a) { if (cur && cur.id === id) cur.onstate(a[0] ? a[0] : "The camera stream ended."); }
  };
})();
