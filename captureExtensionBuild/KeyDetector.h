#pragma once
#include <windows.h>
#include <thread>
#include <atomic>
#include <mutex>
#include <unordered_map>
#include <memory>
#include <cstdint>

// Key type enumeration
enum class KeyType {
    KEYBOARD_KEY,    // Standard keyboard keys
    MOUSE_BUTTON     // Mouse buttons (left, right, middle, X1, X2)
};

// Key event type enumeration
enum class KeyEventType {
    KEY_DOWN,
    KEY_UP
};

// Configuration for individual keys
struct KeyConfig {
    KeyType type;
    int code;        // Virtual key code or mouse button code
    bool enabled;    // Whether to monitor this key

    KeyConfig() : type(KeyType::KEYBOARD_KEY), code(0), enabled(false) {}
    KeyConfig(KeyType t, int c, bool e) : type(t), code(c), enabled(e) {}
};

// Key event structure
struct KeyEvent {
    KeyType keyType;
    int keyCode;
    KeyEventType eventType;
    uint64_t timestamp;  // GetTickCount64() timestamp

    KeyEvent() : keyType(KeyType::KEYBOARD_KEY), keyCode(0), eventType(KeyEventType::KEY_DOWN), timestamp(0) {}
    KeyEvent(KeyType type, int code, KeyEventType event, uint64_t ts) 
        : keyType(type), keyCode(code), eventType(event), timestamp(ts) {}
};

// Mouse button constants for consistency
constexpr int MOUSE_LEFT_BUTTON = 1;
constexpr int MOUSE_RIGHT_BUTTON = 2;
constexpr int MOUSE_MIDDLE_BUTTON = 3;
constexpr int MOUSE_X1_BUTTON = 4;  // Mouse button 4
constexpr int MOUSE_X2_BUTTON = 5;  // Mouse button 5

/**
 * KeyDetector class - Singleton that manages global key and mouse button detection
 * using Windows low-level hooks. Runs in a dedicated thread to avoid blocking
 * main capture operations.
 */
class KeyDetector {
private:

    std::thread m_hookThread;
    std::atomic<bool> m_running;
    std::atomic<bool> m_shouldStop;
    mutable std::mutex m_configMutex;
    std::unordered_map<int, KeyConfig> m_monitoredKeys;
    
    // Windows hook handles
    HHOOK m_keyboardHook;
    HHOOK m_mouseHook;

    // Constructor is private for singleton pattern
    KeyDetector();

public:
    // Destructor
    ~KeyDetector();

    // Singleton access - thread-safe
    static KeyDetector& GetInstance();

    // Delete copy constructor and assignment operator
    KeyDetector(const KeyDetector&) = delete;
    KeyDetector& operator=(const KeyDetector&) = delete;

    // Configuration methods - thread-safe
    void SetKeyMonitoring(KeyType type, int code, bool enabled);
    void ClearAllKeys();
    bool IsKeyMonitored(KeyType type, int code) const;

    // Lifecycle methods
    bool StartMonitoring();
    void StopMonitoring();
    bool IsRunning() const { return m_running.load(); }

    // Windows hook procedures (must be static for Windows API)
    static LRESULT CALLBACK KeyboardHookProc(int nCode, WPARAM wParam, LPARAM lParam);
    static LRESULT CALLBACK MouseHookProc(int nCode, WPARAM wParam, LPARAM lParam);

private:
    // Internal methods
    void HookThreadProc();
    void ProcessKeyEvent(const KeyEvent& event);
    bool InstallHooks();
    void UninstallHooks();
    
    // Helper methods for key processing
    bool ShouldProcessKeyboardEvent(int vkCode) const;
    bool ShouldProcessMouseEvent(int mouseButton) const;
    int GetMouseButtonFromMessage(WPARAM wParam) const;
    KeyEventType GetKeyEventTypeFromMessage(WPARAM wParam, KeyType keyType) const;
};