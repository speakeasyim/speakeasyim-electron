#include "../native/shared_abi/OwnedBoundary.h"
// debug_log.cpp
#include "debug_log.h"
#include <fstream>
#include <chrono>
#include <ctime>
#include <iomanip>
#include <sstream>
#include <iostream>
#include <filesystem>
#include <mutex>
#include <condition_variable>
#include <queue>
#include <thread>
#include <atomic>
#include <windows.h>
#include <psapi.h>   // For GetProcessMemoryInfo
#include <exception>
#include <csignal>
#include <cstdio>
#include <cstring>
#include <memory>
#include <vector>
#include <algorithm>

namespace {
    std::mutex stopDiagnosticStderrMutex;
    thread_local StopPublisherProgress* stopPublisherProgress = nullptr;
    thread_local uint64_t stopPublisherCall = 0;
}


namespace {
    const std::string log_filename = "capture_addon_debug.log";

    // std::ofstream(const std::string&) interprets the bytes in the ANSI code
    // page on Windows, so UTF-8 paths (non-ASCII user profiles) must go
    // through a wide conversion before reaching std::filesystem.
    std::filesystem::path PathFromUtf8(const std::string& utf8) {
        if (utf8.empty()) {
            return {};
        }
        const int wideLen = MultiByteToWideChar(CP_UTF8, 0, utf8.c_str(), -1, nullptr, 0);
        if (wideLen <= 1) {
            return std::filesystem::path(utf8);
        }
        std::wstring wide(static_cast<size_t>(wideLen - 1), L'\0');
        MultiByteToWideChar(CP_UTF8, 0, utf8.c_str(), -1, wide.data(), wideLen);
        return std::filesystem::path(wide);
    }

    std::string FormatLogEntry(const std::string& message) {
        auto now = std::chrono::system_clock::now();
        auto now_c = std::chrono::system_clock::to_time_t(now);
        std::tm localTime{};
        if (localtime_s(&localTime, &now_c) != 0) {
            return std::string();
        }
        std::ostringstream stream;
        stream << std::put_time(&localTime, "%Y-%m-%d %H:%M:%S")
               << " - " << message << std::endl;
        return stream.str();
    }

    class AsyncLogger {
    public:
        // Worker threads start lazily on the first enabled log write instead of at
        // module load, so a session that never logs never pays for them. The
        // per-second memory monitor only runs when CAPTURE_MEMORY_MONITOR=1.
        AsyncLogger() : exit_flag(false), m_enabled(true), m_max_log_size(100 * 1024 * 1024) { // Default 100MB
        }
        ~AsyncLogger() {
            {
                std::lock_guard<OwnedSettlementMutex> lock(queue_mutex);
                exit_flag = true;
            }
            queue_cv.notify_one();
            if (logging_thread.joinable()) {
                logging_thread.join();
            }
            if (memory_thread.joinable()) {
                memory_thread.join();
            }
        }

        void Log(const std::string& message) {
            if (!m_enabled.load(std::memory_order_relaxed)) {
                return;
            }
            EnsureThreadsStarted();
            std::string entry = FormatLogEntry(message);
            if (entry.empty()) {
                return;
            }

            {
                std::lock_guard<OwnedSettlementMutex> lock(queue_mutex);
                message_queue.push(std::move(entry));
            }
            queue_cv.notify_one();
        }

        void LogSync(const std::string& message) {
            if (!m_enabled.load(std::memory_order_relaxed)) {
                return;
            }
            const std::string entry = FormatLogEntry(message);
            if (entry.empty()) {
                return;
            }
            WriteEntry(entry);
        }

        void LogDiagnostic(const std::string& record) {
            EnsureThreadsStarted();
            {
                std::lock_guard<OwnedSettlementMutex> lock(queue_mutex);
                if (exit_flag) throw std::logic_error("StopDiagnostic logger is retired");
                message_queue.push(record);
            }
            queue_cv.notify_one();
        }

        void RegisterStopObserver(const std::shared_ptr<StopDiagnosticObserver>& observer) {
            {
                std::lock_guard lock(observer_mutex);
                observers.emplace_back(observer);
            }
            EnsureThreadsStarted();
            queue_cv.notify_one();
        }

        void SetEnabled(bool enabled) {
            m_enabled.store(enabled, std::memory_order_relaxed);
        }

        void SetMaxSize(size_t max_size_mb) {
            if (max_size_mb > 0) {
                m_max_log_size.store(max_size_mb * 1024 * 1024, std::memory_order_relaxed);
            }
        }

        void SetPath(const std::string& utf8_path) {
            std::filesystem::path newPath = PathFromUtf8(utf8_path);
            if (newPath.empty()) {
                return;
            }
            {
                std::lock_guard<std::mutex> lock(m_path_mutex);
                if (m_log_path == newPath) {
                    return;
                }
                m_log_path = std::move(newPath);
            }
            LogSync("Logger path set to: " + utf8_path);
        }

        RetainedOwnerFailure& Failure() noexcept { return m_failure; }

        bool IsEnabled() const noexcept {
            return m_enabled.load(std::memory_order_relaxed);
        }

    private:
        void EnsureThreadsStarted() {
            if (threads_started.load(std::memory_order_acquire)) {
                return;
            }
            std::lock_guard<std::mutex> lock(start_mutex);
            if (threads_started.load(std::memory_order_relaxed)) {
                return;
            }
            logging_thread = std::thread([this]() noexcept {
                RunOwnedBoundary(m_failure, "capture-logger-thread", [&] { ProcessQueue(); },
                    [this](bool completed) noexcept {
                        if (!completed) {
                            exit_flag.store(true);
                            std::lock_guard<OwnedSettlementMutex> lock(queue_mutex);
                            while (!message_queue.empty()) message_queue.pop();
                            queue_cv.notify_all();
                        }
                    });
            });

            char memMonitor[8]{};
            DWORD memMonitorLen = GetEnvironmentVariableA("CAPTURE_MEMORY_MONITOR", memMonitor, sizeof(memMonitor));
            if (memMonitorLen > 0 && memMonitor[0] == '1') {
                memory_thread = std::thread([this]() noexcept {
                    RunOwnedBoundary(m_failure, "capture-memory-logger-thread", [&] {
                    while (!exit_flag) {
                        PROCESS_MEMORY_COUNTERS_EX pmc{};
                        if (GetProcessMemoryInfo(GetCurrentProcess(),
                                                  reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&pmc),
                                                  sizeof(pmc))) {
                            const auto wsMB    = pmc.WorkingSetSize / (1024 * 1024);
                            const auto privMB  = pmc.PrivateUsage   / (1024 * 1024);
                            std::ostringstream oss;
                            oss << "MEM: WS=" << wsMB << " MB, Private=" << privMB << " MB";
                            Log(oss.str());
                        }
                        for (int i = 0; i < 10 && !exit_flag; ++i) {
                            std::this_thread::sleep_for(std::chrono::milliseconds(100));
                        }
                    }
                    }, [this](bool completed) noexcept {
                        if (!completed) { exit_flag.store(true); queue_cv.notify_all(); }
                    });
                });
            }
            threads_started.store(true, std::memory_order_release);
        }

        void ProcessQueue() {
            auto due = std::chrono::steady_clock::now() + std::chrono::seconds(1);
            int64_t dueQpc = stop_diagnostic_qpc() + stop_diagnostic_frequency();
            while (true) {
                std::string entry;
                {
                    std::unique_lock<OwnedSettlementMutex> lock(queue_mutex);
                    queue_cv.wait_until(lock, due, [this]() { return exit_flag || !message_queue.empty(); });
                    if (exit_flag && message_queue.empty()) {
                        break;
                    }
                    if (!message_queue.empty()) {
                        entry = std::move(message_queue.front());
                        message_queue.pop();
                    }
                }
                const auto now = std::chrono::steady_clock::now();
                if (!exit_flag && now >= due) {
                    ObserveStopDiagnostics(dueQpc, stop_diagnostic_qpc());
                    const auto intervals = 1 + std::chrono::duration_cast<std::chrono::seconds>(now - due).count();
                    due += std::chrono::seconds(intervals);
                    dueQpc += intervals * stop_diagnostic_frequency();
                }
                if (!entry.empty()) WriteEntry(entry);
            }
        }

        void ObserveStopDiagnostics(int64_t dueQpc, int64_t observedQpc) {
            std::vector<std::shared_ptr<StopDiagnosticObserver>> ready;
            {
                std::lock_guard lock(observer_mutex);
                for (const auto& observer : observers)
                    if (auto owner = observer.lock()) ready.push_back(std::move(owner));
                observers.erase(std::remove_if(observers.begin(), observers.end(),
                    [](const auto& observer) { return observer.expired(); }), observers.end());
            }
            for (const auto& observer : ready) observer->ObserveStopHeartbeat(dueQpc, observedQpc);
        }

        void WriteEntry(const std::string& entry) {
            try {
                if (entry.rfind("[StopDiagnostic] event=", 0) == 0) {
                    std::lock_guard lock(stopDiagnosticStderrMutex);
                    if (std::fwrite(entry.data(), 1, entry.size(), stderr) != entry.size() || std::fflush(stderr) != 0)
                        throw std::runtime_error("StopDiagnostic stderr transport failed");
                }
                std::filesystem::path logPath;
                {
                    std::lock_guard<std::mutex> lock(m_path_mutex);
                    logPath = m_log_path;
                }
                std::error_code ec;
                if (std::filesystem::exists(logPath, ec)) {
                    auto file_size = std::filesystem::file_size(logPath, ec);
                    if (file_size + entry.size() > m_max_log_size.load(std::memory_order_relaxed)) {
                        std::ifstream in_file(logPath, std::ios::binary);
                        if (in_file) {
                            std::filesystem::path temp_path = logPath;
                            temp_path += ".tmp";
                            std::ofstream out_file(temp_path, std::ios::binary);
                            // Keep 70% of the max size
                            size_t keep_size = static_cast<size_t>(m_max_log_size.load(std::memory_order_relaxed) * 0.7);
                            if (file_size > keep_size) {
                                in_file.seekg(file_size - keep_size);
                                std::string discard;
                                std::getline(in_file, discard);
                            }
                            out_file << in_file.rdbuf();
                            out_file.close();
                            in_file.close();
                            std::filesystem::rename(temp_path, logPath, ec);
                        } else {
                            std::ofstream new_file(logPath, std::ios::trunc);
                            new_file << entry;
                            if (entry.rfind("[StopDiagnostic] event=", 0) == 0 && !new_file)
                                throw std::runtime_error("StopDiagnostic file transport failed");
                            return;
                        }
                    }
                }
                std::ofstream log_file(logPath, std::ios::app);
                log_file << entry;
                if (entry.rfind("[StopDiagnostic] event=", 0) == 0 && !log_file)
                    throw std::runtime_error("StopDiagnostic file transport failed");
            } catch (...) {
                m_failure.Retain(-1, std::current_exception());
                WriteOwnedBoundaryFailure("capture-log-write", m_failure.Code());
            }
        }

        std::queue<std::string> message_queue;
        std::mutex observer_mutex;
        std::vector<std::weak_ptr<StopDiagnosticObserver>> observers;
        OwnedSettlementMutex queue_mutex;
        RetainedOwnerFailure m_failure;
        std::condition_variable_any queue_cv;
        std::mutex start_mutex;
        std::atomic<bool> threads_started{false};
        std::thread logging_thread;
        std::thread memory_thread;
        std::atomic<bool> exit_flag;
        std::atomic<bool> m_enabled;
        std::atomic<size_t> m_max_log_size;
        std::mutex m_path_mutex;
        std::filesystem::path m_log_path{ log_filename };
    };

    static AsyncLogger asyncLogger;
}

void log_debug(const std::string& message) noexcept {
    RunOwnedBoundary(asyncLogger.Failure(), "capture-log", [&] { asyncLogger.Log(message); }, OwnedBoundaryCompletion{});
}

RetainedOwnerFailure& stop_diagnostic_failure() noexcept { return asyncLogger.Failure(); }

int64_t stop_diagnostic_qpc() noexcept {
    LARGE_INTEGER value{};
    if (!QueryPerformanceCounter(&value)) {
        stop_diagnostic_failure().Retain(E_FAIL);
        WriteOwnedBoundaryFailure("capture-stop-qpc", E_FAIL);
    }
    return value.QuadPart;
}

int64_t stop_diagnostic_frequency() noexcept {
    static const int64_t frequency = []() noexcept {
        LARGE_INTEGER value{};
        RunOwnedBoundary(stop_diagnostic_failure(), "capture-stop-frequency", [&] {
            if (!QueryPerformanceFrequency(&value) || value.QuadPart <= 0) {
                value.QuadPart = 0;
                stop_diagnostic_failure().Retain(E_FAIL);
                WriteOwnedBoundaryFailure("capture-stop-frequency", E_FAIL);
            }
        }, OwnedBoundaryCompletion{});
        return value.QuadPart;
    }();
    return frequency;
}

void write_stop_diagnostic(const std::string& record) { asyncLogger.LogDiagnostic(record); }

void register_stop_diagnostic_observer(const std::shared_ptr<StopDiagnosticObserver>& observer) noexcept {
    stop_diagnostic_boundary([&] { asyncLogger.RegisterStopObserver(observer); });
}

StopPublisherSnapshot StopPublisherProgress::Snapshot() const noexcept {
    StopPublisherSnapshot snapshot;
    const auto before = revision.load(std::memory_order_seq_cst);
    if (before % 2 != 0) return snapshot;
    snapshot.tid = tid.load();
    snapshot.call = call.load();
    snapshot.operation = operation.load();
    snapshot.startQpc = startQpc.load();
    snapshot.completedCall = completedCall.load();
    snapshot.completedOperation = completedOperation.load();
    snapshot.completedStartQpc = completedStartQpc.load();
    snapshot.completedEndQpc = completedEndQpc.load();
    snapshot.outcome = outcome.load();
    snapshot.completedPhase = completedPhase.load();
    snapshot.available = before == revision.load(std::memory_order_seq_cst);
    return snapshot;
}

StopPublisherContext::StopPublisherContext(StopPublisherProgress& progress, uint64_t call) noexcept
    : previous(stopPublisherProgress), previousCall(stopPublisherCall) {
    stopPublisherProgress = &progress;
    stopPublisherCall = call;
}

StopPublisherContext::~StopPublisherContext() {
    stopPublisherProgress = previous;
    stopPublisherCall = previousCall;
}

StopPublisherCall::StopPublisherCall(const char* name) noexcept
    : progress(stopPublisherProgress), call(stopPublisherCall), operation(name),
      previousOperation("idle"), previousStart(0), start(stop_diagnostic_qpc()) {
    if (!progress) return;
    previousOperation = progress->operation.load();
    previousStart = progress->startQpc.load();
    progress->revision.fetch_add(1);
    progress->tid.store(GetCurrentThreadId());
    progress->call.store(call);
    progress->operation.store(operation);
    progress->startQpc.store(start);
    progress->revision.fetch_add(1);
}

void StopPublisherCall::Finish(const char* phase, int32_t result) noexcept {
    if (!progress || finished) return;
    finished = true;
    progress->revision.fetch_add(1);
    progress->completedCall.store(call);
    progress->completedOperation.store(operation);
    progress->completedStartQpc.store(start);
    progress->completedEndQpc.store(stop_diagnostic_qpc());
    progress->outcome.store(result);
    progress->completedPhase.store(phase);
    progress->operation.store(previousOperation);
    progress->startQpc.store(previousStart);
    progress->revision.fetch_add(1);
}

void StopPublisherCall::Complete(int32_t outcome) noexcept { Finish("complete", outcome); }
StopPublisherCall::~StopPublisherCall() { Finish("exception", E_UNEXPECTED); }

void log_debug_sync(const std::string& message) noexcept {
    RunOwnedBoundary(asyncLogger.Failure(), "capture-log-sync", [&] { asyncLogger.LogSync(message); }, OwnedBoundaryCompletion{});
}

bool logger_enabled() noexcept {
    return asyncLogger.IsEnabled();
}

void set_logger_enabled(bool enabled) {
    asyncLogger.SetEnabled(enabled);
}

void set_logger_max_size(size_t max_size_mb) {
    asyncLogger.SetMaxSize(max_size_mb);
}

void set_logger_path(const std::string& utf8_path) {
    asyncLogger.SetPath(utf8_path);
}

static size_t CopyDebugPrintAnsi(const EXCEPTION_RECORD* record, char* output) noexcept {
    size_t copied = 0;
    __try {
        const auto* input = reinterpret_cast<const char*>(record->ExceptionInformation[1]);
        const size_t bound = (std::min)(size_t{512}, static_cast<size_t>(record->ExceptionInformation[0]));
        while (copied < bound && input[copied]) { output[copied] = input[copied]; ++copied; }
    } __except (EXCEPTION_EXECUTE_HANDLER) { copied = 0; }
    return copied;
}

static size_t CopyDebugPrintWide(const EXCEPTION_RECORD* record, wchar_t* output) noexcept {
    size_t copied = 0;
    __try {
        const auto* input = reinterpret_cast<const wchar_t*>(record->ExceptionInformation[1]);
        const size_t bound = (std::min)(size_t{512}, static_cast<size_t>(record->ExceptionInformation[0]));
        while (copied < bound && input[copied]) { output[copied] = input[copied]; ++copied; }
    } __except (EXCEPTION_EXECUTE_HANDLER) { copied = 0; }
    return copied;
}

static LONG CALLBACK TopLevelSEH(PEXCEPTION_POINTERS pInfo) {
    static std::atomic<uint64_t> debugPrintCount{0};
    RunOwnedBoundary(asyncLogger.Failure(), "capture-seh-diagnostic", [&] {
        if (!pInfo || !pInfo->ExceptionRecord) return;
        const auto* record = pInfo->ExceptionRecord;
        const DWORD code = record->ExceptionCode;
        if (code == 0xE06D7363 || code == 0x406D1388) return;
        if ((code == 0x40010006 || code == 0x4001000A) && record->NumberParameters >= 2) {
            const uint64_t count = debugPrintCount.fetch_add(1);
            if (count >= 64) {
                if (count == 64) log_debug("debug-print-exception suppressed count=1 limit=64");
                return;
            }
            char text[2049]{};
            size_t size = 0;
            if (code == 0x40010006) {
                size = CopyDebugPrintAnsi(record, text);
            } else {
                wchar_t wide[513]{};
                const size_t length = CopyDebugPrintWide(record, wide);
                if (length) size = static_cast<size_t>(WideCharToMultiByte(CP_UTF8, 0, wide,
                    static_cast<int>(length), text, 2048, nullptr, nullptr));
            }
            std::ostringstream line;
            line << "debug-print-exception code=0x" << std::hex << code
                 << " text=\"" << std::string(text, size) << "\"";
            log_debug(line.str());
            return;
        }
        PVOID addr = record->ExceptionAddress;
        HMODULE hMod = nullptr;
        char modName[MAX_PATH] = "?";
        if (GetModuleHandleExA(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                reinterpret_cast<LPCSTR>(addr), &hMod) && hMod) GetModuleFileNameA(hMod, modName, MAX_PATH);
        std::ostringstream line;
        line << "first-chance SEH exception. Code=" << std::hex << code << " at " << addr << " in " << modName;
        log_debug(line.str());
    }, OwnedBoundaryCompletion{});
    return EXCEPTION_CONTINUE_SEARCH;
}

// -------------------- Terminate / abort diagnostics --------------------

static void TerminateLogger() noexcept {
    RunOwnedBoundary(asyncLogger.Failure(), "capture-terminate-diagnostic", [&] {
        const auto cause = std::current_exception();
        if (cause) asyncLogger.Failure().Retain(-1, cause);
        WriteOwnedBoundaryFailure("capture-terminate", -1);
    }, OwnedBoundaryCompletion{});
    abort();
}

static void SignalAbortHandler(int signo) {
    RunOwnedBoundary(asyncLogger.Failure(), "capture-abort-signal", [&] {
    log_debug(std::string("Process received signal ") + std::to_string(signo));
    std::this_thread::sleep_for(std::chrono::milliseconds(100));
    std::signal(SIGABRT, SIG_DFL);
    raise(SIGABRT);

    }, OwnedBoundaryCompletion{});
}

void InstallCaptureExceptionDiagnostics() {
    static std::once_flag installed;
    std::call_once(installed, [] {
        AddVectoredExceptionHandler(1, TopLevelSEH);
        std::set_terminate(TerminateLogger);
        std::signal(SIGABRT, SignalAbortHandler);
    });
}

void log_retirement_stage(const char* stage, const char* phase, uint64_t captureIdentity,
    uint64_t runtimeIdentity, uint32_t branch, long hresult, size_t queued, size_t active, const char* eventMode) noexcept {
    LARGE_INTEGER qpc{};
    QueryPerformanceCounter(&qpc);
    std::lock_guard<std::mutex> lock(stopDiagnosticStderrMutex);
    char record[768]{};
    std::snprintf(record, sizeof(record), "[NativeStopStage] stage=%s phase=%s qpc=%lld pid=%lu tid=%lu capture=%llu runtime=%llu branch=%u hr=0x%08lX queued=%zu active=%zu eventMode=%s\n",
        stage, phase, qpc.QuadPart, GetCurrentProcessId(), GetCurrentThreadId(),
        static_cast<unsigned long long>(captureIdentity), static_cast<unsigned long long>(runtimeIdentity),
        branch, static_cast<unsigned long>(hresult), queued, active, eventMode);
    fprintf(stderr, "%s", record);
    fflush(stderr);
}
