#pragma once
#include <algorithm>
#include <winrt/base.h>
#include <napi.h>
#include "util.h"


struct MonitorInfo
{
    MonitorInfo(HMONITOR monitorHandle)
    {
        MonitorHandle = monitorHandle;
        MONITORINFOEX monitorInfo = { sizeof(monitorInfo) };
        winrt::check_bool(GetMonitorInfo(MonitorHandle, &monitorInfo));
        std::wstring displayName(monitorInfo.szDevice);
        DisplayName = displayName;
        X = monitorInfo.rcMonitor.left;
        Y = monitorInfo.rcMonitor.top;
        Width = std::max<LONG>(0, monitorInfo.rcMonitor.right - monitorInfo.rcMonitor.left);
        Height = std::max<LONG>(0, monitorInfo.rcMonitor.bottom - monitorInfo.rcMonitor.top);
        WorkAreaX = monitorInfo.rcWork.left;
        WorkAreaY = monitorInfo.rcWork.top;
        WorkAreaWidth = std::max<LONG>(0, monitorInfo.rcWork.right - monitorInfo.rcWork.left);
        WorkAreaHeight = std::max<LONG>(0, monitorInfo.rcWork.bottom - monitorInfo.rcWork.top);
        IsPrimary = (monitorInfo.dwFlags & MONITORINFOF_PRIMARY) != 0;
        ElectronDisplayId = util::GetElectronDisplayId(MonitorHandle);
    }
    MonitorInfo(HMONITOR monitorHandle, std::wstring const& displayName)
    {
        MonitorHandle = monitorHandle;
        DisplayName = displayName;
    }

    HMONITOR MonitorHandle;
    std::wstring DisplayName;
    LONG X = 0;
    LONG Y = 0;
    LONG Width = 0;
    LONG Height = 0;
    LONG WorkAreaX = 0;
    LONG WorkAreaY = 0;
    LONG WorkAreaWidth = 0;
    LONG WorkAreaHeight = 0;
    bool IsPrimary = false;
    std::optional<uint32_t> ElectronDisplayId;

    bool operator==(const MonitorInfo& monitor) { return MonitorHandle == monitor.MonitorHandle; }
    bool operator!=(const MonitorInfo& monitor) { return !(*this == monitor); }
};

class MonitorList
{
public:
    MonitorList(bool includeAllMonitors);
    
    void Update();
    void RegisterComboBoxForUpdates(HWND comboBoxHandle) { m_comboBoxes.push_back(comboBoxHandle); ForceUpdateComboBox(comboBoxHandle); }
    void UnregisterComboBox(HWND comboBoxHandle) { m_comboBoxes.erase(std::remove(m_comboBoxes.begin(), m_comboBoxes.end(), comboBoxHandle), m_comboBoxes.end()); }
    const std::vector<MonitorInfo> GetCurrentMonitors() { return m_monitors; }
    static Napi::Value ListMonitors(const Napi::CallbackInfo& info);

private:
    void ForceUpdateComboBox(HWND comboBoxHandle);

private:
    std::vector<HWND> m_comboBoxes;
    std::vector<MonitorInfo> m_monitors;
    bool m_includeAllMonitors = false;
};
