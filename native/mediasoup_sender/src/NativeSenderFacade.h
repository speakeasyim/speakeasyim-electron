#pragma once

#include "VideoDeliveryPipelineOwner.h"
#include "WebRtcRuntimeOwner.h"
#include "AudioProductionOwner.h"
#include "TransportSessionOwner.h"

// libmediasoupclient includes
#include <mediasoupclient.hpp>

// WebRTC includes
#include <api/video/encoded_image.h>
#include <api/peer_connection_interface.h>
#include <api/media_stream_interface.h>
#include <rtc_base/thread.h>

#include <nlohmann/json.hpp>
#include <memory>
#include <array>
#include <mutex>
#include <atomic>
#include <condition_variable>
#include <exception>
#include <functional>
#include <optional>
#include <stdexcept>
#include <string>
#include <thread>
#include <utility>
#include <vector>

namespace nativesender {

class TerminalOutboundAuthorityError : public std::runtime_error {
public:
    explicit TerminalOutboundAuthorityError(std::string terminalStatsJson)
        : std::runtime_error("NATIVE_SENDER_TERMINAL_AUTHORITY_INVALID"),
          terminalStatsJson_(std::move(terminalStatsJson))
    {
    }

    const std::string& TerminalStatsJson() const { return terminalStatsJson_; }

private:
    std::string terminalStatsJson_;
};

class SenderStatsCollection {
public:
    enum class Outcome {
        Pending,
        Collected,
        Refused,
        Failed
    };

    explicit SenderStatsCollection(std::optional<RateControlCursorRequest> cursor)
        : cursor_(cursor)
    {
    }

    const std::optional<RateControlCursorRequest>& Cursor() const { return cursor_; }
    Outcome GetOutcome() const;
    std::string StatsJson() const;
    std::exception_ptr Failure() const;

private:
    friend class SenderStatsCollectionOwner;

    const std::optional<RateControlCursorRequest> cursor_;
    mutable std::mutex mutex_;
    Outcome outcome_{Outcome::Pending};
    std::string statsJson_;
    std::exception_ptr failure_;
};

class SenderStatsCollectionOwner {
public:
    using Builder = std::function<std::string(
        const std::optional<RateControlCursorRequest>&,
        RtcStatsCache::CollectionMode)>;

    struct Flight {
        uint64_t sequence{0};
        std::vector<std::shared_ptr<SenderStatsCollection>> collections;
    };

    struct Admission {
        std::shared_ptr<SenderStatsCollection> collection;
        std::shared_ptr<Flight> flight;
        bool leadsFlight{false};
    };

    Admission Admit(std::optional<RateControlCursorRequest> cursor);
    void Run(const std::shared_ptr<Flight>& flight, const Builder& build) noexcept;
    void Abandon(const std::shared_ptr<Flight>& flight, std::exception_ptr failure) noexcept;
    void FenceAndJoin();
    void Reopen();

private:
    void ReleaseLocked(const std::shared_ptr<Flight>& flight);

    std::mutex mutex_;
    std::condition_variable released_;
    bool fenced_{false};
    std::shared_ptr<Flight> active_;
    uint64_t flightSequence_{0};
};

/**
 * NativeSenderFacade - Main orchestrator for native screen share sending
 *
 * This class coordinates:
 * - libmediasoupclient Device, SendTransport, and Producer lifecycle
 * - Frame queue management for incoming H.264 NALUs
 * - Annex-B to AVCC conversion
 * - Signaling callbacks to JavaScript
 *
 * Thread safety:
 * - All public methods are thread-safe
 * - Frame feeding can happen from any thread
 * - Callbacks are invoked from internal threads
 */
class NativeSenderFacade {
public:
    using VideoEncodingConfig = nativesender::VideoEncodingConfig;

    // Callback types for JS notification via N-API
    using LogCallback = std::function<void(const std::string& level, const std::string& message)>;
    using ErrorCallback = std::function<void(const std::string& code, const std::string& message)>;
    using TransportConnectCallback = std::function<void(const std::string& dtlsParametersJson, const std::string& requestId)>;
    using ProduceCallback = std::function<void(
        const std::string& kind,
        const std::string& rtpParametersJson,
        const std::string& appDataJson, const std::string& requestId)>;
    using KeyframeRequestCallback = std::function<void()>;
    using KeyframeObservedCallback = std::function<void(int64_t timestampUs, uint32_t width, uint32_t height)>;
    using VideoChannelReadyCallback = std::function<void()>;
    using ProducerReadyCallback = std::function<void(const std::string&)>;
    using AudioEventCallback = std::function<void(const std::string& eventName, int64_t timestampMs)>;

    NativeSenderFacade();
    ~NativeSenderFacade();

    // Non-copyable
    NativeSenderFacade(const NativeSenderFacade&) = delete;
    NativeSenderFacade& operator=(const NativeSenderFacade&) = delete;

    // ===== Lifecycle =====

    /**
     * Initialize the native sender
     * Creates PeerConnectionFactory and internal threads
     * @return true if successful
     */
    bool Initialize();

    /**
     * Load mediasoupclient Device with router capabilities
     * @param routerRtpCapabilitiesJson Router RTP capabilities as JSON string
     * @return true if successful
     */
    bool LoadDevice(const std::string& routerRtpCapabilitiesJson);

    /**
     * Create SendTransport
     * @param transportOptionsJson Transport options as JSON string
     * @return true if successful
     */
    bool CreateSendTransport(const std::string& transportOptionsJson);

    /**
     * Complete transport connection (called after server DTLS handshake)
     */
    bool ResolveTransportConnect(const std::string& requestId);

    /**
     * Reject transport connection (called after signaling fails)
     */
    void RejectTransportConnect(const std::string& error, const std::string& requestId);
    void RefuseTransportConnect(const std::string& requestId);

    /**
     * Start producing video
     * @param appDataJson Application data as JSON string
     * @param mediaEncryptionContextJson Media E2EE sender context as JSON string
     * @param maxBitrateBps Maximum bitrate in bps (default: 50 Mbps)
     * @param maxFramerate Maximum framerate (default: 120)
     * @param startBitrateKbps Start bitrate in kbps (default: 10000)
     * @param minBitrateBps Minimum bitrate floor for WebRTC's GCC (0 = auto)
     * @return true if successful
     */
    bool ProduceVideo(const std::string& appDataJson,
                      const std::string& mediaEncryptionContextJson,
                      int maxBitrateBps = 50000000,
                      int maxFramerate = 120,
                      int startBitrateKbps = 10000,
                      int minBitrateBps = 0,
                      const std::vector<VideoEncodingConfig>& videoEncodings = {},
                      const std::string& singleStreamScalabilityMode = "",
                      bool deferUntilAudioReady = false);

    /**
     * Start producing audio
     * @param appDataJson Application data as JSON string
     * @param mediaEncryptionContextJson Media E2EE sender context as JSON string
     * @return true if successful
     */
    bool ProduceAudio(const std::string& appDataJson,
                      const std::string& mediaEncryptionContextJson);

    bool InstallMediaEncryptionKey(const std::string& mediaEncryptionKeyJson);

    /**
     * Resolve produce (called after server confirms producer creation)
     */
    bool ResolveProduce(const std::string& kind, const std::string& producerId, const std::string& requestId);

    /**
     * Reject produce (called after signaling fails)
     */
    void RejectProduce(const std::string& kind, const std::string& error, const std::string& requestId);
    void RefuseProduce(const std::string& kind, const std::string& requestId);

    /**
     * Feed raw PCM audio samples to the sender
     * @param samples Pointer to interleaved 16-bit signed PCM samples
     * @param sampleCount Number of int16_t samples (not frames!)
     * @param timestampUs Capture timestamp in microseconds (shared with video)
     * @param channels Number of audio channels (typically 2)
     * @param sampleRate Sample rate in Hz (typically 44100)
     */
    void FeedAudioFrame(
        const int16_t* samples,
        size_t sampleCount,
        int64_t timestampUs,
        int channels,
        int sampleRate);

    /**
     * Feed an encoded frame to the sender
     * @param data H.264 NALU data (Annex-B format)
     * @param size Size of data
     * @param timestampUs Capture timestamp in microseconds
     * @param isKeyFrame True for IDR frames
     * @param width Frame width
     * @param height Frame height
     */
    FeedEncodedFrameResult FeedEncodedFrame(
        const uint8_t* data,
        size_t size,
        int64_t timestampUs,
        int64_t durationUs,
        int64_t bridgeQueueAgeMs,
        bool isKeyFrame,
        uint32_t width,
        uint32_t height,
        uint32_t branchIndex,
        std::optional<uint8_t> temporalIndex);

    /**
     * Feed an encoded frame whose payload is owned by the capture addon
     * (native sink path). Zero-copy: the buffer travels through the frame
     * queue into libwebrtc and the capture side's release callback fires
     * when the last consumer is done, including on every rejection path.
     */
    FeedEncodedFrameResult FeedEncodedFrameOwned(
        NativeVideoBuffer buffer,
        int64_t timestampUs,
        int64_t durationUs,
        int64_t bridgeQueueAgeMs,
        bool isKeyFrame,
        uint32_t width,
        uint32_t height,
        uint32_t branchIndex,
        std::optional<uint8_t> temporalIndex);

    /**
     * Request keyframe from MF encoder
     */
    void RequestKeyframe();

    /**
     * Handle capture lifecycle transitions without recreating the mediasoup producer.
     */
    void HandleCaptureLifecycleState(const std::string& state, const std::string& reason = "");

    /**
     * Pause the producer
     */
    void Pause();

    /**
     * Resume the producer
     */
    void Resume();

    /**
     * Get statistics as JSON string
     */
    std::string GetStats(std::optional<RateControlCursorRequest> rateControlCursorRequest) const;
    SenderStatsCollectionOwner::Admission AdmitStatsCollection(
        std::optional<RateControlCursorRequest> rateControlCursorRequest);
    void RunStatsCollectionFlight(const std::shared_ptr<SenderStatsCollectionOwner::Flight>& flight) noexcept;
    void AbandonStatsCollectionFlight(
        const std::shared_ptr<SenderStatsCollectionOwner::Flight>& flight,
        std::exception_ptr failure) noexcept;
    std::string FinalizeRateControlEvidence(std::optional<RateControlCursorRequest> rateControlCursorRequest);
    RateControlCursorRequest GetRateControlCursorSnapshot() const;

    /**
     * Close everything
     */
    void Close();

    // ===== State queries =====

    bool IsInitialized() const { return initialized_.load(); }
    bool IsDeviceLoaded() const { return session_.IsDeviceLoaded(); }
    bool IsProducing() const { return video_.IsProducing(); }
    bool IsProducingAudio() const { return audio_.IsProducing(); }
    bool IsPaused() const { return paused_.load(); }

    // ===== Callback setters =====

    void SetOnLog(LogCallback cb) { onLog_ = std::move(cb); }
    void SetOnError(ErrorCallback cb) { onError_ = std::move(cb); }
    void SetOnTransportConnect(TransportConnectCallback cb) { onTransportConnect_ = std::move(cb); }
    void SetOnProduce(ProduceCallback cb) { onProduce_ = std::move(cb); }
    void SetOnKeyframeRequest(KeyframeRequestCallback cb) { onKeyframeRequest_ = std::move(cb); }
    void SetOnKeyframeObserved(KeyframeObservedCallback cb) { onKeyframeObserved_ = std::move(cb); }
    void SetOnVideoChannelReady(VideoChannelReadyCallback cb) { onVideoChannelReady_ = std::move(cb); }
    void SetOnVideoProducerReady(ProducerReadyCallback cb) { onVideoProducerReady_ = std::move(cb); }
    void SetOnAudioProducerReady(ProducerReadyCallback cb) { onAudioProducerReady_ = std::move(cb); }
    void SetOnAudioEvent(AudioEventCallback cb) { onAudioEvent_ = std::move(cb); }

private:
    std::string BuildStats(
        std::optional<RateControlCursorRequest> rateControlCursorRequest,
        RtcStatsCache::CollectionMode rtcStatsCollectionMode) const;
    FeedEncodedFrameResult FeedEncodedFrameImpl(
        const uint8_t* data,
        size_t size,
        NativeVideoBuffer* sinkBuffer,
        int64_t timestampUs,
        int64_t durationUs,
        int64_t bridgeQueueAgeMs,
        bool isKeyFrame,
        uint32_t width,
        uint32_t height,
        uint32_t branchIndex,
        std::optional<uint8_t> temporalIndex);

    void Log(const std::string& level, const std::string& message);
    void EmitError(const std::string& code, const std::string& message);

    WebRtcRuntimeOwner runtime_;
    AudioProductionOwner audio_;
    VideoDeliveryPipelineOwner video_;
    TransportSessionOwner session_;
    SenderStatsCollectionOwner statsCollection_;
    std::atomic<bool> initialized_{false};
    std::atomic<bool> paused_{false};
    std::atomic<bool> transportCompleted_{false};
    std::atomic<bool> closing_{false};

    LogCallback onLog_;
    ErrorCallback onError_;
    TransportConnectCallback onTransportConnect_;
    ProduceCallback onProduce_;
    KeyframeRequestCallback onKeyframeRequest_;
    KeyframeObservedCallback onKeyframeObserved_;
    VideoChannelReadyCallback onVideoChannelReady_;
    ProducerReadyCallback onVideoProducerReady_;
    ProducerReadyCallback onAudioProducerReady_;
    AudioEventCallback onAudioEvent_;

    mutable std::mutex mutex_;
    mutable std::mutex statsOverheadMutex_;
    mutable std::optional<double> priorStatsSerializationDurationMs_;
};

} // namespace nativesender
