{
  "targets": [
    {
      "target_name": "linux_ptt_addon",
      "sources": [
        "src/linux_ptt_addon.cpp",
        "src/LinuxPttMonitor.cpp",
        "src/LinuxPttSystem.cpp"
      ],
      "include_dirs": [
        "node_modules/node-addon-api",
        "<!@(pkg-config --cflags-only-I gio-2.0 libudev | sed s/-I//g)"
      ],
      "defines": [
        "NAPI_VERSION=8",
        "NAPI_CPP_EXCEPTIONS",
        "NODE_ADDON_API_DISABLE_DEPRECATED"
      ],
      "cflags_cc": [
        "<!@(pkg-config --cflags-only-other gio-2.0 libudev)",
        "-std=c++20",
        "-fexceptions",
        "-frtti",
        "-Wall",
        "-Wextra"
      ],
      "cflags_cc!": [
        "-fno-exceptions",
        "-fno-rtti"
      ],
      "libraries": [
        "<!@(pkg-config --libs gio-2.0 libudev)"
      ]
    }
  ]
}
