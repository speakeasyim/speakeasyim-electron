#pragma once

#include <algorithm>
#include <array>
#include <atomic>
#include <cstdint>
#include <charconv>
#include <string>
#include <stdexcept>
#include <limits>
#include <exception>
#include <mutex>
#include <vector>

namespace captureBoundary {

enum class Stage : uint32_t {
    CallbackEntry, CaptureAcquired, SourceDequeued, SourceDrained, SourceDiscarded,
    ConversionEntry, ConversionAcquired, ConversionFinished, Submission,
    SubmitAcquired, SubmitResult, EncoderInput, EncoderInputResult, EncoderOutput,
    PendingQueued, PendingReplaced, PendingRequeued, PendingRetired, SinkEntry, SinkResult,
    CallbackExit, OperationBegin, OperationEnd, WatchdogDecision, Count
};


enum class Operation : uint32_t { None, PostSubmitTail, Revoke, SessionClose, PoolClose, Create, Start };
enum class Completion : uint32_t { Incomplete, Succeeded, Failed };
struct Context {
    uint64_t captureEpoch = 0;
    uint64_t callbackSequence = 0;
    uint64_t sourceFrameSequence = 0;
    uint64_t submissionSequence = 0;
    int64_t sourceTimeHns = -1;
    int64_t sampleTimestampHns = -1;
    bool syntheticRepeat = false;
    uint64_t poolGeneration = 0;
    uint32_t callbackThreadId = 0;
};

struct Event {
    uint64_t eventSequence = 0;
    Context context;
    uint64_t runtimeGeneration = 0;
    int32_t branchIndex = -1;
    Stage stage = Stage::CallbackEntry;
    int64_t observerQpcUs = 0;
    int64_t elapsedUs = 0;
    int64_t recorderWaitUs = 0;
    int32_t result = 0;
    uint32_t threadId = 0;
    uint64_t operationSequence = 0;
    Operation operation = Operation::None;
    Completion completion = Completion::Incomplete;
    int64_t observedCallbackQpcUs = 0;
    int64_t observedLivenessMs = 0;
    int64_t watchdogSampleQpcUs = 0;
    int64_t watchdogSampleLivenessMs = 0;
};

struct EpisodeSnapshot {
    uint64_t episodeSequence = 0;
    int64_t triggerQpcUs = 0;
    int64_t endQpcUs = 0;
    bool preCoverageComplete = false;
    bool postCoverageComplete = false;
    uint64_t truncatedEvents = 0;
    std::vector<Event> events;
    uint64_t truncatedBoundaryAnchors = 0;
    std::vector<Event> boundaryAnchors;
};

struct Snapshot {
    uint64_t captureEpoch = 0;
    uint64_t overwrittenEvents = 0;
    uint64_t rejectedStaleEvents = 0;
    uint64_t episodeOverflowCount = 0;
    bool stopped = false;
    bool retentionOnly = true;
    bool boundaryAnchorsEnabled = false;
    uint64_t diagnosticRecordingUs = 0;
    uint64_t diagnosticRecordCount = 0;
    size_t retainedEventCount = 0;
    size_t retainedEpisodeCount = 0;
    uint64_t outstandingCallbackOverflow = 0;
    uint64_t outstandingOperationOverflow = 0;
    std::vector<Event> outstandingCallbacks;
    std::vector<Event> outstandingOperations;
    std::vector<Event> events;
    std::vector<EpisodeSnapshot> episodes;
};

class Recorder final {
public:
    static constexpr size_t Capacity = 4096;
    static constexpr size_t EpisodeCapacity = 16;
    static constexpr size_t OutstandingCallbackCapacity = 64;
    static constexpr size_t OutstandingOperationCapacity = 64;
    static constexpr int64_t ThresholdUs = 125000;
    using Clock = int64_t (*)();

    using ThreadId = uint32_t (*)();
    explicit Recorder(Clock clock, ThreadId threadId = nullptr) : clock_(clock), threadId_(threadId) {}
    bool DiagnosticsEnabled() const { return boundaryAnchorsEnabled_.load(std::memory_order_relaxed); }
    uint64_t NextOperation() { return ++operationSequence_; }
    int64_t Now() const { return clock_(); }

    void EnableBoundaryAnchors(bool enabled) {
        std::lock_guard<std::mutex> lock(mutex_);
        boundaryAnchorsEnabled_ = enabled;
        lastStageEvents_.fill({});
        diagnosticRecordingUs_ = 0;
        diagnosticRecordCount_ = 0;
    }

    uint64_t Reset() {
        std::lock_guard<std::mutex> lock(mutex_);
        ++epoch_;
        sequence_ = 0;
        writeIndex_ = 0;
        size_ = 0;
        rejectedStaleEvents_ = 0;
        episodeCount_ = 0;
        episodeOverflowCount_ = 0;
        activeEpisode_ = -1;
        stopped_ = false;
        lastStageTimes_.fill(0);
        lastStageGenerations_.fill(0);
        lastStagePoolGenerations_.fill(0);
        lastStageEvents_.fill({});
        callbackSequence_.store(0);
        sourceSequence_.store(0);
        submissionSequence_.store(0);
        startedAtUs_ = clock_();
        diagnosticRecordingUs_ = 0;
        diagnosticRecordCount_ = 0;
        outstandingCallbacks_.fill({});
        outstandingOperations_.fill({});
        outstandingCallbackOverflow_ = 0;
        callbackWitnesses_.fill({});
        outstandingOperationOverflow_ = 0;
        operationSequence_.store(0);
        return epoch_;
    }

    Context Callback() {
        Context context;
        context.captureEpoch = Epoch();
        context.callbackSequence = ++callbackSequence_;
        return context;
    }

    uint64_t Epoch() const { return epoch_.load(); }
    uint64_t NextSource() { return ++sourceSequence_; }
    uint64_t NextSubmission() { return ++submissionSequence_; }
    static uint64_t NextRuntime() { return ++runtimeSequence_; }

    void Record(Event event) {
        const int64_t beforeLock = clock_();
        std::lock_guard<std::mutex> lock(mutex_);
        event.recorderWaitUs = std::max<int64_t>(0, clock_() - beforeLock);
        if (stopped_ || event.context.captureEpoch != epoch_) {
            ++rejectedStaleEvents_;
            return;
        }
        if (static_cast<size_t>(event.stage) >= static_cast<size_t>(Stage::Count)) {
            ++rejectedStaleEvents_;
            return;
        }
        event.threadId = threadId_ ? threadId_() : event.threadId;
        const size_t slot = static_cast<size_t>(event.stage) * 5 +
            static_cast<size_t>(std::clamp(event.branchIndex + 1, 0, 4));
        const bool continuous = event.stage == Stage::CallbackEntry || event.stage == Stage::SourceDequeued
            || event.stage == Stage::ConversionEntry || ((event.stage == Stage::EncoderInput || event.stage == Stage::EncoderOutput)
                && event.runtimeGeneration != 0);
        const bool sameGeneration = lastStageGenerations_[slot] == event.runtimeGeneration
            && lastStagePoolGenerations_[slot] == event.context.poolGeneration;
        const int64_t previous = sameGeneration ? lastStageTimes_[slot] : 0;
        const Event previousEvent = boundaryAnchorsEnabled_ && sameGeneration ? lastStageEvents_[slot] : Event{};
        lastStageTimes_[slot] = std::max(previous, event.observerQpcUs);
        lastStageGenerations_[slot] = event.runtimeGeneration;
        lastStagePoolGenerations_[slot] = event.context.poolGeneration;
        const bool trigger = event.elapsedUs > ThresholdUs ||
            (continuous && previous > 0 && event.observerQpcUs - previous > ThresholdUs);
        if (activeEpisode_ >= 0 && event.observerQpcUs > episodes_[activeEpisode_].endQpcUs) {
            episodes_[activeEpisode_].postCoverageComplete = true;
            activeEpisode_ = -1;
        }
        if (trigger && activeEpisode_ < 0) {
            if (episodeCount_ == EpisodeCapacity) {
                ++episodeOverflowCount_;
            } else {
                activeEpisode_ = static_cast<int32_t>(episodeCount_++);
                auto& episode = episodes_[activeEpisode_];
                episode.size = 0;
                episode.anchorSize = 0;
                episode.truncatedBoundaryAnchors = 0;
                episode.truncatedEvents = 0;
                episode.triggerQpcUs = event.observerQpcUs;
                episode.endQpcUs = event.observerQpcUs + 1000000;
                episode.postCoverageComplete = false;
                const size_t oldest = (writeIndex_ + Capacity - size_) % Capacity;
                const int64_t firstTime = size_ > 0 ? events_[oldest].observerQpcUs : startedAtUs_;
                episode.preCoverageComplete = firstTime <= event.observerQpcUs - 2000000;
                for (size_t offset = 0; offset < size_; ++offset) {
                    const auto& prior = events_[(oldest + offset) % Capacity];
                    if (prior.observerQpcUs >= event.observerQpcUs - 2000000) AppendEpisode(episode, prior);
                }
                episode.preCoverageComplete = episode.preCoverageComplete && episode.size > 0;
            }
        }
        event.eventSequence = ++sequence_;
        if (boundaryAnchorsEnabled_) {
            UpdateCallbackWitness(event);
            if (trigger && activeEpisode_ >= 0 && (event.stage == Stage::WatchdogDecision || event.stage == Stage::CallbackExit))
                AnchorCallback(episodes_[activeEpisode_], event.context);
            if (event.stage == Stage::CallbackEntry || event.stage == Stage::CallbackExit)
                TrackOutstanding(outstandingCallbacks_, outstandingCallbackOverflow_, event, event.stage == Stage::CallbackEntry);
            if (event.stage == Stage::OperationBegin || event.stage == Stage::OperationEnd)
                TrackOutstanding(outstandingOperations_, outstandingOperationOverflow_, event, event.stage == Stage::OperationBegin);
        }
        if (boundaryAnchorsEnabled_ && event.observerQpcUs >= lastStageTimes_[slot]) lastStageEvents_[slot] = event;
        events_[writeIndex_] = event;
        writeIndex_ = (writeIndex_ + 1) % Capacity;
        size_ = std::min(size_ + 1, Capacity);
        if (activeEpisode_ >= 0) {
            auto& episode = episodes_[activeEpisode_];
            if (trigger) episode.endQpcUs = event.observerQpcUs + 1000000;
            if (continuous && previousEvent.eventSequence > 0 && event.observerQpcUs - previous > ThresholdUs) {
                AppendAnchor(episode, previousEvent);
                if (event.stage == Stage::CallbackEntry) AnchorCallback(episode, previousEvent.context);
            }
            AppendEpisode(episode, event);
        }
        if (boundaryAnchorsEnabled_) {
            diagnosticRecordingUs_ += std::max<int64_t>(0, clock_() - beforeLock);
            ++diagnosticRecordCount_;
        }
    }

    void Stop() {
        std::lock_guard<std::mutex> lock(mutex_);
        stopped_ = true;
        if (activeEpisode_ >= 0 && clock_() >= episodes_[activeEpisode_].endQpcUs) {
            episodes_[activeEpisode_].postCoverageComplete = true;
        }
        activeEpisode_ = -1;
    }

    Snapshot Read(bool includeLiveEvents = false) const {
        std::lock_guard<std::mutex> lock(mutex_);
        Snapshot snapshot;
        snapshot.captureEpoch = epoch_;
        snapshot.overwrittenEvents = sequence_ - size_;
        snapshot.rejectedStaleEvents = rejectedStaleEvents_;
        snapshot.episodeOverflowCount = episodeOverflowCount_;
        snapshot.stopped = stopped_;
        snapshot.retentionOnly = !stopped_ && !includeLiveEvents;
        snapshot.boundaryAnchorsEnabled = boundaryAnchorsEnabled_;
        snapshot.diagnosticRecordingUs = diagnosticRecordingUs_;
        snapshot.diagnosticRecordCount = diagnosticRecordCount_;
        snapshot.retainedEventCount = size_;
        snapshot.retainedEpisodeCount = episodeCount_;
        snapshot.outstandingCallbackOverflow = outstandingCallbackOverflow_;
        snapshot.outstandingOperationOverflow = outstandingOperationOverflow_;
        for (const auto& event : outstandingCallbacks_) if (event.eventSequence) snapshot.outstandingCallbacks.push_back(event);
        for (const auto& event : outstandingOperations_) if (event.eventSequence) snapshot.outstandingOperations.push_back(event);
        const auto bySequence = [](const Event& left, const Event& right) { return left.eventSequence < right.eventSequence; };
        std::sort(snapshot.outstandingCallbacks.begin(), snapshot.outstandingCallbacks.end(), bySequence);
        std::sort(snapshot.outstandingOperations.begin(), snapshot.outstandingOperations.end(), bySequence);
        if (snapshot.retentionOnly) return snapshot;
        snapshot.events.reserve(size_);
        const size_t oldest = (writeIndex_ + Capacity - size_) % Capacity;
        for (size_t offset = 0; offset < size_; ++offset) snapshot.events.push_back(events_[(oldest + offset) % Capacity]);
        for (size_t index = 0; index < episodeCount_; ++index) {
            const auto& source = episodes_[index];
            EpisodeSnapshot episode;
            episode.episodeSequence = index + 1;
            episode.triggerQpcUs = source.triggerQpcUs;
            episode.endQpcUs = source.endQpcUs;
            episode.preCoverageComplete = source.preCoverageComplete;
            episode.postCoverageComplete = source.postCoverageComplete;
            episode.truncatedEvents = source.truncatedEvents;
            episode.events.assign(source.events.begin(), source.events.begin() + source.size);
            episode.truncatedBoundaryAnchors = source.truncatedBoundaryAnchors;
            episode.boundaryAnchors.assign(source.boundaryAnchors.begin(), source.boundaryAnchors.begin() + source.anchorSize);
            std::sort(episode.boundaryAnchors.begin(), episode.boundaryAnchors.end(), [](const Event& left, const Event& right) {
                return left.eventSequence < right.eventSequence;
            });
            snapshot.episodes.push_back(std::move(episode));
        }
        return snapshot;
    }

private:
    template<size_t N>
    static void TrackOutstanding(std::array<Event, N>& entries, uint64_t& overflow, const Event& event, bool begin) {
        for (auto& entry : entries) {
            if (entry.eventSequence && entry.context.captureEpoch == event.context.captureEpoch &&
                entry.context.callbackSequence == event.context.callbackSequence &&
                entry.context.poolGeneration == event.context.poolGeneration &&
                entry.context.callbackThreadId == event.context.callbackThreadId &&
                entry.operationSequence == event.operationSequence) {
                if (!begin) entry = {};
                return;
            }
        }
        if (!begin) return;
        for (auto& entry : entries) if (!entry.eventSequence) { entry = event; return; }
        ++overflow;
    }

    static constexpr size_t AnchorCapacity = static_cast<size_t>(Stage::Count) * 5;
    struct Episode {
        std::array<Event, Capacity> events;
        std::array<Event, AnchorCapacity> boundaryAnchors;
        size_t anchorSize = 0;
        uint64_t truncatedBoundaryAnchors = 0;
        size_t size = 0;
        int64_t triggerQpcUs = 0;
        int64_t endQpcUs = 0;
        bool preCoverageComplete = false;
        bool postCoverageComplete = false;
        uint64_t truncatedEvents = 0;
    };

    struct CallbackWitness {
        Event entry;
        Event exit;
        Event tailBegin;
        Event tailEnd;
    };

    static bool SameCallback(const Context& left, const Context& right) {
        return left.captureEpoch == right.captureEpoch && left.callbackSequence == right.callbackSequence &&
            left.poolGeneration == right.poolGeneration && left.callbackThreadId == right.callbackThreadId;
    }

    void UpdateCallbackWitness(const Event& event) {
        if (!event.context.callbackSequence || event.context.syntheticRepeat) return;
        if (event.stage != Stage::CallbackEntry && event.stage != Stage::CallbackExit &&
            !((event.stage == Stage::OperationBegin || event.stage == Stage::OperationEnd) && event.operation == Operation::PostSubmitTail)) return;
        CallbackWitness* selected = nullptr;
        for (auto& witness : callbackWitnesses_) {
            if (witness.entry.eventSequence && SameCallback(witness.entry.context, event.context)) { selected = &witness; break; }
        }
        if (event.stage == Stage::CallbackEntry && !selected) {
            for (auto& witness : callbackWitnesses_) {
                if (!witness.entry.eventSequence) { selected = &witness; break; }
                if (witness.exit.eventSequence && (!selected || witness.entry.eventSequence < selected->entry.eventSequence)) selected = &witness;
            }
            if (selected) { *selected = {}; selected->entry = event; }
        }
        if (!selected) return;
        if (event.stage == Stage::CallbackExit) selected->exit = event;
        if (event.operation == Operation::PostSubmitTail && event.stage == Stage::OperationBegin) {
            selected->tailBegin = event;
            selected->tailEnd = {};
        }
        if (event.operation == Operation::PostSubmitTail && event.stage == Stage::OperationEnd &&
            selected->tailBegin.operationSequence == event.operationSequence) selected->tailEnd = event;
    }

    static void AppendAnchor(Episode& episode, const Event& event) {
        if (!event.eventSequence) return;
        for (size_t index = 0; index < episode.anchorSize; ++index)
            if (episode.boundaryAnchors[index].eventSequence == event.eventSequence) return;
        if (episode.anchorSize < AnchorCapacity) episode.boundaryAnchors[episode.anchorSize++] = event;
        else ++episode.truncatedBoundaryAnchors;
    }

    void AnchorCallback(Episode& episode, const Context& context) const {
        if (!context.callbackSequence) return;
        for (const auto& witness : callbackWitnesses_) {
            if (!witness.entry.eventSequence || !SameCallback(witness.entry.context, context)) continue;
            AppendAnchor(episode, witness.entry);
            AppendAnchor(episode, witness.exit);
            AppendAnchor(episode, witness.tailBegin);
            AppendAnchor(episode, witness.tailEnd);
            return;
        }
        for (const auto& entry : outstandingCallbacks_)
            if (entry.eventSequence && SameCallback(entry.context, context)) AppendAnchor(episode, entry);
        ++episode.truncatedBoundaryAnchors;
    }

    static void AppendEpisode(Episode& episode, const Event& event) {
        if (episode.size < Capacity) episode.events[episode.size++] = event;
        else ++episode.truncatedEvents;
    }

    Clock clock_;
    ThreadId threadId_;
    std::atomic<uint64_t> operationSequence_{0};
    std::array<Event, OutstandingCallbackCapacity> outstandingCallbacks_{};
    std::array<Event, OutstandingOperationCapacity> outstandingOperations_{};
    std::array<CallbackWitness, OutstandingCallbackCapacity> callbackWitnesses_{};
    uint64_t outstandingCallbackOverflow_ = 0;
    uint64_t outstandingOperationOverflow_ = 0;
    mutable std::mutex mutex_;
    std::atomic<uint64_t> epoch_{0};
    std::atomic<uint64_t> callbackSequence_{0};
    std::atomic<uint64_t> sourceSequence_{0};
    std::atomic<uint64_t> submissionSequence_{0};
    inline static std::atomic<uint64_t> runtimeSequence_{0};
    std::array<Event, Capacity> events_;
    std::array<Episode, EpisodeCapacity> episodes_;
    std::array<int64_t, static_cast<size_t>(Stage::Count) * 5> lastStageTimes_{};
    std::array<uint64_t, static_cast<size_t>(Stage::Count) * 5> lastStageGenerations_{};
    std::array<uint64_t, static_cast<size_t>(Stage::Count) * 5> lastStagePoolGenerations_{};
    std::array<Event, AnchorCapacity> lastStageEvents_{};
    std::atomic<bool> boundaryAnchorsEnabled_{false};
    uint64_t diagnosticRecordingUs_ = 0;
    uint64_t diagnosticRecordCount_ = 0;
    uint64_t sequence_ = 0;
    uint64_t rejectedStaleEvents_ = 0;
    uint64_t episodeOverflowCount_ = 0;
    size_t writeIndex_ = 0;
    size_t size_ = 0;
    size_t episodeCount_ = 0;
    int32_t activeEpisode_ = -1;
    int64_t startedAtUs_ = 0;
    bool stopped_ = false;
};

class Observation final {
public:
    Observation(Recorder& recorder, Context context, Operation operation = Operation::None)
        : recorder_(recorder), enabled_(recorder.DiagnosticsEnabled()), exceptions_(std::uncaught_exceptions()) {
        if (!enabled_) return;
        event_.context = context;
        event_.operation = operation;
        event_.operationSequence = operation == Operation::None ? 0 : recorder.NextOperation();
        event_.stage = operation == Operation::None ? Stage::CallbackEntry : Stage::OperationBegin;
        event_.observerQpcUs = recorder.Now();
        recorder_.Record(event_);
    }
    ~Observation() {
        if (!enabled_) return;
        const int64_t end = recorder_.Now();
        event_.elapsedUs = std::max<int64_t>(0, end - event_.observerQpcUs);
        event_.observerQpcUs = end;
        event_.stage = event_.operation == Operation::None ? Stage::CallbackExit : Stage::OperationEnd;
        event_.completion = failed_ || std::uncaught_exceptions() > exceptions_ ? Completion::Failed : Completion::Succeeded;
        recorder_.Record(event_);
    }
    void Fail() { failed_ = true; }
    Observation(const Observation&) = delete;
    Observation& operator=(const Observation&) = delete;
private:
    Recorder& recorder_;
    bool enabled_;
    int exceptions_;
    bool failed_ = false;
    Event event_;
};

struct Identity {
    uint32_t processId = 0;
    uint32_t processIdentityError = 0;
    std::string processStartFileTime;
    int64_t qpcFrequency = 0;
    uint32_t qpcFrequencyError = 0;
};

class JsonWriter final {
public:
    static constexpr size_t IntegerBytes = std::numeric_limits<uint64_t>::digits10 + 1;
    static constexpr size_t EventBytes = sizeof(
        "\"eventSequence\":\"captureEpoch\":\"callbackSequence\":\"poolGeneration\":\"callbackThreadId\":"
        "\"threadId\":\"operationSequence\":\"operation\":\"completion\":\"observedCallbackQpcUs\":"
        "\"observedLivenessMs\":\"watchdogSampleQpcUs\":\"watchdogSampleLivenessMs\":\"sourceFrameSequence\":\"submissionSequence\":"
        "\"sourceTimeHns\":\"sampleTimestampHns\":\"branchIndex\":\"runtimeGeneration\":\"syntheticRepeat\":"
        "\"stage\":\"observerQpcUs\":\"elapsedUs\":\"recorderWaitUs\":\"result\":") + 25 * (IntegerBytes + 1) + 2;
    static constexpr size_t MaximumEventRows = Recorder::Capacity + Recorder::EpisodeCapacity *
        (Recorder::Capacity + static_cast<size_t>(Stage::Count) * 5) +
        Recorder::OutstandingCallbackCapacity + Recorder::OutstandingOperationCapacity;
    static constexpr size_t RootBytes = sizeof(
        "\"schemaVersion\":\"clockDomain\":\"sourceClockDomain\":\"nativeProcessId\":\"nativeProcessStartFileTime\":"
        "\"nativeProcessIdentityError\":\"qpcFrequency\":\"qpcFrequencyError\":\"sampleClockDomain\":\"captureEpoch\":"
        "\"capacity\":\"episodeCapacity\":\"overwrittenEvents\":\"rejectedStaleEvents\":\"episodeOverflowCount\":"
        "\"stopped\":\"retentionOnly\":\"boundaryAnchorsEnabled\":\"diagnosticRecordingUs\":\"diagnosticRecordCount\":"
        "\"retainedEventCount\":\"retainedEpisodeCount\":\"outstandingCallbackCapacity\":\"outstandingOperationCapacity\":\"outstandingCallbackOverflow\":"
        "\"outstandingOperationOverflow\":\"events\":\"outstandingCallbacks\":\"outstandingOperations\":\"episodes\":") + 30 * (IntegerBytes + 3) +
        sizeof("\"qpc-microseconds\"\"wgc-system-relative-100ns\"\"mf-100ns\"{}[][][][]");
    static constexpr size_t EpisodeBytes = sizeof(
        "\"episodeSequence\":\"triggerQpcUs\":\"endQpcUs\":\"preCoverageComplete\":\"postCoverageComplete\":"
        "\"truncatedEvents\":\"truncatedBoundaryAnchors\":\"boundaryAnchors\":\"events\":") + 9 * (IntegerBytes + 3) + 2;
    static constexpr size_t MaximumBytes = MaximumEventRows * (EventBytes + 1) +
        Recorder::EpisodeCapacity * (EpisodeBytes + 1) + RootBytes;

    void Key(const char* key) {
        if (text.back() != '{') text += ',';
        text += '"';
        text += key;
        text += "\":";
    }
    template<typename T> void Number(T value) {
        char buffer[IntegerBytes + 1];
        const auto result = std::to_chars(buffer, buffer + sizeof(buffer), value);
        if (result.ec != std::errc{}) throw std::runtime_error("boundary integer serialization failed");
        text.append(buffer, result.ptr);
    }
    template<typename T> void Field(const char* key, T value) { Key(key); Number(value); }
    void Field(const char* key, bool value) { Key(key); text += value ? "true" : "false"; }
    template<typename T, typename U> void Nullable(const char* key, T value, U missing) {
        Key(key);
        if (value == static_cast<T>(missing)) text += "null";
        else Number(value);
    }
    void Literal(const char* key, const char* value) { Key(key); text += value; }
    void Events(const char* key, const std::vector<Event>& events) {
        Key(key);
        text += '[';
        for (size_t index = 0; index < events.size(); ++index) {
            if (index) text += ',';
            const auto& event = events[index];
            text += '{';
            Field("eventSequence", event.eventSequence);
            Field("captureEpoch", event.context.captureEpoch);
            Nullable("callbackSequence", event.context.callbackSequence, 0);
            Nullable("poolGeneration", event.context.poolGeneration, 0);
            Nullable("callbackThreadId", event.context.callbackThreadId, 0);
            Field("threadId", event.threadId);
            Nullable("operationSequence", event.operationSequence, 0);
            Field("operation", static_cast<uint32_t>(event.operation));
            Field("completion", static_cast<uint32_t>(event.completion));
            Nullable("observedCallbackQpcUs", event.observedCallbackQpcUs, 0);
            Nullable("observedLivenessMs", event.observedLivenessMs, 0);
            Nullable("watchdogSampleQpcUs", event.watchdogSampleQpcUs, 0);
            Nullable("watchdogSampleLivenessMs", event.watchdogSampleLivenessMs, 0);
            Nullable("sourceFrameSequence", event.context.sourceFrameSequence, 0);
            Nullable("submissionSequence", event.context.submissionSequence, 0);
            Nullable("sourceTimeHns", event.context.sourceTimeHns, -1);
            Nullable("sampleTimestampHns", event.context.sampleTimestampHns, -1);
            Nullable("branchIndex", event.branchIndex, -1);
            Nullable("runtimeGeneration", event.runtimeGeneration, 0);
            Field("syntheticRepeat", event.context.syntheticRepeat);
            Field("stage", static_cast<uint32_t>(event.stage));
            Field("observerQpcUs", event.observerQpcUs);
            Field("elapsedUs", event.elapsedUs);
            Field("recorderWaitUs", event.recorderWaitUs);
            Field("result", event.result);
            text += '}';
        }
        text += ']';
    }
    std::string text;
};

inline std::string Serialize(const Snapshot& snapshot, const Identity& identity) {
    JsonWriter writer;
    writer.text = "{";
    writer.Field("schemaVersion", 2);
    writer.Literal("clockDomain", "\"qpc-microseconds\"");
    writer.Literal("sourceClockDomain", "\"wgc-system-relative-100ns\"");
    writer.Field("nativeProcessId", identity.processId);
    writer.Key("nativeProcessStartFileTime");
    if (identity.processStartFileTime.empty()) writer.text += "null";
    else {
        if (identity.processStartFileTime.size() > JsonWriter::IntegerBytes ||
            identity.processStartFileTime.find_first_not_of("0123456789") != std::string::npos)
            throw std::invalid_argument("boundary process start must be a decimal FILETIME");
        writer.text += '"';
        writer.text += identity.processStartFileTime;
        writer.text += '"';
    }
    writer.Field("nativeProcessIdentityError", identity.processIdentityError);
    writer.Nullable("qpcFrequency", identity.qpcFrequency, 0);
    writer.Field("qpcFrequencyError", identity.qpcFrequencyError);
    writer.Literal("sampleClockDomain", "\"mf-100ns\"");
    writer.Field("captureEpoch", snapshot.captureEpoch);
    writer.Field("capacity", Recorder::Capacity);
    writer.Field("episodeCapacity", Recorder::EpisodeCapacity);
    writer.Field("overwrittenEvents", snapshot.overwrittenEvents);
    writer.Field("rejectedStaleEvents", snapshot.rejectedStaleEvents);
    writer.Field("episodeOverflowCount", snapshot.episodeOverflowCount);
    writer.Field("stopped", snapshot.stopped);
    writer.Field("retentionOnly", snapshot.retentionOnly);
    writer.Field("boundaryAnchorsEnabled", snapshot.boundaryAnchorsEnabled);
    writer.Field("diagnosticRecordingUs", snapshot.diagnosticRecordingUs);
    writer.Field("diagnosticRecordCount", snapshot.diagnosticRecordCount);
    writer.Field("retainedEventCount", snapshot.retainedEventCount);
    writer.Field("retainedEpisodeCount", snapshot.retainedEpisodeCount);
    writer.Field("outstandingCallbackCapacity", Recorder::OutstandingCallbackCapacity);
    writer.Field("outstandingOperationCapacity", Recorder::OutstandingOperationCapacity);
    writer.Field("outstandingCallbackOverflow", snapshot.outstandingCallbackOverflow);
    writer.Field("outstandingOperationOverflow", snapshot.outstandingOperationOverflow);
    writer.Events("events", snapshot.events);
    writer.Events("outstandingCallbacks", snapshot.outstandingCallbacks);
    writer.Events("outstandingOperations", snapshot.outstandingOperations);
    writer.Key("episodes");
    writer.text += '[';
    for (size_t index = 0; index < snapshot.episodes.size(); ++index) {
        if (index) writer.text += ',';
        const auto& source = snapshot.episodes[index];
        writer.text += '{';
        writer.Field("episodeSequence", source.episodeSequence);
        writer.Field("triggerQpcUs", source.triggerQpcUs);
        writer.Field("endQpcUs", source.endQpcUs);
        writer.Field("preCoverageComplete", source.preCoverageComplete);
        writer.Field("postCoverageComplete", source.postCoverageComplete);
        writer.Field("truncatedEvents", source.truncatedEvents);
        writer.Field("truncatedBoundaryAnchors", source.truncatedBoundaryAnchors);
        writer.Events("boundaryAnchors", source.boundaryAnchors);
        writer.Events("events", source.events);
        writer.text += '}';
    }
    writer.text += "]}";
    return std::move(writer.text);
}

}
