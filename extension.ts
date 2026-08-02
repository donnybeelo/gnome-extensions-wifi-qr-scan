import Clutter from "gi://Clutter";
import Cogl from "gi://Cogl";
import Gio from "gi://Gio";
import GLib from "gi://GLib";
import NM from "gi://NM";
import St from "gi://St";

import * as Config from "resource:///org/gnome/shell/misc/config.js";
import { Extension } from "resource:///org/gnome/shell/extensions/extension.js";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import * as PopupMenu from "resource:///org/gnome/shell/ui/popupMenu.js";

// keep in sync with WIDTH/HEIGHT in helper.ts
const FRAME_W = 640;
const FRAME_H = 480;
const FRAME_BYTES = FRAME_W * FRAME_H * 4;

// St.ImageContent.set_bytes gained a Cogl context argument in GNOME 50
const SHELL_MAJOR = parseInt(Config.PACKAGE_VERSION, 10);

// the Wi-Fi toggle and its menu are private shell internals, absent from @girs
type WirelessToggle = { menu: PopupMenu.PopupMenu };

// Parses "WIFI:T:WPA;S:MyNet;P:secret;;" into {T, S, P, H}, honoring \-escapes
function parseWifiQr(str: string): Record<string, string> | null {
	if (!str.toUpperCase().startsWith("WIFI:")) return null;
	const fields: Record<string, string> = {};
	for (const [, k, v] of str.slice(5).matchAll(/([A-Za-z]+):((?:\\.|[^;])*);/g))
		fields[k!] = v!.replace(/\\(.)/g, "$1");
	return fields["S"] ? fields : null;
}

export default class WifiQrScanExtension extends Extension {
	_item: PopupMenu.PopupSubMenuMenuItem | null = null;
	_preview: Clutter.Actor | null = null;
	_status: St.Label | null = null;
	_image: St.ImageContent | null = null;
	_proc: Gio.Subprocess | null = null;
	_cancel: Gio.Cancellable | null = null;
	_retryId: number | null = null;
	_toggleMenu: PopupMenu.PopupMenu | null = null;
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
		const toggle: WirelessToggle | undefined = (
			Main.panel.statusArea.quickSettings as any
		)._network?._wirelessToggle;
		if (!toggle) return false;

		this._item = new PopupMenu.PopupSubMenuMenuItem(this.gettext("Scan QR Code"), false);
		this._image = St.ImageContent.new_with_preferred_size(
			FRAME_W,
			FRAME_H,
		) as St.ImageContent;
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
			(_menu: unknown, open: boolean): undefined => {
				if (open) this._scan();
				else this._stop();
			},
		);
		// collapse (and stop) when quick settings itself closes
		this._toggleMenu = toggle.menu;
		this._menuSignal = toggle.menu.connect(
			"open-state-changed",
			(_menu: unknown, open: boolean): undefined => {
				if (!open) this._item?.menu.close();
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
			Main.notifyError(
				this.metadata.name,
				this.gettext("Failed to start QR scanner"),
			);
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
		if (SHELL_MAJOR >= 50) {
			const ctx = global.stage.context
				.get_backend()
				.get_cogl_context();
			this._image!.set_bytes(
				ctx,
				frame,
				Cogl.PixelFormat.RGBA_8888,
				FRAME_W,
				FRAME_H,
				FRAME_W * 4,
			);
		} else {
			// 45–49: inherited Clutter.Image API, no context argument
			// 45–49 signature, absent from the @girs typings
			(this._image as any).set_data(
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
				Main.panel.closeQuickSettings();
				this._connect(data);
				return;
			}
			this._readResult(stream);
		});
	}

	// NetworkManager over its own API — never nmcli, whose argv (and so the
	// Wi-Fi password) is readable by every local process via /proc
	_connect(data: string): void {
		const f = parseWifiQr(data);
		if (!f) {
			Main.notifyError(this.metadata.name, this.gettext("Not a Wi-Fi QR code"));
			return;
		}
		NM.Client.new_async(null, (_o, res) => {
			let client: NM.Client;
			try {
				client = NM.Client.new_finish(res);
			} catch (e) {
				Main.notifyError(this.metadata.name, (e as Error).message);
				return;
			}
			const device = client
				.get_devices()
				.find((d) => d instanceof NM.DeviceWifi);
			if (!device) {
				Main.notifyError(
					this.metadata.name,
					this.gettext("No Wi-Fi device available"),
				);
				return;
			}
			client.add_and_activate_connection_async(
				this._profile(f),
				device,
				null,
				null,
				(c, r) => {
					try {
						c!.add_and_activate_connection_finish(r);
					} catch (e) {
						Main.notifyError(this.metadata.name, (e as Error).message);
						return;
					}
					Main.notify(
						this.metadata.name,
						this.gettext("Connecting to %s").format(f["S"]!),
					);
				},
			);
		});
	}

	_profile(f: Record<string, string>): NM.SimpleConnection {
		const ssid = f["S"]!;
		const password = f["P"] ?? "";
		const type = (f["T"] ?? "").toUpperCase();

		const conn = new NM.SimpleConnection();
		conn.add_setting(
			new NM.SettingConnection({
				id: ssid,
				uuid: NM.utils_uuid_generate(),
				type: "802-11-wireless",
			}),
		);
		conn.add_setting(
			new NM.SettingWireless({
				ssid: new GLib.Bytes(new TextEncoder().encode(ssid)),
				hidden: f["H"] === "true",
			}),
		);
		if (password)
			conn.add_setting(
				new NM.SettingWirelessSecurity({
					keyMgmt: type === "SAE" ? "sae" : "wpa-psk",
					psk: password,
				}),
			);
		return conn;
	}
}
