{
  "variables": {
    "WindowsTargetPlatformVersion%": "<!(node -p \"process.env.WindowsTargetPlatformVersion || '10.0.26100.0'\")",
  },
  "targets": [
    {
      "target_name": "capture_addon",
      "sources": [
        "capture_addon.cpp",
        "SimpleCapture.cpp",
        "CaptureDeviceLoss.cpp",
        "WgcCaptureSession.cpp",
        "BgraToNv12Converter.cpp",
        "CaptureOutputSizing.cpp",
        "CaptureSetupParser.cpp",
        "WindowList.cpp",
        "WindowThumbnail.cpp",
        "MonitorList.cpp",
        "util.h",
        "debug_log.cpp",
        "util.cpp",
        "LoopbackCapture.cpp",
        "MediaSessionManager.cpp",
        "mediaSession/AudioEncoderPipeline.cpp",
        "mediaSession/MediaFoundationOutput.cpp",
        "mediaSession/TopologyBranchGpu.cpp",
        "mediaSession/EncoderRuntimePump.cpp",
        "mediaSession/VideoEncoderSelection.cpp",
        "mediaSession/MediaFoundationDiagnostics.cpp",
        "mediaSession/H264BitstreamParse.cpp",
        "mediaSession/VideoEncoderTypeConfig.cpp",
        "InMemoryByteStream.cpp",
        "FragmentNotifier.cpp",
        "AudioSamplesNotifier.cpp",
        "CaptureLifecycleNotifier.cpp",
        "CaptureMetrics.cpp",
        "NativeSinkRegistry.cpp"
      ],
      "include_dirs": [
        "<!@(node -p \"require('node-addon-api').include\")",
        "C:/Program Files (x86)/Windows Kits/10/Include/<(WindowsTargetPlatformVersion)/um",
        "C:/Program Files (x86)/Windows Kits/10/Include/<(WindowsTargetPlatformVersion)/winrt",
        "C:/Program Files (x86)/Windows Kits/10/Include/<(WindowsTargetPlatformVersion)/shared",
        "<(module_root_dir)/deps",
        "<(module_root_dir)/../native/shared_abi"
      ],
      "dependencies": [
        "<!(node -p \"require('node-addon-api').gyp\")"
      ],
      "libraries": [
        "mfplat.lib",
        "mfuuid.lib",
        "mfreadwrite.lib",
        "mmdevapi.lib",
        "user32.lib",
        "gdi32.lib",
        "ole32.lib"
      ],
      "cflags!": [ "-fno-exceptions" ],
      "cflags_cc!": [ "-fno-exceptions" ],
      "defines": [ 
        "NAPI_DISABLE_CPP_EXCEPTIONS",
        "UNICODE",
        "WIN32_LEAN_AND_MEAN",
        "NOMINMAX"
      ],
      "msvs_settings": {
        "VCCLCompilerTool": { 
          "ExceptionHandling": 1,
          "AdditionalOptions": [
            "/std:c++20",
            "/EHsc",
            "/bigobj",
            "/d2FH4-",
          ],
          "AdditionalIncludeDirectories": [
            "<(module_root_dir)/deps",
            "<(module_root_dir)/../native/shared_abi",
          ]
        },
        "VCLinkerTool": {
          "AdditionalDependencies": [
            "windowsapp.lib",
            "d3d11.lib",
            "dxgi.lib",
            "dwmapi.lib",
            "mfplat.lib",
            "mfuuid.lib",
            "mf.lib",
            "mfreadwrite.lib",
            "d3dcompiler.lib",
            "mmdevapi.lib",
            "dxguid.lib",
            "evr.lib",
            "user32.lib",
        "gdi32.lib",
            "ole32.lib"
            
          ]
        },
        "msvs_windows_target_platform_version": "<(WindowsTargetPlatformVersion)"
      },
      "configurations": {
        "Release": {
          "msvs_settings": {
            "VCCLCompilerTool": {
              "DebugInformationFormat": 3,
              "Optimization": 2,
              "InlineFunctionExpansion": 2,
              "EnableIntrinsicFunctions": "true",
              "FavorSizeOrSpeed": 1,
              "WholeProgramOptimization": "true",
              "AdditionalOptions": [
                "/Gy",
                "/Gw"
              ]
            },
            "VCLinkerTool": {
              "GenerateDebugInformation": "true",
              "LinkTimeCodeGeneration": 1,
              "OptimizeReferences": 2,
              "EnableCOMDATFolding": 2
            }
          }
        }
      }
    },
    {
      "target_name": "ptt_addon",
      "sources": [
        "ptt_addon.cpp",
        "debug_log.cpp",
        "KeyDetector.cpp",
        "KeyEventNotifier.cpp"
      ],
      "include_dirs": [
        "<!@(node -p \"require('node-addon-api').include\")",
        "C:/Program Files (x86)/Windows Kits/10/Include/<(WindowsTargetPlatformVersion)/um",
        "C:/Program Files (x86)/Windows Kits/10/Include/<(WindowsTargetPlatformVersion)/shared"
      ],
      "dependencies": [
        "<!(node -p \"require('node-addon-api').gyp\")"
      ],
      "libraries": [
        "user32.lib",
        "gdi32.lib",
        "ole32.lib"
      ],
      "cflags!": [ "-fno-exceptions" ],
      "cflags_cc!": [ "-fno-exceptions" ],
      "defines": [
        "NAPI_DISABLE_CPP_EXCEPTIONS",
        "UNICODE",
        "WIN32_LEAN_AND_MEAN",
        "NOMINMAX"
      ],
      "msvs_settings": {
        "VCCLCompilerTool": {
          "ExceptionHandling": 1,
          "AdditionalOptions": [
            "/std:c++20",
            "/EHsc",
            "/bigobj",
            "/d2FH4-"
          ]
        },
        "VCLinkerTool": {
          "AdditionalDependencies": [
            "user32.lib",
        "gdi32.lib",
            "ole32.lib"
          ]
        },
        "msvs_windows_target_platform_version": "<(WindowsTargetPlatformVersion)"
      },
      "configurations": {
        "Release": {
          "msvs_settings": {
            "VCCLCompilerTool": {
              "Optimization": 2,
              "InlineFunctionExpansion": 2,
              "EnableIntrinsicFunctions": "true",
              "FavorSizeOrSpeed": 1,
              "WholeProgramOptimization": "true",
              "AdditionalOptions": [
                "/Gy",
                "/Gw"
              ]
            },
            "VCLinkerTool": {
              "LinkTimeCodeGeneration": 1,
              "OptimizeReferences": 2,
              "EnableCOMDATFolding": 2
            }
          }
        }
      }
    },
    {
      "target_name": "process_qos_addon",
      "sources": [
        "process_qos_addon.cpp"
      ],
      "include_dirs": [
        "<!@(node -p \"require('node-addon-api').include\")",
        "C:/Program Files (x86)/Windows Kits/10/Include/<(WindowsTargetPlatformVersion)/um",
        "C:/Program Files (x86)/Windows Kits/10/Include/<(WindowsTargetPlatformVersion)/shared"
      ],
      "dependencies": [
        "<!(node -p \"require('node-addon-api').gyp\")"
      ],
      "cflags!": [ "-fno-exceptions" ],
      "cflags_cc!": [ "-fno-exceptions" ],
      "defines": [
        "NAPI_DISABLE_CPP_EXCEPTIONS",
        "UNICODE",
        "WIN32_LEAN_AND_MEAN",
        "NOMINMAX"
      ],
      "msvs_settings": {
        "VCCLCompilerTool": {
          "ExceptionHandling": 1,
          "AdditionalOptions": [
            "/std:c++20",
            "/EHsc"
          ]
        },
        "msvs_windows_target_platform_version": "<(WindowsTargetPlatformVersion)"
      }
    }
  ]
}
