# Wi-Fi QR Scan

GNOME Shell extension that adds a **Scan QR Code…** item to the Wi-Fi quick settings menu. Scans a Wi-Fi QR code (`WIFI:T:WPA;S:...;P:...;;`) with the webcam and connects via NetworkManager.

QR decoding is done by [jsQR](https://github.com/cozmo/jsQR) bundled into a small `gjs` helper that reads camera frames via GStreamer — no packages to install beyond the extension itself.

## Build & install

```sh
make install
```

Then log out and back in (Wayland), and enable:

```sh
gnome-extensions enable wifi-qr-scan@donnybeelo.github.com
```
