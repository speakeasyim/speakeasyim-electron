cmake_minimum_required(VERSION 3.15)
project(mediasoup_sender)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

# Platform detection and configuration
if(WIN32)
    add_definitions(-DWEBRTC_WIN)
    add_definitions(-DNOMINMAX)
    add_definitions(-DUNICODE)
    add_definitions(-D_UNICODE)
    add_definitions(-D_CRT_SECURE_NO_WARNINGS)
    add_definitions(-DWEBRTC_USE_H264)

    # MSVC specific flags
    if(MSVC)
        set(CMAKE_CXX_FLAGS "${CMAKE_CXX_FLAGS} /EHsc /bigobj /await /std:c++20")
        set(CMAKE_CXX_FLAGS_RELEASE "${CMAKE_CXX_FLAGS_RELEASE} /O2 /GL /Zi")
        set(CMAKE_SHARED_LINKER_FLAGS_RELEASE "${CMAKE_SHARED_LINKER_FLAGS_RELEASE} /LTCG /DEBUG /OPT:REF /OPT:ICF")

        # Use static runtime to match libwebrtc (built with /MT)
        set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
    endif()
else()
    add_definitions(-DWEBRTC_POSIX)
    add_definitions(-DWEBRTC_LINUX)
    add_definitions(-DWEBRTC_USE_H264)
    find_package(OpenSSL REQUIRED)
    find_library(SPEAKEASY_LINUX_X11_LIB X11)
    if(NOT SPEAKEASY_LINUX_X11_LIB)
        message(FATAL_ERROR "Linux sender requires libX11 for WebRTC runtime symbols")
    endif()
    find_program(SPEAKEASY_LLVM_LLD NAMES ld.lld-19 REQUIRED)
    find_program(SPEAKEASY_LLVM_AR NAMES llvm-ar-19 REQUIRED)
    find_program(SPEAKEASY_LLVM_RANLIB NAMES llvm-ranlib-19 REQUIRED)
    set(CMAKE_AR "${SPEAKEASY_LLVM_AR}" CACHE FILEPATH "LLVM ar for Linux sender builds" FORCE)
    set(CMAKE_RANLIB "${SPEAKEASY_LLVM_RANLIB}" CACHE FILEPATH "LLVM ranlib for Linux sender builds" FORCE)
    set(CMAKE_CXX_FLAGS "${CMAKE_CXX_FLAGS} -fPIC -pthread")
endif()

if(CMAKE_JS_INC AND CMAKE_JS_LIB)
    message(STATUS "Building with provided Node/Electron headers")
    include_directories(${CMAKE_JS_INC})
elseif(DEFINED CMAKE_JS_VERSION)
    message(STATUS "Building with cmake-js")
    include_directories(${CMAKE_JS_INC})
else()
    message(STATUS "Building without cmake-js - using manual header paths")

    # Electron/Node headers (downloaded by cmake-js)
    set(ELECTRON_VERSION "43.8.13")
    set(CMAKE_JS_DIR "$ENV{USERPROFILE}/.cmake-js/electron-x64/v${ELECTRON_VERSION}")

    include_directories(
        "${CMAKE_JS_DIR}/include/node"
        "${CMAKE_SOURCE_DIR}/node_modules/node-addon-api"
    )

    # Link to node.lib for Electron
    link_directories("${CMAKE_JS_DIR}/x64")
    set(CMAKE_JS_LIB "node")
endif()

include_directories("${CMAKE_SOURCE_DIR}/node_modules/node-addon-api")

# Staged dependency layout for addon-only builds.
set(SPEAKEASY_WEBRTC_INCLUDE_DIR "" CACHE PATH "Path to the staged WebRTC headers")
set(SPEAKEASY_LIBWEBRTC_LIB_DIR "" CACHE PATH "Path to the libwebrtc library directory")
set(SPEAKEASY_WEBRTC_LIBCXX_CONFIG_INCLUDE_DIR "" CACHE PATH "Path to the staged WebRTC libc++ config headers")
set(SPEAKEASY_WEBRTC_LIBCXX_INCLUDE_DIR "" CACHE PATH "Path to the staged WebRTC libc++ headers")
set(SPEAKEASY_WEBRTC_LIBCXXABI_INCLUDE_DIR "" CACHE PATH "Path to the staged WebRTC libc++abi headers")
set(SPEAKEASY_JSON_INCLUDE_DIR "" CACHE PATH "Path to the nlohmann/json include directory")
set(SPEAKEASY_FIELD_TRIALS_CC "" CACHE FILEPATH "Path to WebRTC api/field_trials.cc")
set(SPEAKEASY_LIBMEDIASOUPCLIENT_INCLUDE_DIR "" CACHE PATH "Path to libmediasoupclient headers")
set(SPEAKEASY_LIBMEDIASOUPCLIENT_LIB_DIR "" CACHE PATH "Path to libmediasoupclient library directory")
set(SPEAKEASY_LIBSDPTRANSFORM_INCLUDE_DIR "" CACHE PATH "Path to libsdptransform headers")
set(SPEAKEASY_LIBSDPTRANSFORM_LIB_DIR "" CACHE PATH "Path to libsdptransform library directory")
set(SPEAKEASY_DEPS_ROOT "" CACHE PATH "Path to the staged mediasoup sender dependency root")

if(NOT SPEAKEASY_DEPS_ROOT)
    if(WIN32)
        set(SPEAKEASY_DEPS_ROOT "${CMAKE_SOURCE_DIR}/deps")
    else()
        set(SPEAKEASY_DEPS_ROOT "${CMAKE_SOURCE_DIR}/deps-linux")
    endif()
endif()

if(NOT SPEAKEASY_WEBRTC_INCLUDE_DIR)
    set(SPEAKEASY_WEBRTC_INCLUDE_DIR "${SPEAKEASY_DEPS_ROOT}/libwebrtc/include")
endif()

if(NOT SPEAKEASY_JSON_INCLUDE_DIR)
    set(SPEAKEASY_JSON_INCLUDE_DIR "${SPEAKEASY_DEPS_ROOT}/json/include")
endif()

if(NOT SPEAKEASY_LIBWEBRTC_LIB_DIR)
    set(SPEAKEASY_LIBWEBRTC_LIB_DIR "${SPEAKEASY_DEPS_ROOT}/libwebrtc/lib")
endif()

if(NOT SPEAKEASY_WEBRTC_LIBCXX_CONFIG_INCLUDE_DIR)
    set(SPEAKEASY_WEBRTC_LIBCXX_CONFIG_INCLUDE_DIR "${SPEAKEASY_DEPS_ROOT}/libwebrtc/include/buildtools/third_party/libc++")
endif()

if(NOT SPEAKEASY_WEBRTC_LIBCXX_INCLUDE_DIR)
    set(SPEAKEASY_WEBRTC_LIBCXX_INCLUDE_DIR "${SPEAKEASY_DEPS_ROOT}/libwebrtc/include/third_party/libc++/src/include")
endif()

if(NOT SPEAKEASY_WEBRTC_LIBCXXABI_INCLUDE_DIR)
    set(SPEAKEASY_WEBRTC_LIBCXXABI_INCLUDE_DIR "${SPEAKEASY_DEPS_ROOT}/libwebrtc/include/third_party/libc++abi/src/include")
endif()

if(NOT SPEAKEASY_FIELD_TRIALS_CC)
    set(SPEAKEASY_FIELD_TRIALS_CC "${SPEAKEASY_DEPS_ROOT}/libwebrtc/src/api/field_trials.cc")
endif()

if(NOT SPEAKEASY_LIBMEDIASOUPCLIENT_INCLUDE_DIR)
    set(SPEAKEASY_LIBMEDIASOUPCLIENT_INCLUDE_DIR "${SPEAKEASY_DEPS_ROOT}/libmediasoupclient/include")
endif()

if(NOT SPEAKEASY_LIBMEDIASOUPCLIENT_LIB_DIR)
    set(SPEAKEASY_LIBMEDIASOUPCLIENT_LIB_DIR "${SPEAKEASY_DEPS_ROOT}/libmediasoupclient/lib")
endif()

if(NOT SPEAKEASY_LIBSDPTRANSFORM_INCLUDE_DIR)
    set(SPEAKEASY_LIBSDPTRANSFORM_INCLUDE_DIR "${SPEAKEASY_DEPS_ROOT}/libsdptransform/include")
endif()

if(NOT SPEAKEASY_LIBSDPTRANSFORM_LIB_DIR)
    set(SPEAKEASY_LIBSDPTRANSFORM_LIB_DIR "${SPEAKEASY_DEPS_ROOT}/libsdptransform/lib")
endif()

if(NOT EXISTS "${SPEAKEASY_WEBRTC_INCLUDE_DIR}")
    message(FATAL_ERROR "WebRTC include directory not found: ${SPEAKEASY_WEBRTC_INCLUDE_DIR}")
endif()

if(NOT EXISTS "${SPEAKEASY_JSON_INCLUDE_DIR}")
    message(FATAL_ERROR "nlohmann/json include directory not found: ${SPEAKEASY_JSON_INCLUDE_DIR}")
endif()

if(NOT EXISTS "${SPEAKEASY_FIELD_TRIALS_CC}")
    message(FATAL_ERROR "WebRTC field_trials source not found: ${SPEAKEASY_FIELD_TRIALS_CC}")
endif()

if(NOT EXISTS "${SPEAKEASY_LIBWEBRTC_LIB_DIR}")
    message(FATAL_ERROR "libwebrtc library directory not found: ${SPEAKEASY_LIBWEBRTC_LIB_DIR}")
endif()

if(NOT WIN32 AND NOT EXISTS "${SPEAKEASY_WEBRTC_LIBCXX_CONFIG_INCLUDE_DIR}")
    message(FATAL_ERROR "WebRTC libc++ config include directory not found: ${SPEAKEASY_WEBRTC_LIBCXX_CONFIG_INCLUDE_DIR}")
endif()

if(NOT WIN32 AND NOT EXISTS "${SPEAKEASY_WEBRTC_LIBCXX_INCLUDE_DIR}")
    message(FATAL_ERROR "WebRTC libc++ include directory not found: ${SPEAKEASY_WEBRTC_LIBCXX_INCLUDE_DIR}")
endif()

if(NOT WIN32 AND NOT EXISTS "${SPEAKEASY_WEBRTC_LIBCXXABI_INCLUDE_DIR}")
    message(FATAL_ERROR "WebRTC libc++abi include directory not found: ${SPEAKEASY_WEBRTC_LIBCXXABI_INCLUDE_DIR}")
endif()

if(NOT EXISTS "${SPEAKEASY_LIBMEDIASOUPCLIENT_INCLUDE_DIR}")
    message(FATAL_ERROR "libmediasoupclient include directory not found: ${SPEAKEASY_LIBMEDIASOUPCLIENT_INCLUDE_DIR}")
endif()

if(NOT EXISTS "${SPEAKEASY_LIBMEDIASOUPCLIENT_LIB_DIR}")
    message(FATAL_ERROR "libmediasoupclient library directory not found: ${SPEAKEASY_LIBMEDIASOUPCLIENT_LIB_DIR}")
endif()

if(NOT EXISTS "${SPEAKEASY_LIBSDPTRANSFORM_INCLUDE_DIR}")
    message(FATAL_ERROR "libsdptransform include directory not found: ${SPEAKEASY_LIBSDPTRANSFORM_INCLUDE_DIR}")
endif()

if(NOT EXISTS "${SPEAKEASY_LIBSDPTRANSFORM_LIB_DIR}")
    message(FATAL_ERROR "libsdptransform library directory not found: ${SPEAKEASY_LIBSDPTRANSFORM_LIB_DIR}")
endif()

include_directories(
    ${CMAKE_SOURCE_DIR}/src
    ${CMAKE_SOURCE_DIR}/../shared_abi
    "${SPEAKEASY_WEBRTC_INCLUDE_DIR}"
    "${SPEAKEASY_WEBRTC_INCLUDE_DIR}/third_party/abseil-cpp"
    "${SPEAKEASY_LIBMEDIASOUPCLIENT_INCLUDE_DIR}"
    "${SPEAKEASY_LIBSDPTRANSFORM_INCLUDE_DIR}"
    ${SPEAKEASY_JSON_INCLUDE_DIR}
)

# Library directories
link_directories(
    "${SPEAKEASY_LIBWEBRTC_LIB_DIR}"
    "${SPEAKEASY_LIBMEDIASOUPCLIENT_LIB_DIR}"
    "${SPEAKEASY_LIBSDPTRANSFORM_LIB_DIR}"
)

if(WIN32)
    set(SPEAKEASY_LIBWEBRTC_LINK webrtc)
    set(SPEAKEASY_LIBMEDIASOUPCLIENT_LINK mediasoupclient)
    set(SPEAKEASY_LIBSDPTRANSFORM_LINK sdptransform)
else()
    set(SPEAKEASY_LIBWEBRTC_LINK "${SPEAKEASY_LIBWEBRTC_LIB_DIR}/libwebrtc.a")
    set(SPEAKEASY_WEBRTC_LIBCXX_LINK "${SPEAKEASY_LIBWEBRTC_LIB_DIR}/buildtools/third_party/libc++/libc++.a")
    set(SPEAKEASY_WEBRTC_LIBCXXABI_LINK "${SPEAKEASY_LIBWEBRTC_LIB_DIR}/buildtools/third_party/libc++abi/libc++abi.a")
    set(SPEAKEASY_LIBMEDIASOUPCLIENT_LINK "${SPEAKEASY_LIBMEDIASOUPCLIENT_LIB_DIR}/libmediasoupclient.a")
    set(SPEAKEASY_LIBSDPTRANSFORM_LINK "${SPEAKEASY_LIBSDPTRANSFORM_LIB_DIR}/libsdptransform.a")
endif()

foreach(SPEAKEASY_STATIC_DEP IN ITEMS
    "${SPEAKEASY_LIBWEBRTC_LINK}"
    "${SPEAKEASY_WEBRTC_LIBCXX_LINK}"
    "${SPEAKEASY_WEBRTC_LIBCXXABI_LINK}"
    "${SPEAKEASY_LIBMEDIASOUPCLIENT_LINK}"
    "${SPEAKEASY_LIBSDPTRANSFORM_LINK}"
)
    if(NOT WIN32 AND NOT EXISTS "${SPEAKEASY_STATIC_DEP}")
        message(FATAL_ERROR "Linux sender dependency archive not found: ${SPEAKEASY_STATIC_DEP}")
    endif()
endforeach()

# Source files
set(NATIVE_SENDER_CORE_SOURCE_FILES
    src/NativeSenderFacade.cpp
    src/WebRtcRuntimeOwner.cpp
    src/AudioProductionOwner.cpp
    src/TransportSessionOwner.cpp
    src/VideoDeliveryPipelineOwner.cpp
    src/DirectPushTaskQueue.cpp
    src/SenderStallDiagnostics.cpp
    src/RateControlJournal.cpp
    src/H264CapabilityProfile.cpp
    src/PassthroughEncoder.cpp
    src/PassthroughEncoderFactory.cpp
    src/TransportListener.cpp
    src/ProducerListener.cpp
    src/FrameQueue.cpp
    src/PendingVideoTriggerTracker.cpp
    src/RtcStatsCache.cpp
    src/MfAdapter.cpp
    src/MediaFrameAnnexBCodec.cpp
    src/MediaFrameEncryptor.cpp
    src/MediaFrameSignature.cpp
    src/monocypher-ed25519.c
    src/monocypher.c
    src/AudioSampleQueue.cpp
    src/CustomAudioDeviceModule.cpp
    "${SPEAKEASY_FIELD_TRIALS_CC}"
)

if(WIN32)
    list(APPEND NATIVE_SENDER_CORE_SOURCE_FILES "${CMAKE_CURRENT_SOURCE_DIR}/../../captureExtensionBuild/debug_log.cpp")
endif()

set(SOURCE_FILES
    src/mediasoup_sender.cpp
    ${NATIVE_SENDER_CORE_SOURCE_FILES}
)

if(WIN32)
    # Redirect the node.exe delay-load import to the host process so the addon
    # loads inside hosts not named node.exe (speakeasy-native-sender.exe).
    list(APPEND SOURCE_FILES src/win_delay_load_hook.cpp)
endif()

# Create shared library (N-API addon)
add_library(${PROJECT_NAME} SHARED ${SOURCE_FILES})

if(NOT WIN32)
    add_library(speakeasy_linux_native_contract INTERFACE)
    target_include_directories(speakeasy_linux_native_contract INTERFACE
        "${SPEAKEASY_LIBMEDIASOUPCLIENT_INCLUDE_DIR}"
        "${SPEAKEASY_LIBSDPTRANSFORM_INCLUDE_DIR}"
        "${SPEAKEASY_JSON_INCLUDE_DIR}"
    )
    target_compile_definitions(speakeasy_linux_native_contract INTERFACE
        _LIBCPP_DISABLE_VISIBILITY_ANNOTATIONS
        _LIBCXXABI_DISABLE_VISIBILITY_ANNOTATIONS
        _LIBCPP_INSTRUMENTED_WITH_ASAN=0
        _LIBCPP_HARDENING_MODE=_LIBCPP_HARDENING_MODE_EXTENSIVE
    )
    target_compile_options(speakeasy_linux_native_contract INTERFACE
        "$<$<COMPILE_LANGUAGE:CXX>:-nostdinc++>"
        "$<$<COMPILE_LANGUAGE:CXX>:-isystem${SPEAKEASY_WEBRTC_LIBCXX_CONFIG_INCLUDE_DIR}>"
        "$<$<COMPILE_LANGUAGE:CXX>:-isystem${SPEAKEASY_WEBRTC_LIBCXX_INCLUDE_DIR}>"
        "$<$<COMPILE_LANGUAGE:CXX>:-isystem${SPEAKEASY_WEBRTC_LIBCXXABI_INCLUDE_DIR}>"
    )
    target_link_options(speakeasy_linux_native_contract INTERFACE
        -nostdlib++ "-fuse-ld=${SPEAKEASY_LLVM_LLD}"
    )
    target_link_libraries(speakeasy_linux_native_contract INTERFACE
        "${SPEAKEASY_WEBRTC_LIBCXX_LINK}"
        "${SPEAKEASY_WEBRTC_LIBCXXABI_LINK}"
    )
endif()

# N-API definitions
target_compile_definitions(${PROJECT_NAME} PRIVATE
    NAPI_VERSION=8
    NAPI_CPP_EXCEPTIONS
    NODE_ADDON_API_DISABLE_DEPRECATED
)

# Link libraries
set(PLATFORM_LIBS)
if(WIN32)
    list(APPEND PLATFORM_LIBS
        ws2_32
        winmm
        bcrypt
        secur32
        iphlpapi
        crypt32
        dmoguids
        wmcodecdspuuid
        amstrmid
        msdmo
        strmiids
        d3d11
        dxgi
        psapi
    )
else()
    list(APPEND PLATFORM_LIBS
        OpenSSL::Crypto
        "${SPEAKEASY_LINUX_X11_LIB}"
        pthread
        dl
    )
endif()

target_link_libraries(${PROJECT_NAME} PRIVATE
    # cmake-js libs
    ${CMAKE_JS_LIB}

    # libwebrtc (static)
    ${SPEAKEASY_LIBWEBRTC_LINK}

    # libmediasoupclient and its dependency
    ${SPEAKEASY_LIBMEDIASOUPCLIENT_LINK}
    ${SPEAKEASY_LIBSDPTRANSFORM_LINK}


    ${PLATFORM_LIBS}
)

if(WIN32)
    # Delay-load the Node import so win_delay_load_hook.cpp can redirect it to
    # the host process image at load time.
    target_link_libraries(${PROJECT_NAME} PRIVATE delayimp)
    target_link_options(${PROJECT_NAME} PRIVATE "/DELAYLOAD:node.exe" "/IGNORE:4199")
endif()

# Output settings
set_target_properties(${PROJECT_NAME} PROPERTIES
    PREFIX ""
    SUFFIX ".node"
    LIBRARY_OUTPUT_DIRECTORY ${CMAKE_BINARY_DIR}/Release
    RUNTIME_OUTPUT_DIRECTORY ${CMAKE_BINARY_DIR}/Release
)

# Copy to build/Release for consistency
add_custom_command(TARGET ${PROJECT_NAME} POST_BUILD
    COMMAND ${CMAKE_COMMAND} -E make_directory ${CMAKE_SOURCE_DIR}/build/Release
    COMMAND ${CMAKE_COMMAND} -E copy $<TARGET_FILE:${PROJECT_NAME}> ${CMAKE_SOURCE_DIR}/build/Release/
)

if(NOT WIN32)
    target_link_libraries(${PROJECT_NAME} PRIVATE speakeasy_linux_native_contract)
endif()
