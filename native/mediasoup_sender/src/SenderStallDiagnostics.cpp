#include "SenderStallDiagnostics.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <thread>
#include <utility>

#ifdef _WIN32
#include <windows.h>
#else
#include <pthread.h>
#include <time.h>
#include <unistd.h>
#endif

namespace nativesender {

namespace {

#ifdef _WIN32
uint64_t FileTimeTicks(const FILETIME& value) {
    ULARGE_INTEGER ticks;
    ticks.LowPart = value.dwLowDateTime;
    ticks.HighPart = value.dwHighDateTime;
    return ticks.QuadPart;
}
#endif

}

SenderStallDiagnostics::SenderStallDiagnostics() {
    Reset();
}

int64_t SenderStallDiagnostics::WallTimeUs() {
    return std::chrono::duration_cast<std::chrono::microseconds>(
        std::chrono::steady_clock::now().time_since_epoch()).count();
}

int64_t SenderStallDiagnostics::ThreadCpuTimeUs() {
#ifdef _WIN32
    FILETIME created{};
    FILETIME exited{};
    FILETIME kernel{};
    FILETIME user{};
    if (!GetThreadTimes(GetCurrentThread(), &created, &exited, &kernel, &user)) {
        return -1;
    }
    return static_cast<int64_t>((FileTimeTicks(kernel) + FileTimeTicks(user)) / 10);
#else
    timespec value{};
    if (clock_gettime(CLOCK_THREAD_CPUTIME_ID, &value) != 0) {
        return -1;
    }
    return static_cast<int64_t>(value.tv_sec) * 1000000 + value.tv_nsec / 1000;
#endif
}

int64_t SenderStallDiagnostics::ProcessCpuTimeUs() {
#ifdef _WIN32
    FILETIME created{};
    FILETIME exited{};
    FILETIME kernel{};
    FILETIME user{};
    if (!GetProcessTimes(GetCurrentProcess(), &created, &exited, &kernel, &user)) {
        return -1;
    }
    return static_cast<int64_t>((FileTimeTicks(kernel) + FileTimeTicks(user)) / 10);
#else
    timespec value{};
    if (clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &value) != 0) {
        return -1;
    }
    return static_cast<int64_t>(value.tv_sec) * 1000000 + value.tv_nsec / 1000;
#endif
}

bool SenderStallDiagnostics::ReadSystemCpuTicks(uint64_t& idle, uint64_t& kernel, uint64_t& user) {
#ifdef _WIN32
    FILETIME idleTime{};
    FILETIME kernelTime{};
    FILETIME userTime{};
    if (!GetSystemTimes(&idleTime, &kernelTime, &userTime)) {
        return false;
    }
    idle = FileTimeTicks(idleTime);
    kernel = FileTimeTicks(kernelTime);
    user = FileTimeTicks(userTime);
    return true;
#else
    static_cast<void>(idle);
    static_cast<void>(kernel);
    static_cast<void>(user);
    return false;
#endif
}

uint32_t SenderStallDiagnostics::LogicalProcessorCount() {
    const uint32_t count = std::thread::hardware_concurrency();
    return count > 0 ? count : 1;
}

uint64_t SenderStallDiagnostics::CurrentThreadIdValue() {
#ifdef _WIN32
    return static_cast<uint64_t>(GetCurrentThreadId());
#else
    return static_cast<uint64_t>(pthread_self());
#endif
}

int32_t SenderStallDiagnostics::CurrentProcessorNumberValue() {
#ifdef _WIN32
    return static_cast<int32_t>(GetCurrentProcessorNumber());
#else
    return -1;
#endif
}

int32_t SenderStallDiagnostics::CurrentThreadPriorityValue() {
#ifdef _WIN32
    return static_cast<int32_t>(GetThreadPriority(GetCurrentThread()));
#else
    return 0;
#endif
}

const char* SenderStallDiagnostics::StageName(SenderStallStage stage) {
    switch (stage) {
        case SenderStallStage::BetweenIterations: return "between-iterations";
        case SenderStallStage::QueueWait: return "queue-wait";
        case SenderStallStage::QueueInspect: return "queue-inspect";
        case SenderStallStage::PacingSleep: return "pacing-sleep";
        case SenderStallStage::LayerAssembly: return "layer-assembly";
        case SenderStallStage::PrepareEncodedImage: return "prepare-encoded-image";
        case SenderStallStage::OnEncodedImage: return "on-encoded-image";
        case SenderStallStage::Iteration: return "iteration";
        case SenderStallStage::Count: return "invalid";
    }
    return "invalid";
}

void SenderStallDiagnostics::UpdateMaximum(std::atomic<int64_t>& target, int64_t value) {
    int64_t current = target.load();
    while (value > current && !target.compare_exchange_weak(current, value)) {
    }
}

SenderStallStageToken SenderStallDiagnostics::BeginStage(
    SenderStallStage stage,
    int32_t encodingIndex,
    int64_t frameTimestampUs,
    uint64_t frameBytes,
    bool keyframe)
{
    SenderStallStageToken token;
    token.stage = stage;
    token.startedWallUs = WallTimeUs();
    token.startedThreadCpuUs = ThreadCpuTimeUs();
    token.encodingIndex = encodingIndex;
    token.frameTimestampUs = frameTimestampUs;
    token.frameBytes = frameBytes;
    token.keyframe = keyframe;
    activeStage_.store(static_cast<uint32_t>(stage));
    activeStartedWallUs_.store(token.startedWallUs);
    activeStartedThreadCpuUs_.store(token.startedThreadCpuUs);
    activeEncodingIndex_.store(encodingIndex);
    activeFrameTimestampUs_.store(frameTimestampUs);
    activeFrameBytes_.store(frameBytes);
    activeKeyframe_.store(keyframe);
    activeThreadId_.store(CurrentThreadIdValue());
    activeProcessorNumber_.store(CurrentProcessorNumberValue());
    activeThreadPriority_.store(CurrentThreadPriorityValue());
    return token;
}

SenderStallDuration SenderStallDiagnostics::EndStage(const SenderStallStageToken& token) {
    const int64_t endedWallUs = WallTimeUs();
    const int64_t endedThreadCpuUs = ThreadCpuTimeUs();
    SenderStallDuration duration;
    duration.wallUs = std::max<int64_t>(0, endedWallUs - token.startedWallUs);
    duration.threadCpuUs = token.startedThreadCpuUs >= 0 && endedThreadCpuUs >= token.startedThreadCpuUs
        ? endedThreadCpuUs - token.startedThreadCpuUs
        : 0;
    duration.offCpuUs = std::max<int64_t>(0, duration.wallUs - duration.threadCpuUs);
    RecordStage(token.stage, duration, token.encodingIndex, token.startedWallUs, endedWallUs);
    activeStage_.store(static_cast<uint32_t>(SenderStallStage::BetweenIterations));
    activeStartedWallUs_.store(endedWallUs);
    activeStartedThreadCpuUs_.store(endedThreadCpuUs);
    activeEncodingIndex_.store(-1);
    activeFrameTimestampUs_.store(0);
    activeFrameBytes_.store(0);
    activeKeyframe_.store(false);
    activeProcessorNumber_.store(CurrentProcessorNumberValue());
    return duration;
}

SenderStallDuration SenderStallDiagnostics::RecordElapsed(
    SenderStallStage stage,
    int64_t startedWallUs,
    int64_t startedThreadCpuUs,
    int32_t encodingIndex)
{
    SenderStallStageToken token;
    token.stage = stage;
    token.startedWallUs = startedWallUs;
    token.startedThreadCpuUs = startedThreadCpuUs;
    token.encodingIndex = encodingIndex;
    return EndStage(token);
}

void SenderStallDiagnostics::RecordStage(
    SenderStallStage stage,
    const SenderStallDuration& duration,
    int32_t encodingIndex,
    int64_t startedWallUs,
    int64_t endedWallUs)
{
    const size_t index = static_cast<size_t>(stage);
    if (index >= stages_.size()) {
        return;
    }
    auto update = [&](StageStats& stats) {
        stats.count++;
        if (duration.wallUs >= kSlowStageUs) {
            stats.slowCount++;
        }
        stats.totalWallUs.fetch_add(duration.wallUs);
        stats.totalThreadCpuUs.fetch_add(duration.threadCpuUs);
        stats.totalOffCpuUs.fetch_add(duration.offCpuUs);
        stats.lastWallUs.store(duration.wallUs);
        stats.lastThreadCpuUs.store(duration.threadCpuUs);
        stats.lastOffCpuUs.store(duration.offCpuUs);
        stats.lastStartedWallUs.store(startedWallUs);
        stats.lastEndedWallUs.store(endedWallUs);
        UpdateMaximum(stats.maxWallUs, duration.wallUs);
        UpdateMaximum(stats.maxThreadCpuUs, duration.threadCpuUs);
        UpdateMaximum(stats.maxOffCpuUs, duration.offCpuUs);
    };
    update(stages_[index]);
    if (encodingIndex >= 0 && static_cast<size_t>(encodingIndex) < kEncodingCount) {
        if (stage == SenderStallStage::PrepareEncodedImage) {
            update(prepareByEncoding_[static_cast<size_t>(encodingIndex)]);
        } else if (stage == SenderStallStage::OnEncodedImage) {
            update(callbackByEncoding_[static_cast<size_t>(encodingIndex)]);
        }
    }
}

void SenderStallDiagnostics::MaybeSampleRuntimeLoad(int64_t nowWallUs) {
    if (previousRuntimeLoad_.sampledWallUs > 0 &&
        nowWallUs - previousRuntimeLoad_.sampledWallUs < 250000) {
        return;
    }
    RuntimeLoadState current;
    current.sampledWallUs = nowWallUs;
    current.processCpuUs = ProcessCpuTimeUs();
    const bool hasSystem = ReadSystemCpuTicks(
        current.systemIdleTicks,
        current.systemKernelTicks,
        current.systemUserTicks);
    if (previousRuntimeLoad_.sampledWallUs > 0) {
        const int64_t intervalUs = current.sampledWallUs - previousRuntimeLoad_.sampledWallUs;
        const int64_t processCpuUs = current.processCpuUs >= previousRuntimeLoad_.processCpuUs
            ? current.processCpuUs - previousRuntimeLoad_.processCpuUs
            : 0;
        nlohmann::json hostBusyPercent = nullptr;
        if (hasSystem) {
            const uint64_t idleDelta = current.systemIdleTicks - previousRuntimeLoad_.systemIdleTicks;
            const uint64_t kernelDelta = current.systemKernelTicks - previousRuntimeLoad_.systemKernelTicks;
            const uint64_t userDelta = current.systemUserTicks - previousRuntimeLoad_.systemUserTicks;
            const uint64_t totalDelta = kernelDelta + userDelta;
            if (totalDelta > 0 && totalDelta >= idleDelta) {
                hostBusyPercent = static_cast<double>(totalDelta - idleDelta) * 100.0 /
                    static_cast<double>(totalDelta);
            }
        }
        const double processCpuPercent = intervalUs > 0
            ? static_cast<double>(processCpuUs) * 100.0 /
                static_cast<double>(intervalUs * LogicalProcessorCount())
            : 0.0;
        lastRuntimeLoad_ = {
            {"sampledWallUs", current.sampledWallUs},
            {"intervalUs", intervalUs},
            {"logicalProcessorCount", LogicalProcessorCount()},
            {"processCpuUs", processCpuUs},
            {"processCpuPercent", processCpuPercent},
            {"hostBusyPercent", hostBusyPercent}
        };
    }
    previousRuntimeLoad_ = current;
}

void SenderStallDiagnostics::CompleteIteration(SenderStallIterationRecord record) {
    record.sequence = iterationSequence_.fetch_add(1) + 1;
    std::lock_guard<std::mutex> lock(recordsMutex_);
    MaybeSampleRuntimeLoad(record.endedWallUs);
    recentIterations_.push_back(record);
    while (recentIterations_.size() > kRecentIterationCapacity) {
        recentIterations_.pop_front();
    }
    worstIterations_.push_back(record);
    std::sort(
        worstIterations_.begin(),
        worstIterations_.end(),
        [](const SenderStallIterationRecord& left, const SenderStallIterationRecord& right) {
            return left.iteration.wallUs > right.iteration.wallUs;
        });
    while (worstIterations_.size() > kWorstIterationCapacity) {
        worstIterations_.pop_back();
    }
}

nlohmann::json SenderStallDiagnostics::DurationJson(const SenderStallDuration& duration) {
    return {
        {"wallUs", duration.wallUs},
        {"threadCpuUs", duration.threadCpuUs},
        {"offCpuUs", duration.offCpuUs}
    };
}

nlohmann::json SenderStallDiagnostics::StageStatsJson(const StageStats& stats) {
    const uint64_t count = stats.count.load();
    return {
        {"count", count},
        {"slowCount", stats.slowCount.load()},
        {"lastWallUs", stats.lastWallUs.load()},
        {"lastThreadCpuUs", stats.lastThreadCpuUs.load()},
        {"lastOffCpuUs", stats.lastOffCpuUs.load()},
        {"lastStartedWallUs", stats.lastStartedWallUs.load()},
        {"lastEndedWallUs", stats.lastEndedWallUs.load()},
        {"totalWallUs", stats.totalWallUs.load()},
        {"totalThreadCpuUs", stats.totalThreadCpuUs.load()},
        {"totalOffCpuUs", stats.totalOffCpuUs.load()},
        {"avgWallUs", count > 0 ? stats.totalWallUs.load() / static_cast<int64_t>(count) : 0},
        {"avgThreadCpuUs", count > 0 ? stats.totalThreadCpuUs.load() / static_cast<int64_t>(count) : 0},
        {"avgOffCpuUs", count > 0 ? stats.totalOffCpuUs.load() / static_cast<int64_t>(count) : 0},
        {"maxWallUs", stats.maxWallUs.load()},
        {"maxThreadCpuUs", stats.maxThreadCpuUs.load()},
        {"maxOffCpuUs", stats.maxOffCpuUs.load()}
    };
}

nlohmann::json SenderStallDiagnostics::IterationJson(const SenderStallIterationRecord& record) {
    nlohmann::json layers = nlohmann::json::array();
    for (size_t index = 0; index < record.layerCount && index < record.layers.size(); ++index) {
        const auto& layer = record.layers[index];
        layers.push_back({
            {"encodingIndex", layer.encodingIndex},
            {"branchIndex", layer.branchIndex},
            {"primary", layer.primary},
            {"bytes", layer.bytes},
            {"keyframe", layer.keyframe},
            {"prepareStartedWallUs", layer.prepareStartedWallUs},
            {"prepare", DurationJson(layer.prepare)},
            {"callbackStartedWallUs", layer.callbackStartedWallUs},
            {"callbackEndedWallUs", layer.callbackEndedWallUs},
            {"callback", DurationJson(layer.callback)},
            {"callbackResult", layer.callbackResult}
        });
    }
    return {
        {"sequence", record.sequence},
        {"startedWallUs", record.startedWallUs},
        {"endedWallUs", record.endedWallUs},
        {"frameTimestampUs", record.frameTimestampUs},
        {"frameBytes", record.frameBytes},
        {"keyframe", record.keyframe},
        {"queueSize", record.queueSize},
        {"queueBytes", record.queueBytes},
        {"queueOldestAgeMs", record.queueOldestAgeMs},
        {"poppedFrameAgeMs", record.poppedFrameAgeMs},
        {"pacingRequestedUs", record.pacingRequestedUs},
        {"pacingActualUs", record.pacingActualUs},
        {"pacingOversleepUs", record.pacingOversleepUs},
        {"layerAssembly", DurationJson(record.layerAssembly)},
        {"iteration", DurationJson(record.iteration)},
        {"layers", std::move(layers)}
    };
}

nlohmann::json SenderStallDiagnostics::Snapshot() const {
    nlohmann::json stages = nlohmann::json::object();
    for (size_t index = 0; index < stages_.size(); ++index) {
        const auto stage = static_cast<SenderStallStage>(index);
        stages[StageName(stage)] = StageStatsJson(stages_[index]);
    }
    nlohmann::json encodings = nlohmann::json::array();
    for (size_t index = 0; index < kEncodingCount; ++index) {
        encodings.push_back({
            {"encodingIndex", index},
            {"prepareEncodedImage", StageStatsJson(prepareByEncoding_[index])},
            {"onEncodedImage", StageStatsJson(callbackByEncoding_[index])}
        });
    }
    const int64_t nowWallUs = WallTimeUs();
    const int64_t activeStartedWallUs = activeStartedWallUs_.load();
    nlohmann::json recent = nlohmann::json::array();
    nlohmann::json worst = nlohmann::json::array();
    nlohmann::json runtimeLoad;
    {
        std::lock_guard<std::mutex> lock(recordsMutex_);
        for (const auto& record : recentIterations_) {
            recent.push_back(IterationJson(record));
        }
        for (const auto& record : worstIterations_) {
            worst.push_back(IterationJson(record));
        }
        runtimeLoad = lastRuntimeLoad_.is_null() ? nlohmann::json(nullptr) : lastRuntimeLoad_;
    }
    return {
        {"schemaVersion", 1},
        {"capturedWallUs", nowWallUs},
        {"iterationSequence", iterationSequence_.load()},
        {"active", {
            {"phase", StageName(static_cast<SenderStallStage>(activeStage_.load()))},
            {"startedWallUs", activeStartedWallUs},
            {"elapsedWallUs", activeStartedWallUs > 0 ? std::max<int64_t>(0, nowWallUs - activeStartedWallUs) : 0},
            {"startedThreadCpuUs", activeStartedThreadCpuUs_.load()},
            {"encodingIndex", activeEncodingIndex_.load()},
            {"frameTimestampUs", activeFrameTimestampUs_.load()},
            {"frameBytes", activeFrameBytes_.load()},
            {"keyframe", activeKeyframe_.load()},
            {"threadId", activeThreadId_.load()},
            {"processorNumber", activeProcessorNumber_.load()},
            {"threadPriority", activeThreadPriority_.load()}
        }},
        {"stages", std::move(stages)},
        {"encodings", std::move(encodings)},
        {"runtimeLoad", std::move(runtimeLoad)},
        {"recentIterations", std::move(recent)},
        {"worstIterations", std::move(worst)}
    };
}

void SenderStallDiagnostics::Reset() {
    auto resetStats = [](StageStats& stats) {
        stats.count.store(0);
        stats.slowCount.store(0);
        stats.totalWallUs.store(0);
        stats.totalThreadCpuUs.store(0);
        stats.totalOffCpuUs.store(0);
        stats.lastWallUs.store(0);
        stats.lastThreadCpuUs.store(0);
        stats.lastOffCpuUs.store(0);
        stats.lastStartedWallUs.store(0);
        stats.lastEndedWallUs.store(0);
        stats.maxWallUs.store(0);
        stats.maxThreadCpuUs.store(0);
        stats.maxOffCpuUs.store(0);
    };
    for (auto& stats : stages_) {
        resetStats(stats);
    }
    for (auto& stats : prepareByEncoding_) {
        resetStats(stats);
    }
    for (auto& stats : callbackByEncoding_) {
        resetStats(stats);
    }
    activeStage_.store(static_cast<uint32_t>(SenderStallStage::BetweenIterations));
    activeStartedWallUs_.store(WallTimeUs());
    activeStartedThreadCpuUs_.store(ThreadCpuTimeUs());
    activeEncodingIndex_.store(-1);
    activeFrameTimestampUs_.store(0);
    activeFrameBytes_.store(0);
    activeKeyframe_.store(false);
    activeThreadId_.store(0);
    activeProcessorNumber_.store(-1);
    activeThreadPriority_.store(0);
    iterationSequence_.store(0);
    std::lock_guard<std::mutex> lock(recordsMutex_);
    recentIterations_.clear();
    worstIterations_.clear();
    previousRuntimeLoad_ = {};
    lastRuntimeLoad_ = nullptr;
}

}
