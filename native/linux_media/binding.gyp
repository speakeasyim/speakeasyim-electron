{
  "targets": [
    {
      "target_name": "linux_capture_addon",
      "sources": [
        "src/linux_capture_addon.cpp",
        "src/LinuxCaptureConfig.cpp",
        "src/LinuxHardwareProvider.cpp",
        "src/NativeSinkBridge.cpp"
      ],
      "include_dirs": [
        "node_modules/node-addon-api",
        "../shared_abi",
        "<!@(pkg-config --cflags-only-I gstreamer-1.0 gstreamer-app-1.0 gstreamer-video-1.0 glib-2.0 x11 | sed s/-I//g)"
      ],
      "defines": [
        "NAPI_VERSION=8",
        "NAPI_CPP_EXCEPTIONS",
        "NODE_ADDON_API_DISABLE_DEPRECATED"
      ],
      "cflags_cc": [
        "<!@(pkg-config --cflags-only-other gstreamer-1.0 gstreamer-app-1.0 gstreamer-video-1.0 glib-2.0 x11)",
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
      "conditions": [
        [
          "OS=='linux'",
          {
            "libraries": [
              "<!@(pkg-config --libs gstreamer-1.0 gstreamer-app-1.0 gstreamer-video-1.0 glib-2.0 x11)"
            ]
          }
        ]
      ]
    }
  ]
}
