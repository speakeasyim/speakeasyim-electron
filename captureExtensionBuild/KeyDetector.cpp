#include "../native/shared_abi/OwnedBoundary.h"
#include "KeyDetector.h"
#include "KeyEventNotifier.h"
#include "debug_log.h"
#include <stdexcept>
#include <chrono>
#include <objbase.h>  // For COM functions (CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED)

namespace { RetainedOwnerFailure keyBoundaryFailure; }

KeyDetector::KeyDetector()
    : m_running(false)
    , m_shouldStop(false)
    , m_keyboardHook(nullptr)
    , m_mouseHook(nullptr) {
    log_debug("KeyDetector: Constructor called");
}

KeyDetector::~KeyDetector() {
    log_debug("KeyDetector: Destructor called");
    StopMonitoring();
}

KeyDetector& KeyDetector::GetInstance() {
    // Meyers singleton: thread-safe magic-static init without taking a mutex on
    // every hook-proc keystroke.
    static KeyDetector instance;
    return instance;
}

void KeyDetector::SetKeyMonitoring(KeyType type, int code, bool enabled) {
    std::lock_guard<std::mutex> lock(m_configMutex);

    // Create a unique key for the hash map combining type and code
    int mapKey = (static_cast<int>(type) << 16) | (code & 0xFFFF);

    if (enabled) {
        m_monitoredKeys[mapKey] = KeyConfig(type, code, enabled);
        log_debug("KeyDetector: Monitoring enabled for type=" + std::to_string(static_cast<int>(type)) +
                 ", code=" + std::to_string(code));
    } else {
        auto it = m_monitoredKeys.find(mapKey);
        if (it != m_monitoredKeys.end()) {
            m_monitoredKeys.erase(it);
            log_debug("KeyDetector: Monitoring disabled for type=" + std::to_string(static_cast<int>(type)) +
                     ", code=" + std::to_string(code));
        }
    }
}

void KeyDetector::ClearAllKeys() {
    std::lock_guard<std::mutex> lock(m_configMutex);
    m_monitoredKeys.clear();
    log_debug("KeyDetector: All key monitoring cleared");
}

bool KeyDetector::IsKeyMonitored(KeyType type, int code) const {
    std::lock_guard<std::mutex> lock(m_configMutex);
    int mapKey = (static_cast<int>(type) << 16) | (code & 0xFFFF);
    auto it = m_monitoredKeys.find(mapKey);
    return (it != m_monitoredKeys.end()) && it->second.enabled;
}

bool KeyDetector::StartMonitoring() {
    if (m_running.load()) {
        log_debug("KeyDetector: Already running");
        return true;
    }

    log_debug("KeyDetector: Starting key monitoring");

    try {
        m_shouldStop.store(false);
        m_hookThread = std::thread(&KeyDetector::HookThreadProc, this);

        // Wait a short time to ensure the thread starts properly
        std::this_thread::sleep_for(std::chrono::milliseconds(10));

        if (!m_running.load()) {
            log_debug("KeyDetector: Failed to start hook thread");
            if (m_hookThread.joinable()) {
                m_shouldStop.store(true);
                m_hookThread.join();
            }
            return false;
        }

        log_debug("KeyDetector: Key monitoring started successfully");
        return true;
    } catch (const std::exception& e) {
        log_debug("KeyDetector: Exception starting monitoring: " + std::string(e.what()));
        return false;
    }
}

void KeyDetector::StopMonitoring() {
    if (!m_running.load() && !m_hookThread.joinable()) {
        log_debug("KeyDetector: Not running, nothing to stop");
        return;
    }

    log_debug("KeyDetector: Stopping key monitoring");

    m_shouldStop.store(true);

    // Post a quit message to the hook thread's message loop
    if (m_hookThread.joinable()) {
        PostThreadMessage(GetThreadId(m_hookThread.native_handle()), WM_QUIT, 0, 0);
        m_hookThread.join();
    }

    m_running.store(false);
    log_debug("KeyDetector: Key monitoring stopped");
}

void KeyDetector::HookThreadProc() {
    RunOwnedBoundary(keyBoundaryFailure, "key-hook-thread", [&] {
    log_debug("KeyDetector: Hook thread starting");

    // Initialize COM for this thread
    HRESULT hr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    if (FAILED(hr)) {
        log_debug("KeyDetector: Failed to initialize COM: HRESULT=0x" +
                 std::to_string(static_cast<unsigned long>(hr)));
        return;
    }

    bool hooksInstalled = InstallHooks();
    if (!hooksInstalled) {
        log_debug("KeyDetector: Failed to install hooks");
        CoUninitialize();
        return;
    }

    m_running.store(true);
    log_debug("KeyDetector: Hooks installed, entering message loop");

    // Message loop
    MSG msg;
    while (!m_shouldStop.load()) {
        BOOL result = GetMessage(&msg, nullptr, 0, 0);

        if (result == 0) {  // WM_QUIT
            log_debug("KeyDetector: Received WM_QUIT, exiting message loop");
            break;
        } else if (result == -1) {  // Error
            log_debug("KeyDetector: GetMessage error: " + std::to_string(GetLastError()));
            break;
        } else {
            TranslateMessage(&msg);
            DispatchMessage(&msg);
        }
    }

    UninstallHooks();
    CoUninitialize();
    m_running.store(false);
    log_debug("KeyDetector: Hook thread exiting");

    }, [this](bool completed) noexcept { if (!completed) { if (m_keyboardHook) UnhookWindowsHookEx(m_keyboardHook); if (m_mouseHook) UnhookWindowsHookEx(m_mouseHook); m_keyboardHook = nullptr; m_mouseHook = nullptr; m_running.store(false); m_shouldStop.store(true); } });
}

bool KeyDetector::InstallHooks() {
    // Install keyboard hook
    m_keyboardHook = SetWindowsHookEx(
        WH_KEYBOARD_LL,
        KeyboardHookProc,
        GetModuleHandle(nullptr),
        0
    );

    if (!m_keyboardHook) {
        DWORD error = GetLastError();
        log_debug("KeyDetector: Failed to install keyboard hook: " + std::to_string(error));
        return false;
    }

    // Install mouse hook
    m_mouseHook = SetWindowsHookEx(
        WH_MOUSE_LL,
        MouseHookProc,
        GetModuleHandle(nullptr),
        0
    );

    if (!m_mouseHook) {
        DWORD error = GetLastError();
        log_debug("KeyDetector: Failed to install mouse hook: " + std::to_string(error));
        UnhookWindowsHookEx(m_keyboardHook);
        m_keyboardHook = nullptr;
        return false;
    }

    log_debug("KeyDetector: Both hooks installed successfully");
    return true;
}

void KeyDetector::UninstallHooks() {
    if (m_keyboardHook) {
        UnhookWindowsHookEx(m_keyboardHook);
        m_keyboardHook = nullptr;
        log_debug("KeyDetector: Keyboard hook uninstalled");
    }

    if (m_mouseHook) {
        UnhookWindowsHookEx(m_mouseHook);
        m_mouseHook = nullptr;
        log_debug("KeyDetector: Mouse hook uninstalled");
    }
}

LRESULT CALLBACK KeyDetector::KeyboardHookProc(int nCode, WPARAM wParam, LPARAM lParam) {
    LRESULT result = 0;
    RunOwnedBoundary(keyBoundaryFailure, "keyboard-hook-callback", [&] {
        result = [&]() -> LRESULT {
    if (nCode == HC_ACTION) {
        KBDLLHOOKSTRUCT* pKeyboard = reinterpret_cast<KBDLLHOOKSTRUCT*>(lParam);
        KeyDetector& instance = GetInstance();

        // Only process keyboard events for monitored keys
        if (instance.IsKeyMonitored(KeyType::KEYBOARD_KEY, pKeyboard->vkCode)) {
            KeyEventType eventType = instance.GetKeyEventTypeFromMessage(wParam, KeyType::KEYBOARD_KEY);
            KeyEvent event(KeyType::KEYBOARD_KEY, pKeyboard->vkCode, eventType, GetTickCount64());
            instance.ProcessKeyEvent(event);
        }
    }

    return CallNextHookEx(nullptr, nCode, wParam, lParam);

        }();
    }, OwnedBoundaryCompletion{});
    return result;
}

LRESULT CALLBACK KeyDetector::MouseHookProc(int nCode, WPARAM wParam, LPARAM lParam) {
    LRESULT result = 0;
    RunOwnedBoundary(keyBoundaryFailure, "mouse-hook-callback", [&] {
        result = [&]() -> LRESULT {
    if (nCode == HC_ACTION) {
        MSLLHOOKSTRUCT* pMouse = reinterpret_cast<MSLLHOOKSTRUCT*>(lParam);
        KeyDetector& instance = GetInstance();

        int mouseButton = 0;
        if (wParam == WM_XBUTTONDOWN || wParam == WM_XBUTTONUP) {
            // For X buttons, extract the button info from mouseData
            WORD buttonData = HIWORD(pMouse->mouseData);
            if (buttonData == XBUTTON1) {
                mouseButton = MOUSE_X1_BUTTON;
            } else if (buttonData == XBUTTON2) {
                mouseButton = MOUSE_X2_BUTTON;
            }
        } else {
            mouseButton = instance.GetMouseButtonFromMessage(wParam);
        }

        // Only process mouse button events for monitored buttons (skip unknown buttons)
        if (mouseButton != 0 && instance.IsKeyMonitored(KeyType::MOUSE_BUTTON, mouseButton)) {
            KeyEventType eventType = instance.GetKeyEventTypeFromMessage(wParam, KeyType::MOUSE_BUTTON);
            KeyEvent event(KeyType::MOUSE_BUTTON, mouseButton, eventType, GetTickCount64());
            instance.ProcessKeyEvent(event);
        }
    }

    return CallNextHookEx(nullptr, nCode, wParam, lParam);

        }();
    }, OwnedBoundaryCompletion{});
    return result;
}

void KeyDetector::ProcessKeyEvent(const KeyEvent& event) {
    LOG_HOTPATH("KeyDetector: Processing key event - type=" + std::to_string(static_cast<int>(event.keyType)) +
             ", code=" + std::to_string(event.keyCode) +
             ", event=" + std::to_string(static_cast<int>(event.eventType)));

    // Send event to JavaScript via the notifier
    NotifyKeyEvent(event);
}

bool KeyDetector::ShouldProcessKeyboardEvent(int vkCode) const {
    // Use the IsKeyMonitored method for consistent filtering
    return IsKeyMonitored(KeyType::KEYBOARD_KEY, vkCode);
}

bool KeyDetector::ShouldProcessMouseEvent(int mouseButton) const {
    // Use the IsKeyMonitored method for consistent filtering
    return IsKeyMonitored(KeyType::MOUSE_BUTTON, mouseButton);
}

int KeyDetector::GetMouseButtonFromMessage(WPARAM wParam) const {
    switch (wParam) {
        case WM_LBUTTONDOWN:
        case WM_LBUTTONUP:
            return MOUSE_LEFT_BUTTON;
        case WM_RBUTTONDOWN:
        case WM_RBUTTONUP:
            return MOUSE_RIGHT_BUTTON;
        case WM_MBUTTONDOWN:
        case WM_MBUTTONUP:
            return MOUSE_MIDDLE_BUTTON;
        case WM_XBUTTONDOWN:
        case WM_XBUTTONUP:
            // X buttons are handled in the hook procedure by extracting from mouseData
            return 0;
        default:
            return 0; // Unknown button
    }
}

KeyEventType KeyDetector::GetKeyEventTypeFromMessage(WPARAM wParam, KeyType keyType) const {
    if (keyType == KeyType::KEYBOARD_KEY) {
        switch (wParam) {
            case WM_KEYDOWN:
            case WM_SYSKEYDOWN:
                return KeyEventType::KEY_DOWN;
            case WM_KEYUP:
            case WM_SYSKEYUP:
                return KeyEventType::KEY_UP;
            default:
                return KeyEventType::KEY_DOWN; // Default fallback
        }
    } else if (keyType == KeyType::MOUSE_BUTTON) {
        switch (wParam) {
            case WM_LBUTTONDOWN:
            case WM_RBUTTONDOWN:
            case WM_MBUTTONDOWN:
            case WM_XBUTTONDOWN:
                return KeyEventType::KEY_DOWN;
            case WM_LBUTTONUP:
            case WM_RBUTTONUP:
            case WM_MBUTTONUP:
            case WM_XBUTTONUP:
                return KeyEventType::KEY_UP;
            default:
                return KeyEventType::KEY_DOWN; // Default fallback
        }
    }

    return KeyEventType::KEY_DOWN; // Default fallback
}
