#include "NativeSinkRegistry.h"
#include "debug_log.h"

#include <condition_variable>
#include <cstddef>
#include <mutex>
#include <stdexcept>
#include <utility>
#include <vector>

namespace NativeSinkRegistry {

struct Registration {
    explicit Registration(const SpeakeasyNativeSink& sink) : sink(sink) {}
    const SpeakeasyNativeSink sink;
    std::mutex mutex;
    std::mutex settlementMutex;
    std::condition_variable settled;
    bool accepting = true;
    int64_t closeQpc = 0;
    bool joined = false;
    size_t active = 0;
    std::vector<std::weak_ptr<Publisher>> publishers;
};

namespace {
std::mutex g_sinkMutex;
std::shared_ptr<Registration> g_sink;

DiagnosticSnapshot SnapshotLocked(const Registration& registration) noexcept {
    return {reinterpret_cast<uint64_t>(&registration), stop_diagnostic_qpc(), registration.closeQpc,
        true, registration.accepting, registration.joined, registration.active};
}

void EmitRegistrationDiagnostic(const char* event, const char* phase, const DiagnosticSnapshot& snapshot,
    uint64_t publisher = 0, int64_t startQpc = 0) noexcept {
    const auto endQpc = stop_diagnostic_qpc();
    emit_stop_diagnostic("[StopDiagnostic] event=%s pid=%lu registration=%llu qpc=%lld observedQpc=%lld closeQpc=%lld accepting=%u active=%zu joined=%u publisher=%llu phase=%s operation=detach start=%lld end=%lld duration=%lld outcome=observed",
        event, GetCurrentProcessId(), snapshot.identity, endQpc, snapshot.observedQpc, snapshot.closeQpc,
        static_cast<unsigned>(snapshot.accepting), snapshot.active, static_cast<unsigned>(snapshot.joined),
        publisher, phase, startQpc, endQpc, startQpc ? endQpc - startQpc : int64_t{0});
}
}

DiagnosticSnapshot ObserveRegistration(const std::shared_ptr<Registration>& registration) {
    if (!registration) return {};
    std::lock_guard lock(registration->mutex);
    return SnapshotLocked(*registration);
}

Publication::Publication(std::shared_ptr<Registration> registration) : m_registration(std::move(registration)) {}
Publication::Publication(Publication&& other) noexcept : m_registration(std::move(other.m_registration)) {}
Publication::~Publication() {
    if (!m_registration) return;
    {
        std::lock_guard<std::mutex> lock(m_registration->mutex);
        --m_registration->active;
    }
    m_registration->settled.notify_all();
}
const SpeakeasyNativeSink* Publication::operator->() const noexcept { return &m_registration->sink; }

void Attach(const SpeakeasyNativeSink& sink) {
    auto registration = std::make_shared<Registration>(sink);
    std::lock_guard<std::mutex> lock(g_sinkMutex);
    if (g_sink) {
        std::lock_guard<std::mutex> previousLock(g_sink->mutex);
        if (!g_sink->joined) throw std::logic_error("native sink replacement requires completed retirement");
    }
    g_sink = std::move(registration);
}

std::shared_ptr<Registration> CurrentRegistration() {
    std::lock_guard<std::mutex> lock(g_sinkMutex);
    return g_sink;
}

bool OfferPublisherOutput(const std::shared_ptr<Registration>& registration, const std::shared_ptr<Publisher>& publisher,
    const std::function<void(const DiagnosticSnapshot&)>& offer) {
    if (!registration) throw std::logic_error("native publisher requires its sink registration");
    std::lock_guard<std::mutex> lock(registration->mutex);
    if (registration->accepting) {
        bool registered = false;
        for (auto entry = registration->publishers.begin(); entry != registration->publishers.end();) {
            if (auto owner = entry->lock()) {
                if (owner == publisher) registered = true;
                ++entry;
            } else {
                entry = registration->publishers.erase(entry);
            }
        }
        if (!registered) registration->publishers.emplace_back(publisher);
    }
    offer(SnapshotLocked(*registration));
    return registration->accepting;
}

Publication Admit(const std::shared_ptr<Registration>& registration) {
    if (!registration) return {};
    std::lock_guard<std::mutex> lock(registration->mutex);
    if (!registration->accepting) return {};
    ++registration->active;
    return Publication(registration);
}

std::shared_ptr<Registration> BeginDetach() {
    auto registration = CurrentRegistration();
    if (!registration) return {};
    std::vector<std::shared_ptr<Publisher>> publishers;
    DiagnosticSnapshot snapshot;
    {
        std::lock_guard<std::mutex> lock(registration->mutex);
        registration->accepting = false;
        if (registration->closeQpc == 0) registration->closeQpc = stop_diagnostic_qpc();
        snapshot = SnapshotLocked(*registration);
        for (const auto& publisher : registration->publishers) {
            if (auto owner = publisher.lock()) publishers.push_back(std::move(owner));
        }
    }
    EmitRegistrationDiagnostic("registration-close", "complete", snapshot);
    for (const auto& publisher : publishers) {
        const auto startQpc = stop_diagnostic_qpc();
        EmitRegistrationDiagnostic("publisher-fence", "pending", snapshot, reinterpret_cast<uint64_t>(publisher.get()), startQpc);
        try {
            publisher->FenceOutputPublication();
        } catch (...) {
            EmitRegistrationDiagnostic("publisher-fence", "exception", snapshot, reinterpret_cast<uint64_t>(publisher.get()), startQpc);
            throw;
        }
        EmitRegistrationDiagnostic("publisher-fence", "complete", snapshot, reinterpret_cast<uint64_t>(publisher.get()), startQpc);
    }
    return registration;
}

void AwaitDetach(const std::shared_ptr<Registration>& registration) {
    if (!registration) return;
    std::unique_lock<std::mutex> settlementLock(registration->settlementMutex);
    std::vector<std::shared_ptr<Publisher>> publishers;
    DiagnosticSnapshot snapshot;
    {
        std::lock_guard<std::mutex> lock(registration->mutex);
        if (registration->joined) return;
        if (registration->accepting) throw std::logic_error("native sink settlement requires fenced admission");
        snapshot = SnapshotLocked(*registration);
        for (const auto& publisher : registration->publishers) {
            if (auto owner = publisher.lock()) publishers.push_back(std::move(owner));
        }
    }
    const auto startQpc = stop_diagnostic_qpc();
    EmitRegistrationDiagnostic("settle", "pending", snapshot, 0, startQpc);
    try {
        for (const auto& publisher : publishers) publisher->JoinOutputPublication();
    } catch (...) {
        EmitRegistrationDiagnostic("settle", "exception", snapshot, 0, startQpc);
        throw;
    }
    std::unique_lock<std::mutex> lock(registration->mutex);
    registration->settled.wait(lock, [&] { return registration->active == 0; });
    registration->joined = true;
    snapshot = SnapshotLocked(*registration);
    lock.unlock();
    EmitRegistrationDiagnostic("settle", "complete", snapshot, 0, startQpc);
}

void Detach() { AwaitDetach(BeginDetach()); }

bool IsAttached() {
    auto registration = CurrentRegistration();
    if (!registration) return false;
    std::lock_guard<std::mutex> lock(registration->mutex);
    return registration->accepting;
}

}
