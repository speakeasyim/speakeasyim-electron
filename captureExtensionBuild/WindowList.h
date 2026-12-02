#pragma once
#include <algorithm>
#include <vector>
#include <string>
#include <unordered_set>
#include <windows.h>
#include <dwmapi.h>
#include <wil/resource.h>
#include <napi.h>
#include "util.h"
#include "../native/shared_abi/OwnedBoundary.h"

struct WindowInfo
{
    WindowInfo(HWND windowHandle)
    {
        WindowHandle = windowHandle;
        auto titleLength = GetWindowTextLengthW(WindowHandle);
        if (titleLength > 0)
        {
            titleLength++;
        }
        std::wstring title(titleLength, 0);
        title.resize(static_cast<size_t>(GetWindowTextW(WindowHandle, title.data(), titleLength)));
        Title = title;
        auto classNameLength = 256;
        std::wstring className(classNameLength, 0);
        className.resize(static_cast<size_t>(GetClassNameW(WindowHandle, className.data(), classNameLength)));
        ClassName = className;
        IsMinimized = IsIconic(WindowHandle) != 0;

        RECT bounds = {};
        if (FAILED(DwmGetWindowAttribute(WindowHandle, DWMWA_EXTENDED_FRAME_BOUNDS, &bounds, sizeof(bounds)))) {
            GetWindowRect(WindowHandle, &bounds);
        }
        Width = std::max<LONG>(0, bounds.right - bounds.left);
        Height = std::max<LONG>(0, bounds.bottom - bounds.top);
        MonitorHandle = MonitorFromWindow(WindowHandle, MONITOR_DEFAULTTONULL);
        ElectronDisplayId = util::GetElectronDisplayId(MonitorHandle);
    }

    HWND WindowHandle;
    std::wstring Title;
    std::wstring ClassName;
    bool IsMinimized;
    LONG Width = 0;
    LONG Height = 0;
    HMONITOR MonitorHandle = nullptr;
    std::optional<uint32_t> ElectronDisplayId;

    bool operator==(const WindowInfo& info) { return WindowHandle == info.WindowHandle; }
    bool operator!=(const WindowInfo& info) { return !(*this == info); }
};

class WindowList
{
public:
    WindowList();
    ~WindowList();

    void RegisterComboBoxForUpdates(HWND comboBoxHandle) { m_comboBoxes.push_back(comboBoxHandle); ForceUpdateComboBox(comboBoxHandle); }
    void UnregisterComboBox(HWND comboBoxHandle) { m_comboBoxes.erase(std::remove(m_comboBoxes.begin(), m_comboBoxes.end(), comboBoxHandle), m_comboBoxes.end()); }
    const std::vector<WindowInfo> GetCurrentWindows() { return m_windows; }
    static Napi::Value ListWindows(const Napi::CallbackInfo& info);
    static Napi::Value GetWindowThumbnail(const Napi::CallbackInfo& info);

private:
    void AddWindow(WindowInfo const& info);
    bool RemoveWindow(WindowInfo const& info);
    void ForceUpdateComboBox(HWND comboBoxHandle);

private:
    std::vector<HWND> m_comboBoxes;
    std::vector<WindowInfo> m_windows;
    std::unordered_set<HWND> m_seenWindows;
    RetainedOwnerFailure m_eventFailure;
    wil::unique_hwineventhook m_eventHook;
};
