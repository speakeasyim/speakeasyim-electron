#include "CaptureDeviceLoss.h"
#include "debug_log.h"
#include <dxgi.h>
#include <chrono>
#include <cstring>
#include <iomanip>
#include <sstream>
#include <stdexcept>

CaptureDeviceLoss::CaptureDeviceLoss(winrt::com_ptr<ID3D11Device> device, uint64_t captureIdentity,
    std::function<void(const CaptureDeviceLossOutcome&)> onLost)
    : device(std::move(device)), captureIdentity(captureIdentity), onLost(std::move(onLost)) {
    if (!this->device || !this->onLost) throw std::invalid_argument("Capture device-loss owner is required");
    auto dxgiDevice = this->device.as<IDXGIDevice>();
    winrt::com_ptr<IDXGIAdapter> adapter;
    winrt::check_hresult(dxgiDevice->GetAdapter(adapter.put()));
    DXGI_ADAPTER_DESC desc{};
    winrt::check_hresult(adapter->GetDesc(&desc));
    adapterLuid = desc.AdapterLuid;
}

bool CaptureDeviceLoss::Check(const char* stage, HRESULT operationHr) noexcept {
    const HRESULT removedReason = device->GetDeviceRemovedReason();
    const bool detected = removedReason != S_OK || operationHr == DXGI_ERROR_DEVICE_REMOVED ||
        operationHr == DXGI_ERROR_DEVICE_HUNG || operationHr == DXGI_ERROR_DEVICE_RESET ||
        operationHr == DXGI_ERROR_DRIVER_INTERNAL_ERROR;
    if (!detected && !Lost()) return false;
    size_t index = 0;
    while (index < stages.size() && std::strcmp(stage, stages[index]) != 0) ++index;
    if (index < detections.size()) detections[index].fetch_add(1, std::memory_order_relaxed);
    if (Lost()) return true;
    const CaptureDeviceLossOutcome candidate{stage, operationHr, removedReason,
        static_cast<uint64_t>(std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count()), captureIdentity};
    {
        std::lock_guard lock(mutex);
        if (outcome) return true;
        outcome = candidate;
        lost.store(true, std::memory_order_release);
    }
    std::ostringstream line;
    line << "capture-device-lost identity=" << captureIdentity << " stage=" << stage
        << " operationHr=0x" << std::uppercase << std::hex << std::setw(8) << std::setfill('0')
        << static_cast<uint32_t>(operationHr) << " removedReason=0x" << std::setw(8)
        << static_cast<uint32_t>(removedReason) << " adapterLuid=" << std::setw(8)
        << static_cast<uint32_t>(adapterLuid.HighPart) << ":" << std::setw(8) << adapterLuid.LowPart
        << std::dec << " occurredAtMs=" << candidate.occurredAtMs;
    log_debug_sync(line.str());
    onLost(candidate);
    return true;
}

std::optional<CaptureDeviceLossOutcome> CaptureDeviceLoss::Outcome() const noexcept {
    std::lock_guard lock(mutex);
    return outcome;
}

bool CaptureDeviceLoss::Lost() const noexcept { return lost.load(std::memory_order_acquire); }

std::string CaptureDeviceLoss::Diagnostics() const {
    std::string result;
    for (size_t i = 0; i < detections.size(); ++i) {
        result += std::string(stages[i]) + "=" +
            std::to_string(detections[i].load(std::memory_order_relaxed)) + " ";
    }
    return result;
}
