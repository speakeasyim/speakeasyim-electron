#include "MediaFoundationOutput.h"

#include "../debug_log.h"
#include "../util.h"
#include <new>

namespace mediaSession {

MediaFoundationOutput::~MediaFoundationOutput() {
    Reset();
}

HRESULT MediaFoundationOutput::CreateByteStream() {
    log_debug("Setting up in-memory byte stream");

    Reset();

    constexpr size_t BUFFER_SIZE = 10 * 1024 * 1024;
    log_debug("Creating byte stream with buffer size: " + std::to_string(BUFFER_SIZE));

    auto* byteStream = new (std::nothrow) CInMemoryByteStream(BUFFER_SIZE);
    if (!byteStream) {
        log_debug("Failed to create byte stream - out of memory");
        return E_OUTOFMEMORY;
    }

    std::lock_guard<std::mutex> lock(m_streamMutex);
    m_pByteStream.attach(byteStream);
    m_inMemoryByteStream.copy_from(byteStream);

    winrt::com_ptr<IMFByteStream> testStreamQI;
    const HRESULT hr = m_pByteStream->QueryInterface(IID_PPV_ARGS(testStreamQI.put()));
    if (FAILED(hr)) {
        log_debug("QueryInterface for IMFByteStream failed with HRESULT: " + util::to_hex_string(hr));
        m_inMemoryByteStream = nullptr;
        m_pByteStream = nullptr;
        return hr;
    }

    log_debug("QueryInterface tests passed successfully");
    m_endOfStreamSignaled.store(false, std::memory_order_release);
    log_debug("Successfully created and tested in-memory byte stream");
    return S_OK;
}

bool MediaFoundationOutput::GetNextPacket(StreamPacket& packet) {
    std::lock_guard<std::mutex> lock(m_streamMutex);
    return m_inMemoryByteStream && m_inMemoryByteStream->GetNextPacket(packet);
}

bool MediaFoundationOutput::GetVideoConfig(std::vector<uint8_t>& config) const {
    std::lock_guard<std::mutex> lock(m_streamMutex);
    return m_inMemoryByteStream && m_inMemoryByteStream->GetVideoConfig(config);
}

bool MediaFoundationOutput::GetAudioConfig(std::vector<uint8_t>& config) const {
    std::lock_guard<std::mutex> lock(m_streamMutex);
    return m_inMemoryByteStream && m_inMemoryByteStream->GetAudioConfig(config);
}

bool MediaFoundationOutput::HasStream() const {
    std::lock_guard<std::mutex> lock(m_streamMutex);
    return m_inMemoryByteStream != nullptr;
}

winrt::com_ptr<CInMemoryByteStream> MediaFoundationOutput::StreamSnapshot() const {
    std::lock_guard<std::mutex> lock(m_streamMutex);
    return m_inMemoryByteStream;
}

IMFByteStream* MediaFoundationOutput::ByteStream() const {
    std::lock_guard<std::mutex> lock(m_streamMutex);
    return m_pByteStream.get();
}

void MediaFoundationOutput::EnqueueVideoConfig(const BYTE* data, ULONG size) {
    std::lock_guard<std::mutex> lock(m_streamMutex);
    if (m_inMemoryByteStream) {
        m_inMemoryByteStream->EnqueueVideoConfig(data, size);
    }
}

void MediaFoundationOutput::EnqueueAudioConfig(const BYTE* data, ULONG size) {
    std::lock_guard<std::mutex> lock(m_streamMutex);
    if (m_inMemoryByteStream) {
        m_inMemoryByteStream->EnqueueAudioConfig(data, size);
    }
}

void MediaFoundationOutput::EnqueueAacPacket(
    const BYTE* data,
    ULONG size,
    uint64_t timestamp,
    uint64_t duration) {
    std::lock_guard<std::mutex> lock(m_streamMutex);
    if (m_inMemoryByteStream) {
        m_inMemoryByteStream->EnqueueAacPacket(data, size, timestamp, duration);
    }
}

void MediaFoundationOutput::SignalEndOfStream() {
    std::lock_guard<std::mutex> lock(m_streamMutex);
    bool expected = false;
    if (m_inMemoryByteStream && m_endOfStreamSignaled.compare_exchange_strong(
            expected,
            true,
            std::memory_order_acq_rel)) {
        log_debug("MediaFoundationOutput: Signaling EndOfStream to InMemoryByteStream.");
        m_inMemoryByteStream->SignalEndOfStream();
    }
}

void MediaFoundationOutput::Reset() {
    {
        std::lock_guard<std::mutex> lock(m_streamMutex);
        m_inMemoryByteStream = nullptr;
        m_pByteStream = nullptr;
        m_endOfStreamSignaled.store(false, std::memory_order_release);
    }
}

} // namespace mediaSession
