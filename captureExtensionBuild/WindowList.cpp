#include "pch.h"
#include "WindowList.h"
#include <napi.h>
#include <chrono>
#include "util.h"




bool inline MatchTitleAndClassName(WindowInfo const& window, std::wstring const& title, std::wstring const& className)
{
    return wcscmp(window.Title.c_str(), title.c_str()) == 0 &&
        wcscmp(window.ClassName.c_str(), className.c_str()) == 0;
}

bool IsKnownBlockedWindow(WindowInfo const& window)
{
    return
        // Task View
        MatchTitleAndClassName(window, L"Task View", L"Windows.UI.Core.CoreWindow") ||
        // XAML Islands
        MatchTitleAndClassName(window, L"DesktopWindowXamlSource", L"Windows.UI.Core.CoreWindow") ||
        // XAML Popups
        MatchTitleAndClassName(window, L"PopupHost", L"Xaml_WindowedPopupClass");
}

bool IsCapturableWindow(WindowInfo const& window)
{
    if (window.Title.empty() || window.WindowHandle == GetShellWindow() ||
        (!IsWindowVisible(window.WindowHandle) && !IsIconic(window.WindowHandle)) ||
        GetAncestor(window.WindowHandle, GA_ROOT) != window.WindowHandle)
    {
        return false;
    }

    auto style = GetWindowLongW(window.WindowHandle, GWL_STYLE);
    if (style & WS_DISABLED)
    {
        return false;
    }

    auto exStyle = GetWindowLongW(window.WindowHandle, GWL_EXSTYLE);
    if (exStyle & WS_EX_TOOLWINDOW)    // No tooltips
    {
        return false;
    }

    // Windows smaller than the capture pipeline's minimum runtime dimension
    // (kMinRuntimeDimension in SimpleCapture.cpp) can never start a capture:
    // the startup probe waits forever for a valid size and watchers stare at a
    // black tile. Minimized windows keep placeholder sizes and stay listed —
    // they restore when shared.
    constexpr int kMinCapturableWindowDimension = 64;
    if (!IsIconic(window.WindowHandle) &&
        (window.Width < kMinCapturableWindowDimension || window.Height < kMinCapturableWindowDimension))
    {
        return false;
    }

    // Check to see if the window is cloaked if it's a UWP
    if (wcscmp(window.ClassName.c_str(), L"Windows.UI.Core.CoreWindow") == 0 ||
        wcscmp(window.ClassName.c_str(), L"ApplicationFrameWindow") == 0)
    {
        DWORD cloaked = FALSE;
        if (SUCCEEDED(DwmGetWindowAttribute(window.WindowHandle, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && (cloaked == DWM_CLOAKED_SHELL))
        {
            return false;
        }
    }

    if (IsKnownBlockedWindow(window))
    {
        return false;
    }

    return true;
}

static thread_local WindowList* WindowListForThread;

WindowList::WindowList()
{
    if (WindowListForThread)
    {
        throw std::exception("WindowList already exists for this thread!");
    }
    EnumWindows([](HWND hwnd, LPARAM lParam) -> BOOL
    {
        auto& owner = *reinterpret_cast<WindowList*>(lParam);
        return RunOwnedBoundary(owner.m_eventFailure, "window-list-enumeration", [&]() -> BOOL {
            if (GetWindowTextLengthW(hwnd) > 0)
            {
                auto window = WindowInfo(hwnd);
                if (IsCapturableWindow(window)) owner.AddWindow(window);
            }
            return TRUE;
        }, OwnedBoundaryCompletion{}, []() noexcept -> BOOL { return FALSE; });
    }, reinterpret_cast<LPARAM>(this));
    if (m_eventFailure.Code() != 0) return;

    m_eventHook.reset(SetWinEventHook(EVENT_OBJECT_DESTROY, EVENT_OBJECT_UNCLOAKED, nullptr,
        [](HWINEVENTHOOK eventHook, DWORD event, HWND hwnd, LONG objectId, LONG childId, DWORD eventThreadId, DWORD eventTimeInMilliseconds) noexcept
        {
            auto* owner = WindowListForThread;
            if (!owner) return;
            RunOwnedBoundary(owner->m_eventFailure, "window-list-win-event", [&] {
                if (owner->m_eventFailure.Code() != 0) return;
                if (event == EVENT_OBJECT_DESTROY && childId == CHILDID_SELF)
                {
                    owner->RemoveWindow(WindowInfo(hwnd));
                    return;
                }
                if (objectId == OBJID_WINDOW && childId == CHILDID_SELF && hwnd != nullptr && GetAncestor(hwnd, GA_ROOT) == hwnd &&
                    GetWindowTextLengthW(hwnd) > 0 && (event == EVENT_OBJECT_SHOW || event == EVENT_OBJECT_UNCLOAKED))
                {
                    auto window = WindowInfo(hwnd);
                    if (IsCapturableWindow(window)) owner->AddWindow(window);
                }
            }, OwnedBoundaryCompletion{});
        }, 0, 0, WINEVENT_OUTOFCONTEXT));
    WindowListForThread = this;
}

WindowList::~WindowList()
{
    m_eventHook.reset();
    if (WindowListForThread == this) WindowListForThread = nullptr;
}

void WindowList::AddWindow(WindowInfo const& info)
{
    auto search = m_seenWindows.find(info.WindowHandle);
    if (search == m_seenWindows.end())
    {
        m_windows.push_back(info);
        m_seenWindows.insert(info.WindowHandle);
        for (auto& comboBox : m_comboBoxes)
        {
            winrt::check_hresult(static_cast<const int32_t>(SendMessageW(comboBox, CB_ADDSTRING, 0, (LPARAM)info.Title.c_str())));
        }
    }
}

bool WindowList::RemoveWindow(WindowInfo const& info)
{
    auto search = m_seenWindows.find(info.WindowHandle);
    if (search != m_seenWindows.end())
    {
        m_seenWindows.erase(search);
        auto index = 0;
        for (auto& window : m_windows)
        {
            if (window.WindowHandle == info.WindowHandle)
            {
                break;
            }
            index++;
        }
        m_windows.erase(m_windows.begin() + index);
        for (auto& comboBox : m_comboBoxes)
        {
            winrt::check_hresult(static_cast<const int32_t>(SendMessageW(comboBox, CB_DELETESTRING, index, 0)));
        }
        return true;
    }
    return false;
}

void WindowList::ForceUpdateComboBox(HWND comboBoxHandle)
{
    winrt::check_hresult(static_cast<const int32_t>(SendMessageW(comboBoxHandle, CB_RESETCONTENT, 0, 0)));
    for (auto& window : m_windows)
    {
        winrt::check_hresult(static_cast<const int32_t>(SendMessageW(comboBoxHandle, CB_ADDSTRING, 0, (LPARAM)window.Title.c_str())));
    }
}

Napi::Value WindowList::ListWindows(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    // Window enumeration walks every top-level window and takes process
    // snapshots per window; UI pickers poll this repeatedly. Cache the native
    // enumeration briefly. This runs on the JS thread only, so no locking.
    struct CachedWindowEntry {
        int64_t handle = 0;
        std::u16string title;
        DWORD pid = 0;
        std::vector<DWORD> processIds;
        bool isMinimized = false;
        int width = 0;
        int height = 0;
        uintptr_t monitorHandle = 0;
        std::optional<uint32_t> electronDisplayId;
    };
    static std::vector<CachedWindowEntry> s_cache;
    static std::chrono::steady_clock::time_point s_cacheBuiltAt{};
    constexpr auto kCacheTtl = std::chrono::milliseconds(500);

    const auto now = std::chrono::steady_clock::now();
    if (s_cacheBuiltAt.time_since_epoch().count() == 0 || now - s_cacheBuiltAt > kCacheTtl) {
        WindowList windowList;  // Create a temporary WindowList object
        if (windowList.m_eventFailure.Code() != 0) {
            Napi::Error::New(env, "Native window enumeration failed").ThrowAsJavaScriptException();
            return env.Undefined();
        }
        auto windows = windowList.GetCurrentWindows();
        s_cache.clear();
        s_cache.reserve(windows.size());
        for (auto& nativeWindow : windows) {
            CachedWindowEntry entry;
            entry.handle = reinterpret_cast<int64_t>(nativeWindow.WindowHandle);
            entry.title = util::ConvertWStringToU16String(nativeWindow.Title);
            GetWindowThreadProcessId(nativeWindow.WindowHandle, &entry.pid);
            entry.processIds = util::GetProcessIdsForWindow(nativeWindow.WindowHandle);
            entry.isMinimized = nativeWindow.IsMinimized;
            entry.width = nativeWindow.Width;
            entry.height = nativeWindow.Height;
            entry.monitorHandle = reinterpret_cast<uintptr_t>(nativeWindow.MonitorHandle);
            entry.electronDisplayId = nativeWindow.ElectronDisplayId;
            s_cache.push_back(std::move(entry));
        }
        s_cacheBuiltAt = now;
    }

    Napi::Array result = Napi::Array::New(env, s_cache.size());

    for (size_t i = 0; i < s_cache.size(); i++) {
        const auto& entry = s_cache[i];
        if (entry.handle <= 0 || static_cast<uint64_t>(entry.handle) > 9007199254740991ULL) {
            Napi::RangeError::New(env, "Native window handle exceeds the positive safe-integer boundary").ThrowAsJavaScriptException();
            return env.Undefined();
        }
        if (entry.monitorHandle > static_cast<uintptr_t>(9007199254740991ULL)) {
            Napi::RangeError::New(env, "Native monitor handle exceeds the positive safe-integer boundary").ThrowAsJavaScriptException();
            return env.Undefined();
        }
        Napi::Object window = Napi::Object::New(env);
        window.Set("handle", Napi::Number::New(env, entry.handle));
        window.Set("title", Napi::String::New(env, entry.title));
        window.Set("pid", Napi::Number::New(env, static_cast<double>(entry.pid)));
        Napi::Array processIdArray = Napi::Array::New(env, entry.processIds.size());
        for (size_t processIndex = 0; processIndex < entry.processIds.size(); ++processIndex) {
            processIdArray.Set(processIndex, Napi::Number::New(env, static_cast<double>(entry.processIds[processIndex])));
        }
        window.Set("processIds", processIdArray);
        window.Set("isMinimized", Napi::Boolean::New(env, entry.isMinimized));
        window.Set("width", Napi::Number::New(env, entry.width));
        window.Set("height", Napi::Number::New(env, entry.height));
        if (entry.monitorHandle > 0 && entry.monitorHandle <= static_cast<uintptr_t>(9007199254740991ULL)) {
            window.Set("monitorHandle", Napi::Number::New(env, static_cast<double>(entry.monitorHandle)));
        } else {
            window.Set("monitorHandle", env.Null());
        }
        if (entry.electronDisplayId.has_value()) {
            window.Set("electronDisplayId", Napi::String::New(env, std::to_string(*entry.electronDisplayId)));
        } else {
            window.Set("electronDisplayId", env.Null());
        }
        result.Set(i, window);
    }

    return result;
}
