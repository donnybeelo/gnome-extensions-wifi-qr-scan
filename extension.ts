import Clutter from "gi://Clutter";
import Cogl from "gi://Cogl";
import Gio from "gi://Gio";
import GLib from "gi://GLib";
import St from "gi://St";

import { Extension } from "resource:///org/gnome/shell/extensions/extension.js";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import * as PopupMenu from "resource:///org/gnome/shell/ui/popupMenu.js";

// keep in sync with WIDTH/HEIGHT in helper.ts
const FRAME_W = 640;
const FRAME_H = 480;
const FRAME_BYTES = FRAME_W * FRAME_H * 4;

// Parses "WIFI:T:WPA;S:MyNet;P:secret;;" into {T, S, P, H}, honoring \-escapes
function parseWifiQr(str: string): Record<string, string> | null {
	if (!str.toUpperCase().startsWith("WIFI:")) return null;
	const fields: Record<string, string> = {};
	let key = "",
		val = "",
		inVal = false;
	for (let i = 5; i < str.length; i++) {
		const c = str[i];
		if (c === "\\") {
			val += str[++i] ?? "";
		} else if (!inVal && c === ":") {
			inVal = true;
		} else if (c === ";") {
			if (key) fields[key] = val;
			key = "";
			val = "";
			inVal = false;
		} else if (inVal) {
			val += c;
		} else {
			key += c;
		}
	}
	return fields["S"] ? fields : null;
}

export default class WifiQrScanExtension extends Extension {
	_item: PopupMenu.PopupSubMenuMenuItem | null = null;
	_preview: Clutter.Actor | null = null;
	_status: St.Label | null = null;
	_image: any = null; // St.ImageContent
	_proc: Gio.Subprocess | null = null;
	_cancel: Gio.Cancellable | null = null;
	_retryId: number | null = null;
	_toggleMenu: any = null;
	_menuSignal: number | null = null;
	_itemSignal: number | null = null;

	override enable(): void {
		if (!this._addItem()) {
			// Wi-Fi toggle may not exist yet at session startup
			this._retryId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 5, () => {
				this._addItem();
				this._retryId = null;
				return GLib.SOURCE_REMOVE;
			});
		}
	}

	override disable(): void {
		if (this._retryId) GLib.Source.remove(this._retryId);
		this._retryId = null;
		this._stop();
		if (this._toggleMenu && this._menuSignal)
			this._toggleMenu.disconnect(this._menuSignal);
		this._toggleMenu = null;
		this._menuSignal = null;
		if (this._item && this._itemSignal)
			this._item.menu.disconnect(this._itemSignal);
		this._itemSignal = null;
		this._status?.destroy();
		this._preview?.destroy();
		this._item?.destroy();
		this._item = null;
		this._preview = null;
		this._status = null;
		this._image = null;
	}

	_addItem(): boolean {
		// private shell internals, no public API to reach the Wi-Fi toggle menu
		const toggle = (Main.panel.statusArea as any).quickSettings?._network
			?._wirelessToggle;
		if (!toggle) return false;

		this._item = new PopupMenu.PopupSubMenuMenuItem("Scan QR Code", false);
		this._image = St.ImageContent.new_with_preferred_size(FRAME_W, FRAME_H);
		this._preview = new Clutter.Actor({
			width: 280,
			height: 210,
			xExpand: true,
			xAlign: Clutter.ActorAlign.CENTER,
			contentGravity: Clutter.ContentGravity.RESIZE_ASPECT,
			content: this._image,
		});
		// shown in place of the preview when the helper can't scan
		this._status = new St.Label({ visible: false });
		this._status.clutterText.lineWrap = true;
		const row = new PopupMenu.PopupBaseMenuItem({ reactive: false });
		row.add_child(this._preview);
		row.add_child(this._status);
		this._item.menu.addMenuItem(row);

		// expanding the row starts the scan, collapsing cancels it
		this._itemSignal = this._item.menu.connect(
			"open-state-changed",
			(_menu: unknown, open: boolean) => {
				if (open) this._scan();
				else this._stop();
				return undefined;
			},
		);
		// collapse (and stop) when quick settings itself closes
		this._toggleMenu = toggle.menu;
		this._menuSignal = toggle.menu.connect(
			"open-state-changed",
			(_menu: unknown, open: boolean) => {
				if (!open) this._item?.menu.close();
				return undefined;
			},
		);
		toggle.menu.addMenuItem(this._item);
		return true;
	}

	_scan(): void {
		if (this._proc) return;
		this._status?.hide();
		this._preview?.show();
		let proc: Gio.Subprocess;
		try {
			proc = Gio.Subprocess.new(
				["gjs", "-m", `${this.path}/helper.js`],
				Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
			);
		} catch {
			Main.notifyError("Wi-Fi QR Scan", "Failed to start QR scanner");
			return;
		}
		this._proc = proc;
		this._cancel = new Gio.Cancellable();
		this._readFrames(proc.get_stdout_pipe()!);
		this._readResult(
			new Gio.DataInputStream({ base_stream: proc.get_stderr_pipe()! }),
		);
	}

	_stop(): void {
		this._cancel?.cancel();
		this._cancel = null;
		this._proc?.force_exit();
		this._proc = null;
	}

	// stdout is a stream of fixed-size raw RGBA frames — paint each one
	_readFrames(stream: Gio.InputStream): void {
		const frame = new Uint8Array(FRAME_BYTES);
		let have = 0;
		const step = (): void => {
			stream.read_bytes_async(
				FRAME_BYTES - have,
				GLib.PRIORITY_DEFAULT,
				this._cancel,
				(s, res) => {
					let chunk: Uint8Array | null;
					try {
						chunk = s!.read_bytes_finish(res).get_data();
					} catch {
						return; // cancelled
					}
					if (!chunk || chunk.length === 0) return; // EOF
					frame.set(chunk, have);
					have += chunk.length;
					if (have === FRAME_BYTES) {
						have = 0;
						this._paint(frame);
					}
					step();
				},
			);
		};
		step();
	}

	_paint(frame: Uint8Array): void {
		try {
			// GNOME 50+: St.ImageContent.set_bytes needs the Cogl context
			const ctx = (globalThis as any).global.stage.context
				.get_backend()
				.get_cogl_context();
			this._image?.set_bytes(
				ctx,
				frame,
				Cogl.PixelFormat.RGBA_8888,
				FRAME_W,
				FRAME_H,
				FRAME_W * 4,
			);
		} catch {
			// 45–49: inherited Clutter.Image API, no context argument
			this._image?.set_data(
				frame,
				Cogl.PixelFormat.RGBA_8888,
				FRAME_W,
				FRAME_H,
				FRAME_W * 4,
			);
		}
	}

	// stderr carries the decode result ("QR\t<data>"); other lines are gst noise
	_readResult(stream: Gio.DataInputStream): void {
		stream.read_line_async(GLib.PRIORITY_DEFAULT, this._cancel, (s, res) => {
			let line: string | null = null;
			try {
				[line] = s!.read_line_finish_utf8(res);
			} catch {
				return; // cancelled
			}
			if (line === null) {
				// helper exited (timeout or camera error)
				this._stop();
				this._item?.menu.close();
				return;
			}
			if (line.startsWith("ERR\t")) {
				this._stop();
				this._preview?.hide();
				this._status?.set_text(line.slice(4));
				this._status?.show();
				return;
			}
			if (line.startsWith("QR\t")) {
				const data = line.slice(3);
				this._item?.menu.close();
				(Main.panel as any).closeQuickSettings?.();
				this._connect(data);
				return;
			}
			this._readResult(stream);
		});
	}

	_connect(data: string): void {
		const f = parseWifiQr(data);
		if (!f) {
			Main.notifyError("Wi-Fi QR Scan", "Not a Wi-Fi QR code");
			return;
		}
		const ssid = f["S"]!;
		const args = ["nmcli", "device", "wifi", "connect", ssid];

		if (f["P"]) args.push("password", f["P"]);
		if (f["H"] === "true") args.push("hidden", "yes");
		const proc = Gio.Subprocess.new(args, Gio.SubprocessFlags.STDERR_PIPE);
		proc.communicate_utf8_async(null, null, (p, res) => {
			let err = "";
			try {
				[, , err] = p!.communicate_utf8_finish(res) as unknown as [
					boolean,
					string,
					string,
				];
			} catch {}
			if (p!.get_successful())
				Main.notify("Wi-Fi QR Scan", `Connected to ${ssid}`);
			else
				Main.notifyError(
					"Wi-Fi QR Scan",
					err.trim() || `Failed to connect to ${ssid}`,
				);
		});
	}
}
