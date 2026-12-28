<p align="center"><img src="res/sparkler.svg" width="256"></p>

<p align="center">Live Wallpaper for GNOME</p>  
<p align="center">Hanabi 花火【はなび】(n) fireworks</p>
<p align="center">( ・ω・)o─━・*:'・:・゜'・:※</p>

# GNOME Shell Extension - Hanabi

A live video wallpaper extension for GNOME Shell. This repository is a fork
of [jeffshee/gnome-ext-hanabi](https://github.com/jeffshee/gnome-ext-hanabi)
with additional features and fixes.

## Demo 📽️

Please click on the image to view _(redirect to YouTube)_

[![](https://i3.ytimg.com/vi/BWjXl4h9_BA/maxresdefault.jpg)](https://www.youtube.com/watch?v=BWjXl4h9_BA)
[Wallpaper used in demo](https://www.youtube.com/watch?v=2pBj0RKN3Y8)

## Requirements

- GNOME Shell **50 or later**
- **Wayland** session

> [!NOTE]
> This fork tracks upstream's `main` branch — the TypeScript rewrite.
> Upstream also maintains frozen `javascript` (GNOME 45–49) and `legacy`
> (42–44) branches; this fork carries only `main`.

## Installation

1. Clone the repository:

    ```bash
    git clone https://github.com/DanielJShen/gnome-ext-hanabi.git
    ```

2. Run the installation script:

    ```bash
    cd gnome-ext-hanabi
    make install
    ```

    **Build dependencies**
    - `meson`, `node`, and `npm`

3. Restart GNOME Shell

4. Enable the Hanabi extension

5. Choose your video wallpaper in the extension preference window

Alternatively, download the `.shell-extension.zip` asset from a
[GitHub Release](https://github.com/DanielJShen/gnome-ext-hanabi/releases)
and install it with `gnome-extensions install`.

### Distro-specific Guides

See the [distro-specific guides](docs/distro/) for installation instructions.

### Troubleshooting

1. The video doesn't play / The extension is enabled but nothing happens  
   The GTK4 media backend is not pre-installed on some distributions (such as PopOS).

    To install the backend:  
     `sudo apt install libgtk-4-media-gstreamer`

2. High CPU usage during video playback (proprietary NVIDIA)  
   Your hardware acceleration may not work properly, see this [issue](https://gitlab.freedesktop.org/gstreamer/gst-plugins-bad/-/issues/1478).

    To delete the GStreamer cache:  
     `rm -rf ~/.cache/gstreamer-1.0/`  
     After that, check if `gst-inspect-1.0 nvcodec` reports all its features.

3. Blur My Shell — wallpaper becomes semi-transparent  
   If you use the [Blur My Shell](https://github.com/aunetx/blur-my-shell) extension with **Applications → Applications blur → Enable all by default** turned on, add an exception for the Hanabi renderer.

    In Blur My Shell settings, go to **Applications → Applications blur → Blacklist** and add:  
     `io.github.jeffshee.HanabiRenderer`

## Advanced Usage

<details>
<summary>Video backend selection &amp; scripting</summary>

Hanabi uses `gtk4paintablesink` (from GStreamer) as the default video sink, which offers good performance and broad compatibility.

Optionally, `clappersink` from [Clapper](https://github.com/Rafostar/clapper) can be used instead via **Preferences → Developer → Prefer clappersink**. Clapper must be installed **from the package manager and not from Flatpak/Snap** for this to work.

> There is a known [compatibility issue](https://github.com/Rafostar/clapper/issues/560) with `clappersink` on native installs with GStreamer 1.26+. If you encounter crashes after enabling this option, please disable it.

For more advanced customization, learn how to write scripts for Hanabi extension!  
Check out the [scripting guide](docs/scripting.md) for detailed instructions and examples.

</details>

## Changes in this fork

This fork tracks upstream `main` (the TypeScript rewrite, GNOME 50+, Wayland
only) and adds the following on top.

### Features

- **Renderer GPU selection** — a new _Renderer GPU_ setting (Auto / NVIDIA /
  AMD) in the Experimental preferences group runs the video renderer
  subprocess on a specific GPU. On hybrid-GPU machines this forces the dGPU
  via PRIME render offload (NVIDIA, including NVDEC decoding) or the Mesa
  render node (AMD). The renderer restarts immediately when the setting
  changes.
- **Per Monitor pause** — a new _Per Monitor_ mode for _Pause on Maximize or
  Fullscreen_: monitors covered by a maximized or fullscreen window fade out
  their wallpaper, while uncovered monitors keep playing. Playback pauses only
  once every monitor is covered, and the overview and lock screen always show
  the wallpaper.
- **Random wallpaper start** — in Random mode, the wallpaper picked at startup
  is random instead of resuming the last one.

### Fixes

- **Renderer never starting** — `InjectionManager.overrideMethod()` on GNOME
  45+ expects a factory function; the overrides now pass one, so `enable()`
  no longer aborts before the renderer is launched.
- **Stack overflow on repeated toggling** — alongside other shell-modifying
  extensions (e.g. DING), wrapper chains could grow on every enable/disable
  cycle until the shell crashed. Installed wrappers are now tagged, the true
  original is remembered per prototype, and stale wrappers are replaced
  instead of wrapped again.
- **Black wallpaper / gray overview** — re-entrant `get_window_actors()` calls
  are served from the true original, and throws from a broken third-party
  wrapper no longer propagate into shell callers.
- **GtkMediaFile loop freeze and file-descriptor leak** when the video file
  changes.
- **Playback state** — DBus signals are cleaned up on disable, and unexpected
  playback stops are recovered from.
- The renderer is **no longer restarted when the monitor layout is
  unchanged**.
- **Orphaned renderer processes** are matched by argv when killed, so
  unrelated processes are never touched.

## Development

See the [development guide](docs/dev.md) for instructions.

Feel free to open an issue for problems or suggestions 🤗  
Contributions to this fork are welcome! 🚀

Icons made by [Freepik](http://www.freepik.com/) from [Flaticon](https://www.flaticon.com)
