#include "util.h"
#include <winrt/Windows.System.h>
#include <DispatcherQueue.h> // Include the DispatcherQueue header
#include "debug_log.h" // Ensure logging is available
#include <mferror.h>
#include <TlHelp32.h>
#include <Psapi.h>
#include <unordered_set>
#include <sstream>
#include <iomanip>
#include <algorithm>
#include <cstdio>
#include <limits>
#include <optional>
#include <string_view>
#include <vector>


// Include necessary libraries
#pragma comment(lib, "Psapi.lib")

namespace util
{
    namespace
    {
        constexpr uint16_t ReadLittleEndian16(std::string_view value, size_t offset)
        {
            return static_cast<uint16_t>(static_cast<uint8_t>(value[offset])) |
                static_cast<uint16_t>(static_cast<uint8_t>(value[offset + 1]) << 8);
        }

        constexpr uint32_t ChromiumPersistentHash(std::string_view value)
        {
            if (value.empty() || value.size() > static_cast<size_t>(std::numeric_limits<int>::max())) {
                return 0;
            }

            uint32_t hash = static_cast<uint32_t>(value.size());
            uint32_t remainder = static_cast<uint32_t>(value.size() & 3);
            size_t blocks = value.size() >> 2;
            size_t offset = 0;
            while (blocks > 0) {
                hash += ReadLittleEndian16(value, offset);
                const uint32_t mixed = (static_cast<uint32_t>(ReadLittleEndian16(value, offset + 2)) << 11) ^ hash;
                hash = (hash << 16) ^ mixed;
                offset += 4;
                hash += hash >> 11;
                --blocks;
            }

            switch (remainder) {
            case 3:
                hash += ReadLittleEndian16(value, offset);
                hash ^= hash << 16;
                hash ^= static_cast<uint32_t>(static_cast<int32_t>(static_cast<int8_t>(value[offset + 2]))) << 18;
                hash += hash >> 11;
                break;
            case 2:
                hash += ReadLittleEndian16(value, offset);
                hash ^= hash << 11;
                hash += hash >> 17;
                break;
            case 1:
                hash += static_cast<uint32_t>(static_cast<int32_t>(static_cast<int8_t>(value[offset])));
                hash ^= hash << 10;
                hash += hash >> 1;
                break;
            default:
                break;
            }

            hash ^= hash << 3;
            hash += hash >> 5;
            hash ^= hash << 4;
            hash += hash >> 17;
            hash ^= hash << 25;
            hash += hash >> 6;
            return hash;
        }

        static_assert(ChromiumPersistentHash("") == 0u);
        static_assert(ChromiumPersistentHash("0/0/0") == 671097153u);
        static_assert(ChromiumPersistentHash("hello world") == 2794219650u);
        static_assert(ChromiumPersistentHash("123456789/0/1") == 2534784779u);
        static_assert(ChromiumPersistentHash("4294967295/-2147483648/4294967295") == 1088600165u);
        static_assert(ChromiumPersistentHash("\xF0") == 2524495555u);
        static_assert(ChromiumPersistentHash("\xF0\xF1") == 901867827u);
        static_assert(ChromiumPersistentHash("\xF0\xF1\xF2") == 52332316u);
        static_assert(ChromiumPersistentHash("\xF0\xF1\xF2\xF3") == 1053305007u);
        static_assert(ChromiumPersistentHash("\xF0\xF1\xF2\xF3\xF4") == 4170027104u);
        static_assert(ChromiumPersistentHash("\xF0\xF1\xF2\xF3\xF4\xF5") == 1891345481u);
        static_assert(ChromiumPersistentHash("\xF0\xF1\xF2\xF3\xF4\xF5\xF6") == 2246421829u);
        static_assert(ChromiumPersistentHash("\xF0\xF1\xF2\xF3\xF4\xF5\xF6\xF7") == 1241531838u);
        static_assert(ChromiumPersistentHash("\xF0\xF1\xF2\xF3\xF4\xF5\xF6\xF7\xF8") == 4191939542u);
        static_assert(ChromiumPersistentHash("\xF0\xF1\xF2\xF3\xF4\xF5\xF6\xF7\xF8\xF9") == 4100345281u);
        static_assert(ChromiumPersistentHash("\xF0\xF1\xF2\xF3\xF4\xF5\xF6\xF7\xF8\xF9\xFA") == 896950651u);

        std::optional<std::string> WideToUtf8(std::wstring_view value)
        {
            if (value.empty()) {
                return std::string();
            }
            const int required = WideCharToMultiByte(
                CP_UTF8,
                WC_ERR_INVALID_CHARS,
                value.data(),
                static_cast<int>(value.size()),
                nullptr,
                0,
                nullptr,
                nullptr
            );
            if (required <= 0) {
                return std::nullopt;
            }
            std::string converted(static_cast<size_t>(required), '\0');
            const int written = WideCharToMultiByte(
                CP_UTF8,
                WC_ERR_INVALID_CHARS,
                value.data(),
                static_cast<int>(value.size()),
                converted.data(),
                required,
                nullptr,
                nullptr
            );
            if (written != required) {
                return std::nullopt;
            }
            return converted;
        }

        std::optional<DISPLAYCONFIG_PATH_INFO> FindDisplayConfigPath(const MONITORINFOEXW& monitorInfo)
        {
            for (LONG result = ERROR_INSUFFICIENT_BUFFER; result == ERROR_INSUFFICIENT_BUFFER;) {
                UINT32 pathCount = 0;
                UINT32 modeCount = 0;
                if (GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &pathCount, &modeCount) != ERROR_SUCCESS) {
                    return std::nullopt;
                }
                std::vector<DISPLAYCONFIG_PATH_INFO> paths(pathCount);
                std::vector<DISPLAYCONFIG_MODE_INFO> modes(modeCount);
                result = QueryDisplayConfig(
                    QDC_ONLY_ACTIVE_PATHS,
                    &pathCount,
                    paths.data(),
                    &modeCount,
                    modes.data(),
                    nullptr
                );
                if (result != ERROR_SUCCESS) {
                    continue;
                }
                paths.resize(pathCount);
                for (const auto& path : paths) {
                    DISPLAYCONFIG_SOURCE_DEVICE_NAME sourceName = {};
                    sourceName.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME;
                    sourceName.header.size = sizeof(sourceName);
                    sourceName.header.adapterId = path.sourceInfo.adapterId;
                    sourceName.header.id = path.sourceInfo.id;
                    if (DisplayConfigGetDeviceInfo(&sourceName.header) == ERROR_SUCCESS &&
                        std::wstring_view(sourceName.viewGdiDeviceName) == std::wstring_view(monitorInfo.szDevice)) {
                        return path;
                    }
                }
                return std::nullopt;
            }
            return std::nullopt;
        }
    }

    std::optional<uint32_t> GetElectronDisplayId(HMONITOR monitorHandle)
    {
        if (monitorHandle == nullptr) {
            return std::nullopt;
        }
        MONITORINFOEXW monitorInfo = {};
        monitorInfo.cbSize = sizeof(monitorInfo);
        if (!GetMonitorInfoW(monitorHandle, &monitorInfo)) {
            return std::nullopt;
        }

        const auto path = FindDisplayConfigPath(monitorInfo);
        if (path.has_value()) {
            char identity[96] = {};
            const int written = std::snprintf(
                identity,
                sizeof(identity),
                "%lu/%li/%u",
                static_cast<unsigned long>(path->targetInfo.adapterId.LowPart),
                static_cast<long>(path->targetInfo.adapterId.HighPart),
                static_cast<unsigned int>(path->targetInfo.id)
            );
            if (written > 0 && static_cast<size_t>(written) < sizeof(identity)) {
                return ChromiumPersistentHash(std::string_view(identity, static_cast<size_t>(written)));
            }
        }

        const auto deviceName = WideToUtf8(std::wstring_view(monitorInfo.szDevice));
        if (!deviceName.has_value()) {
            return std::nullopt;
        }
        return ChromiumPersistentHash(*deviceName);
    }

    std::vector<DWORD> GetProcessIdsForWindow(HWND hwnd) {
        struct ProcessIdCollectionContext {
            std::unordered_set<DWORD> seenProcessIds;
            std::vector<DWORD> orderedProcessIds;
        };

        auto appendUniqueProcessId = [](ProcessIdCollectionContext& context, DWORD processId) {
            if (processId == 0) {
                return;
            }

            if (context.seenProcessIds.insert(processId).second) {
                context.orderedProcessIds.push_back(processId);
            }
        };

        ProcessIdCollectionContext context;

        DWORD mainProcessId = 0;
        GetWindowThreadProcessId(hwnd, &mainProcessId);
        appendUniqueProcessId(context, mainProcessId);

        // Enumerate child windows and get their process IDs
        EnumChildWindows(hwnd, [](HWND childHwnd, LPARAM lParam) -> BOOL {
            DWORD childProcessId;
            GetWindowThreadProcessId(childHwnd, &childProcessId);
            auto* context = reinterpret_cast<ProcessIdCollectionContext*>(lParam);
            if (childProcessId != 0 && context->seenProcessIds.insert(childProcessId).second) {
                context->orderedProcessIds.push_back(childProcessId);
            }
            return TRUE;
        }, reinterpret_cast<LPARAM>(&context));

        return context.orderedProcessIds;
    }

    std::wstring GetProcessName(DWORD processId) {
        HANDLE hProcess = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, FALSE, processId);
        if (hProcess == NULL) return L"";

        wchar_t szProcessName[MAX_PATH] = L"<unknown>";
        HMODULE hMod;
        DWORD cbNeeded;

        if (EnumProcessModules(hProcess, &hMod, sizeof(hMod), &cbNeeded)) {
            GetModuleBaseNameW(hProcess, hMod, szProcessName, sizeof(szProcessName)/sizeof(wchar_t));
        }

        CloseHandle(hProcess);
        return std::wstring(szProcessName);
    }

    DWORD GetTopmostProcessId(DWORD initialProcessId) {
        std::wstring targetProcessName = GetProcessName(initialProcessId);
        if (targetProcessName.empty()) return initialProcessId;

        DWORD currentProcessId = initialProcessId;
        DWORD parentProcessId = 0;
        bool foundTopmost = false;

        while (!foundTopmost) {
            HANDLE hSnapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if (hSnapshot == INVALID_HANDLE_VALUE) {
                log_debug("Failed to create process snapshot");
                return currentProcessId;
            }

            PROCESSENTRY32 pe32;
            pe32.dwSize = sizeof(PROCESSENTRY32);

            if (!Process32First(hSnapshot, &pe32)) {
                log_debug("Failed to get first process");
                CloseHandle(hSnapshot);
                return currentProcessId;
            }

            do {
                if (pe32.th32ProcessID == currentProcessId) {
                    parentProcessId = pe32.th32ParentProcessID;
                    break;
                }
            } while (Process32Next(hSnapshot, &pe32));

            CloseHandle(hSnapshot);

            if (parentProcessId == 0 || parentProcessId == currentProcessId) {
                foundTopmost = true;
            } else {
                std::wstring parentProcessName = GetProcessName(parentProcessId);
                if (parentProcessName != targetProcessName) {
                    foundTopmost = true;
                } else {
                    currentProcessId = parentProcessId;
                }
            }
        }

        return currentProcessId;
    }

    std::vector<DWORD> GetTopmostProcessIds(const std::vector<DWORD>& initialProcessIds) {
        std::unordered_set<DWORD> seenTopmostProcessIds;
        std::vector<DWORD> orderedTopmostProcessIds;

        for (DWORD pid : initialProcessIds) {
            DWORD topmostPid = GetTopmostProcessId(pid);
            if (topmostPid == 0) {
                continue;
            }

            if (seenTopmostProcessIds.insert(topmostPid).second) {
                orderedTopmostProcessIds.push_back(topmostPid);
            }
        }

        return orderedTopmostProcessIds;
    }

    
    std::string to_hex_string(HRESULT hr) {
        std::ostringstream oss;
        oss << "0x" << std::uppercase << std::hex << static_cast<unsigned int>(hr);
        return oss.str();
    }

    std::string describe_hresult(HRESULT hr) {
        auto trimMessage = [](std::string text) {
            while (!text.empty() && (text.back() == '\r' || text.back() == '\n' || text.back() == ' ' || text.back() == '\t' || text.back() == '.')) {
                text.pop_back();
            }
            return text;
        };

        wchar_t* systemBuffer = nullptr;
        const DWORD formatFlags = FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS;
        const DWORD charsWritten = FormatMessageW(
            formatFlags,
            nullptr,
            static_cast<DWORD>(hr),
            MAKELANGID(LANG_NEUTRAL, SUBLANG_DEFAULT),
            reinterpret_cast<LPWSTR>(&systemBuffer),
            0,
            nullptr
        );
        if (charsWritten != 0 && systemBuffer != nullptr) {
            std::wstring wideMessage(systemBuffer, charsWritten);
            LocalFree(systemBuffer);
            return trimMessage(winrt::to_string(wideMessage));
        }

        switch (hr) {
        case MF_E_INVALIDMEDIATYPE:
            return "MF_E_INVALIDMEDIATYPE: The data specified for the media type is invalid, inconsistent, or not supported by this object";
        case MF_E_ATTRIBUTENOTFOUND:
            return "MF_E_ATTRIBUTENOTFOUND: The requested attribute was not found";
#ifdef MF_E_UNSUPPORTED_D3D_TYPE
        case MF_E_UNSUPPORTED_D3D_TYPE:
            return "MF_E_UNSUPPORTED_D3D_TYPE: The input type is not supported for D3D device";
#endif
        default:
            return "";
        }
    }

    std::string format_hresult(HRESULT hr) {
        const std::string hex = to_hex_string(hr);
        const std::string description = describe_hresult(hr);
        if (description.empty()) {
            return hex;
        }
        return hex + " (" + description + ")";
    }

}
