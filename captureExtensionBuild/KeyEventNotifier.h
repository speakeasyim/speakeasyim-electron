#pragma once
#include <napi.h>
#include <uv.h>

// Forward declare KeyEvent to avoid circular includes
struct KeyEvent;

// Initializes the key event notifier with a JS callback.
void InitKeyEventNotifier(Napi::Env env, Napi::Function jsCallback);

// Call from any C++ thread to notify JS that a key event occurred.
void NotifyKeyEvent(const KeyEvent& event);

// Cleanup function to release resources
void ShutdownKeyEventNotifier();