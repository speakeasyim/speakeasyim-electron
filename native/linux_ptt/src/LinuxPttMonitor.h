#pragma once
#include <linux/input.h>
#include <sys/types.h>
#include <chrono>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <vector>
struct Binding { std::string keyType; int storedCode = 0; std::vector<int> evdevCodes; };
struct OpenedDevice { int fd; dev_t rdev; std::string seat; };
enum class KeyState { Held, NotHeld, Unreadable };
class InputDeviceSource {
public:
    virtual ~InputDeviceSource() = default;
    virtual std::vector<std::string> ListPaths() = 0;
    virtual std::optional<OpenedDevice> Open(const std::string&, int&) = 0;
    virtual bool StillPresent(const std::string&, dev_t) = 0;
    virtual KeyState ReadKeyState(int, const std::vector<int>&) = 0;
};
class SessionGate {
public:
    virtual ~SessionGate() = default;
    virtual const std::string& Seat() const = 0;
    virtual bool AllowsInput() = 0;
};
Binding BuildBinding(const std::string&, int, const std::string&);
class LinuxPttMonitor {
public:
    LinuxPttMonitor(InputDeviceSource&, SessionGate&, std::function<void(const Binding&, const char*)>, std::chrono::milliseconds);
    ~LinuxPttMonitor();
    void SetBinding(const Binding&);
    void ClearBinding();
private:
    class Impl;
    std::unique_ptr<Impl> impl_;
};
