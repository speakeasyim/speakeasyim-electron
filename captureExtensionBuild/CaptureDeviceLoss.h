#pragma once
#include <d3d11.h>
#include <winrt/base.h>
#include <array>
#include <atomic>
#include <cstdint>
#include <functional>
#include <mutex>
#include <optional>
#include <string>

struct CaptureDeviceLossOutcome {
    const char* stage;
    HRESULT operationHr;
    HRESULT removedReason;
    uint64_t occurredAtMs;
    uint64_t captureIdentity;
};

class CaptureDeviceLoss final {
public:
    CaptureDeviceLoss(winrt::com_ptr<ID3D11Device> device, uint64_t captureIdentity,
        std::function<void(const CaptureDeviceLossOutcome&)> onLost);
    bool Check(const char* stage, HRESULT operationHr) noexcept;
    std::optional<CaptureDeviceLossOutcome> Outcome() const noexcept;
    bool Lost() const noexcept;
    std::string Diagnostics() const;
private:
    static constexpr std::array<const char*, 9> stages{
        "wgc-callback-silence", "wgc-recovery", "wgc-frame", "wgc-create",
        "wgc-submit", "convert", "encoder-submit", "encoder-event", "retirement-gpu-wait"};
    winrt::com_ptr<ID3D11Device> device;
    uint64_t captureIdentity;
    std::function<void(const CaptureDeviceLossOutcome&)> onLost;
    LUID adapterLuid{};
    mutable std::mutex mutex;
    std::optional<CaptureDeviceLossOutcome> outcome;
    std::atomic<bool> lost{false};
    std::array<std::atomic<uint64_t>, stages.size()> detections{};
};
