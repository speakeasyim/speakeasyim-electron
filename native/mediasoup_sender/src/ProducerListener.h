#pragma once

// Include libmediasoupclient Producer header for interface
#include <Producer.hpp>
#include "../../shared_abi/OwnedBoundary.h"

#include <functional>
#include <string>

namespace nativesender {

/**
 * ProducerListener - Implements Producer::Listener for lifecycle callbacks
 *
 * Provides callbacks for producer events like transport close.
 */
class ProducerListener : public mediasoupclient::Producer::Listener {
public:
    using OnTransportCloseCallback = std::function<void()>;

    ProducerListener() = default;
    ~ProducerListener() override = default;

    // Non-copyable
    ProducerListener(const ProducerListener&) = delete;
    ProducerListener& operator=(const ProducerListener&) = delete;

    // ===== mediasoupclient::Producer::Listener interface =====

    /**
     * Called when the transport this producer belongs to is closed
     */
    void OnTransportClose(mediasoupclient::Producer* producer) override {
    RunOwnedBoundary(failure_, "producer-transport-close", [&] {
        if (onTransportClose_) {
            onTransportClose_();
        }

    }, OwnedBoundaryCompletion{});
}

    // ===== Callback setters =====

    void SetOnTransportCloseCallback(OnTransportCloseCallback cb) {
        onTransportClose_ = std::move(cb);
    }

private:
    RetainedOwnerFailure failure_;
    OnTransportCloseCallback onTransportClose_;
};

} // namespace nativesender
