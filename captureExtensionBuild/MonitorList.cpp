#include "pch.h"
#include "MonitorList.h"
#include "util.h"
#include <napi.h>
#include <chrono>

std::vector<MonitorInfo> EnumerateAllMonitors(bool includeAllMonitors)
{
    std::vector<MonitorInfo> monitors;
    EnumDisplayMonitors(nullptr, nullptr, [](HMONITOR hmon, HDC, LPRECT, LPARAM lparam)
    {
        auto& monitors = *reinterpret_cast<std::vector<MonitorInfo>*>(lparam);
        monitors.push_back(MonitorInfo(hmon));

        return TRUE;
    }, reinterpret_cast<LPARAM>(&monitors));
    if (monitors.size() > 1 && includeAllMonitors)
    {
        monitors.push_back(MonitorInfo(nullptr, L"All Displays"));
    }
    return monitors;
}

MonitorList::MonitorList(bool includeAllMonitors)
{
    m_includeAllMonitors = includeAllMonitors;
    m_monitors = EnumerateAllMonitors(m_includeAllMonitors);
}

void MonitorList::Update()
{
    auto monitors = EnumerateAllMonitors(m_includeAllMonitors);
    std::map<HMONITOR, MonitorInfo> newMonitors;
    for (auto& monitor : monitors)
    {
        newMonitors.insert({ monitor.MonitorHandle, monitor });
    }

    std::vector<int> monitorIndexesToRemove;
    auto index = 0;
    for (auto& monitor : m_monitors)
    {
        auto search = newMonitors.find(monitor.MonitorHandle);
        if (search == newMonitors.end())
        {
            monitorIndexesToRemove.push_back(index);
        }
        else
        {
            newMonitors.erase(search);
        }
        index++;
    }

    std::sort(monitorIndexesToRemove.begin(), monitorIndexesToRemove.end(), std::greater<int>());
    for (auto& removalIndex : monitorIndexesToRemove)
    {
        m_monitors.erase(m_monitors.begin() + removalIndex);
        for (auto& comboBox : m_comboBoxes)
        {
            winrt::check_hresult(static_cast<const int32_t>(SendMessageW(comboBox, CB_DELETESTRING, removalIndex, 0)));
        }
    }

    // Add new monitors
    for (auto& pair : newMonitors)
    {
        auto monitor = pair.second;
        m_monitors.push_back(monitor);
        for (auto& comboBox : m_comboBoxes)
        {
            winrt::check_hresult(static_cast<const int32_t>(SendMessageW(comboBox, CB_ADDSTRING, 0, (LPARAM)monitor.DisplayName.c_str())));
        }
    }
}

void MonitorList::ForceUpdateComboBox(HWND comboBoxHandle)
{
    winrt::check_hresult(static_cast<const int32_t>(SendMessageW(comboBoxHandle, CB_RESETCONTENT, 0, 0)));
    for (auto& monitor : m_monitors)
    {
        winrt::check_hresult(static_cast<const int32_t>(SendMessageW(comboBoxHandle, CB_ADDSTRING, 0, (LPARAM)monitor.DisplayName.c_str())));
    }
}



Napi::Value MonitorList::ListMonitors(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    // Monitor topology changes rarely; cache the native enumeration briefly so
    // UI polling does not re-enumerate displays per call (JS thread only).
    static std::vector<MonitorInfo> s_cache;
    static std::chrono::steady_clock::time_point s_cacheBuiltAt{};
    constexpr auto kCacheTtl = std::chrono::milliseconds(1000);

    const auto now = std::chrono::steady_clock::now();
    if (s_cacheBuiltAt.time_since_epoch().count() == 0 || now - s_cacheBuiltAt > kCacheTtl) {
        MonitorList monitorList(true);
        s_cache = monitorList.GetCurrentMonitors();
        s_cacheBuiltAt = now;
    }
    const auto& monitors = s_cache;

    Napi::Array result = Napi::Array::New(env, monitors.size());

    for (size_t i = 0; i < monitors.size(); i++) {
        const uintptr_t monitorHandle = reinterpret_cast<uintptr_t>(monitors[i].MonitorHandle);
        if (monitorHandle > static_cast<uintptr_t>(9007199254740991ULL)) {
            Napi::RangeError::New(env, "Native monitor handle exceeds the positive safe-integer boundary").ThrowAsJavaScriptException();
            return env.Undefined();
        }
        Napi::Object monitor = Napi::Object::New(env);
        Napi::Object bounds = Napi::Object::New(env);
        bounds.Set("x", Napi::Number::New(env, monitors[i].X));
        bounds.Set("y", Napi::Number::New(env, monitors[i].Y));
        bounds.Set("width", Napi::Number::New(env, monitors[i].Width));
        bounds.Set("height", Napi::Number::New(env, monitors[i].Height));

        Napi::Object workArea = Napi::Object::New(env);
        workArea.Set("x", Napi::Number::New(env, monitors[i].WorkAreaX));
        workArea.Set("y", Napi::Number::New(env, monitors[i].WorkAreaY));
        workArea.Set("width", Napi::Number::New(env, monitors[i].WorkAreaWidth));
        workArea.Set("height", Napi::Number::New(env, monitors[i].WorkAreaHeight));

        monitor.Set("handle", Napi::Number::New(env, static_cast<double>(monitorHandle)));
        monitor.Set("name", Napi::String::New(env, util::ConvertWStringToU16String(monitors[i].DisplayName)));
        monitor.Set("x", Napi::Number::New(env, monitors[i].X));
        monitor.Set("y", Napi::Number::New(env, monitors[i].Y));
        monitor.Set("width", Napi::Number::New(env, monitors[i].Width));
        monitor.Set("height", Napi::Number::New(env, monitors[i].Height));
        monitor.Set("bounds", bounds);
        monitor.Set("workArea", workArea);
        monitor.Set("isPrimary", Napi::Boolean::New(env, monitors[i].IsPrimary));
        if (monitors[i].ElectronDisplayId.has_value()) {
            monitor.Set("electronDisplayId", Napi::String::New(env, std::to_string(*monitors[i].ElectronDisplayId)));
        } else {
            monitor.Set("electronDisplayId", env.Null());
        }
        result.Set(i, monitor);
    }

    return result;
}
