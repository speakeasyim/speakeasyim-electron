#include "../native/shared_abi/OwnedBoundary.h"
// InMemoryByteStream.cpp

// Define the byte stream GUID in this translation unit.
#include <initguid.h>
#include "InMemoryByteStream.h"
#include "FragmentNotifier.h"
#include "NativeSinkRegistry.h"
#include "CaptureMetrics.h"
#include "debug_log.h"
#include <algorithm>
#include <array>
#include <stdexcept>
#ifndef NOMINMAX
#define NOMINMAX
#endif
#undef min
#undef max
#include <mferror.h>
#ifdef __has_include
#  if __has_include("wil/result.h")
#    include "wil/result.h"
#  endif
#endif
#include <fstream>
#include <sstream>
#include <iomanip>
#include "util.h"


#ifndef RETURN_IF_FAILED
#define RETURN_IF_FAILED(hr) do { HRESULT _ret = (hr); if (FAILED(_ret)) return _ret; } while(0)
#endif

namespace {
class __declspec(uuid("926D95D0-97D5-4924-9B52-64450C182A1E")) PendingWrite final : public IUnknown {
public:
    PendingWrite(const CInMemoryByteStream* owner, const BYTE* bytes, ULONG size)
        : owner(owner), data(bytes, bytes + size) {}
    STDMETHODIMP QueryInterface(REFIID iid, void** value) override {
        return RunOwnedBoundary(failure, "byte-stream-write-query", [&]() -> HRESULT {
            if (!value) return E_POINTER;
            *value = nullptr;
            if (iid != IID_IUnknown && iid != __uuidof(PendingWrite)) return E_NOINTERFACE;
            *value = static_cast<IUnknown*>(this);
            AddRef();
            return S_OK;
        }, OwnedBoundaryCompletion{}, []() noexcept -> HRESULT { return E_FAIL; });
    }
    STDMETHODIMP_(ULONG) AddRef() override {
        return RunOwnedBoundary(failure, "byte-stream-write-add-ref", [&]() -> ULONG {
            return ++references;
        }, OwnedBoundaryCompletion{}, []() noexcept -> ULONG { return 0; });
    }
    STDMETHODIMP_(ULONG) Release() override {
        RetainedOwnerFailure releaseFailure;
        return RunOwnedBoundary(releaseFailure, "byte-stream-write-release", [&]() -> ULONG {
            const ULONG count = --references;
            if (count == 0) delete this;
            return count;
        }, OwnedBoundaryCompletion{}, []() noexcept -> ULONG { return 0; });
    }
    const CInMemoryByteStream* const owner;
    std::vector<uint8_t> data;
    ULONG bytesWritten = 0;
    std::atomic<bool> ended{false};
private:
    RetainedOwnerFailure failure;
    std::atomic<ULONG> references{1};
};

size_t PacketSizeBytes(const StreamPacket& packet) {
    return packet.Size();
}

std::string DescribeSinkFeedResult(int32_t feedResult) {
    switch (feedResult) {
        case kSpeakeasyFeedAccepted: return "accepted";
        case kSpeakeasyFeedRejected: return "rejected";
        case kSpeakeasyFeedSinkGone: return "sinkGone";
        default: return "unknown(" + std::to_string(feedResult) + ")";
    }
}

// Capacity-retaining pool for encoded packet payload vectors. Buffers travel as
// shared_ptr<vector<uint8_t>> through StreamPacket/JsPacketData and return here
// from the JS TSFN thread after the required V8-owned copy, so the per-packet
// heap allocate/grow/free churn disappears while every existing type stays the
// same. The pool object is intentionally leaked: payload releases can run during
// static destruction at process exit.
class PacketBufferPool {
public:
    std::shared_ptr<std::vector<uint8_t>> Acquire(const BYTE* data, ULONG size) {
        std::unique_ptr<std::vector<uint8_t>> buffer;
        {
            std::lock_guard<OwnedSettlementMutex> lock(m_mutex);
            if (m_count != 0) {
                buffer = std::move(m_pool[--m_count]);
            }
        }
        m_metrics.RecordPacketBufferPoolAcquire(buffer != nullptr);
        if (!buffer) {
            buffer = std::make_unique<std::vector<uint8_t>>();
        }
        buffer->assign(data, data + size);
        std::vector<uint8_t>* raw = buffer.release();
        return std::shared_ptr<std::vector<uint8_t>>(raw, [this](std::vector<uint8_t>* released) noexcept {
            RunOwnedBoundary(m_releaseFailure, "packet-buffer-release", [&] { ReleaseBuffer(released); }, OwnedBoundaryCompletion{});
        });
    }

private:
    void ReleaseBuffer(std::vector<uint8_t>* released) noexcept {
        if (!released) {
            return;
        }
        if (released->capacity() > kMaxRetainedCapacityBytes) {
            m_metrics.RecordPacketBufferPoolRelease(
                CaptureMetrics::PacketBufferPoolReleaseOutcome::DiscardedOversizedCapacity);
            delete released;
            return;
        }
        bool retained = false;
        {
            std::lock_guard<OwnedSettlementMutex> lock(m_mutex);
            if (m_count < kMaxPooledBuffers) {
                m_pool[m_count++].reset(released);
                retained = true;
            }
        }
        m_metrics.RecordPacketBufferPoolRelease(retained
            ? CaptureMetrics::PacketBufferPoolReleaseOutcome::Retained
            : CaptureMetrics::PacketBufferPoolReleaseOutcome::DiscardedPoolFull);
        if (!retained) {
            delete released;
        }
    }

    static constexpr size_t kMaxPooledBuffers = 32;
    static constexpr size_t kMaxRetainedCapacityBytes = 4 * 1024 * 1024;
    OwnedSettlementMutex m_mutex;
    std::array<std::unique_ptr<std::vector<uint8_t>>, kMaxPooledBuffers> m_pool{};
    size_t m_count = 0;
    CaptureMetrics& m_metrics = CaptureMetrics::GetInstance();
    RetainedOwnerFailure m_releaseFailure;
};

RetainedOwnerFailure nativeBufferReleaseFailure;
PacketBufferPool* const g_packetBufferPool = new PacketBufferPool();
}

CInMemoryByteStream::CInMemoryByteStream(size_t bufferSizeBytes, size_t maxPacketCount)
    : m_nativeSink(NativeSinkRegistry::CurrentRegistration())
    , m_cRef(1)
    , m_closed(false)
    , m_totalBytesWritten(0)
    , m_hasVideoConfig(false)
    , m_hasAudioConfig(false)
    , m_endOfStreamSignaled(false)
    , m_maxQueueSizeBytes(bufferSizeBytes)
    , m_maxQueueSizePackets(maxPacketCount)
    , m_currentQueueSizeBytes(0)
{
    // Ensure limits are somewhat reasonable (e.g., allow at least a few packets)
    if (m_maxQueueSizePackets == 0) {
        log_debug("CInMemoryByteStream: maxPacketCount was 0, setting to default 100.");
        m_maxQueueSizePackets = 100; // Default to a small number if 0 is passed
    }
    if (m_maxQueueSizeBytes == 0) {
        log_debug("CInMemoryByteStream: bufferSizeBytes was 0, setting to default 10MB.");
        m_maxQueueSizeBytes = 10 * 1024 * 1024; // Default to 10MB if 0 is passed
    }
    log_debug("CInMemoryByteStream created. Max queue size: " + std::to_string(m_maxQueueSizeBytes) + " bytes, " +
              std::to_string(m_maxQueueSizePackets) + " packets. Current size: " + std::to_string(m_currentQueueSizeBytes) + " bytes.");
}

CInMemoryByteStream::~CInMemoryByteStream() = default;

STDMETHODIMP_(ULONG) CInMemoryByteStream::AddRef() {
    return RunOwnedBoundary(m_asyncFailure, "byte-stream-AddRef", [&]() -> ULONG {
        return ++m_cRef;
    }, OwnedBoundaryCompletion{}, []() noexcept -> ULONG { return 0; });
}

STDMETHODIMP_(ULONG) CInMemoryByteStream::Release() {
    RetainedOwnerFailure releaseFailure;
    return RunOwnedBoundary(releaseFailure, "byte-stream-Release", [&]() -> ULONG {
        ULONG cRef = --m_cRef;
        if (cRef == 0) {
            delete this;
        }
        return cRef;
    }, OwnedBoundaryCompletion{}, []() noexcept -> ULONG { return 0; });
}

STDMETHODIMP CInMemoryByteStream::QueryInterface(REFIID riid, void** ppv) {
    return RunOwnedBoundary(m_asyncFailure, "byte-stream-QueryInterface", [&]() -> HRESULT {
        if (!ppv) return E_POINTER;

        if (riid == IID_IUnknown ||
            riid == IID_IMFByteStream ||
            riid == IID_CInMemoryByteStream) {
            *ppv = static_cast<IMFByteStream*>(this);
            AddRef();
            return S_OK;
        }
        else if (riid == IID_IMFAsyncCallback) {
            *ppv = static_cast<IMFAsyncCallback*>(this);
            AddRef();
            return S_OK;
        }

        *ppv = nullptr;
        return E_NOINTERFACE;
    }, OwnedBoundaryCompletion{}, []() noexcept -> HRESULT { return E_FAIL; });
}

STDMETHODIMP CInMemoryByteStream::Write(const BYTE* pb, ULONG cb, ULONG* pcbWritten) {
    return RunOwnedBoundary(m_asyncFailure, "byte-stream-Write", [&]() -> HRESULT {
        log_debug("CInMemoryByteStream::Write called: cb=" + std::to_string(cb) + " - This path is not expected for elementary stream packets.");
        if (!pb || !pcbWritten) return E_POINTER;

        // This is a generic write. We can't tell if it's video/audio/config.
        // This implementation will effectively NO-OP for elementary stream purposes.
        // If this CInMemoryByteStream is given to an MFT directly, this needs reconsideration.
        // MediaFoundationOutput receives typed MFT data and calls Enqueue*.

            *pcbWritten = cb;
        return S_OK;
    }, OwnedBoundaryCompletion{}, []() noexcept -> HRESULT { return E_FAIL; });
}

// IMFByteStream Read operations: Data will be consumed by GetNextPacket, not via IMFByteStream Read.
STDMETHODIMP CInMemoryByteStream::Read(BYTE* /*pb*/, ULONG /*cb*/, ULONG* pcbRead) {
    return RunOwnedBoundary(m_asyncFailure, "byte-stream-Read", [&]() -> HRESULT {
        if (pcbRead) *pcbRead = 0;
        return E_NOTIMPL; // Or MF_E_INVALIDREQUEST. Data is read via GetNextPacket.
    }, OwnedBoundaryCompletion{}, []() noexcept -> HRESULT { return E_FAIL; });
}

// IMFByteStream Seek/Position/Length operations: Generally not supported for this live stream buffer.
STDMETHODIMP CInMemoryByteStream::Seek(MFBYTESTREAM_SEEK_ORIGIN /*SeekOrigin*/, LONGLONG /*llSeekOffset*/, DWORD /*dwSeekFlags*/, QWORD* pqwCurrentPosition) {
    return RunOwnedBoundary(m_asyncFailure, "byte-stream-Seek", [&]() -> HRESULT {
        if (pqwCurrentPosition) *pqwCurrentPosition = 0;
        return MF_E_INVALIDREQUEST; // Non-seekable stream
    }, OwnedBoundaryCompletion{}, []() noexcept -> HRESULT { return E_FAIL; });
}

STDMETHODIMP CInMemoryByteStream::GetCurrentPosition(QWORD* pqwPosition) {
    return RunOwnedBoundary(m_asyncFailure, "byte-stream-GetCurrentPosition", [&]() -> HRESULT {
        if (!pqwPosition) return E_POINTER;
        *pqwPosition = 0; // Or m_totalBytesWritten if that's meaningful
        return S_OK; // Or MF_E_INVALIDREQUEST
    }, OwnedBoundaryCompletion{}, []() noexcept -> HRESULT { return E_FAIL; });
}

STDMETHODIMP CInMemoryByteStream::SetCurrentPosition(QWORD /*qwPosition*/) {
    return RunOwnedBoundary(m_asyncFailure, "byte-stream-SetCurrentPosition", [&]() -> HRESULT {
        return MF_E_INVALIDREQUEST;
    }, OwnedBoundaryCompletion{}, []() noexcept -> HRESULT { return E_FAIL; });
}

STDMETHODIMP CInMemoryByteStream::GetLength(QWORD* pqwLength) {
    return RunOwnedBoundary(m_asyncFailure, "byte-stream-GetLength", [&]() -> HRESULT {
        if (!pqwLength) return E_POINTER;
        *pqwLength = 0; // Length is not known for a live stream
        return MF_E_INVALIDREQUEST;
    }, OwnedBoundaryCompletion{}, []() noexcept -> HRESULT { return E_FAIL; });
}

STDMETHODIMP CInMemoryByteStream::SetLength(QWORD /*qwLength*/) {
    return RunOwnedBoundary(m_asyncFailure, "byte-stream-SetLength", [&]() -> HRESULT {
        return MF_E_INVALIDREQUEST;
    }, OwnedBoundaryCompletion{}, []() noexcept -> HRESULT { return E_FAIL; });
}

STDMETHODIMP CInMemoryByteStream::IsEndOfStream(BOOL* pfEndOfStream) {
    return RunOwnedBoundary(m_asyncFailure, "byte-stream-IsEndOfStream", [&]() -> HRESULT {
        if (!pfEndOfStream) return E_POINTER;
        std::lock_guard<std::mutex> lock(m_streamMutex);
        *pfEndOfStream = m_endOfStreamSignaled && m_packetQueue.empty(); // True if EOS signaled and queue is drained.
        return S_OK;
    }, OwnedBoundaryCompletion{}, []() noexcept -> HRESULT { return E_FAIL; });
}

STDMETHODIMP CInMemoryByteStream::GetCapabilities(DWORD* pdwCapabilities) {
    return RunOwnedBoundary(m_asyncFailure, "byte-stream-GetCapabilities", [&]() -> HRESULT {
        if (!pdwCapabilities) return E_POINTER;
        *pdwCapabilities = MFBYTESTREAM_IS_READABLE | MFBYTESTREAM_IS_WRITABLE;
        return S_OK;
    }, OwnedBoundaryCompletion{}, []() noexcept -> HRESULT { return E_FAIL; });
}

// IMFAsyncCallback for BeginWrite/EndWrite
STDMETHODIMP CInMemoryByteStream::GetParameters(DWORD* pdwFlags, DWORD* pdwQueue) {
    return RunOwnedBoundary(m_asyncFailure, "byte-stream-GetParameters", [&]() -> HRESULT {
        // These are for IMFAsyncCallback, keep if BeginWrite/EndWrite are kept.
        if (!pdwFlags || !pdwQueue) return E_POINTER;
        *pdwFlags = 0;
        *pdwQueue = MFASYNC_CALLBACK_QUEUE_STANDARD;
        return S_OK;
    }, OwnedBoundaryCompletion{}, []() noexcept -> HRESULT { return E_FAIL; });
}

// If BeginWrite is used by an MFT, this Invoke will handle the Write operation.
// The Write method itself is a basic stub for this path.
STDMETHODIMP CInMemoryByteStream::Invoke(IMFAsyncResult* pAsyncResult) {
    winrt::com_ptr<IMFAsyncResult> callerResult;
    RetainedOwnerFailure workFailure;
    RunOwnedBoundary(m_asyncFailure, "byte-stream-mf-invoke", [&] {
        HRESULT status = E_FAIL;
        const bool completed = RunOwnedBoundary(workFailure, "byte-stream-mf-write", [&] {
            if (!pAsyncResult) return;
            winrt::com_ptr<IUnknown> state;
            status = pAsyncResult->GetState(state.put());
            if (FAILED(status)) return;
            if (!state) { status = E_POINTER; return; }
            status = state->QueryInterface(IID_PPV_ARGS(callerResult.put()));
            if (FAILED(status)) return;
            winrt::com_ptr<IUnknown> object;
            status = callerResult->GetObject(object.put());
            if (FAILED(status)) return;
            if (!object) { status = E_POINTER; return; }
            winrt::com_ptr<PendingWrite> write;
            status = object->QueryInterface(IID_PPV_ARGS(write.put()));
            if (FAILED(status)) return;
            status = Write(write->data.data(), static_cast<ULONG>(write->data.size()), &write->bytesWritten);
        }, OwnedBoundaryCompletion{});
        if (!completed) {
            m_asyncFailure.Retain(workFailure.Code(), workFailure.Cause());
            status = E_FAIL;
        }
        if (callerResult) {
            winrt::check_hresult(callerResult->SetStatus(status));
            winrt::check_hresult(MFInvokeCallback(callerResult.get()));
        } else {
            m_asyncFailure.Retain(status);
            WriteOwnedBoundaryFailure("byte-stream-mf-result", status);
        }
    }, OwnedBoundaryCompletion{});
    return m_asyncFailure.Code() == 0 ? S_OK : E_FAIL;
}

STDMETHODIMP CInMemoryByteStream::BeginWrite(const BYTE* pb, ULONG cb, IMFAsyncCallback* pCallback, IUnknown* punkState) {
    return RunOwnedBoundary(m_asyncFailure, "byte-stream-begin-write", [&]() -> HRESULT {
        if (!pb || !pCallback) return E_POINTER;
        if (m_closed || m_asyncFailure.Code() != 0) return MF_E_INVALIDREQUEST;
        log_debug("CInMemoryByteStream::BeginWrite called: size=" + std::to_string(cb));
        winrt::com_ptr<PendingWrite> write;
        write.attach(new PendingWrite(this, pb, cb));
        winrt::com_ptr<IMFAsyncResult> result;
        RETURN_IF_FAILED(MFCreateAsyncResult(write.get(), pCallback, punkState, result.put()));
        return MFPutWorkItem(MFASYNC_CALLBACK_QUEUE_STANDARD, this, result.get());
    }, OwnedBoundaryCompletion{}, []() noexcept -> HRESULT { return E_FAIL; });
}

STDMETHODIMP CInMemoryByteStream::EndWrite(IMFAsyncResult* pResult, ULONG* pcbWritten) {
    return RunOwnedBoundary(m_asyncFailure, "byte-stream-end-write", [&]() -> HRESULT {
        if (!pResult || !pcbWritten) return E_POINTER;
        *pcbWritten = 0;
        winrt::com_ptr<IUnknown> object;
        RETURN_IF_FAILED(pResult->GetObject(object.put()));
        if (!object) return E_POINTER;
        winrt::com_ptr<PendingWrite> write;
        RETURN_IF_FAILED(object->QueryInterface(IID_PPV_ARGS(write.put())));
        if (write->owner != this || write->ended.exchange(true)) return MF_E_INVALIDREQUEST;
        RETURN_IF_FAILED(pResult->GetStatus());
        *pcbWritten = write->bytesWritten;
        return S_OK;
    }, OwnedBoundaryCompletion{}, []() noexcept -> HRESULT { return E_FAIL; });
}


STDMETHODIMP CInMemoryByteStream::Flush() {
    return RunOwnedBoundary(m_asyncFailure, "byte-stream-Flush", [&]() -> HRESULT {
        log_debug("CInMemoryByteStream::Flush called");
        return S_OK;
    }, OwnedBoundaryCompletion{}, []() noexcept -> HRESULT { return E_FAIL; });
}

STDMETHODIMP CInMemoryByteStream::Close() {
    return RunOwnedBoundary(m_asyncFailure, "byte-stream-Close", [&]() -> HRESULT {
        log_debug("CInMemoryByteStream::Close called - signaling end of stream and waking consumers.");
        std::lock_guard<std::mutex> lock(m_streamMutex);
        m_closed = true;
        m_endOfStreamSignaled = true; // Closing implies end of stream for GetNextPacket logic.
        m_packetCv.notify_all(); // Wake up any waiting consumers (GetNextPacket)
        return S_OK;
    }, OwnedBoundaryCompletion{}, []() noexcept -> HRESULT { return E_FAIL; });
}

// Elementary stream packet handling

void CInMemoryByteStream::EnqueueVideoConfig(const BYTE* data, ULONG size) {
    if (m_closed || !data || size == 0) return;
    log_debug("CInMemoryByteStream::EnqueueVideoConfig: size=" + std::to_string(size));
    std::lock_guard<std::mutex> lock(m_streamMutex);
    m_videoConfigData.assign(data, data + size);
    m_hasVideoConfig = true;
}

void CInMemoryByteStream::EnqueueAudioConfig(const BYTE* data, ULONG size) {
    if (m_closed || !data || size == 0) return;
    log_debug("CInMemoryByteStream::EnqueueAudioConfig: size=" + std::to_string(size));
    std::lock_guard<std::mutex> lock(m_streamMutex);
    if (!m_hasAudioConfig) {
        m_audioConfigData.assign(data, data + size);
        m_hasAudioConfig = true;
    }
}

// Helper to manage queue limits before adding a new packet
void CInMemoryByteStream::EnsureQueueLimits(size_t newPacketSizeBytes) {
    // Caller must hold m_streamMutex

    while (!m_packetQueue.empty() &&
           ((m_packetQueue.size() >= m_maxQueueSizePackets) ||
            (m_currentQueueSizeBytes + newPacketSizeBytes > m_maxQueueSizeBytes && m_packetQueue.size() > 1) ))
    {
        StreamPacket& oldestPacket = m_packetQueue.front();
        size_t oldestPacketSizeBytes = PacketSizeBytes(oldestPacket);
        StreamPacketType oldestPacketType = oldestPacket.type;
        bool wasVideoKeyFrame = (oldestPacket.type == StreamPacketType::VideoNalUnit && oldestPacket.isKeyFrame);
        bool oldestPacketIsKeyFrame = oldestPacket.isKeyFrame;

        m_currentQueueSizeBytes -= oldestPacketSizeBytes;
        m_packetQueue.pop_front();
        log_debug("CInMemoryByteStream::EnsureQueueLimits: WARNING - Dropped oldest packet (type: " + std::to_string(static_cast<int>(oldestPacketType)) +
                  ", key: " + std::to_string(oldestPacketIsKeyFrame) + ", size: " + std::to_string(oldestPacketSizeBytes) +
                  ") to maintain queue limits. New queue size: " + std::to_string(m_packetQueue.size()) +
                  " packets, " + std::to_string(m_currentQueueSizeBytes) + " bytes.");

        // Key-frame aware dropping logic
        if (wasVideoKeyFrame) {
            log_debug("CInMemoryByteStream::EnsureQueueLimits: Dropped a video key-frame. Checking for subsequent delta frames to drop.");
            while (!m_packetQueue.empty()) {
                StreamPacket& nextPacket = m_packetQueue.front();
                if (nextPacket.type == StreamPacketType::VideoNalUnit && !nextPacket.isKeyFrame) {
                    size_t nextPacketSizeBytes = PacketSizeBytes(nextPacket);
                    m_currentQueueSizeBytes -= nextPacketSizeBytes;
                    m_packetQueue.pop_front();
                    log_debug("CInMemoryByteStream::EnsureQueueLimits: WARNING - Dropped subsequent non-key video packet (size: " +
                              std::to_string(nextPacketSizeBytes) + ") after key-frame drop. New queue size: " +
                              std::to_string(m_packetQueue.size()) + " packets, " + std::to_string(m_currentQueueSizeBytes) + " bytes.");
                } else {
                    // Next packet is a key-frame, audio, or other; stop dropping.
                    log_debug("CInMemoryByteStream::EnsureQueueLimits: Found next key-frame or non-video packet. Stopping delta-frame drop.");
                    break;
                }
            }
        }
    }
}

void CInMemoryByteStream::LogSinkVideoFeedResult(int32_t feedResult, int64_t nowUs) {
    const int32_t prevResult = m_sinkFeedLastResult.exchange(feedResult, std::memory_order_relaxed);
    if (feedResult == kSpeakeasyFeedAccepted) {
        if (prevResult != kSpeakeasyFeedAccepted) {
            log_debug("[NativeSink] Video feed recovered: accepted (was " + DescribeSinkFeedResult(prevResult) +
                      ", " + std::to_string(m_sinkFeedNonAcceptedSinceLog.exchange(0, std::memory_order_relaxed)) +
                      " non-accepted since last log, total non-accepted " +
                      std::to_string(m_sinkFeedNonAcceptedTotal.load(std::memory_order_relaxed)) + ")");
            m_sinkFeedLastLogUs.store(nowUs, std::memory_order_relaxed);
        }
        return;
    }

    m_sinkFeedNonAcceptedTotal.fetch_add(1, std::memory_order_relaxed);
    const uint32_t nonAcceptedSinceLog = m_sinkFeedNonAcceptedSinceLog.fetch_add(1, std::memory_order_relaxed) + 1;
    const bool transition = prevResult != feedResult;
    if (transition) {
        m_sinkFeedLastLogUs.store(nowUs, std::memory_order_relaxed);
    } else {
        int64_t lastLogUs = m_sinkFeedLastLogUs.load(std::memory_order_relaxed);
        if (nowUs - lastLogUs < 1000000 ||
            !m_sinkFeedLastLogUs.compare_exchange_strong(lastLogUs, nowUs, std::memory_order_relaxed)) {
            return;
        }
    }
    log_debug("[NativeSink] Video feed " + DescribeSinkFeedResult(feedResult) +
              (transition ? " (was " + DescribeSinkFeedResult(prevResult) + ")" : "") +
              ": " + std::to_string(nonAcceptedSinceLog) + " non-accepted since last log, total " +
              std::to_string(m_sinkFeedNonAcceptedTotal.load(std::memory_order_relaxed)));
    m_sinkFeedNonAcceptedSinceLog.store(0, std::memory_order_relaxed);
}

void CInMemoryByteStream::EnqueueNalUnit(
    const BYTE* data,
    ULONG size,
    uint64_t timestamp,
    uint64_t duration,
    bool isKeyFrame,
    uint32_t width,
    uint32_t height,
    uint32_t branchIndex,
    VideoPublicationResult& publication) {
    if (!m_nativeSink && NativeSinkRegistry::CurrentRegistration())
        throw std::logic_error("native sink output requires its admitted registration");
    if (m_closed || !data || size == 0) {
        return;
    }
    LOG_HOTPATH("CInMemoryByteStream::EnqueueNalUnit: size=" + std::to_string(size) + ", ts=" + std::to_string(timestamp) + ", key=" + std::to_string(isKeyFrame) + ", branch=" + std::to_string(branchIndex));

    const int64_t nowUs = std::chrono::duration_cast<std::chrono::microseconds>(
        std::chrono::steady_clock::now().time_since_epoch()).count();
    const int64_t lastUs = m_encDiagLastEnqueueUs.exchange(nowUs, std::memory_order_relaxed);
    const int64_t gapUs = lastUs > 0 ? (nowUs - lastUs) : 0;
    m_encDiagPacketCount.fetch_add(1, std::memory_order_relaxed);
    int64_t observedMax = m_encDiagMaxGapUs.load(std::memory_order_relaxed);
    while (gapUs > observedMax &&
           !m_encDiagMaxGapUs.compare_exchange_weak(observedMax, gapUs, std::memory_order_relaxed)) {
    }
    if (gapUs > 20000) {
        m_encDiagLargeGaps.fetch_add(1, std::memory_order_relaxed); // >20ms
    }
    int64_t lastLogUs = m_encDiagLastLogUs.load(std::memory_order_relaxed);
    if (nowUs - lastLogUs >= 1000000 &&
        m_encDiagLastLogUs.compare_exchange_strong(lastLogUs, nowUs, std::memory_order_relaxed)) {
        log_debug("[EncoderDiag] Packets: " + std::to_string(m_encDiagPacketCount.exchange(0, std::memory_order_relaxed)) +
                  ", maxGap: " + std::to_string(m_encDiagMaxGapUs.exchange(0, std::memory_order_relaxed) / 1000) + "ms" +
                  ", largeGaps(>20ms): " + std::to_string(m_encDiagLargeGaps.exchange(0, std::memory_order_relaxed)));
    }

    StopPublisherCall acquisition("buffer-acquisition");
    auto nalDataVec = g_packetBufferPool->Acquire(data, size);
    acquisition.Complete();
    size_t newPacketSizeBytes = nalDataVec->size();


    // Native sink path: hand the pooled buffer straight to the mediasoup
    // sender addon in-process (no TSFN, no JS, no further copies). The heap
    // shared_ptr shim keeps the pool buffer alive until the sender's last
    // consumer calls release() — allocation and free both happen on this
    // side of the C-ABI boundary.
    if (m_nativeSink) {
        auto sink = NativeSinkRegistry::Admit(m_nativeSink);
        if (!sink) {
            return;
        }
        if (!sink->feedVideo) throw std::logic_error("native video sink is missing its feed callback");
        if (isKeyFrame) {
            CaptureMetrics::GetInstance().RecordKeyframe();
        }
        auto* bufferCtx = new std::shared_ptr<std::vector<uint8_t>>(nalDataVec);
        SpeakeasyNativeVideoFrame frame{};
        frame.data = nalDataVec->data();
        frame.size = nalDataVec->size();
        frame.bufferCtx = bufferCtx;
        frame.release = [](void* ctx) noexcept {
            RunOwnedBoundary(nativeBufferReleaseFailure, "native-buffer-release", [&] {
            delete static_cast<std::shared_ptr<std::vector<uint8_t>>*>(ctx);
            }, OwnedBoundaryCompletion{});
        };
        frame.timestampUs = static_cast<int64_t>(timestamp / 10);  // MFTime (100ns) -> us
        frame.durationUs = static_cast<int64_t>(duration / 10);
        frame.enqueuedAtMs = static_cast<uint64_t>(std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count());
        frame.isKeyFrame = isKeyFrame ? 1 : 0;
        frame.width = width;
        frame.height = height;
        frame.branchIndex = branchIndex;
        frame.temporalIndex = -1;  // not tracked here; sender derives it from the NALUs
        captureBoundary::Context boundaryContext;
        boundaryContext.captureEpoch = CaptureMetrics::GetInstance().BoundaryEvidence().Epoch();
        boundaryContext.sampleTimestampHns = static_cast<int64_t>(timestamp);
        const int64_t sinkEntryUs = CaptureMetrics::BoundaryNowUs();
        CaptureMetrics::GetInstance().RecordBoundary(captureBoundary::Stage::SinkEntry, boundaryContext, sinkEntryUs, 0, branchIndex);
        StopPublisherCall feed("sink-feedVideo");
        const int32_t feedResult = sink->feedVideo(sink->ctx, &frame);
        feed.Complete(feedResult);
        publication.published = true;
        publication.accepted = feedResult == kSpeakeasyFeedAccepted;
        const int64_t sinkResultUs = CaptureMetrics::BoundaryNowUs();
        CaptureMetrics::GetInstance().RecordBoundary(captureBoundary::Stage::SinkResult, boundaryContext, sinkResultUs, sinkResultUs - sinkEntryUs, branchIndex, 0, feedResult);
        CaptureMetrics::GetInstance().RecordSinkVideoFeedResult(feedResult);
        LogSinkVideoFeedResult(feedResult, nowUs);
        return;
    }


    StreamPacket packet_to_notify_tsfn;
    bool should_notify_tsfn = false;
    bool should_notify_cv = false;
    const bool callbackPathActive = IsFragmentNotifierInitialized();

    if (callbackPathActive) {
        if (isKeyFrame) {
            CaptureMetrics::GetInstance().RecordKeyframe();
        }
        packet_to_notify_tsfn = StreamPacket(StreamPacketType::VideoNalUnit, nalDataVec, timestamp, duration, isKeyFrame, width, height, branchIndex);
        should_notify_tsfn = true;
    } else {
        std::lock_guard<std::mutex> lock(m_streamMutex);
        if (m_closed) return;

        EnsureQueueLimits(newPacketSizeBytes);

        if (m_packetQueue.empty() && newPacketSizeBytes > m_maxQueueSizeBytes) {
            log_debug("CInMemoryByteStream::EnqueueNalUnit: New packet (size: " + std::to_string(newPacketSizeBytes) + ") is larger than total max queue byte size (" + std::to_string(m_maxQueueSizeBytes) + "). Dropping packet.");
            return;
        }

        m_packetQueue.emplace_back(StreamPacketType::VideoNalUnit, nalDataVec, timestamp, duration, isKeyFrame, width, height, branchIndex);
        m_currentQueueSizeBytes += newPacketSizeBytes;
        LOG_HOTPATH("CInMemoryByteStream::EnqueueNalUnit: Packet enqueued. Queue depth: " + std::to_string(m_packetQueue.size()) + ", Total bytes: " + std::to_string(m_currentQueueSizeBytes));

        // Record keyframe for metrics tracking
        if (isKeyFrame) {
            CaptureMetrics::GetInstance().RecordKeyframe();
        }

        // Prepare for notifications, but defer actual notification calls until after lock release
        packet_to_notify_tsfn = m_packetQueue.back();
        should_notify_tsfn = true;
        should_notify_cv = true;
    } // m_streamMutex is released here when queue retention is used

    if (should_notify_cv) {
        m_packetCv.notify_one(); // Notify GetNextPacket consumers
    }
    if (should_notify_tsfn) {
        LOG_HOTPATH("CInMemoryByteStream::NotifyPacketReady for packet type " + std::to_string(static_cast<int>(packet_to_notify_tsfn.type)) + ", ts=" + std::to_string(packet_to_notify_tsfn.timestamp) + ", size=" + std::to_string(PacketSizeBytes(packet_to_notify_tsfn)));
        ::NotifyPacketReady(std::move(packet_to_notify_tsfn));
        publication.published = true;
        LOG_HOTPATH("CInMemoryByteStream::NotifyPacketReady completed");
    }

}

void CInMemoryByteStream::EnqueueAacPacket(const BYTE* data, ULONG size, uint64_t timestamp, uint64_t duration) {
    if (m_closed || !data || size == 0) return;
    LOG_HOTPATH("CInMemoryByteStream::EnqueueAacPacket: size=" + std::to_string(size) + ", ts=" + std::to_string(timestamp));

    auto aacDataVec = g_packetBufferPool->Acquire(data, size);
    size_t newPacketSizeBytes = aacDataVec->size();
    StreamPacket packet_to_notify_tsfn;
    bool should_notify_tsfn = false;
    bool should_notify_cv = false;
    const bool callbackPathActive = IsFragmentNotifierInitialized();

    if (callbackPathActive) {
        packet_to_notify_tsfn = StreamPacket(StreamPacketType::AudioAacPacket, aacDataVec, timestamp, duration, false);
        should_notify_tsfn = true;
    } else {
        std::lock_guard<std::mutex> lock(m_streamMutex);
        if (m_closed) return;

        EnsureQueueLimits(newPacketSizeBytes);

        if (m_packetQueue.empty() && newPacketSizeBytes > m_maxQueueSizeBytes) {
            log_debug("CInMemoryByteStream::EnqueueAacPacket: New packet (size: " + std::to_string(newPacketSizeBytes) + ") is larger than total max queue byte size (" + std::to_string(m_maxQueueSizeBytes) + "). Dropping packet.");
            return;
        }

        m_packetQueue.emplace_back(StreamPacketType::AudioAacPacket, aacDataVec, timestamp, duration, false);
        m_currentQueueSizeBytes += newPacketSizeBytes;
        LOG_HOTPATH("CInMemoryByteStream::EnqueueAacPacket: Packet enqueued. Queue depth: " + std::to_string(m_packetQueue.size()) + ", Total bytes: " + std::to_string(m_currentQueueSizeBytes));

        // Prepare for notifications, but defer actual notification calls until after lock release
        packet_to_notify_tsfn = m_packetQueue.back();
        should_notify_tsfn = true;
        should_notify_cv = true;
    } // m_streamMutex is released here when queue retention is used

    if (should_notify_cv) {
        m_packetCv.notify_one(); // Notify GetNextPacket consumers
    }
    if (should_notify_tsfn) {
        LOG_HOTPATH("CInMemoryByteStream::NotifyPacketReady for packet type " + std::to_string(static_cast<int>(packet_to_notify_tsfn.type)) + ", ts=" + std::to_string(packet_to_notify_tsfn.timestamp) + ", size=" + std::to_string(PacketSizeBytes(packet_to_notify_tsfn)));
        ::NotifyPacketReady(std::move(packet_to_notify_tsfn)); // Notify JavaScript via TSFN - MOVE to avoid copy
        LOG_HOTPATH("CInMemoryByteStream::NotifyPacketReady completed");
    }
}

bool CInMemoryByteStream::GetVideoConfig(std::vector<uint8_t>& videoConfig) {
    std::lock_guard<std::mutex> lock(m_streamMutex);
    if (m_hasVideoConfig && !m_videoConfigData.empty()) {
        videoConfig = m_videoConfigData; // Returns a copy
        log_debug("CInMemoryByteStream::GetVideoConfig: returning video config data, size=" + std::to_string(videoConfig.size()));
            return true;
    }
    log_debug("CInMemoryByteStream::GetVideoConfig: no video config data available.");
    return false;
}

bool CInMemoryByteStream::GetAudioConfig(std::vector<uint8_t>& audioConfig) {
    std::lock_guard<std::mutex> lock(m_streamMutex);
    if (m_hasAudioConfig && !m_audioConfigData.empty()) {
        audioConfig = m_audioConfigData; // Returns a copy
        log_debug("CInMemoryByteStream::GetAudioConfig: returning audio config data, size=" + std::to_string(audioConfig.size()));
            return true;
    }
    log_debug("CInMemoryByteStream::GetAudioConfig: no audio config data available.");
    return false;
}

bool CInMemoryByteStream::GetNextPacket(StreamPacket& packet) {
    std::unique_lock<std::mutex> lock(m_streamMutex);
    m_packetCv.wait(lock, [this] {
        return m_closed || !m_packetQueue.empty() || m_endOfStreamSignaled;
    });

    if (!m_packetQueue.empty()) {
        // Move packet out before updating current size
        packet = std::move(m_packetQueue.front());
        m_packetQueue.pop_front();
        m_currentQueueSizeBytes -= PacketSizeBytes(packet); // Decrement byte count
        log_debug("CInMemoryByteStream::GetNextPacket: returning packet type " + std::to_string(static_cast<int>(packet.type)) + ", size=" + std::to_string(PacketSizeBytes(packet)) + ". Queue depth: " + std::to_string(m_packetQueue.size()) + ", Total bytes: " + std::to_string(m_currentQueueSizeBytes));
        return true;
    }

    if (m_closed || m_endOfStreamSignaled) {
         log_debug("CInMemoryByteStream::GetNextPacket: queue empty and stream closed or EOS signaled.");
        return false;
    }

    log_debug("CInMemoryByteStream::GetNextPacket: queue empty, not closed/EOS. Spurious wakeup or race? Retrying implicitly by returning false or could loop.");
    return false;
}

void CInMemoryByteStream::SignalEndOfStream() {
    log_debug("CInMemoryByteStream::SignalEndOfStream called - waking consumers.");
    std::lock_guard<std::mutex> lock(m_streamMutex);
    log_debug("CInMemoryByteStream::SignalEndOfStream: signaling end of stream");
    m_endOfStreamSignaled = true;
    log_debug("CInMemoryByteStream::SignalEndOfStream: end of stream signaled");
    m_packetCv.notify_all(); // Wake up any waiting consumers (GetNextPacket)
    log_debug("CInMemoryByteStream::SignalEndOfStream: consumers notified");
}

STDMETHODIMP CInMemoryByteStream::BeginRead(BYTE* /*pb*/, ULONG /*cb*/, IMFAsyncCallback* /*pCallback*/, IUnknown* /*punkState*/) {
    return RunOwnedBoundary(m_asyncFailure, "byte-stream-BeginRead", [&]() -> HRESULT {
        return E_NOTIMPL;
    }, OwnedBoundaryCompletion{}, []() noexcept -> HRESULT { return E_FAIL; });
}

STDMETHODIMP CInMemoryByteStream::EndRead(IMFAsyncResult* /*pResult*/, ULONG* pcbRead) {
    return RunOwnedBoundary(m_asyncFailure, "byte-stream-EndRead", [&]() -> HRESULT {
        if (pcbRead) *pcbRead = 0;
        return E_NOTIMPL;
    }, OwnedBoundaryCompletion{}, []() noexcept -> HRESULT { return E_FAIL; });
}
