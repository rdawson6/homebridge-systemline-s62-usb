var PLUGIN_NAME   = "homebridge-systemline-s62-usb";
var PLATFORM_NAME = "SystemlineS62USB";

/* =============================================================================
   Systemline S6.2 USB Control

   Exposes each S6.2 zone as a HomeKit TV accessory with source selection and
   volume control, over a direct USB-to-RS232 serial cable.

   Equivalent to homebridge-systemline-s62-control but replaces the Global Cache
   iTach IP2SL with a USB serial adapter:
   - Port stays open permanently — no per-command TCP connect/teardown
   - Round-trip latency is a fraction of the networked equivalent
   - Automatic reconnection if the USB device drops off the bus

   Note on doubled commands: the S6.2 buffers its response and only flushes it
   when further incoming bytes arrive. Every command is therefore written twice
   so the reply returns immediately instead of waiting for the next unrelated
   command. This was originally assumed to be an iTach quirk — it is not, it is
   the amplifier's behaviour, and applies equally over direct serial.

   Config:
   {
     "platform": "SystemlineS62USB",
     "name": "Systemline S6.2",
     "serial_port": "/dev/ttyUSB_S62_CTRL",
     "baud_rate": 9600,
     "maxVolume": 25,
     "sources": [ { "id": 2, "name": "Sky Q" } ],
     "zones":   [ { "id": 1, "name": "Kitchen" } ]
   }
   ============================================================================= */
module.exports = function(homebridge) {
  homebridge.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, S62USBPlatform);
};

function S62USBPlatform(log, config, api) {
  this.log        = log;
  this.config     = config;
  this.api        = api;
  this.serialPath = config.serial_port || "/dev/ttyUSB_S62_CTRL";
  this.baudRate   = parseInt(config.baud_rate) || 9600;
  this.sources    = config.sources || [];
  this.zones      = config.zones   || [];
  this.maxVolume  = parseInt(config.maxVolume) || 25;

  // Serial port and command queue
  this._port         = null;
  this._portReady    = false;
  this._reconnTimer  = null;
  this._queue        = [];
  this._busy         = false;
  this._rxBuffer     = "";

  // Zone service references — kept so state can be re-queried after a
  // USB disconnect/reconnect without restarting Homebridge
  this._zoneRefs     = [];

  // Cached accessories
  this._accessories = [];

  var self = this;
  if (!api) { log("WARNING: No API"); return; }

  api.on("didFinishLaunching", function() {
    // Register zones first so the accessories always exist, even if the
    // cable is unplugged at boot. State is filled in once the port opens.
    self._registerZones();

    self._openPort(function(err) {
      if (err) {
        self.log("Could not open " + self.serialPath + ": " + err.message + " — will retry");
        self._scheduleReconnect();
        return;
      }
      self._refreshAllZones();
    });
  });
}

S62USBPlatform.prototype.configureAccessory = function(accessory) {
  this._accessories.push(accessory);
};

/* =============================================================================
   Serial port management
   ============================================================================= */
S62USBPlatform.prototype._openPort = function(callback) {
  var self = this;
  var SerialPort;

  try {
    SerialPort = require("serialport").SerialPort;
  } catch(e) {
    return callback(new Error("serialport module not available: " + e.message));
  }

  // Tear down any previous port object
  if (self._port) {
    try { self._port.removeAllListeners(); if (self._port.isOpen) self._port.close(); } catch(e) {}
    self._port = null;
  }

  self._portReady = false;

  self._port = new SerialPort({
    path:     self.serialPath,
    baudRate: self.baudRate,
    dataBits: 8,
    parity:   "none",
    stopBits: 1,
    autoOpen: false
  });

  self._port.open(function(err) {
    if (err) return callback(err);
    self.log("Serial port " + self.serialPath + " open at " + self.baudRate + " baud");

    // Accumulate incoming data and resolve responses line-by-line
    self._port.on("data", function(data) {
      self._rxBuffer += data.toString();
      self._processRxBuffer();
    });

    // A USB disconnect surfaces as an error and/or close event. Either way
    // the handle is dead and must be reopened — the device may come back on
    // the same udev symlink but a different underlying ttyUSB number.
    self._port.on("error", function(err) {
      self.log("Serial error: " + err.message);
      self._handlePortLoss();
    });

    self._port.on("close", function() {
      self.log("Serial port closed");
      self._handlePortLoss();
    });

    // Flush stale data, then sync the request/response pipeline
    self._port.flush(function() {
      self._rxBuffer = "";
      setTimeout(function() {
        self.log("Sending sync command...");
        try { self._port.write("$g1src\r"); } catch(e) {}
        setTimeout(function() {
          self._rxBuffer = "";  // Discard the sync response
          self._portReady = true;
          self.log("Sync complete — pipeline clear");
          callback(null);
        }, 1000);
      }, 500);
    });
  });
};

/* Handle unexpected port loss — fail any in-flight command and start retrying */
S62USBPlatform.prototype._handlePortLoss = function() {
  var self = this;

  if (!self._portReady && self._reconnTimer) return;  // Already recovering

  self._portReady = false;

  // Fail the in-flight command so the queue does not stall
  if (self._currentTimeout) { clearTimeout(self._currentTimeout); self._currentTimeout = null; }
  if (self._currentCallback) {
    var cb = self._currentCallback;
    self._currentCallback = null;
    cb(new Error("Serial port lost"));
  }

  // Drop anything still queued — the state is unknown until we resync
  if (self._queue.length > 0) {
    self.log("Dropping " + self._queue.length + " queued command(s)");
    self._queue = [];
  }
  self._busy = false;

  self._scheduleReconnect();
};

/* Retry opening the port until it succeeds, then refresh zone state */
S62USBPlatform.prototype._scheduleReconnect = function() {
  var self = this;
  if (self._reconnTimer) return;

  self._reconnTimer = setTimeout(function() {
    self._reconnTimer = null;
    self.log("Attempting to reopen " + self.serialPath + "...");

    self._openPort(function(err) {
      if (err) {
        self.log("Reopen failed: " + err.message + " — retrying in 10s");
        self._scheduleReconnect();
        return;
      }
      self.log("Serial port recovered — refreshing zone state");
      self._refreshAllZones();
    });
  }, 10000);
};

/* Re-query every zone after a reconnect so the cache matches reality */
S62USBPlatform.prototype._refreshAllZones = function() {
  var self = this;
  for (var i = 0; i < self._zoneRefs.length; i++) {
    (function(ref, index) {
      setTimeout(function() {
        self._startupQuery(ref.zoneId, ref.accessory, ref.tvService, ref.volService);
      }, index * 300);
    })(self._zoneRefs[i], i);
  }
};

/* Process received data — look for complete lines ending with \r or \n */
S62USBPlatform.prototype._processRxBuffer = function() {
  var idx;
  while ((idx = this._rxBuffer.search(/[\r\n]/)) !== -1) {
    var line = this._rxBuffer.substring(0, idx).trim();
    this._rxBuffer = this._rxBuffer.substring(idx + 1);
    if (line.length > 0 && this._currentCallback) {
      this.log("RX: " + line);
      var cb = this._currentCallback;
      this._currentCallback = null;
      if (this._currentTimeout) { clearTimeout(this._currentTimeout); this._currentTimeout = null; }
      if (line.includes("Error")) {
        cb(new Error("S6.2: " + line));
      } else {
        cb(null, line);
      }
      return; // Only process one response per callback
    }
  }
};

/* =============================================================================
   Command queue — strictly serialised, one in-flight at a time
   ============================================================================= */
S62USBPlatform.prototype._enqueue = function(command, callback) {
  this._queue.push({ command: command, callback: callback });
  if (!this._busy) this._drain();
};

S62USBPlatform.prototype._drain = function() {
  if (this._busy || this._queue.length === 0) return;
  var self = this;
  var item = this._queue.shift();
  this._busy = true;
  this._sendCommand(item.command, function(err, response) {
    self._busy = false;
    item.callback(err, response);
    // Small gap between commands to let S6.2 process
    setTimeout(function() { self._drain(); }, 50);
  });
};

S62USBPlatform.prototype._sendCommand = function(command, callback) {
  var self = this;

  if (!self._port || !self._port.isOpen || !self._portReady) {
    return callback(new Error("Serial port not available"));
  }

  // Discard any leftover data before sending — the doubled command produces
  // a second response we do not care about, and it must not be mistaken for
  // the response to this command.
  self._rxBuffer = "";

  // Store callback for when response arrives
  self._currentCallback = callback;

  // Set timeout in case no response comes
  self._currentTimeout = setTimeout(function() {
    if (self._currentCallback) {
      var cb = self._currentCallback;
      self._currentCallback = null;
      self._currentTimeout = null;
      cb(new Error("Response timeout"));
    }
  }, 2000);

  // Write command doubled.
  // The S6.2 buffers its response and only flushes it when further incoming
  // data arrives. Sending the command twice in a single write provides that
  // second chunk, so the response returns immediately instead of waiting for
  // the next unrelated command. (Originally mistaken for an iTach quirk — it
  // is the S6.2 that behaves this way, on both TCP and direct serial.)
  self.log("TX: " + command.trim() + " (doubled)");
  self._port.write(command + command);
};

/* =============================================================================
   S6.2 RS232 command builders (same protocol, no \r\r doubling)
   ============================================================================= */
S62USBPlatform.prototype._cmdSetSource  = function(z, s) { return "$s" + z + "src" + s + "\r"; };
S62USBPlatform.prototype._cmdZoneOff    = function(z)    { return "$s" + z + "srcoff\r"; };
S62USBPlatform.prototype._cmdGetSource  = function(z)    { return "$g" + z + "src\r"; };
S62USBPlatform.prototype._cmdSetVolume  = function(z, v) { return "$s" + z + "vol" + v + "\r"; };
S62USBPlatform.prototype._cmdGetVolume  = function(z)    { return "$g" + z + "vol\r"; };
S62USBPlatform.prototype._cmdMute       = function(z)    { return "$s" + z + "volmute\r"; };
S62USBPlatform.prototype._cmdUnmute     = function(z)    { return "$s" + z + "volmoff\r"; };

/* =============================================================================
   Zone registration (identical to homebridge-systemline-s62-control)
   ============================================================================= */
S62USBPlatform.prototype._registerZones = function() {
  var self = this;
  var api  = this.api;

  if (this.zones.length === 0) { this.log("WARNING: No zones."); return; }
  if (this.sources.length === 0) { this.log("WARNING: No sources."); return; }

  this.log("Registering " + this.zones.length + " zones with " + this.sources.length + " sources (USB serial).");

  var toRegister = [];

  for (var i = 0; i < this.zones.length; i++) {
    var zoneConfig = this.zones[i];
    var zoneId     = parseInt(zoneConfig.id);
    var zoneName   = zoneConfig.name || ("Zone " + zoneId);
    var uuid       = api.hap.uuid.generate("s62usb-zone-" + zoneId);

    var accessory = this._accessories.find(function(a) { return a.UUID === uuid; });
    var isNew     = false;

    if (!accessory) {
      accessory          = new api.platformAccessory(zoneName, uuid);
      accessory.category = api.hap.Categories.TELEVISION;
      isNew              = true;
    }

    if (!accessory.context.zones) accessory.context.zones = {};
    if (!accessory.context.zones[zoneId]) {
      accessory.context.zones[zoneId] = {
        cachedActive: null, cachedSourceIndex: null, cachedVolume: null, debounceTimer: null
      };
    }

    this._configureZoneAccessory(accessory, zoneId, zoneName, i);

    if (isNew) { toRegister.push(accessory); }
    else { api.updatePlatformAccessories([accessory]); }
  }

  if (toRegister.length > 0) {
    api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, toRegister);
  }
};

/* =============================================================================
   Zone accessory configuration
   ============================================================================= */
S62USBPlatform.prototype._configureZoneAccessory = function(accessory, zoneId, zoneName, zoneIndex) {
  var self           = this;
  var api            = this.api;
  var Service        = api.hap.Service;
  var Characteristic = api.hap.Characteristic;

  // Accessory Information
  var infoService = accessory.getService(Service.AccessoryInformation) || accessory.addService(Service.AccessoryInformation);
  infoService
    .setCharacteristic(Characteristic.Manufacturer, "Systemline")
    .setCharacteristic(Characteristic.Model, "S6.2 (USB)")
    .setCharacteristic(Characteristic.SerialNumber, "Zone-" + zoneId);

  // Television
  var tvService = accessory.getService(Service.Television) || accessory.addService(Service.Television, zoneName, "television");
  tvService
    .setCharacteristic(Characteristic.ConfiguredName, zoneName)
    .setCharacteristic(Characteristic.SleepDiscoveryMode, Characteristic.SleepDiscoveryMode.ALWAYS_DISCOVERABLE);

  tvService.getCharacteristic(Characteristic.Active)
    .on("get", function(cb) { self._getActive(zoneId, accessory, cb); })
    .on("set", function(v, cb) { self._setActive(zoneId, v, accessory, cb); });

  tvService.getCharacteristic(Characteristic.ActiveIdentifier)
    .on("get", function(cb) { self._getActiveIdentifier(zoneId, accessory, cb); })
    .on("set", function(v, cb) { self._setActiveIdentifier(zoneId, v, accessory, cb); });

  tvService.getCharacteristic(Characteristic.RemoteKey)
    .on("set", function(v, cb) { self._handleRemoteKey(zoneId, v, accessory, cb); });

  // Remove cached input sources that are no longer in the config. Without this, a
  // removed source stays in HomeKit and can share an Identifier with a new one.
  var wantedSubtypes = this.sources.map(function(s) { return "input-" + s.id; });
  accessory.services.filter(function(s) {
    return s.UUID === Service.InputSource.UUID && wantedSubtypes.indexOf(s.subtype) < 0;
  }).forEach(function(stale) {
    self.log(zoneName + ": removing input '" + stale.displayName + "' (" + stale.subtype + "), no longer configured.");
    tvService.removeLinkedService(stale);
    accessory.removeService(stale);
  });
  // Input sources
  for (var i = 0; i < this.sources.length; i++) {
    var source = this.sources[i];
    var subtype = "input-" + source.id;
    var inputService = accessory.getServiceById(Service.InputSource, subtype) || accessory.addService(Service.InputSource, source.name, subtype);
    inputService
      .setCharacteristic(Characteristic.Identifier, i)
      .setCharacteristic(Characteristic.ConfiguredName, source.name)
      .setCharacteristic(Characteristic.IsConfigured, Characteristic.IsConfigured.CONFIGURED)
      .setCharacteristic(Characteristic.InputSourceType, Characteristic.InputSourceType.HDMI)
      .setCharacteristic(Characteristic.CurrentVisibilityState, Characteristic.CurrentVisibilityState.SHOWN);
    tvService.addLinkedService(inputService);
  }

  // Speaker
  var speakerService = accessory.getService(Service.TelevisionSpeaker) || accessory.addService(Service.TelevisionSpeaker);
  speakerService
    .setCharacteristic(Characteristic.Active, Characteristic.Active.ACTIVE)
    .setCharacteristic(Characteristic.VolumeControlType, Characteristic.VolumeControlType.ABSOLUTE);
  speakerService.getCharacteristic(Characteristic.VolumeSelector)
    .on("set", function(v, cb) { var d = (v === Characteristic.VolumeSelector.DECREMENT) ? -1 : 1; self._adjustVolume(zoneId, d, accessory, cb); });
  speakerService.getCharacteristic(Characteristic.Mute)
    .on("get", function(cb) { self._getMute(zoneId, accessory, cb); })
    .on("set", function(v, cb) { self._setMute(zoneId, v, accessory, cb); });
  speakerService.getCharacteristic(Characteristic.Volume)
    .on("get", function(cb) { self._getVolumePct(zoneId, accessory, cb); })
    .on("set", function(v, cb) { self._setVolumePct(zoneId, v, accessory, cb); });
  tvService.addLinkedService(speakerService);

  // Lightbulb volume slider
  var volSubtype = "volume-" + zoneId;
  var volService = accessory.getServiceById(Service.Lightbulb, volSubtype) || accessory.addService(Service.Lightbulb, zoneName + " Volume", volSubtype);
  volService.getCharacteristic(Characteristic.On)
    .on("get", function(cb) { var ctx = accessory.context.zones[zoneId]; cb(null, ctx.cachedVolume !== null ? ctx.cachedVolume > 0 : true); })
    .on("set", function(v, cb) { self._setMute(zoneId, !v, accessory, cb); });
  volService.getCharacteristic(Characteristic.Brightness)
    .on("get", function(cb) { self._getVolumePct(zoneId, accessory, cb); })
    .on("set", function(v, cb) { self._setVolumePct(zoneId, v, accessory, cb); });
  tvService.addLinkedService(volService);

  // Keep references so state can be queried at startup and refreshed after
  // a USB reconnect. _refreshAllZones() drives the actual querying.
  this._zoneRefs.push({ zoneId: zoneId, accessory: accessory, tvService: tvService, volService: volService });
};

/* =============================================================================
   Startup query — faster than iTach version (500ms stagger vs 1500ms)
   ============================================================================= */
S62USBPlatform.prototype._startupQuery = function(zoneId, accessory, tvService, volService) {
  var self = this;
  var Characteristic = this.api.hap.Characteristic;
  var ctx = accessory.context.zones[zoneId];

  self.log("[Zone " + zoneId + "] Startup query");

  self._enqueue(self._cmdGetSource(zoneId), function(err, response) {
    if (err) { self.log("[Zone " + zoneId + "] Source query failed: " + err.message); return; }
    var isOn = response && !response.includes("srcoff");
    ctx.cachedActive = isOn;
    tvService.getCharacteristic(Characteristic.Active)
      .updateValue(isOn ? Characteristic.Active.ACTIVE : Characteristic.Active.INACTIVE);
    if (isOn) {
      var match = response.match(/\$r\d+src(\d+)/);
      if (match) {
        var idx = self._sourceIdToIndex(parseInt(match[1]));
        if (idx >= 0) { ctx.cachedSourceIndex = idx; tvService.getCharacteristic(Characteristic.ActiveIdentifier).updateValue(idx); }
      }
    }

    // Volume query after source (serialised)
    self._enqueue(self._cmdGetVolume(zoneId), function(err, response) {
      if (err) return;
      if (response && response.includes("volmute")) {
        ctx.cachedVolume = 0;
        volService.getCharacteristic(Characteristic.Brightness).updateValue(0);
        volService.getCharacteristic(Characteristic.On).updateValue(false);
      } else {
        var match = response && response.match(/\$r\d+vol(\d+)/);
        if (match) {
          ctx.cachedVolume = parseInt(match[1]);
          var pct = Math.round(ctx.cachedVolume * 100 / self.maxVolume);
          volService.getCharacteristic(Characteristic.Brightness).updateValue(Math.min(100, pct));
          volService.getCharacteristic(Characteristic.On).updateValue(ctx.cachedVolume > 0);
        }
      }
      self.log("[Zone " + zoneId + "] Ready: active=" + ctx.cachedActive + " vol=" + ctx.cachedVolume + "/" + self.maxVolume);
    });
  });
};

/* =============================================================================
   Source helpers
   ============================================================================= */
S62USBPlatform.prototype._sourceIdToIndex = function(sourceId) {
  for (var i = 0; i < this.sources.length; i++) { if (parseInt(this.sources[i].id) === parseInt(sourceId)) return i; } return -1;
};
S62USBPlatform.prototype._indexToSourceId = function(index) {
  return (index >= 0 && index < this.sources.length) ? parseInt(this.sources[index].id) : null;
};

/* =============================================================================
   Characteristic handlers (cache-only gets, same as proven iTach version)
   ============================================================================= */
S62USBPlatform.prototype._getActive = function(zoneId, accessory, callback) {
  var Characteristic = this.api.hap.Characteristic;
  var ctx = accessory.context.zones[zoneId];
  callback(null, (ctx.cachedActive === true) ? Characteristic.Active.ACTIVE : Characteristic.Active.INACTIVE);
};

S62USBPlatform.prototype._setActive = function(zoneId, value, accessory, callback) {
  var Characteristic = this.api.hap.Characteristic;
  var ctx = accessory.context.zones[zoneId];
  if (value === Characteristic.Active.INACTIVE) {
    this.log("[Zone " + zoneId + "] Off");
    this._enqueue(this._cmdZoneOff(zoneId), function(err) { if (!err) ctx.cachedActive = false; callback(err || null); });
  } else {
    var idx = (ctx.cachedSourceIndex !== null) ? ctx.cachedSourceIndex : 0;
    var sourceId = this._indexToSourceId(idx) || parseInt(this.sources[0].id);
    this.log("[Zone " + zoneId + "] On → src" + sourceId);
    this._enqueue(this._cmdSetSource(zoneId, sourceId), function(err) { if (!err) ctx.cachedActive = true; callback(err || null); });
  }
};

S62USBPlatform.prototype._getActiveIdentifier = function(zoneId, accessory, callback) {
  var ctx = accessory.context.zones[zoneId];
  callback(null, ctx.cachedSourceIndex !== null ? ctx.cachedSourceIndex : 0);
};

S62USBPlatform.prototype._setActiveIdentifier = function(zoneId, value, accessory, callback) {
  var sourceId = this._indexToSourceId(value);
  if (!sourceId) return callback(null);
  var ctx = accessory.context.zones[zoneId];
  this.log("[Zone " + zoneId + "] Source → " + this.sources[value].name + " (src" + sourceId + ")");
  this._enqueue(this._cmdSetSource(zoneId, sourceId), function(err) {
    if (!err) { ctx.cachedSourceIndex = value; ctx.cachedActive = true; }
    callback(err || null);
  });
};

S62USBPlatform.prototype._handleRemoteKey = function(zoneId, value, accessory, callback) {
  var Characteristic = this.api.hap.Characteristic;
  if (value === Characteristic.RemoteKey.ARROW_UP) { this._adjustVolume(zoneId, 1, accessory, callback); }
  else if (value === Characteristic.RemoteKey.ARROW_DOWN) { this._adjustVolume(zoneId, -1, accessory, callback); }
  else { callback(null); }
};

S62USBPlatform.prototype._getMute = function(zoneId, accessory, callback) {
  var ctx = accessory.context.zones[zoneId];
  callback(null, ctx.cachedVolume === 0);
};

S62USBPlatform.prototype._setMute = function(zoneId, value, accessory, callback) {
  var ctx = accessory.context.zones[zoneId];
  var cmd = value ? this._cmdMute(zoneId) : this._cmdUnmute(zoneId);
  this.log("[Zone " + zoneId + "] " + (value ? "Mute" : "Unmute"));
  this._enqueue(cmd, function(err) { if (!err) ctx.cachedVolume = value ? 0 : null; callback(err || null); });
};

S62USBPlatform.prototype._getVolumePct = function(zoneId, accessory, callback) {
  var ctx = accessory.context.zones[zoneId];
  var pct = ctx.cachedVolume !== null ? Math.round(ctx.cachedVolume * 100 / this.maxVolume) : 0;
  callback(null, Math.min(100, pct));
};

S62USBPlatform.prototype._setVolumePct = function(zoneId, value, accessory, callback) {
  var self = this;
  var ctx  = accessory.context.zones[zoneId];
  var s62vol = Math.round(value * self.maxVolume / 100);

  callback(null); // Respond immediately

  ctx.cachedVolume = s62vol;
  if (ctx.debounceTimer) { clearTimeout(ctx.debounceTimer); ctx.debounceTimer = null; }
  ctx.debounceTimer = setTimeout(function() {
    ctx.debounceTimer = null;
    self.log("[Zone " + zoneId + "] Volume → " + s62vol + "/" + self.maxVolume + " (" + value + "%)");
    self._enqueue(self._cmdSetVolume(zoneId, s62vol), function(err) {
      if (err) { self.log("[Zone " + zoneId + "] Volume failed: " + err.message); ctx.cachedVolume = null; }
    });
  }, 400);
};

S62USBPlatform.prototype._adjustVolume = function(zoneId, delta, accessory, callback) {
  var self = this;
  var ctx  = accessory.context.zones[zoneId];

  function apply(current) {
    var newVol = Math.max(0, Math.min(self.maxVolume, current + delta));
    ctx.cachedVolume = newVol;
    self.log("[Zone " + zoneId + "] Volume " + (delta > 0 ? "▲" : "▼") + " → " + newVol + "/" + self.maxVolume);
    self._enqueue(self._cmdSetVolume(zoneId, newVol), function(err) { callback(err || null); });
  }

  if (ctx.cachedVolume !== null) { apply(ctx.cachedVolume); }
  else {
    self._enqueue(self._cmdGetVolume(zoneId), function(err, response) {
      if (err) return callback(null);
      var match = response && response.match(/\$r\d+vol(\d+)/);
      apply(match ? parseInt(match[1]) : 15);
    });
  }
};
