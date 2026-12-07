{ pkgs, ... }:
{
  name = "storm-software/powerlines";

  dotenv = {
    enable = true;
    filename = [
      ".env"
      ".env.local"
    ];
    disableHint = true;
  };

  # sharp finds the host's /usr/lib libvips and tries to compile against it,
  # but the nix toolchain can't see /usr/include. Use the prebuilt binary.
  env.SHARP_IGNORE_GLOBAL_LIBVIPS = "1";

  packages = with pkgs; [
    capnproto
  ];
}
