#pragma once

#include <d3d11.h>
#include <mutex>
#include <winrt/base.h>

// ID3D11Device exposes one immediate context. D3D11 device methods are
// thread-safe, but immediate-context operations require external
// serialization. Every capture, conversion, topology, and retirement user
// shares this gate rather than acquiring or locking that context independently.
//
// The live contention is between WGC's free-threaded FrameArrived callbacks
// and the capture-thread watchdog's cold-start/static-repeat submit. The WGC
// owner releases its capture mutex before conversion/submission enters this
// gate; no gate holder may call back into WGC state.
class D3DImmediateContextGate final {
public:
    class LockedContext final {
    public:
        LockedContext(const LockedContext&) = delete;
        LockedContext& operator=(const LockedContext&) = delete;
        LockedContext(LockedContext&&) = delete;
        LockedContext& operator=(LockedContext&&) = delete;

        ID3D11DeviceContext* operator->() const noexcept { return m_context; }
        explicit operator bool() const noexcept { return m_context != nullptr; }

    private:
        friend class D3DImmediateContextGate;

        LockedContext(std::mutex& mutex, ID3D11DeviceContext* context)
            : m_lock(mutex), m_context(context) {}

        std::unique_lock<std::mutex> m_lock;
        ID3D11DeviceContext* m_context = nullptr;
    };

    explicit D3DImmediateContextGate(ID3D11Device* device) {
        if (device) {
            device->GetImmediateContext(m_context.put());
        }
    }

    D3DImmediateContextGate(const D3DImmediateContextGate&) = delete;
    D3DImmediateContextGate& operator=(const D3DImmediateContextGate&) = delete;
    D3DImmediateContextGate(D3DImmediateContextGate&&) = delete;
    D3DImmediateContextGate& operator=(D3DImmediateContextGate&&) = delete;

    bool IsReady() const noexcept { return m_context != nullptr; }
    LockedContext Lock() { return LockedContext(m_mutex, m_context.get()); }

private:
    std::mutex m_mutex;
    winrt::com_ptr<ID3D11DeviceContext> m_context;
};
