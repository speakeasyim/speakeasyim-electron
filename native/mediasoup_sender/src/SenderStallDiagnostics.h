#pragma once

#include <json.hpp>

#include <array>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <mutex>
#include <string>

namespace nativesender {

enum class SenderStallStage : uint32_t {
    BetweenIterations = 0,
    QueueWait = 1,
    QueueInspect = 2,
    PacingSleep = 3,
    LayerAssembly = 4,
    PrepareEncodedImage = 5,
    OnEncodedImage = 6,
    Iteration = 7,
    Count = 8
};

struct SenderStallDuration {
    int64_t wallUs{0};
    int64_t threadCpuUs{0};
    int64_t offCpuUs{0};
};

struct SenderStallStageToken {
    SenderStallStage stage{SenderStallStage::BetweenIterations};
    int64_t startedWallUs{0};
    int64_t startedThreadCpuUs{0};
    int32_t encodingIndex{-1};
    int64_t frameTimestampUs{0};
    uint64_t frameBytes{0};
    bool keyframe{false};
};

struct SenderStallLayerRecord {
    int32_t encodingIndex{-1};
    uint32_t branchIndex{0};
    bool primary{false};
    uint64_t bytes{0};
    bool keyframe{false};
    int64_t prepareStartedWallUs{0};
    SenderStallDuration prepare;
    int64_t callbackStartedWallUs{0};
    int64_t callbackEndedWallUs{0};
    SenderStallDuration callback;
    int32_t callbackResult{0};
};

struct SenderStallIterationRecord {
    uint64_t sequence{0};
    int64_t startedWallUs{0};
    int64_t endedWallUs{0};
    int64_t frameTimestampUs{0};
    uint64_t frameBytes{0};
    bool keyframe{false};
    size_t queueSize{0};
    uint64_t queueBytes{0};
    int64_t queueOldestAgeMs{-1};
    int64_t poppedFrameAgeMs{-1};
    int64_t pacingRequestedUs{0};
    int64_t pacingActualUs{0};
    int64_t pacingOversleepUs{0};
    SenderStallDuration layerAssembly;
    SenderStallDuration iteration;
    std::array<SenderStallLayerRecord, 3> layers{};
    size_t layerCount{0};
};

class SenderStallDiagnostics {
public:
    SenderStallDiagnostics();

    SenderStallStageToken BeginStage(
        SenderStallStage stage,
        int32_t encodingIndex = -1,
        int64_t frameTimestampUs = 0,
        uint64_t frameBytes = 0,
        bool keyframe = false);
    SenderStallDuration EndStage(const SenderStallStageToken& token);
    SenderStallDuration RecordElapsed(
        SenderStallStage stage,
        int64_t startedWallUs,
        int64_t startedThreadCpuUs,
        int32_t encodingIndex = -1);
    void CompleteIteration(SenderStallIterationRecord record);
    nlohmann::json Snapshot() const;
    void Reset();

    static int64_t WallTimeUs();
    static int64_t ThreadCpuTimeUs();
    static uint64_t CurrentThreadIdValue();
    static int32_t CurrentProcessorNumberValue();
    static int32_t CurrentThreadPriorityValue();

private:
    struct StageStats {
        std::atomic<uint64_t> count{0};
        std::atomic<uint64_t> slowCount{0};
        std::atomic<int64_t> totalWallUs{0};
        std::atomic<int64_t> totalThreadCpuUs{0};
        std::atomic<int64_t> totalOffCpuUs{0};
        std::atomic<int64_t> lastWallUs{0};
        std::atomic<int64_t> lastThreadCpuUs{0};
        std::atomic<int64_t> lastOffCpuUs{0};
        std::atomic<int64_t> lastStartedWallUs{0};
        std::atomic<int64_t> lastEndedWallUs{0};
        std::atomic<int64_t> maxWallUs{0};
        std::atomic<int64_t> maxThreadCpuUs{0};
        std::atomic<int64_t> maxOffCpuUs{0};
    };

    struct RuntimeLoadState {
        int64_t sampledWallUs{0};
        int64_t processCpuUs{0};
        uint64_t systemIdleTicks{0};
        uint64_t systemKernelTicks{0};
        uint64_t systemUserTicks{0};
    };

    static constexpr size_t kStageCount = static_cast<size_t>(SenderStallStage::Count);
    static constexpr size_t kEncodingCount = 3;
    static constexpr size_t kRecentIterationCapacity = 32;
    static constexpr size_t kWorstIterationCapacity = 8;
    static constexpr int64_t kSlowStageUs = 50000;

    static const char* StageName(SenderStallStage stage);
    static void UpdateMaximum(std::atomic<int64_t>& target, int64_t value);
    static nlohmann::json StageStatsJson(const StageStats& stats);
    static nlohmann::json DurationJson(const SenderStallDuration& duration);
    static nlohmann::json IterationJson(const SenderStallIterationRecord& record);
    static int64_t ProcessCpuTimeUs();
    static bool ReadSystemCpuTicks(uint64_t& idle, uint64_t& kernel, uint64_t& user);
    static uint32_t LogicalProcessorCount();
    void RecordStage(
        SenderStallStage stage,
        const SenderStallDuration& duration,
        int32_t encodingIndex,
        int64_t startedWallUs,
        int64_t endedWallUs);
    void MaybeSampleRuntimeLoad(int64_t nowWallUs);

    std::array<StageStats, kStageCount> stages_;
    std::array<StageStats, kEncodingCount> prepareByEncoding_;
    std::array<StageStats, kEncodingCount> callbackByEncoding_;
    std::atomic<uint32_t> activeStage_{static_cast<uint32_t>(SenderStallStage::BetweenIterations)};
    std::atomic<int64_t> activeStartedWallUs_{0};
    std::atomic<int64_t> activeStartedThreadCpuUs_{0};
    std::atomic<int32_t> activeEncodingIndex_{-1};
    std::atomic<int64_t> activeFrameTimestampUs_{0};
    std::atomic<uint64_t> activeFrameBytes_{0};
    std::atomic<bool> activeKeyframe_{false};
    std::atomic<uint64_t> activeThreadId_{0};
    std::atomic<int32_t> activeProcessorNumber_{-1};
    std::atomic<int32_t> activeThreadPriority_{0};
    std::atomic<uint64_t> iterationSequence_{0};
    mutable std::mutex recordsMutex_;
    std::deque<SenderStallIterationRecord> recentIterations_;
    std::deque<SenderStallIterationRecord> worstIterations_;
    RuntimeLoadState previousRuntimeLoad_;
    nlohmann::json lastRuntimeLoad_;
};

}
