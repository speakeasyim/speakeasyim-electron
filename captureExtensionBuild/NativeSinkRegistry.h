#pragma once

#include "speakeasy_native_sink_abi.h"

#include <memory>
#include <cstdint>
#include <functional>

namespace NativeSinkRegistry {

class Publisher {
public:
    virtual ~Publisher() = default;
    virtual void FenceOutputPublication() = 0;
    virtual void JoinOutputPublication() = 0;
};

struct Registration;

struct DiagnosticSnapshot {
    uint64_t identity = 0;
    int64_t observedQpc = 0;
    int64_t closeQpc = 0;
    bool available = false;
    bool accepting = false;
    bool joined = false;
    size_t active = 0;
};

DiagnosticSnapshot ObserveRegistration(const std::shared_ptr<Registration>& registration);

class Publication final {
public:
    Publication() = default;
    Publication(const Publication&) = delete;
    Publication& operator=(const Publication&) = delete;
    Publication(Publication&& other) noexcept;
    ~Publication();
    explicit operator bool() const noexcept { return static_cast<bool>(m_registration); }
    const SpeakeasyNativeSink* operator->() const noexcept;
private:
    friend Publication Admit(const std::shared_ptr<Registration>& registration);
    explicit Publication(std::shared_ptr<Registration> registration);
    std::shared_ptr<Registration> m_registration;
};

void Attach(const SpeakeasyNativeSink& sink);
std::shared_ptr<Registration> CurrentRegistration();
bool OfferPublisherOutput(const std::shared_ptr<Registration>& registration, const std::shared_ptr<Publisher>& publisher,
    const std::function<void(const DiagnosticSnapshot&)>& offer);
Publication Admit(const std::shared_ptr<Registration>& registration);
std::shared_ptr<Registration> BeginDetach();
void AwaitDetach(const std::shared_ptr<Registration>& registration);
void Detach();
bool IsAttached();

}
