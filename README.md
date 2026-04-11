# Shared Window Highlight

GNOME 50 extension for Wayland that draws a frame around windows or monitors selected for screen sharing.

## How it works

GNOME does not expose the active shared window directly through the public portal API. This extension works around that by watching Mutter's private `org.gnome.Mutter.ScreenCast` D-Bus traffic and extracting the `RecordWindow` `window-id` values used when a share starts.

The extension then keeps a visible frame around the matching `Meta.Window` or shared monitor.

## Current scope

- Works for window and monitor shares started after the extension is enabled
- Supports multiple shared windows in one session
- Supports monitor-only shares
- Targets GNOME Shell `50` on Wayland
- Includes preferences for frame color and frame strength

## Known limitation

If a screen sharing session was already active before the extension was enabled, GNOME does not expose enough state to recover the shared window retroactively. Enable the extension before starting the share.

## Install

### Arch Linux package

Install from the bundled Arch packaging:

```bash
paru -Bi dist
```

Then enable the extension:

```bash
gnome-extensions enable share-window-highlight@blacksheeep
```

### Nix / NixOS

Install the package directly from the flake:

```bash
nix profile install github:FHNW-Security-Lab/GnomeScreenShareHighlight
```

Or add it to a NixOS flake configuration:

```nix
{
  inputs.share-window-highlight.url = "github:FHNW-Security-Lab/GnomeScreenShareHighlight";

  outputs = { self, nixpkgs, share-window-highlight, ... }: {
    nixosConfigurations.host = nixpkgs.lib.nixosSystem {
      system = "x86_64-linux";
      modules = [
        share-window-highlight.nixosModules.default
        {
          programs.share-window-highlight.enable = true;
        }
      ];
    };
  };
}
```

Then rebuild and enable the extension:

```bash
sudo nixos-rebuild switch --flake .#host
gnome-extensions enable share-window-highlight@blacksheeep
```

### Manual install

Copy or symlink this directory to:

`~/.local/share/gnome-shell/extensions/share-window-highlight@blacksheeep`

Then enable it:

```bash
glib-compile-schemas ~/.local/share/gnome-shell/extensions/share-window-highlight@blacksheeep/schemas
gnome-extensions enable share-window-highlight@blacksheeep
```

Log out and back in if GNOME Shell does not pick it up immediately.

Open preferences after enabling:

```bash
gnome-extensions prefs share-window-highlight@blacksheeep
```
