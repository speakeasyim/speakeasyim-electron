// Pure C ABI shared between capture_addon.node (node-gyp, /MD CRT) and
// mediasoup_sender.node (cmake-js, /MT CRT to match libwebrtc). Both addons
// load into the same Node process; the sink struct crosses the addon boundary
// as an opaque Napi::External pointer, so nothing here may reference the CRT
// heap of the other side: POD only, no STL, allocation and free of any
// buffer always happen on the side that created it (via the release callback).
#ifndef SPEAKEASY_NATIVE_SINK_ABI_H
#define SPEAKEASY_NATIVE_SINK_ABI_H

#include <stdint.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

#define SPEAKEASY_NATIVE_SINK_ABI_VERSION 1u

typedef struct SpeakeasyNativeVideoFrame {
    const uint8_t* data;
    size_t size;
    // Opaque owner handle for data. The sink (or its downstream consumers, on
    // any thread) must call release(bufferCtx) exactly once when done with
    // data/size. If the feed call returns kSpeakeasyFeedSinkGone the sink has
    // already released it.
    void* bufferCtx;
    void (*release)(void* bufferCtx);
    int64_t timestampUs;
    int64_t durationUs;
    uint64_t enqueuedAtMs;
    int32_t isKeyFrame;   // 0 or 1
    uint32_t width;
    uint32_t height;
    uint32_t branchIndex; // 0 = primary, >0 = topology secondary branch
    int32_t temporalIndex; // -1 = absent
} SpeakeasyNativeVideoFrame;

typedef struct SpeakeasyNativeAudioFrame {
    // Valid only for the duration of the feed call; the sink copies
    // synchronously before returning.
    const int16_t* samples;
    size_t sampleCount; // count of int16_t values, not frames
    int64_t timestampUs;
    int32_t channels;
    int32_t sampleRate;
} SpeakeasyNativeAudioFrame;

typedef enum SpeakeasyNativeFeedResult {
    kSpeakeasyFeedAccepted = 0,
    // Sink alive but declined the frame (not producing, paused, waiting for
    // keyframe, unknown branch, queue overflow, invalid bounds).
    kSpeakeasyFeedRejected = 1,
    // Sender facade torn down; for video the sink already called release().
    kSpeakeasyFeedSinkGone = 2
} SpeakeasyNativeFeedResult;

typedef int32_t (*SpeakeasyFeedVideoFn)(void* ctx, const SpeakeasyNativeVideoFrame* frame);
typedef int32_t (*SpeakeasyFeedAudioFn)(void* ctx, const SpeakeasyNativeAudioFrame* frame);

typedef struct SpeakeasyNativeSink {
    uint32_t abiVersion; // must equal SPEAKEASY_NATIVE_SINK_ABI_VERSION
    void* ctx;           // reserved; feed fns currently resolve process-wide sender state
    SpeakeasyFeedVideoFn feedVideo;
    SpeakeasyFeedAudioFn feedAudio;
} SpeakeasyNativeSink;

#ifdef __cplusplus
}
#endif

#endif // SPEAKEASY_NATIVE_SINK_ABI_H
