#pragma once

#include "OwnedBoundary.h"
#include <napi.h>

class OwnedNapiPromise final {
public:
    OwnedNapiPromise(Napi::Env env, const char* failureCode) : env_(env) {
        napi_value promise;
        const napi_status status = napi_create_promise(env_, &deferred_, &promise);
        if (status != napi_ok) throw Napi::Error::New(env, "Could not create owned native promise");
        promise_ = Napi::Persistent(Napi::Promise(env, promise));
        auto failure = Napi::Error::New(env, failureCode);
        failure.Set("code", Napi::String::New(env, failureCode));
        failure_ = Napi::Persistent(failure.Value());
    }
    Napi::Promise Promise() const { return promise_.Value(); }
    void Resolve(napi_value value) {
        const napi_status status = napi_resolve_deferred(env_, deferred_, value);
        if (status != napi_ok) throw Napi::Error::New(env_, "Could not resolve owned native promise");
    }
    void Reject(napi_value value) {
        const napi_status status = napi_reject_deferred(env_, deferred_, value);
        if (status != napi_ok) throw Napi::Error::New(env_, "Could not reject owned native promise");
    }
    void SettleBoundary(bool completed) noexcept {
        if (completed) return;
        napi_value failure = nullptr;
        bool pending = false;
        napi_status read = napi_is_exception_pending(env_, &pending);
        if (read == napi_ok && pending) read = napi_get_and_clear_last_exception(env_, &failure);
        if (read == napi_ok) read = napi_get_reference_value(env_, failure_, &failure);
        const napi_status settled = read == napi_ok ? napi_reject_deferred(env_, deferred_, failure) : read;
        if (settled != napi_ok) WriteOwnedBoundaryFailure("native-promise-failed-retirement", static_cast<int32_t>(settled));
    }
private:
    napi_env env_;
    napi_deferred deferred_ = nullptr;
    Napi::Reference<Napi::Promise> promise_;
    Napi::ObjectReference failure_;
};
