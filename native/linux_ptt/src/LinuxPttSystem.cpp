#include "LinuxPttSystem.h"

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

#include <sys/stat.h>
#include <sys/ioctl.h>
#include <libudev.h>
#include <gio/gio.h>
std::string PttErrorMessage(const std::string& code, const std::string& detail) { return code + ": " + detail; }
constexpr const char* kInputUnavailableCode = "PTT_INPUT_UNAVAILABLE";
constexpr const char* kPermissionDeniedCode = "PTT_INPUT_PERMISSION_DENIED";
std::vector<std::string> EvdevInputDeviceSource::ListPaths() {
    std::vector<std::string> paths;
    DIR* dir = opendir("/dev/input");
    if (!dir) {
        if (errno == ENOENT || errno == ENOTDIR) {
            return paths;
        }
        if (errno == EACCES || errno == EPERM) {
            throw std::runtime_error(PttErrorMessage(
                kPermissionDeniedCode,
                "Global push-to-talk needs read access to /dev/input/event*. Add the user to the input group or install a distro udev policy, then log out and back in."
            ));
        }
        throw std::runtime_error(
            PttErrorMessage(kInputUnavailableCode, std::string("Unable to open /dev/input: ") + std::strerror(errno))
        );
    }

    while (dirent* entry = readdir(dir)) {
        const std::string name(entry->d_name);
        if (name.rfind("event", 0) == 0) {
            paths.push_back("/dev/input/" + name);
        }
    }

    closedir(dir);
    std::sort(paths.begin(), paths.end());
    return paths;
}

std::optional<OpenedDevice> EvdevInputDeviceSource::Open(const std::string& path, int& error) {
    int fd = open(path.c_str(), O_RDONLY | O_NONBLOCK | O_CLOEXEC);
    if (fd < 0) { error = errno; return std::nullopt; }
    struct stat st{};
    if (fstat(fd, &st) != 0) { error = errno; close(fd); return std::nullopt; }
    std::unique_ptr<udev, decltype(&udev_unref)> context(udev_new(), udev_unref);
    if (!context) { error = ENOMEM; close(fd); return std::nullopt; }
    std::unique_ptr<udev_device, decltype(&udev_device_unref)> device(udev_device_new_from_devnum(context.get(), 'c', st.st_rdev), udev_device_unref);
    if (!device) { error = ENODEV; close(fd); return std::nullopt; }
    const char* seat = udev_device_get_property_value(device.get(), "ID_SEAT");
    return OpenedDevice{fd, st.st_rdev, seat ? seat : "seat0"};
}
bool EvdevInputDeviceSource::StillPresent(const std::string& path, dev_t rdev) {
    struct stat st{}; return stat(path.c_str(), &st) == 0 && st.st_rdev == rdev;
}
KeyState EvdevInputDeviceSource::ReadKeyState(int fd, const std::vector<int>& codes) {
    constexpr size_t wordBits = sizeof(unsigned long) * 8;
    unsigned long bits[(KEY_CNT + wordBits - 1) / wordBits]{};
    if (ioctl(fd, EVIOCGKEY(sizeof bits), bits) < 0) return KeyState::Unreadable;
    for (int code : codes) {
        if (code >= 0 && code < KEY_CNT && (bits[code / wordBits] & (1UL << (code % wordBits)))) return KeyState::Held;
    }
    return KeyState::NotHeld;
}
struct LogindSessionGate::State {
    GDBusConnection* connection = nullptr;
    std::string path;
    ~State() { if (connection) g_object_unref(connection); }
    GVariant* Properties() {
        return g_dbus_connection_call_sync(connection, "org.freedesktop.login1", path.c_str(),
            "org.freedesktop.DBus.Properties", "GetAll", g_variant_new("(s)", "org.freedesktop.login1.Session"),
            G_VARIANT_TYPE("(a{sv})"), G_DBUS_CALL_FLAGS_NONE, 250, nullptr, nullptr);
    }
};
LogindSessionGate::LogindSessionGate() : state_(std::make_unique<State>()) {
    GError* error = nullptr;
    state_->connection = g_bus_get_sync(G_BUS_TYPE_SYSTEM, nullptr, &error);
    if (!state_->connection) {
        std::string detail = error ? error->message : "No system bus";
        if (error) g_error_free(error);
        throw std::runtime_error("PTT_SESSION_UNAVAILABLE: " + detail);
    }
    GVariant* session = g_dbus_connection_call_sync(state_->connection, "org.freedesktop.login1", "/org/freedesktop/login1",
        "org.freedesktop.login1.Manager", "GetSessionByPID", g_variant_new("(u)", static_cast<guint32>(getpid())),
        G_VARIANT_TYPE("(o)"), G_DBUS_CALL_FLAGS_NONE, 250, nullptr, nullptr);
    if (!session) throw std::runtime_error("PTT_SESSION_UNAVAILABLE: No local logind session for push-to-talk");
    const char* sessionPath = nullptr;
    g_variant_get(session, "(&o)", &sessionPath);
    state_->path = sessionPath;
    g_variant_unref(session);
    GVariant* properties = state_->Properties();
    if (!properties) throw std::runtime_error("PTT_SESSION_UNAVAILABLE: Cannot read logind session");
    GVariant* dict = g_variant_get_child_value(properties, 0);
    GVariant* seat = g_variant_lookup_value(dict, "Seat", G_VARIANT_TYPE("(so)"));
    if (seat) {
        const char* id = nullptr; const char* seatPath = nullptr;
        g_variant_get(seat, "(&s&o)", &id, &seatPath);
        seat_ = id;
        g_variant_unref(seat);
    }
    g_variant_unref(dict);
    g_variant_unref(properties);
    if (seat_.empty()) throw std::runtime_error("PTT_SESSION_UNAVAILABLE: Push-to-talk requires a local session with a seat");
}
LogindSessionGate::~LogindSessionGate() = default;
bool LogindSessionGate::AllowsInput() {
    GVariant* properties = state_->Properties();
    if (!properties) return false;
    GVariant* dict = g_variant_get_child_value(properties, 0);
    gboolean active = false, locked = true;
    bool valid = g_variant_lookup(dict, "Active", "b", &active) && g_variant_lookup(dict, "LockedHint", "b", &locked);
    g_variant_unref(dict);
    g_variant_unref(properties);
    return valid && active && !locked;
}
