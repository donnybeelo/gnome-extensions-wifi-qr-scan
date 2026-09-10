#!@GJS@ -m

// Scans the webcam for a QR code.
// stdout: raw RGBA 640x480 frames, back to back (caller paints its own preview)
// stderr: "QR\t<data>" line once a code is decoded
// Run with: gjs -m qr-helper.js [gstreamer source override, for testing]
import Gio from "gi://Gio";
import GLib from "gi://GLib";
import Gst from "gi://Gst";
import System from "system";

// keep in sync with FRAME_W/FRAME_H in extension.ts
const WIDTH = 640;
const HEIGHT = 480;

function main(): void {
	Gst.init([]);

	// gst-plugins-bad is a Recommends on most desktops, not a hard dependency
	if (!Gst.ElementFactory.find("zbar")) {
		printerr(
			"ERR\tQR scanning needs the GStreamer zbar plugin. Install " +
				"gstreamer1.0-plugins-bad (Debian/Ubuntu) or " +
				"gstreamer1-plugins-bad-free-zbar (Fedora).",
		);
		System.exit(0);
	}

	const stdout = new Gio.UnixOutputStream({ fd: 1, close_fd: false });

	const source: string = System.programArgs[0] ?? "v4l2src";
	// zbar (gst-plugins-bad) does the decoding and posts the result on the bus
	const pipeline = Gst.parse_launch(
		`${source} ! videoconvert ! videoscale ! ` +
			`video/x-raw,format=I420,width=${WIDTH},height=${HEIGHT} ! ` +
			// mirrored after zbar: self-view aiming, decoding sees the real image
			"zbar ! videoflip method=horizontal-flip ! " +
			"videoconvert ! video/x-raw,format=RGBA ! " +
			"appsink name=sink max-buffers=1 drop=true",
	) as Gst.Bin;
	const sink = pipeline.get_by_name("sink")!;
	const loop = GLib.MainLoop.new(null, false);

	pipeline.get_bus()!.add_watch(GLib.PRIORITY_DEFAULT, (_bus, msg) => {
		if (msg.type === Gst.MessageType.ERROR) loop.quit();
		if (msg.type === Gst.MessageType.ELEMENT) {
			const s = msg.get_structure();
			if (s?.get_name() === "barcode") {
				printerr("QR\t" + s.get_string("symbol"));
				loop.quit();
			}
		}
		return true;
	});

	pipeline.set_state(Gst.State.PLAYING);

	// poll from the main thread; emit-signals would call us from the streaming thread
	GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
		// emit() is typed void; try-pull-sample returns a sample
		const sample = sink.emit("try-pull-sample", 0) as unknown as Gst.Sample | null;
		if (!sample) return GLib.SOURCE_CONTINUE;
		const buffer = sample.get_buffer();
		if (!buffer) return GLib.SOURCE_CONTINUE;
		const [ok, map] = buffer.map(Gst.MapFlags.READ);
		if (!ok) return GLib.SOURCE_CONTINUE;
		try {
			stdout.write_all(map.data, null);
		} catch {
			buffer.unmap(map);
			loop.quit(); // reader hung up — cancelled
			return GLib.SOURCE_REMOVE;
		}
		buffer.unmap(map);
		return GLib.SOURCE_CONTINUE;
	});

	GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 60, () => {
		loop.quit();
		return GLib.SOURCE_REMOVE;
	});

	loop.run();
	pipeline.set_state(Gst.State.NULL);
	System.exit(0);
}

main();
