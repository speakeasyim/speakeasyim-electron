#pragma once

// Include libmediasoupclient Transport header for interface
#include <Transport.hpp>
#include "../../shared_abi/OwnedBoundary.h"
#include <condition_variable>
#include <vector>

#include <chrono>
#include <exception>
#include <memory>
#include <nlohmann/json.hpp>
#include <functional>
#include <atomic>
#include <future>
#include <map>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <utility>

namespace nativesender {

using json = nlohmann::json;

class SignalingRequestRetired : public std::runtime_error {
    friend class TransportListener;
    explicit SignalingRequestRetired(const std::string& requestId)
        : std::runtime_error("Native media request retired: " + requestId) {}
};

class NativeProductionRetired : public std::runtime_error {
    friend class AudioProductionOwner;
    friend class VideoDeliveryPipelineOwner;
    friend class NativeSenderFacade;
    explicit NativeProductionRetired(const void* owner)
        : std::runtime_error("Native production retired"), owner_(owner) {}
public:
    bool IsOwnedBy(const void* owner) const noexcept { return owner_ == owner; }
private:
    const void* owner_;
};

/**
 * TransportListener - Implements SendTransport::Listener for async callbacks
 *
 * libmediasoupclient requires futures to be returned from OnConnect/OnProduce.
 * This class manages the promise/future pairs and coordinates with JS signaling.
 */
class TransportListener : public mediasoupclient::SendTransport::Listener {
public:
    // Callback types for JS notification
    using OnConnectCallback = std::function<void(const json& dtlsParameters, const std::string& requestId)>;
    using OnProduceCallback = std::function<void(
        const std::string& kind,
        const json& rtpParameters,
        const json& appData, const std::string& requestId)>;
    using OnConnectionStateCallback = std::function<void(const std::string& state)>;

    explicit TransportListener(
        std::chrono::milliseconds requestTimeout = std::chrono::seconds(10))
        : requestTimeout_(requestTimeout)
    {
    }
    ~TransportListener() override {
        RunOwnedBoundary(callbackFailure_, "transport-listener-TransportListener", [&] {
            CancelPendingRequests();
        }, OwnedBoundaryCompletion{});
    }

    // Non-copyable
    TransportListener(const TransportListener&) = delete;
    TransportListener& operator=(const TransportListener&) = delete;

    // ===== mediasoupclient::Transport::Listener interface =====

    /**
     * Called when transport needs DTLS connection
     * Must return a future that resolves when server confirms
     */
    std::future<void> OnConnect(
        mediasoupclient::Transport* transport,
        const json& dtlsParameters) override
    {
        std::shared_ptr<PendingRequest<void>> request;
        std::future<void> future;
        RetainedOwnerFailure entryFailure;
        const bool completed = RunOwnedBoundary(entryFailure, "transport-connect", [&] {
            request = std::make_shared<PendingRequest<void>>();
            future = request->promise.get_future();
            request->id = NextRequestId();
            OnConnectCallback callback;
            {
                std::lock_guard<std::mutex> lock(mutex_);
                RetirePendingRequest(connectRequest_);
                connectRequest_ = request;
                callback = onConnect_;
            }
            StartTimeout(request, "Timed out waiting for connectWebRtcTransport response from signaling");
            if (!callback) throw std::logic_error("Missing native signaling callback");
            callback(dtlsParameters, request->id);
        }, OwnedBoundaryCompletion{});
        if (!completed) {
            callbackFailure_.Retain(entryFailure.Code(), entryFailure.Cause());
            RunOwnedBoundary(callbackFailure_, "transport-connect-failure-settlement", [&] {
                ResolvePendingRequest(request, [&](std::promise<void>& promise) {
                    promise.set_exception(entryFailure.Cause());
                });
            }, OwnedBoundaryCompletion{});
        }
        return future;
    }

    /**
     * Called when connection state changes
     */
    void OnConnectionStateChange(
        mediasoupclient::Transport* transport,
        const std::string& connectionState) override
    {
    RunOwnedBoundary(callbackFailure_, "transport-connection-state", [&] {
        OnConnectionStateCallback callback;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            callback = onConnectionState_;
        }

        if (callback) {
            callback(connectionState);
        }

    }, OwnedBoundaryCompletion{});
}

    // ===== mediasoupclient::SendTransport::Listener interface =====

    /**
     * Called when produce() is invoked - needs producer ID from server
     * Must return a future that resolves with the producerId
     */
    std::future<std::string> OnProduce(
        mediasoupclient::SendTransport* transport,
        const std::string& kind,
        json rtpParameters,
        const json& appData) override
    {
        std::shared_ptr<PendingRequest<std::string>> request;
        std::future<std::string> future;
        RetainedOwnerFailure entryFailure;
        const bool completed = RunOwnedBoundary(entryFailure, "transport-produce", [&] {
            request = std::make_shared<PendingRequest<std::string>>();
            future = request->promise.get_future();
            request->id = NextRequestId();
            OnProduceCallback callback;
            {
                std::lock_guard<std::mutex> lock(mutex_);
                const auto existing = produceRequests_.find(kind);
                if (existing != produceRequests_.end()) RetirePendingRequest(existing->second);
                produceRequests_[kind] = request;
                callback = onProduce_;
            }
            StartTimeout(request, "Timed out waiting for produce response from signaling");
            if (!callback) throw std::logic_error("Missing native signaling callback");
            callback(kind, rtpParameters, appData, request->id);
        }, OwnedBoundaryCompletion{});
        if (!completed) {
            callbackFailure_.Retain(entryFailure.Code(), entryFailure.Cause());
            RunOwnedBoundary(callbackFailure_, "transport-produce-failure-settlement", [&] {
                ResolvePendingRequest(request, [&](std::promise<std::string>& promise) {
                    promise.set_exception(entryFailure.Cause());
                });
            }, OwnedBoundaryCompletion{});
        }
        return future;
    }

    /**
     * Called when produceData() is invoked for data channels
     * We don't use data channels, but must implement the interface
     */
    std::future<std::string> OnProduceData(
        mediasoupclient::SendTransport* transport,
        const json& sctpStreamParameters,
        const std::string& label,
        const std::string& protocol,
        const json& appData) override
    {
        std::future<std::string> future;
        RunOwnedBoundary(callbackFailure_, "transport-produce-data", [&] {
            std::promise<std::string> promise;
            future = promise.get_future();
            promise.set_exception(std::make_exception_ptr(std::runtime_error("Data channels not supported")));
        }, OwnedBoundaryCompletion{});
        return future;
    }

    // ===== Promise resolution (called from JS via N-API) =====

    /**
     * Resolve connect promise after server confirms DTLS
     */
    bool ResolveConnect(const std::string& requestId) {
        std::lock_guard<std::mutex> lock(mutex_);
        const auto request = connectRequest_;
        if (!request || request->id != requestId) return false;
        const bool settled = ResolvePendingRequest(request, [](std::promise<void>& promise) { promise.set_value(); });
        if (settled) connectRequest_.reset();
        return settled;
    }

    void RejectConnect(const std::string& error, const std::string& requestId) {
        std::lock_guard<std::mutex> lock(mutex_);
        const auto request = connectRequest_;
        if (!request || request->id != requestId) return;
        if (RejectPendingRequest(request, error)) connectRequest_.reset();
    }

    void RefuseConnect(const std::string& requestId) {
        std::lock_guard<std::mutex> lock(mutex_);
        const auto request = connectRequest_;
        if (!request || request->id != requestId) return;
        if (ResolvePendingRequest(request, [&requestId](std::promise<void>& promise) {
            promise.set_exception(std::make_exception_ptr(SignalingRequestRetired(requestId)));
        })) connectRequest_.reset();
    }

    bool ResolveProduce(const std::string& kind, const std::string& producerId, const std::string& requestId, const std::function<void()>& beforeResolve) {
        std::lock_guard<std::mutex> lock(mutex_);
        const auto it = produceRequests_.find(kind);
        if (it == produceRequests_.end() || it->second->id != requestId) return false;
        const bool settled = ResolvePendingRequest(it->second, [&producerId, &beforeResolve](std::promise<std::string>& promise) { beforeResolve(); promise.set_value(producerId); });
        if (settled) produceRequests_.erase(it);
        return settled;
    }

    void RejectProduce(const std::string& kind, const std::string& error, const std::string& requestId) {
        std::lock_guard<std::mutex> lock(mutex_);
        const auto it = produceRequests_.find(kind);
        if (it == produceRequests_.end() || it->second->id != requestId) return;
        if (RejectPendingRequest(it->second, error)) produceRequests_.erase(it);
    }

    void RefuseProduce(const std::string& kind, const std::string& requestId) {
        std::lock_guard<std::mutex> lock(mutex_);
        const auto it = produceRequests_.find(kind);
        if (it == produceRequests_.end() || it->second->id != requestId) return;
        if (ResolvePendingRequest(it->second, [&requestId](std::promise<std::string>& promise) {
            promise.set_exception(std::make_exception_ptr(SignalingRequestRetired(requestId)));
        })) produceRequests_.erase(it);
    }

    void CancelPendingRequests() {
        std::vector<std::unique_ptr<TimeoutWork>> timers;
        {
        std::lock_guard<std::mutex> lock(mutex_);
        RetirePendingRequest(connectRequest_);
        connectRequest_.reset();
        for (const auto& [kind, request] : produceRequests_) RetirePendingRequest(request);
        produceRequests_.clear();
        timers = std::move(timeoutWork_);
        }
        for (auto& timer : timers) {
            { std::lock_guard<OwnedSettlementMutex> lock(timer->mutex); timer->cancelled = true; }
            timer->changed.notify_all();
        }
        for (auto& timer : timers) if (timer->thread.joinable()) timer->thread.join();
    }

    // ===== Callback setters =====

    void SetOnConnectCallback(OnConnectCallback cb) {
        std::lock_guard<std::mutex> lock(mutex_);
        onConnect_ = std::move(cb);
    }

    void SetOnProduceCallback(OnProduceCallback cb) {
        std::lock_guard<std::mutex> lock(mutex_);
        onProduce_ = std::move(cb);
    }

    void SetOnConnectionStateCallback(OnConnectionStateCallback cb) {
        std::lock_guard<std::mutex> lock(mutex_);
        onConnectionState_ = std::move(cb);
    }

private:
    template<typename Result>
    struct PendingRequest {
        std::string id;
        std::promise<Result> promise;
        OwnedSettlementMutex mutex;
        bool completed{false};
        RetainedOwnerFailure failure;
    };

    template<typename Result, typename Resolver>
    static bool ResolvePendingRequest(
        const std::shared_ptr<PendingRequest<Result>>& request,
        Resolver&& resolver)
    {
        if (!request) {
            return false;
        }

        std::lock_guard<OwnedSettlementMutex> lock(request->mutex);
        if (request->completed) {
            return false;
        }

        request->completed = true;
        try {
            resolver(request->promise);
        } catch (...) {
            request->promise.set_exception(std::current_exception());
            return false;
        }

        return true;
    }

    template<typename Result>
    static bool RejectPendingRequest(
        const std::shared_ptr<PendingRequest<Result>>& request,
        const std::string& error)
    {
        return ResolvePendingRequest(
            request,
            [&error](std::promise<Result>& promise) {
                promise.set_exception(
                    std::make_exception_ptr(std::runtime_error(error)));
            });
    }

    template<typename Result>
    static void RetirePendingRequest(const std::shared_ptr<PendingRequest<Result>>& request)
    {
        ResolvePendingRequest(request, [&request](std::promise<Result>& promise) {
            promise.set_exception(std::make_exception_ptr(SignalingRequestRetired(request->id)));
        });
    }

    struct TimeoutWork {
        OwnedSettlementMutex mutex;
        std::condition_variable_any changed;
        RetainedOwnerFailure failure;
        bool cancelled = false;
        std::thread thread;
    };
    template<typename Result>
    void StartTimeout(const std::shared_ptr<PendingRequest<Result>>& request, std::string error) {
        const auto timeout = requestTimeout_;
        std::lock_guard<std::mutex> lock(mutex_);
        auto work = std::make_unique<TimeoutWork>();
        auto* owner = work.get();
        timeoutWork_.push_back(std::move(work));
        owner->thread = std::thread([weakRequest = std::weak_ptr<PendingRequest<Result>>(request),
            owner, timeout, error = std::move(error)]() mutable noexcept {
            RunOwnedBoundary(owner->failure, "transport-request-timeout", [&] {
                {
                    std::unique_lock<OwnedSettlementMutex> lock(owner->mutex);
                    if (owner->changed.wait_for(lock, timeout, [&] { return owner->cancelled; })) return;
                }
                if (auto request = weakRequest.lock()) RejectPendingRequest(request, error);
            }, OwnedBoundaryCompletion{});
            if (owner->failure.Code() != 0) {
                RunOwnedBoundary(owner->failure, "transport-timeout-failure-settlement", [&] {
                    if (auto request = weakRequest.lock()) ResolvePendingRequest(request, [&](std::promise<Result>& promise) {
                        promise.set_exception(owner->failure.Cause());
                    });
                }, OwnedBoundaryCompletion{});
            }
        });
    }
    std::vector<std::unique_ptr<TimeoutWork>> timeoutWork_;

    RetainedOwnerFailure callbackFailure_;
    std::mutex mutex_;
    std::chrono::milliseconds requestTimeout_;
    static std::string NextRequestId() {
        return "native-media-" + std::to_string(requestEpoch_) + "-" + std::to_string(++requestSequence_);
    }

    inline static const auto requestEpoch_ = std::chrono::steady_clock::now().time_since_epoch().count();
    inline static std::atomic<uint64_t> requestSequence_{0};
    std::shared_ptr<PendingRequest<void>> connectRequest_;
    std::map<std::string, std::shared_ptr<PendingRequest<std::string>>> produceRequests_;

    OnConnectCallback onConnect_;
    OnProduceCallback onProduce_;
    OnConnectionStateCallback onConnectionState_;
};

} // namespace nativesender
