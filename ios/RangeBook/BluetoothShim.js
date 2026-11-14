/* Copyright (C) 2026 Sean O'Neill. SPDX-License-Identifier: AGPL-3.0-or-later. See the LICENSE file. */
/* Range Book iPhone app: Web Bluetooth for the page.
   iPhone web views have no navigator.bluetooth, so this file provides the part of it Range Book uses
   (requestDevice, gatt.connect, services, characteristics, read, write, notifications) and hands each
   call to the app's CoreBluetooth code (BLEBridge.swift) through the "rbBLE" message handler.
   The page's chronograph code runs unchanged, as it does in Chrome or Bluefy. */
(function () {
  "use strict";
  if (navigator.bluetooth) return;
  var H = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.rbBLE;
  if (!H) return;

  // Errors come back as "NameError: message" and become DOMExceptions with that name, as in Chrome.
  function call(op, args) {
    var msg = Object.assign({ op: op }, args || {});
    return H.postMessage(msg).catch(function (e) {
      var m = String((e && e.message) || e), name = "NetworkError", i = m.indexOf(": ");
      if (/^[A-Za-z]+Error: /.test(m)) { name = m.slice(0, i); m = m.slice(i + 2); }
      throw new DOMException(m, name);
    });
  }

  // UUIDs: short names and 16/32-bit numbers become the full 128-bit lower-case form.
  var NAMES = {
    battery_service: 0x180f, battery_level: 0x2a19, device_information: 0x180a,
    generic_access: 0x1800, generic_attribute: 0x1801, heart_rate: 0x180d,
    manufacturer_name_string: 0x2a29, model_number_string: 0x2a24, serial_number_string: 0x2a25,
    firmware_revision_string: 0x2a26, hardware_revision_string: 0x2a27, software_revision_string: 0x2a28
  };
  function full(u) {
    if (typeof u === "string" && NAMES.hasOwnProperty(u)) u = NAMES[u];
    if (typeof u === "number") u = u.toString(16);
    u = String(u).toLowerCase();
    if (/^[0-9a-f]{4}$/.test(u)) u = "0000" + u;
    if (/^[0-9a-f]{8}$/.test(u)) u = u + "-0000-1000-8000-00805f9b34fb";
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(u))
      throw new TypeError("Invalid Bluetooth UUID: " + u);
    return u;
  }
  function bytes(v) {
    if (v instanceof ArrayBuffer) return Array.from(new Uint8Array(v));
    if (ArrayBuffer.isView(v)) return Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    throw new TypeError("Expected an ArrayBuffer or typed array");
  }
  function view(arr) { return new DataView(new Uint8Array(arr || []).buffer); }
  function fire(target, type) {
    var ev = new Event(type, { bubbles: true });
    target.dispatchEvent(ev);
    var h = target["on" + type];
    if (typeof h === "function") { try { h.call(target, ev); } catch (e) { console.error(e); } }
  }
  function notFound(what) { return Promise.reject(new DOMException("No " + what + " matching that UUID found on the device.", "NotFoundError")); }

  var devices = {};   // device id -> Device
  var chars = {};     // native char key -> Characteristic (for incoming values)

  function Characteristic(service, info) {
    var t = new EventTarget();
    Object.setPrototypeOf(t, Characteristic.prototype);
    t.service = service; t.uuid = full(info.uuid); t._n = info.uuid; t.value = null;
    t.properties = Object.assign({ broadcast: false, read: false, writeWithoutResponse: false, write: false,
      notify: false, indicate: false, authenticatedSignedWrites: false, reliableWrite: false, writableAuxiliaries: false }, info.props || {});
    t.oncharacteristicvaluechanged = null;
    return t;
  }
  Characteristic.prototype = Object.create(EventTarget.prototype);
  Characteristic.prototype._a = function (extra) {
    return Object.assign({ id: this.service.device.id, svc: this.service._n, ch: this._n }, extra || {});
  };
  Characteristic.prototype._got = function (arr) { this.value = view(arr); fire(this, "characteristicvaluechanged"); return this.value; };
  Characteristic.prototype.readValue = function () { var c = this; return call("read", c._a()).then(function (b) { return c._got(b); }); };
  Characteristic.prototype._write = function (v, mode) {
    var b; try { b = bytes(v); } catch (e) { return Promise.reject(e); }
    return call("write", this._a({ value: b, mode: mode })).then(function () { return undefined; });
  };
  Characteristic.prototype.writeValue = function (v) { return this._write(v, "auto"); };
  Characteristic.prototype.writeValueWithResponse = function (v) { return this._write(v, "response"); };
  Characteristic.prototype.writeValueWithoutResponse = function (v) { return this._write(v, "noresponse"); };
  Characteristic.prototype.startNotifications = function () { var c = this; return call("notify", c._a({ on: true })).then(function () { return c; }); };
  Characteristic.prototype.stopNotifications = function () { var c = this; return call("notify", c._a({ on: false })).then(function () { return c; }); };
  Characteristic.prototype.getDescriptor = function () { return Promise.reject(new DOMException("Descriptors aren't supported in the Range Book app.", "NotSupportedError")); };
  Characteristic.prototype.getDescriptors = Characteristic.prototype.getDescriptor;

  function Service(device, info) {
    this.device = device; this.uuid = full(info.uuid); this._n = info.uuid; this.isPrimary = true;
    var s = this;
    this._chars = (info.chars || []).map(function (c) {
      var ch = Characteristic(s, c);
      chars[device.id + "|" + info.uuid + "|" + c.uuid] = ch;
      return ch;
    });
  }
  Service.prototype.getCharacteristic = function (u) {
    var want; try { want = full(u); } catch (e) { return Promise.reject(e); }
    var c = this._chars.filter(function (x) { return x.uuid === want; })[0];
    return c ? Promise.resolve(c) : notFound("Characteristics");
  };
  Service.prototype.getCharacteristics = function (u) {
    var list = this._chars;
    if (u !== undefined) { var want; try { want = full(u); } catch (e) { return Promise.reject(e); } list = list.filter(function (x) { return x.uuid === want; }); }
    return list.length ? Promise.resolve(list.slice()) : notFound("Characteristics");
  };

  function Server(device) { this.device = device; this.connected = false; this._svcs = []; }
  Server.prototype.connect = function () {
    var g = this, d = this.device;
    return call("connect", { id: d.id }).then(function (tree) {
      Object.keys(chars).forEach(function (k) { if (k.indexOf(d.id + "|") === 0) delete chars[k]; });
      g._svcs = (tree.services || []).map(function (s) { return new Service(d, s); });
      g.connected = true;
      return g;
    });
  };
  Server.prototype.disconnect = function () {
    if (!this.connected) return;
    this.connected = false;
    call("disconnect", { id: this.device.id }).catch(function () {});
  };
  Server.prototype.getPrimaryService = function (u) {
    if (!this.connected) return Promise.reject(new DOMException("GATT Server is disconnected.", "NetworkError"));
    var want; try { want = full(u); } catch (e) { return Promise.reject(e); }
    var s = this._svcs.filter(function (x) { return x.uuid === want; })[0];
    return s ? Promise.resolve(s) : notFound("Services");
  };
  Server.prototype.getPrimaryServices = function (u) {
    if (!this.connected) return Promise.reject(new DOMException("GATT Server is disconnected.", "NetworkError"));
    var list = this._svcs;
    if (u !== undefined) { var want; try { want = full(u); } catch (e) { return Promise.reject(e); } list = list.filter(function (x) { return x.uuid === want; }); }
    return list.length ? Promise.resolve(list.slice()) : notFound("Services");
  };

  function Device(id, name) {
    var t = new EventTarget();
    t.id = id; t.name = name || ""; t.gatt = new Server(t); t.ongattserverdisconnected = null;
    t.watchAdvertisements = function () { return Promise.reject(new DOMException("Not supported in the Range Book app.", "NotSupportedError")); };
    t.forget = function () { t.gatt.disconnect(); delete devices[id]; return Promise.resolve(); };
    return t;
  }

  var bluetooth = new EventTarget();
  bluetooth.getAvailability = function () { return call("available").then(Boolean, function () { return false; }); };
  bluetooth.getDevices = function () { return Promise.resolve(Object.keys(devices).map(function (k) { return devices[k]; })); };
  bluetooth.requestDevice = function (o) {
    o = o || {};
    var filters;
    try {
      if (!o.acceptAllDevices && !(o.filters && o.filters.length)) throw new TypeError("Either 'filters' or 'acceptAllDevices: true' is required.");
      filters = (o.filters || []).map(function (f) {
        var r = {};
        if (f.name) r.name = String(f.name);
        if (f.namePrefix) r.namePrefix = String(f.namePrefix);
        if (f.services) r.services = f.services.map(full);
        return r;
      });
    } catch (e) { return Promise.reject(e); }
    return call("request", { filters: filters, acceptAll: !!o.acceptAllDevices }).then(function (r) {
      var d = devices[r.id];
      if (!d) d = devices[r.id] = Device(r.id, r.name);
      return d;
    });
  };
  Object.defineProperty(navigator, "bluetooth", { value: bluetooth, configurable: true, enumerable: true });

  // Messages from the app: a value arrived, or a device dropped.
  window.__rbBLE = {
    ev: function (e) {
      if (e.type === "value") {
        var c = chars[e.id + "|" + e.svc + "|" + e.ch];
        if (c) c._got(e.value);
      } else if (e.type === "disconnected") {
        var d = devices[e.id];
        if (d) { d.gatt.connected = false; fire(d, "gattserverdisconnected"); }
      }
    }
  };
})();
