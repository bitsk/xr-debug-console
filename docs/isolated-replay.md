# Isolated input and optical recording

The normal Direct session has no virtual input listener. The operator explicitly starts a separate private desktop, an input producer and the Workbench. All three run as the same ordinary session user. Keep each test app, the settings broker and the managed DSH profile connected to that desktop.

Create a mode-0700 directory named `xr-debug-replay` in the session user's private `XDG_RUNTIME_DIR` and a private `capture` subdirectory. Supply the usual device-specific Direct launcher configuration. Select the desktop socket `$XDG_RUNTIME_DIR/xr-debug-replay/scene.sock`, pass `--atw --debug-replay`, and set `VULTRA_ATW_CAPTURE_DIR` to the capture subdirectory. Send the Direct log to `direct.log` in the session directory. For isolated cinema testing, enable the private OpenXR service with `--openxr-clients` and use a dedicated runtime directory named `xr-isolated-runtime`. Live passthrough belongs to the normal-input session. A separate normal-input capture can use live QSP1.

Start the input driver with `xr-debug-server --debug-replay serve`. It connects to the isolated compositor's `tracking.sock` and `input.sock` and exposes `control.sock`. Peer credentials, private directories and the explicit launch mode bind the virtual transport to this desktop. The driver publishes the same monotonic timestamp and sequence for head and hand messages. A peer disconnect or expired sample releases captured inputs. The normal desktop refuses this transport. The Menu gesture displays the compositor-owned permission-card rehearsal. Selecting its button records a rehearsal event and closes the panel. The exercise has no protected transaction, file descriptor or physical approval receipt.

The authenticated Workbench supports keyboard and mouse control, live preview, saving and replaying `motion.trace`, and importing a bounded JSON event list. The first event is at zero microseconds. Each event contains a complete virtual input state. Position is in metres, yaw/pitch/roll are in degrees, and each controller direction is a unit vector. The state holds between events. Export collected trace files from the private session before releasing it.

```json
{"events":[{"time_us":0,"state":{"head":{"position":[0,0,0],"angles":[0,0,0]},"hands":[{},{}]}},{"time_us":500000,"state":{"head":{"position":[0.02,0,0],"angles":[3,0,0]},"hands":[{},{}]}}]}
```

The CLI accepts the same bounded control operations on stdin, for example `xr-debug-server --debug-replay request status`. To exercise both outputs and production-session rejection, run `tools/test-isolated-replay.py XR_DEBUG_SERVER --scratch SHORT_PRIVATE_PARENT`.

## Record a native optical view

```sh
xr-debug-server --debug-replay record "$capture" "$direct_log" "$new_output" venus 30
```

The recorder requests fence-retired panel images, applies the renderer's own per-eye/per-channel calibration lookup and exports the upright left eye at 960 × 916. FFmpeg encodes through the selected V4L2 H.264 device for `venus`; `software` explicitly selects the host libx264 codec. Append `--hud` after the duration to show presentation time and the video frame number. An encoder or missing capture error stops the recording. A successful run writes `demo.mp4`, `performance.html` and `capture.json` into a newly created output directory. The 10-fps video holds the previous optical sample over late capture intervals. The JSON contains unique source frames, original scan IDs, monotonic latch offsets and available GPU completion values. Capture transfers and encoding add load while recording.

For the Web recorder set `XROS_REPLAY_MEDIA_DIR` to the operator's media library. Its output is a fresh `xr-demo` child directory. The operator can move a previous take before recording again. The preview and recorder share exclusive ownership of the capture request.

With two real GTK applications open, launch the recorder alongside `tools/replay-demonstration.py`. Set `XR_SETTINGS_SOCKET` and `XR_DSH_SOCKET` to their private replay-session sockets. The script drives theme and skin changes, controller grab, the native settings frontend, a managed DSH text request, and the protected rehearsal panel. It logs observed window movement, tool events, and the rehearsal audit outcome. Provider response timing can extend beyond the 30-second capture.

Set `XROS_REPLAY_MEDIA_DIR` and the optional `XROS_REPLAY_ENCODER` on the isolated input driver. The driver serves one optical request at a time outside its 800 Hz loop. The capture worker and trace reader enter ordinary scheduling and leave the input CPU when their cgroup permits another CPU. The encoder inherits the worker scheduling. Each 240 × 230 preview travels through a sealed memory file. The Workbench keeps its private device namespace while the driver owns the encoder. A Web recording has a 50-second cleanup deadline.


Pass `--timeline timeline.json` to the demonstration script to save every scripted controller and pose event with a relative microsecond timestamp. The browser accepts this JSON directly. A `trace-start` / `trace-stop` around the same run independently records the samples actually emitted. Their monotonic timestamps, sequence and missed-tick counter are the measured rate. On MIX the isolated driver can run with systemd `CPUSchedulingPolicy=fifo`, priority 16 and `CPUAffinity=3` beneath the scan thread's priority 54.

The Venus encoder receives NV12 padded to 1024 × 928. Its H.264 bitstream signals a visible 960 × 916 aperture. Muxing complete access units removes the encoder's header-only buffer. The performance report matches the Direct or A081 native completion record by scan frame ID.
