#include "LinuxPttMonitor.h"

#include <linux/input.h>
#include <poll.h>
#include <sys/inotify.h>
#include <unistd.h>

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <cmath>
#include <cstring>
#include <dirent.h>
#include <fcntl.h>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

bool ContainsCode(const Binding& binding, int evdevCode) {
    return std::find(binding.evdevCodes.begin(), binding.evdevCodes.end(), evdevCode) != binding.evdevCodes.end();
}

int KeyboardEvdevCodeForDomCode(const std::string& code) {
    static const std::pair<const char*, int> keys[] = {
        {"Backspace", KEY_BACKSPACE},
        {"Tab", KEY_TAB},
        {"Enter", KEY_ENTER},
        {"Pause", KEY_PAUSE},
        {"CapsLock", KEY_CAPSLOCK},
        {"Escape", KEY_ESC},
        {"Space", KEY_SPACE},
        {"PageUp", KEY_PAGEUP},
        {"PageDown", KEY_PAGEDOWN},
        {"End", KEY_END},
        {"Home", KEY_HOME},
        {"ArrowLeft", KEY_LEFT},
        {"ArrowUp", KEY_UP},
        {"ArrowRight", KEY_RIGHT},
        {"ArrowDown", KEY_DOWN},
        {"PrintScreen", KEY_SYSRQ},
        {"Insert", KEY_INSERT},
        {"Delete", KEY_DELETE},
        {"ContextMenu", KEY_COMPOSE},
        {"NumpadMultiply", KEY_KPASTERISK},
        {"NumpadAdd", KEY_KPPLUS},
        {"NumpadSubtract", KEY_KPMINUS},
        {"NumpadDecimal", KEY_KPDOT},
        {"NumpadDivide", KEY_KPSLASH},
        {"NumLock", KEY_NUMLOCK},
        {"ScrollLock", KEY_SCROLLLOCK},
        {"Semicolon", KEY_SEMICOLON},
        {"Equal", KEY_EQUAL},
        {"Comma", KEY_COMMA},
        {"Minus", KEY_MINUS},
        {"Period", KEY_DOT},
        {"Slash", KEY_SLASH},
        {"Backquote", KEY_GRAVE},
        {"BracketLeft", KEY_LEFTBRACE},
        {"Backslash", KEY_BACKSLASH},
        {"BracketRight", KEY_RIGHTBRACE},
        {"Quote", KEY_APOSTROPHE},
        {"NumpadEnter", KEY_KPENTER},
        {"ShiftLeft", KEY_LEFTSHIFT},
        {"ShiftRight", KEY_RIGHTSHIFT},
        {"ControlLeft", KEY_LEFTCTRL},
        {"ControlRight", KEY_RIGHTCTRL},
        {"AltLeft", KEY_LEFTALT},
        {"AltRight", KEY_RIGHTALT},
        {"MetaLeft", KEY_LEFTMETA},
        {"MetaRight", KEY_RIGHTMETA},
        {"IntlBackslash", KEY_102ND},
        {"KeyA", KEY_A},
        {"KeyB", KEY_B},
        {"KeyC", KEY_C},
        {"KeyD", KEY_D},
        {"KeyE", KEY_E},
        {"KeyF", KEY_F},
        {"KeyG", KEY_G},
        {"KeyH", KEY_H},
        {"KeyI", KEY_I},
        {"KeyJ", KEY_J},
        {"KeyK", KEY_K},
        {"KeyL", KEY_L},
        {"KeyM", KEY_M},
        {"KeyN", KEY_N},
        {"KeyO", KEY_O},
        {"KeyP", KEY_P},
        {"KeyQ", KEY_Q},
        {"KeyR", KEY_R},
        {"KeyS", KEY_S},
        {"KeyT", KEY_T},
        {"KeyU", KEY_U},
        {"KeyV", KEY_V},
        {"KeyW", KEY_W},
        {"KeyX", KEY_X},
        {"KeyY", KEY_Y},
        {"KeyZ", KEY_Z},
        {"Digit0", KEY_0},
        {"Digit1", KEY_1},
        {"Digit2", KEY_2},
        {"Digit3", KEY_3},
        {"Digit4", KEY_4},
        {"Digit5", KEY_5},
        {"Digit6", KEY_6},
        {"Digit7", KEY_7},
        {"Digit8", KEY_8},
        {"Digit9", KEY_9},
        {"Numpad0", KEY_KP0},
        {"Numpad1", KEY_KP1},
        {"Numpad2", KEY_KP2},
        {"Numpad3", KEY_KP3},
        {"Numpad4", KEY_KP4},
        {"Numpad5", KEY_KP5},
        {"Numpad6", KEY_KP6},
        {"Numpad7", KEY_KP7},
        {"Numpad8", KEY_KP8},
        {"Numpad9", KEY_KP9},
        {"F1", KEY_F1},
        {"F2", KEY_F2},
        {"F3", KEY_F3},
        {"F4", KEY_F4},
        {"F5", KEY_F5},
        {"F6", KEY_F6},
        {"F7", KEY_F7},
        {"F8", KEY_F8},
        {"F9", KEY_F9},
        {"F10", KEY_F10},
        {"F11", KEY_F11},
        {"F12", KEY_F12},
        {"F13", KEY_F13},
        {"F14", KEY_F14},
        {"F15", KEY_F15},
        {"F16", KEY_F16},
        {"F17", KEY_F17},
        {"F18", KEY_F18},
        {"F19", KEY_F19},
        {"F20", KEY_F20},
        {"F21", KEY_F21},
        {"F22", KEY_F22},
        {"F23", KEY_F23},
        {"F24", KEY_F24},
    };
    for (const auto& key : keys) if (code == key.first) return key.second;
    return 0;
}

std::vector<int> MouseEvdevCodesForStoredCode(int keyCode) {
    switch (keyCode) {
        case 1:
            return { BTN_LEFT };
        case 2:
            return { BTN_RIGHT };
        case 3:
            return { BTN_MIDDLE };
        case 4:
            return { BTN_SIDE, BTN_BACK };
        case 5:
            return { BTN_EXTRA, BTN_FORWARD };
        default:
            return {};
    }
}

Binding BuildBinding(const std::string& keyType, int keyCode, const std::string& keyName) {
    if (keyType != "keyboard" && keyType != "mouse") throw std::runtime_error("PTT_UNSUPPORTED_KEY: Invalid key type");
    auto codes = MouseEvdevCodesForStoredCode(keyCode);
    if (keyType == "keyboard") {
        int code = KeyboardEvdevCodeForDomCode(keyName);
        if (!code) throw std::runtime_error("PTT_UNSUPPORTED_KEY: Unsupported keyboard key for Linux evdev push-to-talk: " + keyName);
        codes = {code};
    }
    if (codes.empty()) throw std::runtime_error("PTT_UNSUPPORTED_KEY: Unsupported key");
    return {keyType, keyCode, codes};
}
class LinuxPttMonitor::Impl {
public:
    Impl(InputDeviceSource& source, SessionGate& gate, std::function<void(const Binding&, const char*)> emit, std::chrono::milliseconds interval)
        : source_(source), gate_(gate), emit_(std::move(emit)), interval_(interval) {}
    ~Impl() { ClearBinding(); }
    void SetBinding(const Binding& binding) {
        ClearBinding();
        binding_ = binding;
        permissionDenied_ = false;
        RescanDevices();
        if (devices_.empty()) {
            throw std::runtime_error(permissionDenied_ ?
                "PTT_INPUT_PERMISSION_DENIED: Push-to-talk needs read access to this seat's input devices. Check your distro input permissions, then log out and back in." :
                "PTT_INPUT_UNAVAILABLE: No readable input devices on this seat.");
        }
        if (pipe2(wakePipe_, O_NONBLOCK | O_CLOEXEC) != 0) {
            CloseDevices();
            throw std::runtime_error("PTT_INPUT_UNAVAILABLE: Unable to create wake pipe");
        }
        inotifyFd_ = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
        if (inotifyFd_ >= 0) inotify_add_watch(inotifyFd_, "/dev/input", IN_CREATE | IN_DELETE | IN_MOVED_FROM | IN_MOVED_TO | IN_ATTRIB);
        running_ = true;
        try { worker_ = std::thread([this] { Run(); }); }
        catch (...) { ClearBinding(); throw; }
    }
    void ClearBinding() {
        running_ = false;
        if (wakePipe_[1] >= 0) { const char byte = 1; auto result = write(wakePipe_[1], &byte, 1); (void)result; }
        if (worker_.joinable()) worker_.join();
        ReleaseIfPressed();
        CloseDevices();
        for (auto& fd : wakePipe_) { if (fd >= 0) close(fd); fd = -1; }
        if (inotifyFd_ >= 0) close(inotifyFd_);
        inotifyFd_ = -1;
    }
private:
    struct Device { std::string path; OpenedDevice opened; bool dead = false; bool dropping = false; };
    void CloseDevices() { for (auto& d : devices_) close(d.opened.fd); devices_.clear(); retired_.clear(); }
    void ReleaseIfPressed() { if (pressed_) { pressed_ = false; emit_(binding_, "up"); } }
    void RetireUnreadable(std::vector<Device>::iterator& it) {
        retired_.emplace_back(it->path, it->opened.rdev);
        close(it->opened.fd);
        it = devices_.erase(it);
    }
    bool IsRetired(const std::string& path) const {
        return std::any_of(retired_.begin(), retired_.end(), [&](const auto& r) { return r.first == path; });
    }
    void ReconcileHeldKeys() {
        bool held = false;
        for (auto it = devices_.begin(); it != devices_.end();) {
            if (it->dead || it->dropping) { ++it; continue; }
            const auto state = source_.ReadKeyState(it->opened.fd, binding_.evdevCodes);
            if (state == KeyState::Unreadable) { RetireUnreadable(it); continue; }
            held = held || state == KeyState::Held;
            ++it;
        }
        if (!pressed_) return;
        if (!gate_.AllowsInput() || !held) ReleaseIfPressed();
    }
    void RescanDevices() {
        const auto paths = source_.ListPaths();
        retired_.erase(std::remove_if(retired_.begin(), retired_.end(), [&](const auto& r) {
            return std::find(paths.begin(), paths.end(), r.first) == paths.end() || !source_.StillPresent(r.first, r.second);
        }), retired_.end());
        for (auto it = devices_.begin(); it != devices_.end();) {
            if (it->dead || std::find(paths.begin(), paths.end(), it->path) == paths.end() || !source_.StillPresent(it->path, it->opened.rdev)) {
                close(it->opened.fd); it = devices_.erase(it);
            } else ++it;
        }
        for (const auto& path : paths) {
            if (IsRetired(path)) continue;
            if (std::any_of(devices_.begin(), devices_.end(), [&](const Device& d) { return d.path == path; })) continue;
            int error = 0;
            auto opened = source_.Open(path, error);
            if (opened) {
                if (opened->seat == gate_.Seat()) devices_.push_back({path, *opened});
                else close(opened->fd);
            }
            else if (error == EACCES || error == EPERM) permissionDenied_ = true;
        }
        ReconcileHeldKeys();
    }
    void HandleInputEvent(Device& device, const input_event& event, bool& reconcile) {
        if (event.type == EV_SYN && event.code == SYN_DROPPED) { device.dropping = true; return; }
        if (device.dropping) {
            if (event.type == EV_SYN && event.code == SYN_REPORT) { device.dropping = false; reconcile = true; }
            return;
        }
        if (event.type != EV_KEY || !ContainsCode(binding_, event.code)) return;
        if (event.value == 0) reconcile = true;
        if (event.value == 1 && !pressed_ && running_ && gate_.AllowsInput()) { pressed_ = true; emit_(binding_, "down"); }
    }
    void DrainFd(int fd) { char bytes[4096]; while (read(fd, bytes, sizeof bytes) > 0) {} }
    void Run() {
        auto nextTick = std::chrono::steady_clock::now() + interval_;
        while (running_) {
            std::vector<pollfd> fds{{wakePipe_[0], POLLIN, 0}, {inotifyFd_, POLLIN, 0}};
            for (const auto& d : devices_) fds.push_back({d.opened.fd, POLLIN, 0});
            auto remaining = std::chrono::duration_cast<std::chrono::milliseconds>(nextTick - std::chrono::steady_clock::now()).count();
            int result = poll(fds.data(), fds.size(), static_cast<int>(std::max<int64_t>(0, remaining)));
            if (!running_) break;
            if (result < 0) { if (errno == EINTR) continue; ReleaseIfPressed(); break; }
            if (fds[0].revents) DrainFd(wakePipe_[0]);
            bool rescan = std::chrono::steady_clock::now() >= nextTick;
            bool reconcile = false;
            if (fds[1].revents) { DrainFd(inotifyFd_); rescan = true; }
            for (size_t i = 0; i < devices_.size(); ++i) {
                auto& device = devices_[i];
                const auto revents = fds[i + 2].revents;
                if (revents & POLLIN) {
                    input_event events[32];
                    while (true) {
                        auto bytes = read(device.opened.fd, events, sizeof events);
                        if (bytes < 0) {
                            if (errno == EINTR) continue;
                            if (errno != EAGAIN && errno != EWOULDBLOCK) device.dead = true;
                            break;
                        }
                        if (bytes == 0) { device.dead = true; break; }
                        for (size_t j = 0; j < static_cast<size_t>(bytes) / sizeof(input_event); ++j) HandleInputEvent(device, events[j], reconcile);
                    }
                }
                if (revents & (POLLERR | POLLHUP | POLLNVAL)) device.dead = true;
                rescan = rescan || device.dead;
            }
            if (rescan) { RescanDevices(); nextTick = std::chrono::steady_clock::now() + interval_; }
            else if (reconcile) ReconcileHeldKeys();
        }
        ReleaseIfPressed();
    }
    InputDeviceSource& source_;
    SessionGate& gate_;
    std::function<void(const Binding&, const char*)> emit_;
    std::chrono::milliseconds interval_;
    std::vector<Device> devices_;
    std::vector<std::pair<std::string, dev_t>> retired_;
    Binding binding_;
    bool pressed_ = false;
    bool permissionDenied_ = false;
    std::atomic<bool> running_{false};
    std::thread worker_;
    int wakePipe_[2]{-1, -1};
    int inotifyFd_ = -1;
};

LinuxPttMonitor::LinuxPttMonitor(InputDeviceSource& s, SessionGate& g, std::function<void(const Binding&, const char*)> e, std::chrono::milliseconds i)
    : impl_(std::make_unique<Impl>(s, g, std::move(e), i)) {}
LinuxPttMonitor::~LinuxPttMonitor() = default;
void LinuxPttMonitor::SetBinding(const Binding& b) { impl_->SetBinding(b); }
void LinuxPttMonitor::ClearBinding() { impl_->ClearBinding(); }
