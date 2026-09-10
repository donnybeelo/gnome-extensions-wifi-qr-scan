# Wi-Fi QR Scan

GNOME Shell extension that adds a **Scan QR Code…** item to the Wi-Fi quick settings menu. Scans a Wi-Fi QR code (`WIFI:T:WPA;S:...;P:...;;`) with the webcam and connects via NetworkManager.

QR decoding is done by GStreamer's `zbar` element in a small `gjs` helper. Requires **gst-plugins-bad** (Debian/Ubuntu: `gstreamer1.0-plugins-bad`, Fedora: `gstreamer1-plugins-bad-free-zbar`).

## Build & install

```sh
make install
```

Then log out and back in (Wayland), and enable:

```sh
gnome-extensions enable wifi-qr-scan@donnybeelo.github.com
```
