#pragma once

#include <cstdint>
#include <vector>
#include <queue>
#include <mutex>
#include <condition_variable>
#include <optional>
#include <chrono>

namespace nativesender {

/**
 * AudioFrame - Represents a chunk of raw PCM audio samples
 *
 * Contains interleaved 16-bit signed PCM samples along with
 * metadata needed for WebRTC audio processing.
 */
struct AudioFrame {
    std::vector<int16_t> samples;  // Interleaved stereo PCM samples
    int64_t timestampUs;           // Capture timestamp in microseconds (shared with video)
    int channels;                  // Number of channels (typically 2)
    int sampleRate;                // Sample rate in Hz (typically 44100)
    std::chrono::steady_clock::time_point enqueueTime;

    AudioFrame()
        : enqueueTime(std::chrono::steady_clock::now())
    {}
    AudioFrame(const int16_t* ptr, size_t count, int64_t ts, int ch, int rate)
        : samples(ptr, ptr + count)
        , timestampUs(ts)
        , channels(ch)
        , sampleRate(rate)
        , enqueueTime(std::chrono::steady_clock::now())
    {}

    // Get duration in microseconds
    int64_t GetDurationUs() const {
        if (channels == 0 || sampleRate == 0) return 0;
        size_t frameCount = samples.size() / channels;
        return (frameCount * 1000000LL) / sampleRate;
    }
};

/**
 * AudioSampleQueue - Thread-safe bounded queue for audio frames
 *
 * Similar to FrameQueue but optimized for audio with smaller, more frequent pushes.
 * Manages backpressure by dropping oldest frames when full.
 */
class AudioSampleQueue {
public:
    // At 44.1kHz with ~960 samples (~21.8ms) per callback, 100 frames = ~2.2 seconds
    static constexpr size_t DEFAULT_MAX_SIZE = 100;
    static constexpr size_t MAX_QUEUE_SIZE = 500;  // Hard limit: ~11 seconds

    explicit AudioSampleQueue(size_t maxSize = DEFAULT_MAX_SIZE);
    ~AudioSampleQueue() = default;

    // Non-copyable
    AudioSampleQueue(const AudioSampleQueue&) = delete;
    AudioSampleQueue& operator=(const AudioSampleQueue&) = delete;

    /**
     * Push an audio frame to the queue
     * If queue is full, drops oldest frame(s) to make room
     * @return true if pushed without dropping, false if had to drop
     */
    bool Push(AudioFrame frame);

    /**
     * Pop an audio frame from the queue (non-blocking)
     * @return The frame, or nullopt if queue is empty
     */
    std::optional<AudioFrame> Pop();

    /**
     * Pop an audio frame with timeout
     * @param timeoutMs Maximum time to wait
     * @return The frame, or nullopt if timeout
     */
    std::optional<AudioFrame> PopWait(uint32_t timeoutMs);

    /**
     * Clear all frames from the queue
     */
    void Clear();

    /**
     * Get current queue size
     */
    size_t Size() const;

    /**
     * Check if queue is empty
     */
    bool Empty() const;

    /**
     * Get queue statistics
     */
    struct Stats {
        size_t currentSize;
        size_t maxSize;
        uint64_t totalPushed;
        uint64_t totalPopped;
        uint64_t totalDropped;
        uint64_t totalSamplesReceived;
        uint64_t currentQueuedDurationMs;
        uint64_t maxQueuedDurationMs;
        int64_t oldestFrameAgeMs;  // Age of oldest frame in queue (-1 if empty)
    };
    Stats GetStats() const;

    /**
     * Set maximum queue size
     */
    void SetMaxSize(size_t maxSize);

private:
    mutable std::mutex mutex_;
    std::condition_variable cv_;
    std::queue<AudioFrame> queue_;
    size_t maxSize_;

    // Statistics
    uint64_t totalPushed_ = 0;
    uint64_t totalPopped_ = 0;
    uint64_t totalDropped_ = 0;
    uint64_t totalSamplesReceived_ = 0;
    int64_t currentQueuedDurationUs_ = 0;
    int64_t maxQueuedDurationUs_ = 0;
};

} // namespace nativesender
