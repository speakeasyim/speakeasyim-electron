#pragma once

#include "../InMemoryByteStream.h"

#include <mfidl.h>
#include <mfreadwrite.h>
#include <d3d11.h>
#include <winrt/base.h>

#include <cstdint>
#include <atomic>
#include <mutex>
#include <string>
#include <vector>

namespace mediaSession {

class MediaFoundationOutput final {
public:
    MediaFoundationOutput() = default;
    ~MediaFoundationOutput();

    MediaFoundationOutput(const MediaFoundationOutput&) = delete;
    MediaFoundationOutput& operator=(const MediaFoundationOutput&) = delete;

    HRESULT CreateByteStream();
    bool HasStream() const;
    winrt::com_ptr<CInMemoryByteStream> StreamSnapshot() const;
    IMFByteStream* ByteStream() const;

    bool GetNextPacket(StreamPacket& packet);
    bool GetVideoConfig(std::vector<uint8_t>& config) const;
    bool GetAudioConfig(std::vector<uint8_t>& config) const;
    void EnqueueVideoConfig(const BYTE* data, ULONG size);
    void EnqueueAudioConfig(const BYTE* data, ULONG size);
    void EnqueueAacPacket(const BYTE* data, ULONG size, uint64_t timestamp, uint64_t duration);

    void SignalEndOfStream();
    void Reset();

private:
    winrt::com_ptr<IMFByteStream> m_pByteStream;
    winrt::com_ptr<CInMemoryByteStream> m_inMemoryByteStream;
    mutable std::mutex m_streamMutex;
    std::atomic<bool> m_endOfStreamSignaled{false};
};

} // namespace mediaSession
