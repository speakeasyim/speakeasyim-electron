#include "VideoEncoderSelection.h"
#include <mfapi.h>
#include <mferror.h>
#include <strmif.h>
#include <codecapi.h>
#include <wmcodecdsp.h>
#include <atlstr.h>
#include <algorithm>
#include <cctype>
#include <cmath>
#include <limits>
#include <string>
#include "../util.h"
#include "../debug_log.h"
#include "MediaFoundationDiagnostics.h"

namespace mediaSession {
namespace encoderSelection {

std::string GetActivateFriendlyName(IMFActivate* activate) {
    if (!activate) {
        return "Unknown Encoder";
    }

    LPWSTR friendlyName = nullptr;
    const HRESULT hrName = activate->GetAllocatedString(MFT_FRIENDLY_NAME_Attribute, &friendlyName, nullptr);
    std::string friendlyNameA = (SUCCEEDED(hrName) && friendlyName) ? CW2A(friendlyName) : "Unknown Encoder";
    if (friendlyName) {
        CoTaskMemFree(friendlyName);
    }
    return friendlyNameA;
}

HRESULT SelectSoftwareVideoEncoderActivate(
    winrt::com_ptr<IMFActivate>& activate,
    std::string& friendlyName) {
    activate = nullptr;
    friendlyName.clear();

    IMFActivate** ppActivates = nullptr;
    UINT32 count = 0;
    MFT_REGISTER_TYPE_INFO infoOutput = {};
    infoOutput.guidMajorType = MFMediaType_Video;
    infoOutput.guidSubtype = MFVideoFormat_H264;

    const HRESULT enumHr = MFTEnumEx(
        MFT_CATEGORY_VIDEO_ENCODER,
        MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_LOCALMFT | MFT_ENUM_FLAG_SORTANDFILTER,
        nullptr,
        &infoOutput,
        &ppActivates,
        &count
    );

    log_debug(
        "Topology branch software selection: MFTEnumEx HR=" + util::to_hex_string(enumHr) +
        " count=" + std::to_string(count)
    );

    if (FAILED(enumHr)) {
        return enumHr;
    }
    if (count == 0 || !ppActivates) {
        return MF_E_TOPO_CODEC_NOT_FOUND;
    }

    int bestSpecific = -1;
    int bestGeneric = -1;
    int bestAny = -1;
    std::string bestSpecificName;
    std::string bestGenericName;
    std::string bestAnyName;

    for (UINT32 i = 0; i < count; ++i) {
        IMFActivate* candidate = ppActivates[i];
        if (!candidate) {
            continue;
        }

        const std::string candidateName = GetActivateFriendlyName(candidate);
        UINT32 d3d11Aware = FALSE;
        const bool isD3D11Aware =
            SUCCEEDED(candidate->GetUINT32(MF_SA_D3D11_AWARE, &d3d11Aware)) && d3d11Aware;

        log_debug(
            "Topology branch software candidate " + std::to_string(i) +
            ": '" + candidateName + "' | D3D11 Aware: " + (isD3D11Aware ? "Yes" : "No")
        );

        if (bestAny < 0) {
            bestAny = static_cast<int>(i);
            bestAnyName = candidateName;
        }

        if (isD3D11Aware) {
            continue;
        }

        if (bestGeneric < 0) {
            bestGeneric = static_cast<int>(i);
            bestGenericName = candidateName;
        }

        if (candidateName.find("Microsoft H.264") != std::string::npos ||
            candidateName.find("H264 Encoder MFT") != std::string::npos) {
            bestSpecific = static_cast<int>(i);
            bestSpecificName = candidateName;
            break;
        }
    }

    int selectedIndex = bestSpecific;
    std::string selectedName = bestSpecificName;
    if (selectedIndex < 0) {
        selectedIndex = bestGeneric;
        selectedName = bestGenericName;
    }
    if (selectedIndex < 0) {
        selectedIndex = bestAny;
        selectedName = bestAnyName;
    }

    HRESULT result = MF_E_TOPO_CODEC_NOT_FOUND;
    if (selectedIndex >= 0) {
        activate.copy_from(ppActivates[selectedIndex]);
        friendlyName = selectedName;
        log_debug(
            "Topology branch software selection picked '" + friendlyName +
            "' (index " + std::to_string(selectedIndex) + ")."
        );
        result = S_OK;
    }

    for (UINT32 i = 0; i < count; ++i) {
        if (ppActivates[i]) {
            ppActivates[i]->Release();
        }
    }
    CoTaskMemFree(ppActivates);
    return result;
}

HRESULT SelectNamedVideoEncoderActivate(
    ID3D11Device* d3dDevice,
    const std::string& friendlyName,
    winrt::com_ptr<IMFActivate>& activate,
    bool skipAdapterBoundHardwareEnumeration) {
    activate = nullptr;
    if (friendlyName.empty()) {
        return MF_E_TOPO_CODEC_NOT_FOUND;
    }

    IMFActivate** ppActivates = nullptr;
    UINT32 count = 0;
    MFT_REGISTER_TYPE_INFO infoOutput = {};
    infoOutput.guidMajorType = MFMediaType_Video;
    infoOutput.guidSubtype = MFVideoFormat_H264;

    auto releaseActivates = [&]() {
        if (!ppActivates) {
            return;
        }
        for (UINT32 i = 0; i < count; ++i) {
            if (ppActivates[i]) {
                ppActivates[i]->Release();
            }
        }
        CoTaskMemFree(ppActivates);
        ppActivates = nullptr;
        count = 0;
    };

    auto findMatchingActivate = [&](const std::string& stage) -> HRESULT {
        for (UINT32 i = 0; i < count; ++i) {
            IMFActivate* candidate = ppActivates[i];
            if (!candidate) {
                continue;
            }
            const std::string candidateName = GetActivateFriendlyName(candidate);
            if (candidateName == friendlyName) {
                activate.copy_from(candidate);
                log_debug(
                    stage + ": picked '" + candidateName +
                    "' (index " + std::to_string(i) + ")."
                );
                return S_OK;
            }
        }
        return MF_E_TOPO_CODEC_NOT_FOUND;
    };

    const UINT32 hardwareFlags =
        MFT_ENUM_FLAG_ASYNCMFT |
        MFT_ENUM_FLAG_LOCALMFT |
        MFT_ENUM_FLAG_SORTANDFILTER |
        MFT_ENUM_FLAG_HARDWARE;

    LUID adapterLuid = {};
    std::string adapterDescription;
    if (!skipAdapterBoundHardwareEnumeration &&
        d3dDevice &&
        mfdiag::TryGetD3DDeviceAdapterInfo(d3dDevice, &adapterLuid, &adapterDescription)) {
        winrt::com_ptr<IMFAttributes> enumAttributes;
        HRESULT createHr = MFCreateAttributes(enumAttributes.put(), 1);
        if (SUCCEEDED(createHr) && enumAttributes) {
            const HRESULT setHr = enumAttributes->SetBlob(
                MFT_ENUM_ADAPTER_LUID,
                reinterpret_cast<const UINT8*>(&adapterLuid),
                sizeof(adapterLuid)
            );
            if (SUCCEEDED(setHr)) {
                const HRESULT enumHr = MFTEnum2(
                    MFT_CATEGORY_VIDEO_ENCODER,
                    hardwareFlags,
                    nullptr,
                    &infoOutput,
                    enumAttributes.get(),
                    &ppActivates,
                    &count
                );
                log_debug(
                    "Topology branch named selection: MFTEnum2(adapter-luid) HR=" +
                    util::to_hex_string(enumHr) +
                    " count=" + std::to_string(count) +
                    " adapter=" + adapterDescription
                );
                if (SUCCEEDED(enumHr) && count > 0) {
                    const HRESULT matchHr = findMatchingActivate("Topology branch named hardware selection");
                    if (SUCCEEDED(matchHr)) {
                        releaseActivates();
                        return S_OK;
                    }
                }
                releaseActivates();
            }
        }
    } else if (skipAdapterBoundHardwareEnumeration) {
        log_debug(
            "Named video encoder selection: skipping adapter-bound MFTEnum2 for '" +
            friendlyName + "'."
        );
    }

    HRESULT enumHr = MFTEnumEx(
        MFT_CATEGORY_VIDEO_ENCODER,
        hardwareFlags,
        nullptr,
        &infoOutput,
        &ppActivates,
        &count
    );
    log_debug(
        "Topology branch named selection: MFTEnumEx(hardware) HR=" +
        util::to_hex_string(enumHr) +
        " count=" + std::to_string(count)
    );
    if (SUCCEEDED(enumHr) && count > 0) {
        const HRESULT matchHr = findMatchingActivate("Topology branch named hardware fallback");
        if (SUCCEEDED(matchHr)) {
            releaseActivates();
            return S_OK;
        }
    }
    releaseActivates();

    enumHr = MFTEnumEx(
        MFT_CATEGORY_VIDEO_ENCODER,
        MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_LOCALMFT | MFT_ENUM_FLAG_SORTANDFILTER,
        nullptr,
        &infoOutput,
        &ppActivates,
        &count
    );
    log_debug(
        "Topology branch named selection: MFTEnumEx(software) HR=" +
        util::to_hex_string(enumHr) +
        " count=" + std::to_string(count)
    );
    if (SUCCEEDED(enumHr) && count > 0) {
        const HRESULT matchHr = findMatchingActivate("Topology branch named software fallback");
        if (SUCCEEDED(matchHr)) {
            releaseActivates();
            return S_OK;
        }
    }
    releaseActivates();

    return MF_E_TOPO_CODEC_NOT_FOUND;
}

HRESULT SelectPrimaryVideoEncoder(
    const PrimaryEncoderSelectionParams& params,
    PrimaryEncoderSelectionResult& result) {
    IMFActivate** ppActivates = nullptr;
    UINT32 count = 0;
    MFT_REGISTER_TYPE_INFO infoOutput{MFMediaType_Video, MFVideoFormat_H264};
    bool foundMFT = false;
    HRESULT hr = S_OK;
    result.friendlyName = params.previousVideoEncoderFriendlyName;
    auto enumerateHardwareVideoEncoders = [&](const std::string& passLabel, bool adapterBoundOnly) -> HRESULT {
        LUID adapterLuid = {};
        std::string adapterDescription;
        const UINT32 flags =
            MFT_ENUM_FLAG_ASYNCMFT |
            MFT_ENUM_FLAG_LOCALMFT |
            MFT_ENUM_FLAG_SORTANDFILTER |
            MFT_ENUM_FLAG_HARDWARE;

        if (mfdiag::TryGetD3DDeviceAdapterInfo(params.d3dDevice, &adapterLuid, &adapterDescription)) {
            log_debug(passLabel + ": trying MFTEnum2 on D3D adapter " + adapterDescription);
            winrt::com_ptr<IMFAttributes> enumAttributes;
            HRESULT createHr = MFCreateAttributes(enumAttributes.put(), 1);
            if (SUCCEEDED(createHr) && enumAttributes) {
                const HRESULT setHr = enumAttributes->SetBlob(
                    MFT_ENUM_ADAPTER_LUID,
                    reinterpret_cast<const UINT8*>(&adapterLuid),
                    sizeof(adapterLuid)
                );
                if (SUCCEEDED(setHr)) {
                    ppActivates = nullptr;
                    count = 0;
                    HRESULT enumHr = MFTEnum2(
                        MFT_CATEGORY_VIDEO_ENCODER,
                        flags,
                        nullptr,
                        &infoOutput,
                        enumAttributes.get(),
                        &ppActivates,
                        &count
                    );
                    log_debug(
                        passLabel + ": MFTEnum2(adapter-luid) HR=" + util::to_hex_string(enumHr) +
                        " count=" + std::to_string(count)
                    );
                    if (SUCCEEDED(enumHr) && count > 0) {
                        return enumHr;
                    }
                    if (ppActivates) {
                        for (UINT32 i = 0; i < count; ++i) if (ppActivates[i]) ppActivates[i]->Release();
                        CoTaskMemFree(ppActivates);
                        ppActivates = nullptr;
                        count = 0;
                    }
                } else {
                    log_debug(passLabel + ": failed to set MFT_ENUM_ADAPTER_LUID on MFTEnum2 attrs. HR: " + util::to_hex_string(setHr));
                }
            } else {
                log_debug(passLabel + ": failed to create MFTEnum2 attrs. HR: " + util::to_hex_string(createHr));
            }
        } else {
            log_debug(passLabel + ": failed to query D3D adapter LUID, falling back to MFTEnumEx.");
        }

        if (adapterBoundOnly) {
            ppActivates = nullptr;
            count = 0;
            log_debug(passLabel + ": adapter-bound enumeration yielded no encoder.");
            return MF_E_TOPO_CODEC_NOT_FOUND;
        }

        ppActivates = nullptr;
        count = 0;
        HRESULT enumHr = MFTEnumEx(
            MFT_CATEGORY_VIDEO_ENCODER,
            flags,
            nullptr,
            &infoOutput,
            &ppActivates,
            &count
        );
        log_debug(
            passLabel + ": MFTEnumEx(fallback) HR=" + util::to_hex_string(enumHr) +
            " count=" + std::to_string(count)
        );
        return enumHr;
    };
    auto runHardwareD3D11Pass = [&](const std::string& passLabel, bool adapterBoundOnly) {
        hr = enumerateHardwareVideoEncoders(passLabel, adapterBoundOnly);

        if (SUCCEEDED(hr) && count > 0) {
            log_debug("HW enumeration (D3D11-aware prio) found " + std::to_string(count) + " H.264 encoders.");

            for (UINT32 i = 0; i < count; ++i) {
                if (!ppActivates[i]) continue;
                LPWSTR pszFriendlyName = nullptr;
                HRESULT hrName = ppActivates[i]->GetAllocatedString(MFT_FRIENDLY_NAME_Attribute, &pszFriendlyName, nullptr);
                std::string friendlyNameA = (SUCCEEDED(hrName) && pszFriendlyName) ? CW2A(pszFriendlyName) : "Unknown Encoder";
                if(pszFriendlyName) CoTaskMemFree(pszFriendlyName);

                UINT32 d3d11Aware = 0;
                HRESULT hrD3DAware = ppActivates[i]->GetUINT32(MF_SA_D3D11_AWARE, &d3d11Aware);
                bool isD3D11AwareCurrent = SUCCEEDED(hrD3DAware) && d3d11Aware;

                log_debug("HW Candidate " + std::to_string(i) + ": '" + friendlyNameA + "' | D3D11 Aware: " + (isD3D11AwareCurrent ? "Yes" : "No"));

                // Allow NVIDIA encoders to consume D3D11 surfaces.
                bool isNvidiaEncoder = (friendlyNameA.find("NVIDIA") != std::string::npos);
                if (isD3D11AwareCurrent || isNvidiaEncoder) {
                    if (isNvidiaEncoder && !isD3D11AwareCurrent) {
                        log_debug("NVIDIA encoder detected - treating as D3D11-aware");
                    }
                    log_debug("Attempting to activate D3D11-aware HW MFT: " + friendlyNameA);
                    HRESULT hrActivate = ppActivates[i]->ActivateObject(IID_PPV_ARGS(result.transform.put()));
                    if (SUCCEEDED(hrActivate)) {
                        result.activate.copy_from(ppActivates[i]);
                        const HRESULT detachHr = result.activate->DetachObject();
                        if (FAILED(detachHr) && detachHr != E_NOTIMPL) {
                            log_debug("Primary video encoder activate DetachObject failed. HR: " + util::to_hex_string(detachHr));
                        }
                        result.friendlyName = friendlyNameA;
                        result.selectionLogTag = "selected_activate_hw_d3d11";
                        result.isD3D11Aware = true;
                        foundMFT = true;
                        log_debug("Successfully activated D3D11-aware HW H.264 MFT: '" + friendlyNameA + "'");
                        break;
                    } else {
                        log_debug("Failed to activate D3D11-aware HW MFT " + friendlyNameA + ". HR: " + util::to_hex_string(hrActivate));
                        result.transform = nullptr;
                    }
                }
            }
        }
        if (ppActivates) {
            for (UINT32 i = 0; i < count; ++i) if (ppActivates[i]) ppActivates[i]->Release();
            CoTaskMemFree(ppActivates); ppActivates = nullptr; count = 0;
        }
    };

    if (!foundMFT) {
        // Pass 1: Try to find D3D11-aware HARDWARE MFTs
        log_debug("MFT Selection Pass 1: Searching for D3D11-aware HARDWARE H.264 encoders.");
        runHardwareD3D11Pass("Pass1_HW_D3D11", false);
    }

    // Pass 2: If no D3D11-aware HW MFT, try D3D11-aware SOFTWARE MFTs
    if (!foundMFT) {
        log_debug("MFT Selection Pass 2: No D3D11-aware HW MFT found. Searching for D3D11-aware SOFTWARE H.264 encoders.");
        hr = MFTEnumEx(
            MFT_CATEGORY_VIDEO_ENCODER,
            MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_LOCALMFT | MFT_ENUM_FLAG_SORTANDFILTER, // Software (no HW flag)
            nullptr,
            &infoOutput,
            &ppActivates,
            &count
        );
        if (SUCCEEDED(hr) && count > 0) {
            log_debug("MFTEnumEx (SW, D3D11-aware prio) found " + std::to_string(count) + " H.264 encoders.");
            for (UINT32 i = 0; i < count; ++i) {
                if (!ppActivates[i]) continue;
                LPWSTR pszFriendlyName = nullptr;
                HRESULT hrName = ppActivates[i]->GetAllocatedString(MFT_FRIENDLY_NAME_Attribute, &pszFriendlyName, nullptr);
                std::string friendlyNameA = (SUCCEEDED(hrName) && pszFriendlyName) ? CW2A(pszFriendlyName) : "Unknown Encoder";
                if(pszFriendlyName) CoTaskMemFree(pszFriendlyName);

                UINT32 d3d11Aware = 0;
                HRESULT hrD3DAware = ppActivates[i]->GetUINT32(MF_SA_D3D11_AWARE, &d3d11Aware);
                bool isD3D11AwareCurrent = SUCCEEDED(hrD3DAware) && d3d11Aware;
                log_debug("SW Candidate " + std::to_string(i) + ": '" + friendlyNameA + "' | D3D11 Aware: " + (isD3D11AwareCurrent ? "Yes" : "No"));

                if (isD3D11AwareCurrent) {
                    log_debug("Attempting to activate D3D11-aware SW MFT: " + friendlyNameA);
                    HRESULT hrActivate = ppActivates[i]->ActivateObject(IID_PPV_ARGS(result.transform.put()));
                    if (SUCCEEDED(hrActivate)) {
                        result.activate.copy_from(ppActivates[i]);
                        const HRESULT detachHr = result.activate->DetachObject();
                        if (FAILED(detachHr) && detachHr != E_NOTIMPL) {
                            log_debug("Primary video encoder activate DetachObject failed. HR: " + util::to_hex_string(detachHr));
                        }
                        result.friendlyName = friendlyNameA;
                        result.selectionLogTag = "selected_activate_sw_d3d11";
                        result.isD3D11Aware = true;
                        foundMFT = true;
                        log_debug("Successfully activated D3D11-aware SW H.264 MFT: '" + friendlyNameA + "'");
                        break;
                    } else {
                        log_debug("Failed to activate D3D11-aware SW MFT " + friendlyNameA + ". HR: " + util::to_hex_string(hrActivate));
                        result.transform = nullptr;
                    }
                }
            }
        }
        if (ppActivates) {
            for (UINT32 i = 0; i < count; ++i) if (ppActivates[i]) ppActivates[i]->Release();
            CoTaskMemFree(ppActivates); ppActivates = nullptr; count = 0;
        }
    }

    // Pass 3: If no D3D11-aware MFT (HW or SW), try any other non-D3D11-aware HARDWARE MFT
    if (!foundMFT) {
        log_debug("MFT Selection Pass 3: Searching for non-D3D11-aware HARDWARE H.264 encoders (GPU fallback).");
        hr = enumerateHardwareVideoEncoders("Pass3_HW_Fallback", false);
        if (SUCCEEDED(hr) && count > 0) {
            log_debug("HW enumeration (Pass 3 fallback) found " + std::to_string(count) + " H.264 encoders.");
            for (UINT32 i = 0; i < count; ++i) {
                if (!ppActivates[i]) continue;
                LPWSTR pszFriendlyName = nullptr;
                HRESULT hrName = ppActivates[i]->GetAllocatedString(MFT_FRIENDLY_NAME_Attribute, &pszFriendlyName, nullptr);
                std::string friendlyNameA = (SUCCEEDED(hrName) && pszFriendlyName) ? CW2A(pszFriendlyName) : "Unknown Encoder";
                if (pszFriendlyName) CoTaskMemFree(pszFriendlyName);
                log_debug("Pass 3 HW Candidate " + std::to_string(i) + ": '" + friendlyNameA + "'");

                HRESULT hrActivate = ppActivates[i]->ActivateObject(IID_PPV_ARGS(result.transform.put()));
                if (SUCCEEDED(hrActivate)) {
                    result.activate.copy_from(ppActivates[i]);
                    const HRESULT detachHr = result.activate->DetachObject();
                    if (FAILED(detachHr) && detachHr != E_NOTIMPL) {
                        log_debug("Primary video encoder activate DetachObject failed. HR: " + util::to_hex_string(detachHr));
                    }
                    result.friendlyName = friendlyNameA;
                    result.selectionLogTag = "selected_activate_hw_sysmem";
                    result.isD3D11Aware = false;
                    foundMFT = true;
                    log_debug("Successfully activated non-D3D11 hardware H.264 MFT: '" + friendlyNameA + "'");
                    break;
                } else {
                    log_debug("Failed to activate non-D3D11 HW MFT " + friendlyNameA + ". HR: " + util::to_hex_string(hrActivate));
                    result.transform = nullptr;
                }
            }
        }
        if (ppActivates) {
            for (UINT32 i = 0; i < count; ++i) if (ppActivates[i]) ppActivates[i]->Release();
            CoTaskMemFree(ppActivates); ppActivates = nullptr; count = 0;
        }
    }

    // Pass 4: If still no MFT, try any other non-D3D11-aware SOFTWARE MFT
    if (!foundMFT) {
        log_debug("MFT Selection Pass 4: Searching for SOFTWARE H.264 encoders, specifically targeting Microsoft H264 Encoder MFT.");
        // Reset ppActivates and count before MFTEnumEx for software MFTs
        if (ppActivates) { // Should have been freed by Pass 3 if it ran
            for (UINT32 i = 0; i < count; ++i) if (ppActivates[i]) ppActivates[i]->Release();
            CoTaskMemFree(ppActivates); ppActivates = nullptr; count = 0;
        }

        hr = MFTEnumEx(
            MFT_CATEGORY_VIDEO_ENCODER,
            MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_LOCALMFT | MFT_ENUM_FLAG_SORTANDFILTER, // Software (no HW flag)
            nullptr,
            &infoOutput,
            &ppActivates,
            &count
        );
        if (SUCCEEDED(hr) && count > 0) {
             log_debug("MFTEnumEx (Pass 4 SW) found " + std::to_string(count) + " H.264 encoders.");
            for (UINT32 i = 0; i < count; ++i) {
                if (!ppActivates[i]) continue;
                LPWSTR pszFriendlyName = nullptr;
                HRESULT hrName = ppActivates[i]->GetAllocatedString(MFT_FRIENDLY_NAME_Attribute, &pszFriendlyName, nullptr);
                std::string friendlyNameA = (SUCCEEDED(hrName) && pszFriendlyName) ? CW2A(pszFriendlyName) : "Unknown Encoder";
                if(pszFriendlyName) CoTaskMemFree(pszFriendlyName);

                UINT32 d3d11Aware = 0;
                HRESULT hrD3DAware = ppActivates[i]->GetUINT32(MF_SA_D3D11_AWARE, &d3d11Aware);
                bool isD3D11AwareCurrent = SUCCEEDED(hrD3DAware) && d3d11Aware;
                log_debug("Pass 4 SW Candidate " + std::to_string(i) + ": '" + friendlyNameA + "' | D3D11 Aware: " + (isD3D11AwareCurrent ? "Yes" : "No"));

                // Specifically look for the Microsoft H.264 Encoder or a generic one if MS one isn't explicitly named
                if (friendlyNameA.find("Microsoft H.264") != std::string::npos || friendlyNameA.find("H264 Encoder MFT") != std::string::npos) {
                    if (isD3D11AwareCurrent) {
                        log_debug("Skipping D3D11-aware software MFT in Pass 4 as we are targeting system memory: " + friendlyNameA);
                        continue;
                    }
                    log_debug("Attempting to activate SW H.264 MFT: " + friendlyNameA);
                    HRESULT hrActivate = ppActivates[i]->ActivateObject(IID_PPV_ARGS(result.transform.put()));
                    if (SUCCEEDED(hrActivate)) {
                        result.activate.copy_from(ppActivates[i]);
                        const HRESULT detachHr = result.activate->DetachObject();
                        if (FAILED(detachHr) && detachHr != E_NOTIMPL) {
                            log_debug("Primary video encoder activate DetachObject failed. HR: " + util::to_hex_string(detachHr));
                        }
                        result.friendlyName = friendlyNameA;
                        result.selectionLogTag = "selected_activate_sw_sysmem";
                        result.isD3D11Aware = false; // Explicitly false for this path
                        foundMFT = true;
                        log_debug("Successfully activated SW H.264 MFT: '" + friendlyNameA + "'");
                        break;
                    } else {
                        log_debug("Failed to activate SW MFT " + friendlyNameA + ". HR: " + util::to_hex_string(hrActivate));
                        result.transform = nullptr;
                    }
                } else if (!foundMFT && i == (count - 1) && count > 0) { // Fallback to first generic software if specific not found by end of loop, ensure count > 0 for ppActivates[0]
                    log_debug("Specific software MFT not found by end of loop, trying first available MFT (ppActivates[0]) as fallback.");

                    // Get properties specifically for the fallback MFT (ppActivates[0])
                    LPWSTR fallbackPsName = nullptr;
                    HRESULT hrFallbackName = ppActivates[0]->GetAllocatedString(MFT_FRIENDLY_NAME_Attribute, &fallbackPsName, nullptr);
                    std::string fallbackFriendlyNameA = "Unknown Fallback Encoder";
                    if (SUCCEEDED(hrFallbackName) && fallbackPsName) {
                        fallbackFriendlyNameA = CW2A(fallbackPsName);
                        CoTaskMemFree(fallbackPsName);
                    }

                    UINT32 fallbackD3d11AwareVal = 0;
                    HRESULT hrFallbackD3DAware = ppActivates[0]->GetUINT32(MF_SA_D3D11_AWARE, &fallbackD3d11AwareVal);
                    bool isFallbackD3D11Aware = SUCCEEDED(hrFallbackD3DAware) && fallbackD3d11AwareVal;

                    log_debug("Fallback Candidate (ppActivates[0]): '" + fallbackFriendlyNameA + "' | D3D11 Aware: " + (isFallbackD3D11Aware ? "Yes" : "No"));

                    if (!isFallbackD3D11Aware) {
                        log_debug("Attempting to activate fallback SW MFT: " + fallbackFriendlyNameA);
                        HRESULT hrActivateFallback = ppActivates[0]->ActivateObject(IID_PPV_ARGS(result.transform.put()));
                        if (SUCCEEDED(hrActivateFallback)) {
                            result.activate.copy_from(ppActivates[0]);
                            const HRESULT detachHr = result.activate->DetachObject();
                            if (FAILED(detachHr) && detachHr != E_NOTIMPL) {
                                log_debug("Primary video encoder activate DetachObject failed. HR: " + util::to_hex_string(detachHr));
                            }
                            result.friendlyName = fallbackFriendlyNameA;
                            result.selectionLogTag = "selected_activate_sw_fallback";
                            result.isD3D11Aware = false;
                            foundMFT = true;
                            log_debug("Successfully activated fallback SW H.264 MFT: '" + fallbackFriendlyNameA + "'");
                        } else {
                            log_debug("Failed to activate fallback SW MFT " + fallbackFriendlyNameA + ". HR: " + util::to_hex_string(hrActivateFallback));
                            result.transform = nullptr;
                        }
                    } else {
                        log_debug("Fallback SW MFT '" + fallbackFriendlyNameA + "' is D3D11-aware, skipping in non-D3D11 path.");
                    }
                }
            }
        }
         if (ppActivates) {
            for (UINT32 i = 0; i < count; ++i) if (ppActivates[i]) ppActivates[i]->Release();
            CoTaskMemFree(ppActivates); ppActivates = nullptr; count = 0; // Ensure cleanup
        }
    }

    if (!foundMFT && params.liveTopologyRebuild) {
        winrt::com_ptr<IMFActivate> namedActivate;
        const HRESULT namedSelectHr = SelectNamedVideoEncoderActivate(
            params.d3dDevice,
            params.previousVideoEncoderFriendlyName,
            namedActivate,
            true);
        if (SUCCEEDED(namedSelectHr) && namedActivate) {
            log_debug(
                "Trying fresh named video encoder activate for live topology rebuild: '" +
                params.previousVideoEncoderFriendlyName + "'."
            );
            const HRESULT hrActivateNamed = namedActivate->ActivateObject(IID_PPV_ARGS(result.transform.put()));
            if (SUCCEEDED(hrActivateNamed) && result.transform) {
                result.activate = namedActivate;
                const HRESULT detachHr = result.activate->DetachObject();
                if (FAILED(detachHr) && detachHr != E_NOTIMPL) {
                    log_debug("Fresh named video encoder activate DetachObject failed. HR: " + util::to_hex_string(detachHr));
                }
                foundMFT = true;
                log_debug(
                    "Successfully activated fresh named video encoder for live topology rebuild: '" +
                    params.previousVideoEncoderFriendlyName + "'."
                );
            } else {
                log_debug(
                    "Fresh named video encoder activate failed for live topology rebuild. HR: " +
                    util::to_hex_string(hrActivateNamed)
                );
                result.transform = nullptr;
                result.friendlyName.clear();
            }
        } else {
            log_debug(
                "Fresh named video encoder selection failed for live topology rebuild. HR: " +
                util::to_hex_string(namedSelectHr)
            );
        }
    }

    if (foundMFT && params.liveTopologyRebuild && result.activate) {
        LUID captureAdapterLuid = {};
        std::string captureAdapterDescription;
        LUID selectedAdapterLuid = {};
        if (mfdiag::TryGetD3DDeviceAdapterInfo(params.d3dDevice, &captureAdapterLuid, &captureAdapterDescription) &&
            mfdiag::TryGetAttributeLuid(result.activate.get(), MFT_ENUM_ADAPTER_LUID, &selectedAdapterLuid) &&
            (selectedAdapterLuid.HighPart != captureAdapterLuid.HighPart ||
             selectedAdapterLuid.LowPart != captureAdapterLuid.LowPart)) {
            log_debug(
                "Live topology rebuild selected '" + result.friendlyName + "' on adapter " +
                mfdiag::LuidToString(selectedAdapterLuid) + " but capture runs on adapter " +
                mfdiag::LuidToString(captureAdapterLuid) + " (" + captureAdapterDescription +
                "); retrying adapter-bound selection."
            );
            PrimaryEncoderSelectionResult rejectedResult = result;
            result.transform = nullptr;
            result.activate = nullptr;
            result.friendlyName = params.previousVideoEncoderFriendlyName;
            result.isD3D11Aware = false;
            result.selectionLogTag.clear();
            foundMFT = false;
            runHardwareD3D11Pass("PassRetry_AdapterBound", true);
            if (!foundMFT) {
                result = rejectedResult;
                foundMFT = true;
                log_debug(
                    "Adapter-bound reselection found no encoder; keeping '" +
                    result.friendlyName + "' despite the adapter mismatch."
                );
            }
        }
    }

    if (!foundMFT || !result.transform) {
        if (ppActivates) {
            for (UINT32 i = 0; i < count; ++i) if (ppActivates[i]) ppActivates[i]->Release();
            CoTaskMemFree(ppActivates);
        }
        result.found = false;
        return MF_E_TOPO_CODEC_NOT_FOUND;
    }

    result.found = true;
    return S_OK;
}

}  // namespace encoderSelection
}  // namespace mediaSession
