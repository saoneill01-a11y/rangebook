/* Copyright (C) 2026 Sean O'Neill. SPDX-License-Identifier: AGPL-3.0-or-later. See the LICENSE file. */
/* Range Book app: Live target's remote camera over a direct link between two devices (PeerLink.swift).
   The page's remote calls (/api/remote: a phone on the scope pushing its picture and state, an iPad watching and sending
   taps) go through RB_PEER.fetch(method, url, body) when the app offers it. Sessions made on this device are kept here,
   with the same rules as the server's (server.js, "Live target remote"), and also on the server whenever it answers
   (a "twin"), so a device with signal but out of reach of the link (a phone downrange on cellular) still works as before.
   A device watching a session uses the direct link while it's up, the server twin when it isn't. Nothing is saved here.
   RB_PEER.frame(id, seq) gives the address of the latest picture; RB_PEER.via(id) says "direct" or "server";
   RB_PEER.peers() lists the linked devices. */
(function () {
  "use strict";
  var H = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.rbPeer;
  if (!H) return;
  function L(t) { try { H.postMessage({ op: "log", text: t }).catch(function () {}); } catch (e) {} }
  var now = function () { return Date.now(); };
  var sleep = function (ms, v) { return new Promise(function (r) { setTimeout(function () { r(v); }, ms); }); };
  var uuid = function () {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) { var r = Math.random() * 16 | 0; return (c === "x" ? r : (r & 3 | 8)).toString(16); });
  };
  function err(msg, status) { var e = new Error(msg); e.status = status; return e; }
  // the server, the same way the page asks it
  function SF(method, url, body) {
    return fetch(url, { method: method, credentials: "same-origin", headers: { "Content-Type": "application/json", "X-Requested-With": "rangebook" },
                        body: body === undefined ? undefined : JSON.stringify(body) })
      .then(function (r) { return r.ok ? r.json() : r.json().catch(function () { return {}; }).then(function (j) { throw err(j.error || "error " + r.status, r.status); }); });
  }
  var srvOK = function () { return !window.__rbNet || window.__rbNet.get(); };
  var devName = function () { var u = navigator.userAgent; return /iPhone/.test(u) ? "iPhone" : /iPad/.test(u) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.platform)) ? "iPad" : "device"; };

  /* ----- the link ----- */
  var peers = {}, on = false, onAt = 0, lastUse = 0, rpcN = 1, pend = {};
  function start() {
    lastUse = now();
    if (on) return;
    if (window.RB_UID == null) return;   // not signed in (yet)
    on = true; onAt = now();
    H.postMessage({ op: "start", acct: location.host + "|" + window.RB_UID, name: devName() }).then(function (list) {
      (list || []).forEach(function (p) { up([p.t, p.n]); });
    }, function (e) { on = false; L("start: " + (e && e.message || e)); });
  }
  // the link runs while Live target's remote is in use, and stops 15 minutes after (its radio can slow a camera's Wi-Fi)
  setInterval(function () { if (on && now() - lastUse > 900000) { on = false; peers = {}; H.postMessage({ op: "stop" }).catch(function () {}); } }, 60000);
  var linked = function () { return Object.keys(peers).filter(function (t) { return peers[t].up; }); };
  function up(a) { peers[a[0]] = { up: true, name: a[1] || "device" }; L("linked " + a[1]); }
  function down(a) {
    if (peers[a[0]]) peers[a[0]].up = false;
    Object.keys(pend).forEach(function (n) { if (pend[n].to === a[0]) { pend[n].no(err("The link to the other device dropped.", 0)); delete pend[n]; } });
  }
  function send(to, obj) { return H.postMessage({ op: "send", to: to, data: JSON.stringify(obj) }); }
  // a request to the other device, answered by its own page (serve, below)
  function rpc(to, m, u, b, ms) {
    var n = rpcN++;
    return new Promise(function (ok, no) {
      var t = setTimeout(function () { delete pend[n]; no(err("The other device didn't answer.", 0)); }, ms || 5000);
      pend[n] = { to: to, ok: function (v) { clearTimeout(t); ok(v); }, no: function (e) { clearTimeout(t); no(e); } };
      send(to, { q: n, m: m, u: u, b: b }).catch(function (e) { if (pend[n]) { delete pend[n]; clearTimeout(t); no(err(String(e && e.message || e), 0)); } });
    }).then(function (r) { if (r.s !== 200) throw err((r.j && r.j.error) || "error " + r.s, r.s); return r.j; });
  }
  function msg(a) {
    var from = a[0], o; try { o = JSON.parse(a[1]); } catch (e) { return; }
    if (o.r) { var p = pend[o.r]; if (p) { delete pend[o.r]; p.ok(o); } return; }
    if (o.q) serve(o.m, o.u, o.b, from).then(function (j) { return { s: 200, j: j }; }, function (e) { return { s: e.status || 500, j: { error: e.message } }; })
      .then(function (res) { res.r = o.q; send(from, res).catch(function () {}); });
  }

  /* ----- sessions made on this device (the server's rules: server.js) ----- */
  var mine = {};
  var geoOf = function (st) { var g = st && st.geo; return g && isFinite(g.lat) && isFinite(g.lon) ? { lat: +g.lat, lon: +g.lon, acc: isFinite(g.acc) ? Math.round(g.acc) : null, at: +g.at || 0 } : null; };
  function twin(s) {
    if (s.srv || s.mk || !srvOK()) return;
    s.mk = SF("POST", "/api/remote", { device: s.device, role: s.role }).then(function (r) {
      if (mine[s.id]) s.srv = r.id; else SF("DELETE", "/api/remote/" + r.id).catch(function () {});
    }, function () {}).then(function () { s.mk = null; });
  }
  function wake(s) { var w = s.waiters; s.waiters = []; w.forEach(function (f) { f(); }); }
  function make(b) {
    var all = Object.keys(mine).map(function (k) { return mine[k]; }).sort(function (a, c) { return a.last - c.last; });
    while (all.length >= 3) end(all.shift().id);
    var t = now(), s = { id: uuid(), device: String(b.device || "Phone").slice(0, 40), role: b.role === "camera" ? "camera" : "", created: t, last: t,
      seq: 0, fseq: 0, frame: null, state: null, cmds: [], waiters: [], watchSeen: 0, watcher: null, result: null, srv: null, mk: null, busy: null };
    mine[s.id] = s; twin(s);
    return { id: s.id };
  }
  function end(id) {
    var s = mine[id]; if (!s) return;
    delete mine[id]; wake(s);
    if (s.srv) SF("DELETE", "/api/remote/" + s.srv).catch(function () {});
  }
  var directWatch = function (s) { return now() - s.watchSeen < 15000 && s.watcher && peers[s.watcher] && peers[s.watcher].up; };
  function push(s, b) {
    var fr = /^data:image\/jpeg;base64,/.test(b.frame || "") ? b.frame : null;
    if (fr) { s.frame = fr; s.fseq = s.seq + 1; }
    if (b.state && typeof b.state === "object") s.state = b.state;
    s.last = now(); s.seq++; wake(s);
    var out = { cmds: s.cmds, watching: now() - s.watchSeen < 15000 };
    s.cmds = [];
    if (!srvOK()) return Promise.resolve(out);
    if (!s.srv) { twin(s); return Promise.resolve(out); }
    if (s.busy) return Promise.resolve(out);          // the last one is still on its way: don't pile them up
    // the server twin too (without the picture while the watching device has it over the link), for up to 1.5 s;
    // what it says after that comes with the next push
    var late = false, p = SF("POST", "/api/remote/" + s.srv + "/push", { frame: directWatch(s) ? null : fr, state: b.state })
      .then(function (r) { if (late && r.cmds && r.cmds.length && mine[s.id]) s.cmds = s.cmds.concat(r.cmds); return r; },
            function (e) { if (e && e.status === 404) { s.srv = null; twin(s); } return null; });
    s.busy = p; p.then(function () { if (s.busy === p) s.busy = null; });
    return Promise.race([p, sleep(1500, "late")]).then(function (r) {
      if (r === "late") { late = true; return out; }
      if (r) { out.cmds = out.cmds.concat(r.cmds || []); out.watching = out.watching || !!r.watching; }
      return out;
    });
  }
  function listMine() {
    var t = now();
    return Object.keys(mine).map(function (k) { return mine[k]; }).filter(function (r) { return t - r.last < 20000; }).map(function (r) {
      return { id: r.id, device: r.device, role: r.role, started: r.created, watching: t - r.watchSeen < 15000, alive: t - r.last < 6000,
               standby: !!(r.state && r.state.standby), geo: geoOf(r.state), srv: r.srv };
    });
  }
  var sinceOf = function (q) { var m = /(?:^|&)since=(\d+)/.exec(q || ""); return m ? Number(m[1]) : 0; };
  var PATH = /^\/api\/remote(?:\/([0-9a-f-]{36})(\/push|\/wait|\/frame|\/cmd|\/result)?)?(?:\?(.*))?$/;
  // this device's own sessions: asked by this page (who = null) or by the linked device (who = its token)
  function serve(m, u, b, who) {
    var x = PATH.exec(u || ""); if (!x) return Promise.reject(err("Not found.", 404));
    if (!x[1]) {
      if (m === "GET") return Promise.resolve({ sessions: listMine() });
      if (m === "POST" && !who) return Promise.resolve(make(b || {}));
      return Promise.reject(err("Not allowed.", 400));
    }
    var s = mine[x[1]], op = x[2] || "", t = now();
    if (!s) return op === "/wait" ? Promise.resolve({ ended: true }) : Promise.reject(err("That Live target isn't running any more.", 404));
    if (who && op !== "/push") { s.watchSeen = t; s.watcher = who; }
    if (op === "/push" && m === "POST" && !who) return push(s, b || {});
    if (op === "/wait" && m === "GET") {
      var since = sinceOf(x[3]), fsince = since;
      return new Promise(function (ok) {
        var reply = function () { var r = mine[s.id]; if (!r) return ok({ ended: true });
          ok({ seq: r.seq, state: r.state, alive: now() - r.last < 6000, hasFrame: !!r.frame, frame: r.fseq > fsince ? r.frame : null, srv: r.srv }); };
        if (s.seq > since) return reply();
        var done = false, fin = function () { if (done) return; done = true; clearTimeout(tm); s.waiters = s.waiters.filter(function (f) { return f !== fin; }); reply(); };
        var tm = setTimeout(fin, 12000);
        s.waiters.push(fin);
      });
    }
    if (op === "/cmd" && m === "POST") {
      b = b || {};
      if (typeof b.cmd !== "string" || b.cmd.length > 40) return Promise.reject(err("Bad command.", 400));
      if (s.cmds.length < 30) s.cmds.push(b);
      return Promise.resolve({ ok: true });
    }
    if (op === "/result" && m === "POST" && !who) {
      b = b || {};
      s.result = { data: String(b.data || ""), w: Number(b.w) || 0, h: Number(b.h) || 0, M: b.M || null, tok: String(b.tok || "") };
      if (s.srv && srvOK()) SF("POST", "/api/remote/" + s.srv + "/result", b).catch(function () {});
      return Promise.resolve({ ok: true });
    }
    if (op === "/result" && m === "GET") return s.result ? Promise.resolve(s.result) : Promise.reject(err("Nothing to save yet.", 404));
    if (op === "/frame" && m === "GET") return s.frame ? Promise.resolve({ frame: s.frame }) : Promise.reject(err("No picture yet.", 404));
    if (!op && m === "DELETE" && !who) { end(s.id); return Promise.resolve({ ok: true }); }
    return Promise.reject(err("Not allowed.", 400));
  }

  /* ----- sessions on the linked device, or on the server ----- */
  // one entry per session, under both its direct id and its server twin's id:
  // {peer, did (its id on that device), srv, route, useq, vseq, frame, state}
  var known = {};
  function learn(peer, x) {
    var e = known[x.id] || (x.srv && known[x.srv]) || { useq: 0, vseq: 0, route: "", frame: null, state: null };
    e.peer = peer; e.did = x.id; if (x.srv) e.srv = x.srv;
    known[x.id] = e; if (e.srv) known[e.srv] = e;
    return e;
  }
  function routeOf(id) {
    var e = known[id];
    if (e && e.peer && peers[e.peer] && peers[e.peer].up) return "p";
    if (e && e.srv) return "s";
    return "x";
  }
  function list() {
    var asks = linked().map(function (t) {
      return rpc(t, "GET", "/api/remote", undefined, 2000).then(function (r) { return (r.sessions || []).map(function (x) { learn(t, x); return Object.assign({}, x, { via: "direct" }); }); }, function () { return []; });
    });
    var srv = srvOK() ? SF("GET", "/api/remote").then(function (r) { return r.sessions || []; }, function (e) { return e; }) : Promise.resolve(err("Load failed", 0));
    return Promise.all([Promise.all(asks), srv]).then(function (r) {
      var own = listMine(), theirs = [].concat.apply([], r[0]), fromSrv = r[1];
      if (fromSrv instanceof Error && !theirs.length && !own.length && !linked().length) throw fromSrv;
      var twins = {};
      own.concat(theirs).forEach(function (x) { if (x.srv) twins[x.srv] = 1; });
      var rest = Array.isArray(fromSrv) ? fromSrv.filter(function (x) { return !twins[x.id] && !mine[x.id]; }) : [];
      return { sessions: own.concat(theirs, rest) };
    });
  }
  // Live target's watch screen keeps the newest number it was given; the link and the server count separately, so it gets
  // a count of its own that only goes up
  function wait(id, since) {
    var e = known[id] || (known[id] = { useq: 0, vseq: 0, route: "", frame: null, state: null }), r = routeOf(id);
    var fresh = since !== e.vseq || r !== e.route, usince = fresh ? 0 : e.useq;
    var p;
    if (r === "p") p = rpc(e.peer, "GET", "/api/remote/" + e.did + "/wait?since=" + usince, undefined, 16000).catch(function (x) {
      if (e.srv && srvOK()) { e.route = ""; return null; }
      throw x;
    });
    else p = SF("GET", "/api/remote/" + (r === "s" ? e.srv : id) + "/wait?since=" + usince);
    return p.then(function (res) {
      if (res === null) return { seq: e.vseq, state: e.state, alive: true, hasFrame: !!e.frame };  // switching to the server
      if (res.ended) return res;
      if (r === "p" && res.srv && !e.srv) { e.srv = res.srv; known[res.srv] = e; }   // its server twin, for when the link drops
      if (r === "p" && res.frame) e.frame = res.frame;
      if (r !== "p") e.frame = null;
      e.state = res.state;
      if (fresh || res.seq !== e.useq) { e.vseq++; e.useq = res.seq; e.route = r; }
      return { seq: e.vseq, state: res.state, alive: res.alive, hasFrame: res.hasFrame };
    }, function (x) {
      // the link is down and there's no server: say the phone isn't there (yet), so the page waits for it
      if (r === "p" || (e.peer && !(x && x.status))) return sleep(2000).then(function () { return { seq: e.vseq, state: e.state, alive: false, hasFrame: !!e.frame }; });
      throw x;
    });
  }
  // a command or the finished target, over the link if it's up, else the server
  function other(m, id, op, b) {
    var e = known[id], r = routeOf(id);
    var srv = function () { return SF(m, "/api/remote/" + (e && e.srv ? e.srv : id) + op, b); };
    if (r === "p") return rpc(e.peer, m, "/api/remote/" + e.did + op, b, 6000).catch(function (x) { if (e.srv && srvOK() && !x.status) return srv(); throw x; });
    return srv();
  }

  window.RB_PEER = {
    fetch: function (method, url, body) {
      var x = PATH.exec(url || "");
      if (!x) return SF(method, url, body);
      start();
      if (!x[1]) {
        if (method === "POST") return serve(method, url, body, null);
        // just started: give a device close by a moment to link up
        var w = on && !linked().length && now() - onAt < 2500 ? sleep(2500 - (now() - onAt)) : Promise.resolve();
        return w.then(list);
      }
      if (mine[x[1]]) return serve(method, url, body, null);
      var op = x[2] || "";
      if (op === "/wait") return wait(x[1], sinceOf(x[3]));
      if (op === "/cmd" || op === "/result") return other(method, x[1], op, body);
      return SF(method, url, body);
    },
    frame: function (id, seq) {
      var e = known[id];
      if (mine[id] && mine[id].frame) return mine[id].frame;
      if (e && e.route === "p" && e.frame) return e.frame;
      return "/api/remote/" + (e && e.route === "s" && e.srv ? e.srv : id) + "/frame?seq=" + seq;
    },
    via: function (id) { if (mine[id]) return "here"; var e = known[id]; return e && e.route === "p" ? "direct" : "server"; },
    peers: function () { start(); return linked().map(function (t) { return peers[t].name; }); },
    start: start
  };
  window.__rbPeer = { up: up, down: down, msg: msg };
})();
