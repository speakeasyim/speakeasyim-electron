// debug_log.h
#pragma once
#include <string>
#include <cstdint>
#include <cstddef>
#include <atomic>
#include <memory>
#include <cstdio>
#include <stdexcept>
#include <utility>
#include "../native/shared_abi/OwnedBoundary.h"

RetainedOwnerFailure& stop_diagnostic_failure() noexcept;
int64_t stop_diagnostic_qpc() noexcept;
int64_t stop_diagnostic_frequency() noexcept;
void write_stop_diagnostic(const std::string& record);

template <typename Fn>
void stop_diagnostic_boundary(Fn&& action) noexcept {
    RunOwnedBoundary(stop_diagnostic_failure(), "capture-stop-diagnostic", std::forward<Fn>(action), OwnedBoundaryCompletion{});
}

template <typename... Args>
void emit_stop_diagnostic(const char* format, Args... args) noexcept {
    stop_diagnostic_boundary([&] {
        char record[512]{};
        const int length = std::snprintf(record, sizeof(record), format, args...);
        if (length < 0 || static_cast<size_t>(length) + 1 > sizeof(record))
            throw std::length_error("StopDiagnostic record exceeds 512 bytes");
        for (int i = 0; i < length; ++i)
            if (static_cast<unsigned char>(record[i]) > 127 || record[i] == '\n' || record[i] == '\r')
                throw std::invalid_argument("StopDiagnostic record must be one ASCII line");
        write_stop_diagnostic(std::string(record, static_cast<size_t>(length)) + "\n");
    });
}

class StopDiagnosticObserver {
public:
    virtual ~StopDiagnosticObserver() = default;
    virtual void ObserveStopHeartbeat(int64_t dueQpc, int64_t observedQpc) noexcept = 0;
};

void register_stop_diagnostic_observer(const std::shared_ptr<StopDiagnosticObserver>& observer) noexcept;

struct StopPublisherSnapshot {
    bool available = false;
    uint32_t tid = 0;
    uint64_t call = 0;
    const char* operation = "idle";
    int64_t startQpc = 0;
    uint64_t completedCall = 0;
    const char* completedOperation = "idle";
    int64_t completedStartQpc = 0;
    int64_t completedEndQpc = 0;
    int32_t outcome = 0;
    const char* completedPhase = "complete";
};

struct StopPublisherProgress {
    std::atomic<uint64_t> revision{0};
    std::atomic<uint32_t> tid{0};
    std::atomic<uint64_t> call{0};
    std::atomic<const char*> operation{"idle"};
    std::atomic<int64_t> startQpc{0};
    std::atomic<uint64_t> completedCall{0};
    std::atomic<const char*> completedOperation{"idle"};
    std::atomic<int64_t> completedStartQpc{0};
    std::atomic<int64_t> completedEndQpc{0};
    std::atomic<int32_t> outcome{0};
    std::atomic<const char*> completedPhase{"complete"};
    StopPublisherSnapshot Snapshot() const noexcept;
};

class StopPublisherContext final {
public:
    StopPublisherContext(StopPublisherProgress& progress, uint64_t call) noexcept;
    ~StopPublisherContext();
    StopPublisherContext(const StopPublisherContext&) = delete;
    StopPublisherContext& operator=(const StopPublisherContext&) = delete;
private:
    StopPublisherProgress* previous;
    uint64_t previousCall;
};

class StopPublisherCall final {
public:
    explicit StopPublisherCall(const char* operation) noexcept;
    ~StopPublisherCall();
    void Complete(int32_t outcome = 0) noexcept;
    StopPublisherCall(const StopPublisherCall&) = delete;
    StopPublisherCall& operator=(const StopPublisherCall&) = delete;
private:
    void Finish(const char* phase, int32_t outcome) noexcept;
    StopPublisherProgress* progress;
    uint64_t call;
    const char* operation;
    const char* previousOperation;
    int64_t previousStart;
    int64_t start;
    bool finished = false;
};

void log_debug(const std::string& message) noexcept;
void log_debug_sync(const std::string& message) noexcept;
bool logger_enabled() noexcept;
void InstallCaptureExceptionDiagnostics();

void set_logger_enabled(bool enabled);
void set_logger_max_size(size_t max_size_mb);
// Absolute log file path (UTF-8). Without this the logger writes a
// cwd-relative file, which lands in an unwritable directory in packaged
// builds; JS passes app.getPath('logs')-derived paths via configureLogger.
void set_logger_path(const std::string& utf8_path);

template <typename Fn>
inline void log_debug_lazy(Fn&& fn) {
    if (logger_enabled()) {
        log_debug(fn());
    }
}

// Hot-path logging control - use LOG_HOTPATH() in performance-critical sections
// Define CAPTURE_HOTPATH_LOGGING=1 to enable verbose hot-path logging (hurts performance)
#ifndef CAPTURE_HOTPATH_LOGGING
#define CAPTURE_HOTPATH_LOGGING 0
#endif

#if CAPTURE_HOTPATH_LOGGING
#define LOG_HOTPATH_LAZY(expr) log_debug_lazy([&]() -> std::string { return (expr); })
#define LOG_HOTPATH(msg) LOG_HOTPATH_LAZY(msg)
#else
#define LOG_HOTPATH_LAZY(expr) ((void)0)
#define LOG_HOTPATH(msg) ((void)0)
#endif

void log_retirement_stage(const char* stage, const char* phase, uint64_t captureIdentity,
    uint64_t runtimeIdentity = 0, uint32_t branch = 0, long hresult = 0,
    size_t queued = 0, size_t active = 0, const char* eventMode = "none") noexcept;

