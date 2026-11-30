# Changelog
## [1.0.1] - 2026-11-19
### Fixed
- Input sources removed from the config are now deleted from each zone at startup. Previously the old input stayed in HomeKit and could share an Identifier with a newly added source, so the Home app showed duplicate inputs and hid the new one.


## [1.0.0] - 2026-08-13

### Initial release

- Each S6.2 zone exposed as a HomeKit TV accessory over a direct USB-to-RS232 serial cable
- Source selection via the TV input picker
- Volume slider via a linked Lightbulb brightness characteristic
- Volume up/down via the TelevisionSpeaker service in the TV remote UI
- Zone on/off restores the last selected source
- `maxVolume` option (default 25) to tune slider sensitivity against the amplifier's 0–30 range
- State read from the amplifier at startup and cached, so HomeKit reads return instantly
- Volume changes debounced 400 ms
- All RS232 commands generated internally — no Base64 encoding in config
- Commands serialised through a single queue, one in flight at a time
- Commands written doubled to force the S6.2 to flush its response buffer immediately
- Pipeline sync on port open discards any response left pending from a previous session
- Automatic serial port reconnection if the USB device drops off the bus, with full zone state refresh on recovery
- Accessories register even if the cable is absent at startup; the port is retried until it appears
- Supports up to 8 zones and 6 sources
- Built with Kiro AI
