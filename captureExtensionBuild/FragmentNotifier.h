#pragma once
#include <napi.h>
#include <uv.h>

#include "InMemoryByteStream.h"

// Initializes the notifier with a JS callback.
void InitFragmentNotifier(Napi::Env env, Napi::Function jsCallback);

// Call from any C++ thread to notify JS that a packet is ready.
// Takes ownership via move semantics to avoid unnecessary copy before TSFN queue.
void NotifyPacketReady(StreamPacket&& packet);

// Shut down the fragment notifier, releasing the TSFN
void ShutdownFragmentNotifier();

// Returns true when the JS fragment callback path is active.
bool IsFragmentNotifierInitialized();

// Telemetry getters for monitoring TSFN queue health
uint64_t GetPacketsQueued();
uint64_t GetPacketsDropped();
