#pragma once
#include "LinuxPttMonitor.h"
class EvdevInputDeviceSource : public InputDeviceSource {
public:
    std::vector<std::string> ListPaths() override;
    std::optional<OpenedDevice> Open(const std::string&, int&) override;
    bool StillPresent(const std::string&, dev_t) override;
    KeyState ReadKeyState(int, const std::vector<int>&) override;
};
class LogindSessionGate : public SessionGate {
public:
    LogindSessionGate();
    ~LogindSessionGate();
    const std::string& Seat() const override { return seat_; }
    bool AllowsInput() override;
private:
    struct State;
    std::unique_ptr<State> state_;
    std::string seat_;
};
