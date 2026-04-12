{
  description = "GNOME Shell extension that highlights shared windows and monitors";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      lib = nixpkgs.lib;
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      forAllSystems = f: lib.genAttrs systems (system: f system);
      uuid = "share-window-highlight@blacksheeep";
      mkPackage = system:
        let
          pkgs = import nixpkgs { inherit system; };
        in
        pkgs.stdenvNoCC.mkDerivation {
          pname = "gnome-shell-extension-share-window-highlight";
          version = "6";
          src = ./.;

          nativeBuildInputs = [
            pkgs.glib
          ];

          installPhase = ''
            runHook preInstall

            extDir="$out/share/gnome-shell/extensions/${uuid}"
            mkdir -p "$extDir/schemas"

            cp extension.js metadata.json prefs.js stylesheet.css README.md LICENSE "$extDir/"
            cp schemas/*.xml "$extDir/schemas/"

            glib-compile-schemas "$extDir/schemas"

            runHook postInstall
          '';

          meta = with pkgs.lib; {
            description = "Draw a visible frame around windows or monitors selected for screen sharing on GNOME Shell";
            homepage = "https://github.com/FHNW-Security-Lab/GnomeScreenShareHighlight";
            license = licenses.gpl3Only;
            platforms = platforms.linux;
          };
        };
    in
    {
      packages = forAllSystems (system: {
        default = mkPackage system;
      });

      nixosModules.default = { config, lib, pkgs, ... }:
        let
          cfg = config.programs.share-window-highlight;
        in
        {
          options.programs.share-window-highlight.enable = lib.mkEnableOption "Shared Window Highlight GNOME Shell extension";

          config = lib.mkIf cfg.enable {
            environment.systemPackages = [
              self.packages.${pkgs.system}.default
            ];
          };
        };
    };
}
