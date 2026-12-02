#include "pch.h"
#include "../native/shared_abi/OwnedNapiPromise.h"
#include "WindowList.h"
#include <cmath>
#include <stdexcept>

namespace {
using namespace winrt::Windows::Graphics::Capture;
using namespace winrt::Windows::Graphics::Imaging;
using namespace winrt::Windows::Storage::Streams;

struct FirstFrameSignal {
    wil::unique_event event;
    RetainedOwnerFailure failure;
};

std::vector<uint8_t> CaptureThumbnail(HWND window, DWORD pid, UINT width, UINT height) {
    DWORD owner = 0;
    GetWindowThreadProcessId(window, &owner);
    if (owner != pid || !IsWindowVisible(window) || IsIconic(window)) return {};
    DWORD cloaked = 0;
    if (SUCCEEDED(DwmGetWindowAttribute(window, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && cloaked != 0) return {};

    DWORD affinity = WDA_NONE;
    if (GetWindowDisplayAffinity(window, &affinity) && affinity != WDA_NONE) return {};

    winrt::init_apartment();
    auto apartment = wil::scope_exit([] { winrt::uninit_apartment(); });
    auto item = robmikh::common::desktop::CreateCaptureItemForWindow(window);
    auto size = item.Size();
    if (size.Width <= 0 || size.Height <= 0) return {};

    auto device = robmikh::common::uwp::CreateD3D11Device();
    auto pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
        CreateDirect3DDevice(device.as<IDXGIDevice>().get()),
        winrt::Windows::Graphics::DirectX::DirectXPixelFormat::B8G8R8A8UIntNormalized, 1, size);
    auto closePool = wil::scope_exit([closable = pool.as<ABI::Windows::Foundation::IClosable>()] { LOG_IF_FAILED(closable->Close()); });
    auto ready = std::make_shared<FirstFrameSignal>();
    ready->event.create();
    auto arrived = pool.FrameArrived(winrt::auto_revoke, [ready](auto const&, auto const&) noexcept {
        RunOwnedBoundary(ready->failure, "thumbnail-frame-arrived", [&] {
            winrt::check_bool(SetEvent(ready->event.get()));
        }, OwnedBoundaryCompletion{});
    });
    auto session = pool.CreateCaptureSession(item);
    auto closeSession = wil::scope_exit([closable = session.as<ABI::Windows::Foundation::IClosable>()] { LOG_IF_FAILED(closable->Close()); });
    // Windows policy may deny either setting while still permitting capture.
    try {
        if (auto cursor = session.try_as<IGraphicsCaptureSession2>()) cursor.IsCursorCaptureEnabled(false);
    } catch (...) {}
    try {
        if (auto border = session.try_as<IGraphicsCaptureSession3>()) border.IsBorderRequired(false);
    } catch (...) {}
    session.StartCapture();
    constexpr DWORD firstFrameTimeoutMs = 1000;
    if (!ready->event.wait(firstFrameTimeoutMs)) {
        if (auto error = ready->failure.Cause()) std::rethrow_exception(error);
        return {};
    }

    SoftwareBitmap bitmap{nullptr};
    {
        auto frame = pool.TryGetNextFrame();
        if (!frame) return {};
        auto closeFrame = wil::scope_exit([closable = frame.as<ABI::Windows::Foundation::IClosable>()] { LOG_IF_FAILED(closable->Close()); });
        if (frame.ContentSize() != size) return {};
        bitmap = SoftwareBitmap::CreateCopyFromSurfaceAsync(frame.Surface(), BitmapAlphaMode::Ignore).get();
    }
    const auto pixelWidth = bitmap.PixelWidth();
    const auto pixelHeight = bitmap.PixelHeight();
    if (pixelWidth <= 0 || pixelHeight <= 0) return {};
    InMemoryRandomAccessStream stream;
    auto encoder = BitmapEncoder::CreateAsync(BitmapEncoder::PngEncoderId(), stream).get();
    encoder.SetSoftwareBitmap(bitmap);
    const double scale = std::min(double(width) / pixelWidth, double(height) / pixelHeight);
    encoder.BitmapTransform().ScaledWidth(static_cast<uint32_t>(std::max(1L, std::lround(pixelWidth * scale))));
    encoder.BitmapTransform().ScaledHeight(static_cast<uint32_t>(std::max(1L, std::lround(pixelHeight * scale))));
    encoder.FlushAsync().get();
    DataReader reader(stream.GetInputStreamAt(0));
    const auto streamSize = stream.Size();
    if (streamSize > UINT32_MAX) throw std::length_error("Window preview PNG is too large");
    std::vector<uint8_t> png(static_cast<size_t>(streamSize));
    if (reader.LoadAsync(static_cast<uint32_t>(streamSize)).get() != png.size()) {
        throw std::runtime_error("Incomplete window preview PNG");
    }
    reader.ReadBytes(png);
    return png;
}

class ThumbnailWorker final : public Napi::AsyncWorker {
public:
    ThumbnailWorker(Napi::Env env, HWND window, DWORD pid, UINT width, UINT height)
        : AsyncWorker(env), promise(env, "WINDOW_THUMBNAIL_FAILED"), window(window), pid(pid), width(width), height(height) {
        // Reserve a nonempty error before queueing. Reporting a worker failure can itself run out of memory.
        SetError("Window thumbnail capture failed");
    }
    Napi::Promise Promise() const { return promise.Promise(); }

    void Execute() noexcept override {
        RunOwnedBoundary(failure, "window-thumbnail-execute", [&] {
            std::string message;
            try {
                png = CaptureThumbnail(window, pid, width, height);
                SetError({});
                return;
            } catch (const winrt::hresult_error& error) {
                message = winrt::to_string(error.message());
            } catch (const std::exception& error) {
                message = error.what();
            } catch (...) {
                return;
            }
            if (!message.empty()) SetError(message);
        }, OwnedBoundaryCompletion{});
    }
    void OnOK() override {
        RunOwnedBoundary(failure, "window-thumbnail-completion", [&] {
            if (png.empty()) promise.Resolve(Env().Null());
            else promise.Resolve(Napi::Buffer<uint8_t>::Copy(Env(), png.data(), png.size()));
        }, [this](bool completed) noexcept { promise.SettleBoundary(completed); });
    }
    void OnError(const Napi::Error& error) override {
        RunOwnedBoundary(failure, "window-thumbnail-error", [&] { promise.Reject(error.Value()); },
            [this](bool completed) noexcept { promise.SettleBoundary(completed); });
    }
private:
    OwnedNapiPromise promise;
    RetainedOwnerFailure failure;
    HWND window;
    DWORD pid;
    UINT width;
    UINT height;
    std::vector<uint8_t> png;
};

bool IsPositiveInteger(Napi::Value value, double maximum) {
    if (!value.IsNumber()) return false;
    const double number = value.As<Napi::Number>().DoubleValue();
    return number > 0 && number <= maximum && std::trunc(number) == number;
}
}

Napi::Value WindowList::GetWindowThumbnail(const Napi::CallbackInfo& info) {
    auto env = info.Env();
    try {
        if (info.Length() != 4 || !IsPositiveInteger(info[0], 9007199254740991.0) ||
            !IsPositiveInteger(info[1], MAXDWORD) || !IsPositiveInteger(info[2], 512) || !IsPositiveInteger(info[3], 512)) {
            Napi::TypeError::New(env, "Invalid window thumbnail request").ThrowAsJavaScriptException();
            return env.Undefined();
        }
        auto worker = std::make_unique<ThumbnailWorker>(env,
            reinterpret_cast<HWND>(info[0].As<Napi::Number>().Int64Value()), info[1].As<Napi::Number>().Uint32Value(),
            info[2].As<Napi::Number>().Uint32Value(), info[3].As<Napi::Number>().Uint32Value());
        if (env.IsExceptionPending()) return env.Undefined();
        auto promise = worker->Promise();
        worker->Queue();
        if (env.IsExceptionPending()) return env.Undefined();
        worker.release();
        return promise;
    } catch (const Napi::Error& error) {
        if (!env.IsExceptionPending()) error.ThrowAsJavaScriptException();
    } catch (const std::exception& error) {
        napi_throw_error(env, nullptr, error.what());
    } catch (...) {
        napi_throw_error(env, nullptr, "Could not queue window thumbnail capture");
    }
    return env.Undefined();
}
