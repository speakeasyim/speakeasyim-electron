#include "../native/shared_abi/OwnedBoundary.h"
//InMemoryByteStream.h
#pragma once
#include "NativeSinkRegistry.h"
#include <mfidl.h>
#include <mfapi.h>
#include <vector>
#include <mutex>
#include <atomic>
#include <memory>
#include <winrt/base.h>
#include <deque>
#include <condition_variable>

// {5F8A1977-5C5C-4F79-B8B1-6F7F5F69AB9D}
DEFINE_GUID(IID_CInMemoryByteStream,
0x5f8a1977, 0x5c5c, 0x4f79, 0xb8, 0xb1, 0x6f, 0x7f, 0x5f, 0x69, 0xab, 0x9d);



// Enum for packet types
enum class StreamPacketType {
    VideoConfig,    // H.264 SPS/PPS concatenated
    AudioConfig,    // AAC AudioSpecificConfig
    VideoNalUnit,   // Single H.264 NALU (IDR, P-frame, B-frame, etc.) or a complete Access Unit
    AudioAacPacket  // Single raw AAC packet
};

// Struct for elementary stream packets
struct StreamPacket {
    StreamPacketType type;
    std::shared_ptr<std::vector<uint8_t>> data;
    uint64_t timestamp;     // MFTime (presentation time)
    uint64_t duration;      // MFTime (optional, 0 if not applicable/available)
    bool isKeyFrame;        // For VideoNalUnit: true if it's an IDR/SPS/PPS containing frame
    uint32_t width;         // For VideoNalUnit: encoded frame width when known
    uint32_t height;        // For VideoNalUnit: encoded frame height when known
    uint32_t branchIndex;   // 0 = primary stream, >0 = topology secondary branch

    // Default constructor
    StreamPacket()
        : type(StreamPacketType::VideoNalUnit), timestamp(0), duration(0), isKeyFrame(false), width(0), height(0), branchIndex(0) {}

    // Constructor for convenience
    StreamPacket(
        StreamPacketType pktType,
        std::shared_ptr<std::vector<uint8_t>> pktData,
        uint64_t ts,
        uint64_t dur = 0,
        bool key = false,
        uint32_t frameWidth = 0,
        uint32_t frameHeight = 0,
        uint32_t pktBranchIndex = 0)
        : type(pktType),
          data(std::move(pktData)),
          timestamp(ts),
          duration(dur),
          isKeyFrame(key),
          width(frameWidth),
          height(frameHeight),
          branchIndex(pktBranchIndex) {}

    size_t Size() const { return data ? data->size() : 0; }
    bool Empty() const { return !data || data->empty(); }
    const uint8_t* Data() const { return Empty() ? nullptr : data->data(); }
};

class CInMemoryByteStream : public IMFByteStream, public IMFAsyncCallback {
public:
    static const GUID& GetGUID() { return IID_CInMemoryByteStream; }

    // Constructor: Takes a byte size limit and an optional packet count limit.
    CInMemoryByteStream(size_t bufferSizeBytes, size_t maxPacketCount = 600);

    virtual ~CInMemoryByteStream();

    // IUnknown
    STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override;
    STDMETHODIMP_(ULONG) AddRef() override;
    STDMETHODIMP_(ULONG) Release() override;

    // IMFByteStream
    STDMETHODIMP Read(BYTE* pb, ULONG cb, ULONG* pcbRead) override;
    STDMETHODIMP BeginRead(BYTE* pb, ULONG cb, IMFAsyncCallback* pCallback,
                          IUnknown* punkState) override;
    STDMETHODIMP EndRead(IMFAsyncResult* pResult, ULONG* pcbRead) override;
    STDMETHODIMP Write(const BYTE* pb, ULONG cb, ULONG* pcbWritten) override;
    STDMETHODIMP BeginWrite(const BYTE* pb, ULONG cb, IMFAsyncCallback* pCallback, IUnknown* punkState) override;
    STDMETHODIMP EndWrite(IMFAsyncResult* pResult, ULONG* pcbWritten) override;
    STDMETHODIMP GetParameters(DWORD* pdwFlags, DWORD* pdwQueue) override;
    STDMETHODIMP Invoke(IMFAsyncResult* pAsyncResult) override;
    STDMETHODIMP Seek(MFBYTESTREAM_SEEK_ORIGIN SeekOrigin, LONGLONG llSeekOffset,
                     DWORD dwSeekFlags, QWORD* pqwCurrentPosition) override;
    STDMETHODIMP GetCurrentPosition(QWORD* pqwPosition) override;
    STDMETHODIMP SetCurrentPosition(QWORD qwPosition) override;
    STDMETHODIMP GetLength(QWORD* pqwLength) override;
    STDMETHODIMP SetLength(QWORD qwLength) override;
    STDMETHODIMP IsEndOfStream(BOOL* pfEndOfStream) override;
    STDMETHODIMP Flush() override;
    STDMETHODIMP Close() override;

    STDMETHODIMP GetCapabilities(DWORD* pdwCapabilities) override;

    bool GetVideoConfig(std::vector<uint8_t>& videoConfig);
    bool GetAudioConfig(std::vector<uint8_t>& audioConfig);

    bool GetNextPacket(StreamPacket& packet);

    // Elementary-stream enqueue surface, owned by MediaFoundationOutput.
    void EnqueueVideoConfig(const BYTE* data, ULONG size);
    void EnqueueAudioConfig(const BYTE* data, ULONG size);
    RetainedOwnerFailure m_asyncFailure;
    const std::shared_ptr<NativeSinkRegistry::Registration>& SinkRegistration() const noexcept { return m_nativeSink; }
    struct VideoPublicationResult {
        bool published = false;
        bool accepted = false;
    };
    void EnqueueNalUnit(
        const BYTE* data,
        ULONG size,
        uint64_t timestamp,
        uint64_t duration,
        bool isKeyFrame,
        uint32_t width,
        uint32_t height,
        uint32_t branchIndex,
        VideoPublicationResult& publication);
    void EnqueueAacPacket(const BYTE* data, ULONG size, uint64_t timestamp, uint64_t duration);

    // Signal that the stream is ending
    void SignalEndOfStream();

private:
    void EnsureQueueLimits(size_t newPacketSizeBytes);

    const std::shared_ptr<NativeSinkRegistry::Registration> m_nativeSink;
    std::atomic<ULONG> m_cRef;
    std::atomic<bool> m_closed;
    QWORD m_totalBytesWritten; // May still be useful for debugging raw input from MFTs

    mutable std::mutex m_streamMutex;

    // Storage for SPS/PPS and AudioSpecificConfig
    std::vector<uint8_t> m_videoConfigData;
    std::vector<uint8_t> m_audioConfigData;
    bool m_hasVideoConfig = false;
    bool m_hasAudioConfig = false;

    // Queue for elementary stream packets
    std::deque<StreamPacket> m_packetQueue;
    std::condition_variable m_packetCv; // For GetNextPacket to wait if queue is empty

    // Flag to signal end of stream to consumers
    std::atomic<bool> m_endOfStreamSignaled;

    // Queue size limits
    size_t m_maxQueueSizeBytes;      // Max total bytes for all packets in queue.
    size_t m_maxQueueSizePackets;    // Max number of packets in queue.
    size_t m_currentQueueSizeBytes;  // Current total bytes of packets in queue.

    // EncoderDiag rolling counters; updated concurrently from the primary submit
    // path and per-branch event pump threads.
    std::atomic<int64_t> m_encDiagLastEnqueueUs{0};
    std::atomic<int64_t> m_encDiagMaxGapUs{0};
    std::atomic<int> m_encDiagPacketCount{0};
    std::atomic<int> m_encDiagLargeGaps{0};
    std::atomic<int64_t> m_encDiagLastLogUs{0};

    void LogSinkVideoFeedResult(int32_t feedResult, int64_t nowUs);
    std::atomic<int32_t> m_sinkFeedLastResult{0};
    std::atomic<int64_t> m_sinkFeedLastLogUs{0};
    std::atomic<uint32_t> m_sinkFeedNonAcceptedSinceLog{0};
    std::atomic<uint64_t> m_sinkFeedNonAcceptedTotal{0};

};
