#pragma once
#include "QpcTimeConversion.h"
#include <d3d11.h>
#include <d3d11_4.h>
#include <winrt/base.h>
#include <string>
#include <optional>
#include <cstdint>
#include <vector>
#include <windows.h> // For HWND and DWORD

namespace util {
    inline winrt::com_ptr<ID3D11Device> CreateD3DDevice(D3D_DRIVER_TYPE const type = D3D_DRIVER_TYPE_HARDWARE)
    {
        WINRT_ASSERT(type == D3D_DRIVER_TYPE_HARDWARE || type == D3D_DRIVER_TYPE_WARP);

        UINT flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT;

    #ifdef _DEBUG
        flags |= D3D11_CREATE_DEVICE_DEBUG;
    #endif

        winrt::com_ptr<ID3D11Device> device;
        winrt::check_hresult(D3D11CreateDevice(nullptr, type, nullptr, flags,
            nullptr, 0, D3D11_SDK_VERSION, device.put(), nullptr, nullptr));
        winrt::com_ptr<ID3D11DeviceContext> context;
        device->GetImmediateContext(context.put());
        auto multithread = context.as<ID3D11Multithread>();
        multithread->SetMultithreadProtected(TRUE);
        return device;
    }
    inline std::u16string ConvertWStringToU16String(const std::wstring& wstr) {
        return std::u16string(wstr.begin(), wstr.end());
    }

    std::vector<DWORD> GetProcessIdsForWindow(HWND hwnd);
    std::wstring GetProcessName(DWORD processId);
    DWORD GetTopmostProcessId(DWORD initialProcessId);
    std::vector<DWORD> GetTopmostProcessIds(const std::vector<DWORD>& initialProcessIds);
    std::string to_hex_string(HRESULT hr);
    std::string describe_hresult(HRESULT hr);
    std::string format_hresult(HRESULT hr);
    std::optional<uint32_t> GetElectronDisplayId(HMONITOR monitorHandle);
}
