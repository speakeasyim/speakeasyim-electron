#pragma once

#include <array>
#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <unordered_map>
#include <utility>

namespace nativesender {

struct FrameByteCountSnapshot {
    uint64_t frames{0};
    uint64_t accessUnitPayloadBytes{0};
};

class FrameByteCounters {
public:
    void Record(uint64_t accessUnitPayloadBytes)
    {
        frames_ += 1;
        accessUnitPayloadBytes_ += accessUnitPayloadBytes;
    }

    bool Remove(uint64_t accessUnitPayloadBytes)
    {
        if (frames_ == 0 || accessUnitPayloadBytes_ < accessUnitPayloadBytes) return false;
        frames_ -= 1;
        accessUnitPayloadBytes_ -= accessUnitPayloadBytes;
        return true;
    }

    void Reset()
    {
        frames_ = 0;
        accessUnitPayloadBytes_ = 0;
    }

    FrameByteCountSnapshot Snapshot() const
    {
        return {frames_, accessUnitPayloadBytes_};
    }

private:
    uint64_t frames_{0};
    uint64_t accessUnitPayloadBytes_{0};
};

enum class FeedRejectionDisposition : size_t {
    NotProducing,
    Paused,
    ActivationDeferred,
    TransportNotCompleted,
    StaleBridgeDelta,
    WaitingForKeyframe,
    QueueOverflow,
    InvalidOrUnknownBranch,
    AuthorityFenced,
    Failed,
    Count
};

enum class DeliveryPath : size_t {
    LegacyQueued,
    DirectPush
};

enum class LegacyQueuedDisposition : size_t {
    MetadataInvalid,
    WaitingForAnchorKeyframe,
    PrepareFailed,
    Count
};

enum class DirectPushDisposition : size_t {
    ZeroAllowance,
    TemporalFiltered,
    WaitingForAnchorKeyframe,
    MetadataInvalid,
    DependencyInvalid,
    PrepareFailed,
    Count
};

enum class RidDeliveryLifecycleState {
    Active,
    Draining,
    Drained,
    Terminal
};

class RidDeliveryEvidenceLedger;
class DequeuedFrame;

class RidDeliveryPreparationToken {
public:
    RidDeliveryPreparationToken(const RidDeliveryPreparationToken&) = delete;
    RidDeliveryPreparationToken& operator=(const RidDeliveryPreparationToken&) = delete;
    RidDeliveryPreparationToken(RidDeliveryPreparationToken&& other) noexcept;
    RidDeliveryPreparationToken& operator=(RidDeliveryPreparationToken&& other) noexcept;
    ~RidDeliveryPreparationToken();

    size_t EncodingIndex() const { return encodingIndex_; }
    DeliveryPath Path() const { return path_; }
    uint64_t AccessUnitPayloadBytes() const { return accessUnitPayloadBytes_; }
    bool Active() const { return active_; }

private:
    friend class RidDeliveryEvidenceLedger;
    friend class DequeuedFrame;
    RidDeliveryPreparationToken() = default;
    RidDeliveryPreparationToken(
        RidDeliveryEvidenceLedger* ledger,
        uint64_t producerGeneration,
        size_t encodingIndex,
        DeliveryPath path,
        uint64_t accessUnitPayloadBytes,
        uint64_t sequence)
        : ledger_(ledger),
          producerGeneration_(producerGeneration),
          encodingIndex_(encodingIndex),
          path_(path),
          accessUnitPayloadBytes_(accessUnitPayloadBytes),
          sequence_(sequence),
          active_(true)
    {
    }

    void MoveFrom(RidDeliveryPreparationToken& other) noexcept;
    void Abandon() noexcept;

    RidDeliveryEvidenceLedger* ledger_{nullptr};
    uint64_t producerGeneration_{0};
    size_t encodingIndex_{0};
    DeliveryPath path_{DeliveryPath::LegacyQueued};
    uint64_t accessUnitPayloadBytes_{0};
    uint64_t sequence_{0};
    bool active_{false};
};

struct RidSsrcBindingSnapshot {
    uint32_t ssrc{0};
    uint64_t callbackSequence{0};
    uint64_t encryptionInputSequence{0};
};

struct RidDeliveryEvidenceSnapshot {
    FrameByteCountSnapshot captureOffered;
    FrameByteCountSnapshot feedDecisionInFlight;
    FrameByteCountSnapshot feedAccepted;
    std::array<FrameByteCountSnapshot, static_cast<size_t>(FeedRejectionDisposition::Count)> feedRejected{};
    FrameByteCountSnapshot queueDiscarded;
    FrameByteCountSnapshot queuePending;
    FrameByteCountSnapshot legacyQueuedDequeued;
    FrameByteCountSnapshot directPushDequeued;
    FrameByteCountSnapshot legacyQueuedPrepareInFlight;
    FrameByteCountSnapshot directPushPrepareInFlight;
    std::array<FrameByteCountSnapshot, static_cast<size_t>(LegacyQueuedDisposition::Count)> legacyQueuedDispositions{};
    std::array<FrameByteCountSnapshot, static_cast<size_t>(DirectPushDisposition::Count)> directPushDispositions{};
    FrameByteCountSnapshot legacyQueuedCallbackStarted;
    FrameByteCountSnapshot directPushCallbackStarted;
    uint64_t legacyQueuedParameterSetBytesAdded{0};
    uint64_t directPushParameterSetBytesAdded{0};
    FrameByteCountSnapshot callbackOk;
    FrameByteCountSnapshot callbackFailed;
    FrameByteCountSnapshot callbackInFlight;
    FrameByteCountSnapshot callbackAwaitingEncryption;
    FrameByteCountSnapshot callbackWithoutEncryption;
    uint64_t callbackToEncryptionBytesAdded{0};
    uint64_t callbackToEncryptionBytesRemoved{0};
    FrameByteCountSnapshot encryptionInput;
    FrameByteCountSnapshot encryptionOutputInput;
    uint64_t encryptionOutputEncryptedFrameBytes{0};
    FrameByteCountSnapshot encryptionFailed;
    FrameByteCountSnapshot encryptionInFlight;
    std::optional<RidSsrcBindingSnapshot> ssrcBinding;
    uint64_t accountingInvalidCount{0};
};

struct RidDeliveryFenceSnapshot {
    bool admissionOpen{true};
    bool drainStarted{false};
    bool drained{false};
    bool directPushStopped{false};
    bool produceThreadJoined{false};
};

struct RidDeliveryLedgerSnapshot {
    uint64_t producerGeneration{0};
    uint64_t snapshotSequence{0};
    uint64_t mutationSequence{0};
    int64_t snapshotMonotonicUs{0};
    RidDeliveryLifecycleState state{RidDeliveryLifecycleState::Active};
    RidDeliveryFenceSnapshot deliveryFence;
    std::array<RidDeliveryEvidenceSnapshot, 3> entries{};
};

class RidDeliveryCallbackToken {
public:
    RidDeliveryCallbackToken(const RidDeliveryCallbackToken&) = delete;
    RidDeliveryCallbackToken& operator=(const RidDeliveryCallbackToken&) = delete;
    RidDeliveryCallbackToken(RidDeliveryCallbackToken&& other) noexcept;
    RidDeliveryCallbackToken& operator=(RidDeliveryCallbackToken&& other) noexcept;
    ~RidDeliveryCallbackToken();
    bool Active() const { return active_; }

private:
    friend class RidDeliveryEvidenceLedger;
    friend class RidDeliveryCallbackScope;
    friend class DequeuedFrame;
    RidDeliveryCallbackToken() = default;
    RidDeliveryCallbackToken(
        RidDeliveryEvidenceLedger* ledger,
        uint64_t producerGeneration,
        size_t encodingIndex,
        DeliveryPath path,
        uint64_t callbackSequence,
        uint64_t callbackPayloadBytes)
        : ledger_(ledger),
          producerGeneration_(producerGeneration),
          encodingIndex_(encodingIndex),
          path_(path),
          callbackSequence_(callbackSequence),
          callbackPayloadBytes_(callbackPayloadBytes),
          active_(true)
    {
    }
    void MoveFrom(RidDeliveryCallbackToken& other) noexcept;
    void Abandon() noexcept;
    RidDeliveryEvidenceLedger* ledger_{nullptr};
    uint64_t producerGeneration_{0};
    size_t encodingIndex_{0};
    DeliveryPath path_{DeliveryPath::LegacyQueued};
    uint64_t callbackSequence_{0};
    uint64_t callbackPayloadBytes_{0};
    bool active_{false};
};

class RidDeliveryEncryptionToken {
public:
    RidDeliveryEncryptionToken(const RidDeliveryEncryptionToken&) = delete;
    RidDeliveryEncryptionToken& operator=(const RidDeliveryEncryptionToken&) = delete;
    RidDeliveryEncryptionToken(RidDeliveryEncryptionToken&& other) noexcept;
    RidDeliveryEncryptionToken& operator=(RidDeliveryEncryptionToken&& other) noexcept;
    ~RidDeliveryEncryptionToken();
    bool Active() const { return active_; }

private:
    friend class RidDeliveryEvidenceLedger;
    friend class SsrcEncryptionDiagnostics;
    RidDeliveryEncryptionToken() = default;
    RidDeliveryEncryptionToken(
        RidDeliveryEvidenceLedger* ledger,
        uint64_t producerGeneration,
        size_t encodingIndex,
        uint64_t callbackSequence,
        uint64_t encryptionSequence,
        uint64_t inputBytes)
        : ledger_(ledger),
          producerGeneration_(producerGeneration),
          encodingIndex_(encodingIndex),
          callbackSequence_(callbackSequence),
          encryptionSequence_(encryptionSequence),
          inputBytes_(inputBytes),
          active_(true)
    {
    }
    void MoveFrom(RidDeliveryEncryptionToken& other) noexcept;
    void Abandon() noexcept;
    RidDeliveryEvidenceLedger* ledger_{nullptr};
    uint64_t producerGeneration_{0};
    size_t encodingIndex_{0};
    uint64_t callbackSequence_{0};
    uint64_t encryptionSequence_{0};
    uint64_t inputBytes_{0};
    bool active_{false};
};

class RidDeliveryCallbackScope {
public:
    explicit RidDeliveryCallbackScope(RidDeliveryCallbackToken& token)
        : previous_(current_)
    {
        if (!token.active_) throw std::logic_error("Callback scope requires live delivery ownership");
        current_ = &token;
    }

    ~RidDeliveryCallbackScope()
    {
        current_ = previous_;
    }

    static RidDeliveryCallbackToken* Current()
    {
        return current_;
    }

private:
    RidDeliveryCallbackToken* previous_{nullptr};
    inline static thread_local RidDeliveryCallbackToken* current_{nullptr};
};

class RidDeliveryEvidenceLedger {
public:
    static constexpr size_t Capacity = 3;

    using LifecycleState = RidDeliveryLifecycleState;

    explicit RidDeliveryEvidenceLedger(uint64_t producerGeneration)
        : producerGeneration_(producerGeneration)
    {
        if (producerGeneration == 0) throw std::invalid_argument("RID delivery producer generation must be positive");
    }

    uint64_t ProducerGeneration() const
    {
        std::lock_guard<std::mutex> lock(mutex_);
        return producerGeneration_;
    }

    LifecycleState State() const
    {
        std::lock_guard<std::mutex> lock(mutex_);
        return lifecycleState_;
    }

    RidDeliveryFenceSnapshot Fence() const
    {
        std::lock_guard<std::mutex> lock(mutex_);
        return fence_;
    }

    void RecordCaptureOffered(size_t encodingIndex, uint64_t bytes)
    {
        Mutate(encodingIndex, [&](Entry& entry) {
            if (!fence_.admissionOpen) entry.accountingInvalidCount += 1;
            entry.captureOffered.Record(bytes);
            entry.feedDecisionInFlight.Record(bytes);
        });
    }

    void RecordAuthorityFencedCapture(size_t encodingIndex, uint64_t bytes)
    {
        Mutate(encodingIndex, [&](Entry& entry) {
            if (lifecycleState_ != LifecycleState::Active || !awaitingMediaKey_ || fence_.admissionOpen) {
                entry.accountingInvalidCount += 1;
                throw std::logic_error("RID delivery authority rejection requires an active fence");
            }
            entry.captureOffered.Record(bytes);
            entry.feedRejected[static_cast<size_t>(FeedRejectionDisposition::AuthorityFenced)].Record(bytes);
        });
    }

    void RecordFeedRejected(size_t encodingIndex, FeedRejectionDisposition disposition, uint64_t bytes)
    {
        if (!ValidFeedRejectionDisposition(disposition)) {
            RecordInvalid(encodingIndex);
            throw std::invalid_argument("RID delivery feed rejection disposition is invalid");
        }
        Mutate(encodingIndex, [&](Entry& entry) {
            Move(entry, entry.feedDecisionInFlight, entry.feedRejected[static_cast<size_t>(disposition)], bytes);
        });
    }

    void RecordQueuePush(size_t encodingIndex, uint64_t bytes)
    {
        Mutate(encodingIndex, [&](Entry& entry) {
            if (Move(entry, entry.feedDecisionInFlight, entry.feedAccepted, bytes)) entry.queuePending.Record(bytes);
        });
    }

    void RecordQueueDiscarded(size_t encodingIndex, uint64_t bytes)
    {
        Mutate(encodingIndex, [&](Entry& entry) {
            Move(entry, entry.queuePending, entry.queueDiscarded, bytes);
        });
    }

    RidDeliveryPreparationToken RecordQueuePopped(size_t encodingIndex, DeliveryPath path, uint64_t bytes)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (encodingIndex >= entries_.size() || !ValidDeliveryPath(path)) {
            RecordInvalidLocked(encodingIndex);
            if (encodingIndex < entries_.size()) {
                Move(
                    entries_[encodingIndex],
                    entries_[encodingIndex].queuePending,
                    entries_[encodingIndex].queueDiscarded,
                    bytes);
            }
            mutationSequence_ += 1;
            condition_.notify_all();
            return {};
        }
        Entry& entry = entries_[encodingIndex];
        if (lifecycleState_ != LifecycleState::Active && lifecycleState_ != LifecycleState::Draining) {
            entry.accountingInvalidCount += 1;
            mutationSequence_ += 1;
            condition_.notify_all();
            return {};
        }
            FrameByteCounters& dequeued = path == DeliveryPath::LegacyQueued
                ? entry.legacyQueuedDequeued
                : entry.directPushDequeued;
            FrameByteCounters& preparing = path == DeliveryPath::LegacyQueued
                ? entry.legacyQueuedPrepareInFlight
                : entry.directPushPrepareInFlight;
        if (!Move(entry, entry.queuePending, dequeued, bytes)) {
            mutationSequence_ += 1;
            condition_.notify_all();
            return {};
        }
        preparing.Record(bytes);
        const uint64_t sequence = ++preparationSequence_;
        mutationSequence_ += 1;
        condition_.notify_all();
        return RidDeliveryPreparationToken{
            this,
            producerGeneration_,
            encodingIndex,
            path,
            bytes,
            sequence};
    }

    bool RecordLegacyQueuedDisposition(
        RidDeliveryPreparationToken&& token,
        LegacyQueuedDisposition disposition)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (!ValidLegacyQueuedDisposition(disposition) || !ConsumePreparationTokenLocked(token, DeliveryPath::LegacyQueued)) {
            InvalidatePreparationTokenLocked(token);
            return false;
        }
        Entry& entry = entries_[token.encodingIndex_];
        const bool moved = Move(
            entry,
            entry.legacyQueuedPrepareInFlight,
            entry.legacyQueuedDispositions[static_cast<size_t>(disposition)],
            token.accessUnitPayloadBytes_);
        mutationSequence_ += 1;
        condition_.notify_all();
        return moved;
    }

    bool RecordDirectPushDisposition(
        RidDeliveryPreparationToken&& token,
        DirectPushDisposition disposition)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (!ValidDirectPushDisposition(disposition) || !ConsumePreparationTokenLocked(token, DeliveryPath::DirectPush)) {
            InvalidatePreparationTokenLocked(token);
            return false;
        }
        Entry& entry = entries_[token.encodingIndex_];
        const bool moved = Move(
            entry,
            entry.directPushPrepareInFlight,
            entry.directPushDispositions[static_cast<size_t>(disposition)],
            token.accessUnitPayloadBytes_);
        mutationSequence_ += 1;
        condition_.notify_all();
        return moved;
    }

    RidDeliveryCallbackToken BeginCallback(
        RidDeliveryPreparationToken&& preparationToken,
        uint64_t callbackPayloadBytes,
        uint64_t parameterSetBytesAdded)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (!ConsumePreparationTokenLocked(preparationToken, std::nullopt)) {
            InvalidatePreparationTokenLocked(preparationToken);
            return {};
        }
        const size_t encodingIndex = preparationToken.encodingIndex_;
        const DeliveryPath path = preparationToken.path_;
        Entry& entry = entries_[encodingIndex];
        FrameByteCounters& preparing = path == DeliveryPath::LegacyQueued
            ? entry.legacyQueuedPrepareInFlight
            : entry.directPushPrepareInFlight;
        FrameByteCounters& started = path == DeliveryPath::LegacyQueued
            ? entry.legacyQueuedCallbackStarted
            : entry.directPushCallbackStarted;
        if (!preparing.Remove(preparationToken.accessUnitPayloadBytes_)) {
            entry.accountingInvalidCount += 1;
            mutationSequence_ += 1;
            condition_.notify_all();
            return {};
        }
        const uint64_t callbackSequence = ++callbackSequence_;
        liveCallbacks_.emplace(callbackSequence, LiveCallback{
            producerGeneration_,
            encodingIndex,
            path,
            callbackSequence,
            callbackPayloadBytes,
            false});
        started.Record(callbackPayloadBytes);
        if (path == DeliveryPath::LegacyQueued) {
            entry.legacyQueuedParameterSetBytesAdded += parameterSetBytesAdded;
        } else {
            entry.directPushParameterSetBytesAdded += parameterSetBytesAdded;
        }
        entry.callbackInFlight.Record(callbackPayloadBytes);
        entry.callbackAwaitingEncryption.Record(callbackPayloadBytes);
        mutationSequence_ += 1;
        condition_.notify_all();
        return RidDeliveryCallbackToken{
            this,
            producerGeneration_,
            encodingIndex,
            path,
            callbackSequence,
            callbackPayloadBytes};
    }

    void RejectPreparation(RidDeliveryPreparationToken&& token)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        InvalidatePreparationTokenLocked(token);
    }

    bool EndCallback(RidDeliveryCallbackToken&& token, bool ok)
    {
        if (token.ledger_ && token.ledger_ != this) {
            RecordInvalid(token.encodingIndex_);
            token.ledger_->AbandonCallback(std::move(token));
            return false;
        }
        std::lock_guard<std::mutex> lock(mutex_);
        auto live = FindLiveCallbackLocked(token);
        if (live == liveCallbacks_.end()) {
            InvalidateCallbackTokenLocked(token, false);
            return false;
        }
        Entry& entry = entries_[live->second.encodingIndex];
        FrameByteCounters& result = ok ? entry.callbackOk : entry.callbackFailed;
        Move(entry, entry.callbackInFlight, result, live->second.callbackPayloadBytes);
        if (!live->second.encryptionObserved) {
            Move(
                entry,
                entry.callbackAwaitingEncryption,
                entry.callbackWithoutEncryption,
                live->second.callbackPayloadBytes);
        }
        liveCallbacks_.erase(live);
        token.active_ = false;
        mutationSequence_ += 1;
        condition_.notify_all();
        return true;
    }

    void AbandonCallback(RidDeliveryCallbackToken&& token)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        InvalidateCallbackTokenLocked(token, true);
    }

    RidDeliveryEncryptionToken BeginEncryption(uint32_t ssrc, uint64_t inputBytes)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        RidDeliveryCallbackToken* callback = RidDeliveryCallbackScope::Current();
        if (!callback) {
            RecordInvalidForSsrcLocked(ssrc);
            mutationSequence_ += 1;
            condition_.notify_all();
            return {};
        }
        auto liveCallback = FindLiveCallbackLocked(*callback);
        if (liveCallback == liveCallbacks_.end() || liveCallback->second.encryptionObserved) {
            RecordInvalidForSsrcLocked(ssrc);
            mutationSequence_ += 1;
            condition_.notify_all();
            return {};
        }
        LiveCallback& callbackState = liveCallback->second;
        Entry& entry = entries_[callbackState.encodingIndex];
        const uint64_t inputSequence = ++encryptionInputSequence_;
        liveEncryptions_.emplace(inputSequence, LiveEncryption{
            producerGeneration_,
            callbackState.encodingIndex,
            callbackState.callbackSequence,
            inputSequence,
            inputBytes});
        callbackState.encryptionObserved = true;
        if (!entry.callbackAwaitingEncryption.Remove(callbackState.callbackPayloadBytes)) {
            entry.accountingInvalidCount += 1;
        }
        if (inputBytes >= callbackState.callbackPayloadBytes) {
            entry.callbackToEncryptionBytesAdded += inputBytes - callbackState.callbackPayloadBytes;
        } else {
            entry.callbackToEncryptionBytesRemoved += callbackState.callbackPayloadBytes - inputBytes;
        }
        entry.encryptionInput.Record(inputBytes);
        entry.encryptionInFlight.Record(inputBytes);
        if (ssrc == 0) {
            entry.accountingInvalidCount += 1;
        } else if (!entry.ssrcBinding.has_value()) {
            entry.ssrcBinding = RidSsrcBindingSnapshot{
                ssrc,
                callbackState.callbackSequence,
                inputSequence};
        } else if (entry.ssrcBinding->ssrc != ssrc) {
            entry.accountingInvalidCount += 1;
        }
        mutationSequence_ += 1;
        condition_.notify_all();
        return RidDeliveryEncryptionToken{
            this,
            producerGeneration_,
            callbackState.encodingIndex,
            callbackState.callbackSequence,
            inputSequence,
            inputBytes};
    }

    bool EndEncryption(
        RidDeliveryEncryptionToken&& token,
        bool success,
        uint64_t encryptedFrameBytes)
    {
        if (token.ledger_ && token.ledger_ != this) {
            RecordInvalid(token.encodingIndex_);
            token.ledger_->AbandonEncryption(std::move(token));
            return false;
        }
        std::lock_guard<std::mutex> lock(mutex_);
        auto live = FindLiveEncryptionLocked(token);
        if (live == liveEncryptions_.end()) {
            InvalidateEncryptionTokenLocked(token, false);
            return false;
        }
        Entry& entry = entries_[live->second.encodingIndex];
        FrameByteCounters& result = success ? entry.encryptionOutputInput : entry.encryptionFailed;
        Move(entry, entry.encryptionInFlight, result, live->second.inputBytes);
        if (success) entry.encryptionOutputEncryptedFrameBytes += encryptedFrameBytes;
        liveEncryptions_.erase(live);
        token.active_ = false;
        mutationSequence_ += 1;
        condition_.notify_all();
        return true;
    }

    void AbandonEncryption(RidDeliveryEncryptionToken&& token)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        InvalidateEncryptionTokenLocked(token, true);
    }

    bool AwaitMediaKey()
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (lifecycleState_ != LifecycleState::Active) return false;
        if (awaitingMediaKey_) return true;
        awaitingMediaKey_ = true;
        fence_.admissionOpen = false;
        mutationSequence_ += 1;
        condition_.notify_all();
        return true;
    }

    bool OpenMediaKeyOutput()
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (!awaitingMediaKey_ || lifecycleState_ != LifecycleState::Active || !IsDrainedLocked()) return false;
        awaitingMediaKey_ = false;
        fence_.admissionOpen = true;
        mutationSequence_ += 1;
        condition_.notify_all();
        return true;
    }

    void CloseAdmission()
    {
        std::lock_guard<std::mutex> lock(mutex_);
        RequireLifecycleStateLocked(LifecycleState::Active, "close-admission");
        fence_.admissionOpen = false;
        fence_.drainStarted = true;
        lifecycleState_ = LifecycleState::Draining;
        mutationSequence_ += 1;
        condition_.notify_all();
    }

    void WaitForDrain()
    {
        std::unique_lock<std::mutex> lock(mutex_);
        if (
            lifecycleState_ != LifecycleState::Draining ||
            !fence_.directPushStopped ||
            !fence_.produceThreadJoined
        ) {
            RejectLifecycleTransitionLocked("wait-for-drain");
        }
        condition_.wait(lock, [&] { return IsDrainedLocked(); });
        fence_.drained = true;
        lifecycleState_ = LifecycleState::Drained;
        mutationSequence_ += 1;
    }

    void MarkDirectPushStopped()
    {
        std::lock_guard<std::mutex> lock(mutex_);
        RequireLifecycleStateLocked(LifecycleState::Draining, "direct-push-stopped");
        if (fence_.directPushStopped) RejectLifecycleTransitionLocked("direct-push-stopped-duplicate");
        fence_.directPushStopped = true;
        mutationSequence_ += 1;
    }

    void MarkProduceThreadJoined()
    {
        std::lock_guard<std::mutex> lock(mutex_);
        RequireLifecycleStateLocked(LifecycleState::Draining, "produce-thread-joined");
        if (fence_.produceThreadJoined) RejectLifecycleTransitionLocked("produce-thread-joined-duplicate");
        fence_.produceThreadJoined = true;
        mutationSequence_ += 1;
    }

    void SealTerminal()
    {
        std::lock_guard<std::mutex> lock(mutex_);
        RequireLifecycleStateLocked(LifecycleState::Drained, "seal-terminal");
        if (!IsDrainedLocked()) RejectLifecycleTransitionLocked("seal-terminal-live-state");
        lifecycleState_ = LifecycleState::Terminal;
        mutationSequence_ += 1;
    }

    RidDeliveryLedgerSnapshot Snapshot()
    {
        std::lock_guard<std::mutex> lock(mutex_);
        RidDeliveryLedgerSnapshot snapshot;
        snapshot.producerGeneration = producerGeneration_;
        snapshot.snapshotSequence = ++snapshotSequence_;
        snapshot.mutationSequence = mutationSequence_;
        snapshot.snapshotMonotonicUs = std::chrono::duration_cast<std::chrono::microseconds>(
            std::chrono::steady_clock::now().time_since_epoch()).count();
        snapshot.deliveryFence = fence_;
        snapshot.state = lifecycleState_;
        for (size_t index = 0; index < entries_.size(); ++index) snapshot.entries[index] = entries_[index].Snapshot();
        return snapshot;
    }

    void Reset(uint64_t producerGeneration)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (
            producerGeneration == 0 ||
            producerGeneration <= producerGeneration_ ||
            lifecycleState_ != LifecycleState::Terminal ||
            !IsDrainedLocked()
        ) RejectLifecycleTransitionLocked("reset");
        producerGeneration_ = producerGeneration;
        snapshotSequence_ = 0;
        mutationSequence_ = 0;
        callbackSequence_ = 0;
        preparationSequence_ = 0;
        encryptionInputSequence_ = 0;
        liveCallbacks_.clear();
        liveEncryptions_.clear();
        fence_ = {};
        awaitingMediaKey_ = false;
        entries_ = {};
        lifecycleState_ = LifecycleState::Active;
        condition_.notify_all();
    }

private:
    struct LiveCallback {
        uint64_t producerGeneration{0};
        size_t encodingIndex{0};
        DeliveryPath path{DeliveryPath::LegacyQueued};
        uint64_t callbackSequence{0};
        uint64_t callbackPayloadBytes{0};
        bool encryptionObserved{false};
    };

    struct LiveEncryption {
        uint64_t producerGeneration{0};
        size_t encodingIndex{0};
        uint64_t callbackSequence{0};
        uint64_t encryptionSequence{0};
        uint64_t inputBytes{0};
    };

    struct Entry {
        FrameByteCounters captureOffered;
        FrameByteCounters feedDecisionInFlight;
        FrameByteCounters feedAccepted;
        std::array<FrameByteCounters, static_cast<size_t>(FeedRejectionDisposition::Count)> feedRejected{};
        FrameByteCounters queueDiscarded;
        FrameByteCounters queuePending;
        FrameByteCounters legacyQueuedDequeued;
        FrameByteCounters directPushDequeued;
        FrameByteCounters legacyQueuedPrepareInFlight;
        FrameByteCounters directPushPrepareInFlight;
        std::array<FrameByteCounters, static_cast<size_t>(LegacyQueuedDisposition::Count)> legacyQueuedDispositions{};
        std::array<FrameByteCounters, static_cast<size_t>(DirectPushDisposition::Count)> directPushDispositions{};
        FrameByteCounters legacyQueuedCallbackStarted;
        FrameByteCounters directPushCallbackStarted;
        uint64_t legacyQueuedParameterSetBytesAdded{0};
        uint64_t directPushParameterSetBytesAdded{0};
        FrameByteCounters callbackOk;
        FrameByteCounters callbackFailed;
        FrameByteCounters callbackInFlight;
        FrameByteCounters callbackAwaitingEncryption;
        FrameByteCounters callbackWithoutEncryption;
        uint64_t callbackToEncryptionBytesAdded{0};
        uint64_t callbackToEncryptionBytesRemoved{0};
        FrameByteCounters encryptionInput;
        FrameByteCounters encryptionOutputInput;
        uint64_t encryptionOutputEncryptedFrameBytes{0};
        FrameByteCounters encryptionFailed;
        FrameByteCounters encryptionInFlight;
        std::optional<RidSsrcBindingSnapshot> ssrcBinding;
        uint64_t accountingInvalidCount{0};

        RidDeliveryEvidenceSnapshot Snapshot() const
        {
            RidDeliveryEvidenceSnapshot snapshot;
            snapshot.captureOffered = captureOffered.Snapshot();
            snapshot.feedDecisionInFlight = feedDecisionInFlight.Snapshot();
            snapshot.feedAccepted = feedAccepted.Snapshot();
            for (size_t index = 0; index < feedRejected.size(); ++index) snapshot.feedRejected[index] = feedRejected[index].Snapshot();
            snapshot.queueDiscarded = queueDiscarded.Snapshot();
            snapshot.queuePending = queuePending.Snapshot();
            snapshot.legacyQueuedDequeued = legacyQueuedDequeued.Snapshot();
            snapshot.directPushDequeued = directPushDequeued.Snapshot();
            snapshot.legacyQueuedPrepareInFlight = legacyQueuedPrepareInFlight.Snapshot();
            snapshot.directPushPrepareInFlight = directPushPrepareInFlight.Snapshot();
            for (size_t index = 0; index < legacyQueuedDispositions.size(); ++index) snapshot.legacyQueuedDispositions[index] = legacyQueuedDispositions[index].Snapshot();
            for (size_t index = 0; index < directPushDispositions.size(); ++index) snapshot.directPushDispositions[index] = directPushDispositions[index].Snapshot();
            snapshot.legacyQueuedCallbackStarted = legacyQueuedCallbackStarted.Snapshot();
            snapshot.directPushCallbackStarted = directPushCallbackStarted.Snapshot();
            snapshot.legacyQueuedParameterSetBytesAdded = legacyQueuedParameterSetBytesAdded;
            snapshot.directPushParameterSetBytesAdded = directPushParameterSetBytesAdded;
            snapshot.callbackOk = callbackOk.Snapshot();
            snapshot.callbackFailed = callbackFailed.Snapshot();
            snapshot.callbackInFlight = callbackInFlight.Snapshot();
            snapshot.callbackAwaitingEncryption = callbackAwaitingEncryption.Snapshot();
            snapshot.callbackWithoutEncryption = callbackWithoutEncryption.Snapshot();
            snapshot.callbackToEncryptionBytesAdded = callbackToEncryptionBytesAdded;
            snapshot.callbackToEncryptionBytesRemoved = callbackToEncryptionBytesRemoved;
            snapshot.encryptionInput = encryptionInput.Snapshot();
            snapshot.encryptionOutputInput = encryptionOutputInput.Snapshot();
            snapshot.encryptionOutputEncryptedFrameBytes = encryptionOutputEncryptedFrameBytes;
            snapshot.encryptionFailed = encryptionFailed.Snapshot();
            snapshot.encryptionInFlight = encryptionInFlight.Snapshot();
            snapshot.ssrcBinding = ssrcBinding;
            snapshot.accountingInvalidCount = accountingInvalidCount;
            return snapshot;
        }
    };

    template<typename Mutation>
    void Mutate(size_t encodingIndex, Mutation mutation)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (encodingIndex < entries_.size()) {
            mutation(entries_[encodingIndex]);
        } else {
            RecordInvalidLocked(encodingIndex);
            mutationSequence_ += 1;
            condition_.notify_all();
            throw std::out_of_range("RID delivery encoding index is invalid");
        }
        mutationSequence_ += 1;
        condition_.notify_all();
    }

    void RecordInvalid(size_t encodingIndex)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        RecordInvalidLocked(encodingIndex);
        mutationSequence_ += 1;
        condition_.notify_all();
    }

    static bool ValidDeliveryPath(DeliveryPath path)
    {
        return path == DeliveryPath::LegacyQueued || path == DeliveryPath::DirectPush;
    }

    static bool ValidFeedRejectionDisposition(FeedRejectionDisposition disposition)
    {
        return static_cast<size_t>(disposition) < static_cast<size_t>(FeedRejectionDisposition::Count);
    }

    static bool ValidLegacyQueuedDisposition(LegacyQueuedDisposition disposition)
    {
        return static_cast<size_t>(disposition) < static_cast<size_t>(LegacyQueuedDisposition::Count);
    }

    static bool ValidDirectPushDisposition(DirectPushDisposition disposition)
    {
        return static_cast<size_t>(disposition) < static_cast<size_t>(DirectPushDisposition::Count);
    }

    bool ConsumePreparationTokenLocked(
        RidDeliveryPreparationToken& token,
        std::optional<DeliveryPath> expectedPath)
    {
        if (
            !token.active_ || token.ledger_ != this ||
            token.producerGeneration_ != producerGeneration_ ||
            token.encodingIndex_ >= entries_.size() ||
            !ValidDeliveryPath(token.path_) || token.sequence_ == 0 ||
            (expectedPath.has_value() && token.path_ != expectedPath.value())
        ) return false;
        token.active_ = false;
        return true;
    }

    void InvalidatePreparationTokenLocked(RidDeliveryPreparationToken& token)
    {
        const bool owned =
            token.active_ && token.ledger_ == this &&
            token.producerGeneration_ == producerGeneration_ &&
            token.encodingIndex_ < entries_.size() &&
            ValidDeliveryPath(token.path_) && token.sequence_ > 0;
        if (owned) {
            Entry& entry = entries_[token.encodingIndex_];
            entry.accountingInvalidCount += 1;
            FrameByteCounters& preparing = token.path_ == DeliveryPath::LegacyQueued
                ? entry.legacyQueuedPrepareInFlight
                : entry.directPushPrepareInFlight;
            FrameByteCounters& failed = token.path_ == DeliveryPath::LegacyQueued
                ? entry.legacyQueuedDispositions[static_cast<size_t>(LegacyQueuedDisposition::PrepareFailed)]
                : entry.directPushDispositions[static_cast<size_t>(DirectPushDisposition::PrepareFailed)];
            Move(entry, preparing, failed, token.accessUnitPayloadBytes_);
        } else {
            RecordInvalidLocked(token.encodingIndex_);
        }
        token.active_ = false;
        mutationSequence_ += 1;
        condition_.notify_all();
    }

    [[noreturn]] void RejectLifecycleTransitionLocked(const char* operation)
    {
        for (auto& entry : entries_) entry.accountingInvalidCount += 1;
        mutationSequence_ += 1;
        condition_.notify_all();
        throw std::logic_error(std::string{"RID delivery lifecycle transition rejected: "} + operation);
    }

    void RequireLifecycleStateLocked(LifecycleState expected, const char* operation)
    {
        if (lifecycleState_ != expected) RejectLifecycleTransitionLocked(operation);
    }

    static bool Move(Entry& entry, FrameByteCounters& from, FrameByteCounters& to, uint64_t bytes)
    {
        if (!from.Remove(bytes)) {
            entry.accountingInvalidCount += 1;
            return false;
        }
        to.Record(bytes);
        return true;
    }

    auto FindLiveCallbackLocked(const RidDeliveryCallbackToken& token)
        -> std::unordered_map<uint64_t, LiveCallback>::iterator
    {
        if (
            !token.active_ || token.ledger_ != this ||
            token.producerGeneration_ != producerGeneration_ ||
            token.encodingIndex_ >= entries_.size() ||
            !ValidDeliveryPath(token.path_) || token.callbackSequence_ == 0
        ) return liveCallbacks_.end();
        auto live = liveCallbacks_.find(token.callbackSequence_);
        if (
            live == liveCallbacks_.end() ||
            live->second.producerGeneration != token.producerGeneration_ ||
            live->second.encodingIndex != token.encodingIndex_ ||
            live->second.path != token.path_ ||
            live->second.callbackSequence != token.callbackSequence_ ||
            live->second.callbackPayloadBytes != token.callbackPayloadBytes_
        ) return liveCallbacks_.end();
        return live;
    }

    auto FindLiveEncryptionLocked(const RidDeliveryEncryptionToken& token)
        -> std::unordered_map<uint64_t, LiveEncryption>::iterator
    {
        if (
            !token.active_ || token.ledger_ != this ||
            token.producerGeneration_ != producerGeneration_ ||
            token.encodingIndex_ >= entries_.size() ||
            token.callbackSequence_ == 0 || token.encryptionSequence_ == 0
        ) return liveEncryptions_.end();
        auto live = liveEncryptions_.find(token.encryptionSequence_);
        if (
            live == liveEncryptions_.end() ||
            live->second.producerGeneration != token.producerGeneration_ ||
            live->second.encodingIndex != token.encodingIndex_ ||
            live->second.callbackSequence != token.callbackSequence_ ||
            live->second.encryptionSequence != token.encryptionSequence_ ||
            live->second.inputBytes != token.inputBytes_
        ) return liveEncryptions_.end();
        return live;
    }

    void InvalidateCallbackTokenLocked(RidDeliveryCallbackToken& token, bool abandon)
    {
        auto live = FindLiveCallbackLocked(token);
        if (live != liveCallbacks_.end()) {
            Entry& entry = entries_[live->second.encodingIndex];
            entry.accountingInvalidCount += 1;
            Move(
                entry,
                entry.callbackInFlight,
                entry.callbackFailed,
                live->second.callbackPayloadBytes);
            if (!live->second.encryptionObserved) {
                Move(
                    entry,
                    entry.callbackAwaitingEncryption,
                    entry.callbackWithoutEncryption,
                    live->second.callbackPayloadBytes);
            }
            liveCallbacks_.erase(live);
        } else {
            RecordInvalidLocked(token.encodingIndex_);
        }
        token.active_ = false;
        mutationSequence_ += 1;
        condition_.notify_all();
        (void)abandon;
    }

    void InvalidateEncryptionTokenLocked(RidDeliveryEncryptionToken& token, bool abandon)
    {
        auto live = FindLiveEncryptionLocked(token);
        if (live != liveEncryptions_.end()) {
            Entry& entry = entries_[live->second.encodingIndex];
            entry.accountingInvalidCount += 1;
            Move(
                entry,
                entry.encryptionInFlight,
                entry.encryptionFailed,
                live->second.inputBytes);
            liveEncryptions_.erase(live);
        } else {
            RecordInvalidLocked(token.encodingIndex_);
        }
        token.active_ = false;
        mutationSequence_ += 1;
        condition_.notify_all();
        (void)abandon;
    }

    void RecordInvalidLocked(size_t encodingIndex)
    {
        if (encodingIndex < entries_.size()) entries_[encodingIndex].accountingInvalidCount += 1;
        else for (auto& entry : entries_) entry.accountingInvalidCount += 1;
    }

    void RecordInvalidForSsrcLocked(uint32_t ssrc)
    {
        bool matched = false;
        for (auto& entry : entries_) {
            if (entry.ssrcBinding.has_value() && entry.ssrcBinding->ssrc == ssrc) {
                entry.accountingInvalidCount += 1;
                matched = true;
            }
        }
        if (!matched) for (auto& entry : entries_) entry.accountingInvalidCount += 1;
    }

    bool IsDrainedLocked() const
    {
        if (!liveCallbacks_.empty() || !liveEncryptions_.empty()) return false;
        for (const auto& entry : entries_) {
            if (
                entry.feedDecisionInFlight.Snapshot().frames != 0 ||
                entry.queuePending.Snapshot().frames != 0 ||
                entry.legacyQueuedPrepareInFlight.Snapshot().frames != 0 ||
                entry.directPushPrepareInFlight.Snapshot().frames != 0 ||
                entry.callbackInFlight.Snapshot().frames != 0 ||
                entry.encryptionInFlight.Snapshot().frames != 0
            ) return false;
        }
        return true;
    }

    mutable std::mutex mutex_;
    std::condition_variable condition_;
    std::array<Entry, Capacity> entries_{};
    uint64_t producerGeneration_{1};
    uint64_t snapshotSequence_{0};
    uint64_t mutationSequence_{0};
    uint64_t callbackSequence_{0};
    uint64_t preparationSequence_{0};
    uint64_t encryptionInputSequence_{0};
    std::unordered_map<uint64_t, LiveCallback> liveCallbacks_;
    std::unordered_map<uint64_t, LiveEncryption> liveEncryptions_;
    RidDeliveryFenceSnapshot fence_{};
    bool awaitingMediaKey_{false};
    LifecycleState lifecycleState_{LifecycleState::Active};
};

inline void RidDeliveryPreparationToken::MoveFrom(RidDeliveryPreparationToken& other) noexcept
{
    ledger_ = other.ledger_;
    producerGeneration_ = other.producerGeneration_;
    encodingIndex_ = other.encodingIndex_;
    path_ = other.path_;
    accessUnitPayloadBytes_ = other.accessUnitPayloadBytes_;
    sequence_ = other.sequence_;
    active_ = other.active_;
    other.ledger_ = nullptr;
    other.active_ = false;
}

inline RidDeliveryPreparationToken::RidDeliveryPreparationToken(
    RidDeliveryPreparationToken&& other) noexcept
{
    MoveFrom(other);
}

inline RidDeliveryPreparationToken& RidDeliveryPreparationToken::operator=(
    RidDeliveryPreparationToken&& other) noexcept
{
    if (this != &other) {
        Abandon();
        MoveFrom(other);
    }
    return *this;
}

inline RidDeliveryPreparationToken::~RidDeliveryPreparationToken()
{
    Abandon();
}

inline void RidDeliveryPreparationToken::Abandon() noexcept
{
    if (!active_ || !ledger_) return;
    try {
        ledger_->RejectPreparation(std::move(*this));
    } catch (...) {
        active_ = false;
    }
}

inline void RidDeliveryCallbackToken::MoveFrom(RidDeliveryCallbackToken& other) noexcept
{
    ledger_ = other.ledger_;
    producerGeneration_ = other.producerGeneration_;
    encodingIndex_ = other.encodingIndex_;
    path_ = other.path_;
    callbackSequence_ = other.callbackSequence_;
    callbackPayloadBytes_ = other.callbackPayloadBytes_;
    active_ = other.active_;
    other.ledger_ = nullptr;
    other.active_ = false;
}

inline RidDeliveryCallbackToken::RidDeliveryCallbackToken(
    RidDeliveryCallbackToken&& other) noexcept
{
    MoveFrom(other);
}

inline RidDeliveryCallbackToken& RidDeliveryCallbackToken::operator=(
    RidDeliveryCallbackToken&& other) noexcept
{
    if (this != &other) {
        Abandon();
        MoveFrom(other);
    }
    return *this;
}

inline RidDeliveryCallbackToken::~RidDeliveryCallbackToken()
{
    Abandon();
}

inline void RidDeliveryCallbackToken::Abandon() noexcept
{
    if (!active_ || !ledger_) return;
    try {
        ledger_->AbandonCallback(std::move(*this));
    } catch (...) {
        active_ = false;
    }
}

inline void RidDeliveryEncryptionToken::MoveFrom(RidDeliveryEncryptionToken& other) noexcept
{
    ledger_ = other.ledger_;
    producerGeneration_ = other.producerGeneration_;
    encodingIndex_ = other.encodingIndex_;
    callbackSequence_ = other.callbackSequence_;
    encryptionSequence_ = other.encryptionSequence_;
    inputBytes_ = other.inputBytes_;
    active_ = other.active_;
    other.ledger_ = nullptr;
    other.active_ = false;
}

inline RidDeliveryEncryptionToken::RidDeliveryEncryptionToken(
    RidDeliveryEncryptionToken&& other) noexcept
{
    MoveFrom(other);
}

inline RidDeliveryEncryptionToken& RidDeliveryEncryptionToken::operator=(
    RidDeliveryEncryptionToken&& other) noexcept
{
    if (this != &other) {
        Abandon();
        MoveFrom(other);
    }
    return *this;
}

inline RidDeliveryEncryptionToken::~RidDeliveryEncryptionToken()
{
    Abandon();
}

inline void RidDeliveryEncryptionToken::Abandon() noexcept
{
    if (!active_ || !ledger_) return;
    try {
        ledger_->AbandonEncryption(std::move(*this));
    } catch (...) {
        active_ = false;
    }
}

}
