// Delay-load hook for Windows N-API hosts.
//
// The addon links against node.lib, whose import table references the module
// name "node.exe". Without this hook, loading the addon inside any host whose
// executable is not literally named node.exe (Electron, speakeasy-native-sender.exe)
// makes the Windows loader pull a second node.exe from disk into the process,
// which crashes during duplicate runtime static initialization.
//
// The hook redirects every load of "node.exe"/"node.dll" to the host process
// image, which exports the Node C API in every supported host.
#ifdef _WIN32

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif

#include <windows.h>
#include <delayimp.h>
#include <string.h>

static FARPROC WINAPI load_exe_hook(unsigned int event, DelayLoadInfo* info) {
    if (event != dliNotePreLoadLibrary) {
        return nullptr;
    }

    if (_stricmp(info->szDll, "node.exe") != 0 &&
        _stricmp(info->szDll, "node.dll") != 0) {
        return nullptr;
    }

    HMODULE hostModule = GetModuleHandle(nullptr);
    return reinterpret_cast<FARPROC>(hostModule);
}

decltype(__pfnDliNotifyHook2) __pfnDliNotifyHook2 = load_exe_hook;

#endif  // _WIN32
