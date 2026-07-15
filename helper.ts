// Scans the webcam for a QR code.
// stdout: raw RGBA 640x480 frames, back to back (caller paints its own preview)
// stderr: "QR\t<data>" line once a code is decoded
// Run with: gjs -m qr-helper.js [gstreamer source override, for testing]
import Gio from "gi://Gio";
import GLib from "gi://GLib";
import Gst from "gi://Gst";
import jsQRImport from "jsqr";
import System from "system";

// jsqr's .d.ts claims a default export but its CJS module.exports IS the function
const jsQR = jsQRImport as unknown as typeof jsQRImport.default;

Gst.init([]);

// keep in sync with FRAME_W/FRAME_H in extension.ts
const WIDTH = 640;
const HEIGHT = 480;

const stdout = new Gio.UnixOutputStream({ fd: 1, close_fd: false });

// ponytail: v4l2src on the default camera; pipewiresrc if MIPI/portal cameras matter
const source: string = System.programArgs[0] ?? "v4l2src";
const pipeline = Gst.parse_launch(
	`${source} ! videoconvert ! videoscale ! ` +
		`video/x-raw,format=RGBA,width=${WIDTH},height=${HEIGHT} ! ` +
		"appsink name=sink max-buffers=1 drop=true",
);
const sink: any = (pipeline as any).get_by_name("sink");
const loop = GLib.MainLoop.new(null, false);

pipeline.get_bus()!.add_watch(GLib.PRIORITY_DEFAULT, (_bus, msg) => {
	if (msg.type === Gst.MessageType.ERROR) loop.quit();
	return true;
});

pipeline.set_state(Gst.State.PLAYING);

// poll from the main thread; emit-signals would call us from the streaming thread
GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
	const sample = sink.emit("try-pull-sample", 0);
	if (!sample) return GLib.SOURCE_CONTINUE;
	const buffer = sample.get_buffer();
	const [ok, map] = buffer.map(Gst.MapFlags.READ);
	if (!ok) return GLib.SOURCE_CONTINUE;
	try {
		stdout.write_all(map.data, null);
	} catch {
		buffer.unmap(map);
		loop.quit(); // reader hung up — cancelled
		return GLib.SOURCE_REMOVE;
	}
	const code = jsQR(new Uint8ClampedArray(map.data), WIDTH, HEIGHT);
	buffer.unmap(map);
	if (code?.data) {
		printerr("QR\t" + code.data);
		loop.quit();
		return GLib.SOURCE_REMOVE;
	}
	return GLib.SOURCE_CONTINUE;
});

GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 60, () => {
	loop.quit();
	return GLib.SOURCE_REMOVE;
});

loop.run();
pipeline.set_state(Gst.State.NULL);
System.exit(0);
