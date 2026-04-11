{
  description = "GNOME Shell extension that highlights the shared window or monitor on GNOME 50 Wayland";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs = { self, nixpkgs }:
    let
      lib = nixpkgs.lib;
      metadata = builtins.fromJSON (builtins.readFile ./metadata.json);
      uuid = metadata.uuid;
      version = builtins.toString metadata.version;
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      forAllSystems = f: lib.genAttrs systems (system: f system);
    in {
      packages = forAllSystems (system:
        let
          pkgs = import nixpkgs { inherit system; };
        in {
          default = pkgs.stdenvNoCC.mkDerivation {
            pname = "gnome-shell-extension-share-window-highlight";
            inherit version;
            src = ./.;

            nativeBuildInputs = [ pkgs.glib ];
            dontBuild = true;

            installPhase = ''
              extdir="$out/share/gnome-shell/extensions/${uuid}"

              mkdir -p "$extdir/schemas"
              cp extension.js metadata.json prefs.js stylesheet.css README.md "$extdir/"
              cp schemas/org.gnome.shell.extensions.share-window-highlight.gschema.xml \
                "$extdir/schemas/"

              glib-compile-schemas "$extdir/schemas"
            '';

            passthru = {
              extensionUuid = uuid;
            };

            meta = with pkgs.lib; {
              description = metadata.description;
              homepage = metadata.url;
              license = licenses.gpl3Only;
              platforms = platforms.linux;
            };
          };
        });

      nixosModules.default = { config, lib, pkgs, ... }:
        let
          cfg = config.programs.share-window-highlight;
        in {
          options.programs.share-window-highlight.enable =
            lib.mkEnableOption "the Shared Window Highlight GNOME Shell extension";

          config = lib.mkIf cfg.enable {
            environment.systemPackages = [ self.packages.${pkgs.system}.default ];
          };
        };
    };
}
