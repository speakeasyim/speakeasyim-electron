#include "../../native/shared_abi/OwnedBoundary.h"
#include "EncoderRuntimePump.h"
#include "MediaFoundationOutput.h"
#include "../MediaSessionManager.h"

#include "../CaptureMetrics.h"
#include "MediaFoundationDiagnostics.h"
#include "../debug_log.h"
#include "../util.h"
#include "H264BitstreamParse.h"

#include <mferror.h>
#include <cstdio>
#include <exception>
#include <algorithm>
#include <cstring>
#include <new>
#include <system_error>
#include <utility>

using namespace h264parse;
using namespace mfdiag;

#ifndef RETURN_IF_FAILED
#define RETURN_IF_FAILED(hr) do { HRESULT _hr = (hr); if (FAILED(_hr)) return _hr; } while (0)
#endif

namespace mediaSession {

void EncoderRuntimePump::RecordSampleBoundary(Runtime& runtime, captureBoundary::Stage stage, IMFSample* sample,
    int64_t observedAtUs, int64_t elapsedUs, int32_t result) {
    auto context = runtime.boundaryContext;
    LONGLONG timestamp = -1;
    if (sample && SUCCEEDED(sample->GetSampleTime(&timestamp))) context.sampleTimestampHns = timestamp;
    CaptureMetrics::GetInstance().RecordBoundary(stage, context, observedAtUs, elapsedUs,
        static_cast<int32_t>(runtime.branchIndex), runtime.boundaryGeneration, result);
}

HRESULT EncoderRuntimePump::ProcessInput(Runtime& runtime, IMFSample* sample) {
    if (runtime.inputFenced.load(std::memory_order_acquire)) {
        RecordSampleBoundary(runtime, captureBoundary::Stage::PendingRetired, sample,
            CaptureMetrics::BoundaryNowUs(), 0, S_FALSE);
        return S_FALSE;
    }
    const int64_t enteredAtUs = CaptureMetrics::BoundaryNowUs();
    RecordSampleBoundary(runtime, captureBoundary::Stage::EncoderInput, sample, enteredAtUs);
    const HRESULT hr = runtime.encoderMft->ProcessInput(0, sample, 0);
    if (SUCCEEDED(hr)) CaptureMetrics::GetInstance().RecordEncoderInputAccepted(runtime.branchIndex);
    const int64_t returnedAtUs = CaptureMetrics::BoundaryNowUs();
    RecordSampleBoundary(runtime, captureBoundary::Stage::EncoderInputResult, sample, returnedAtUs, returnedAtUs - enteredAtUs, hr);
    return hr;
}

HRESULT EncoderRuntimePump::PumpEvents(Runtime& runtime, std::string_view context) {
    if (runtime.useBeginGetEventLoop || !runtime.eventGenerator) {
        return S_OK;
    }

    while (true) {
        winrt::com_ptr<IMFMediaEvent> event;
        const HRESULT hr = runtime.eventGenerator->GetEvent(MF_EVENT_FLAG_NO_WAIT, event.put());
        if (hr == MF_E_NO_EVENTS_AVAILABLE) {
            return S_OK;
        }
        if (FAILED(hr)) {
            return hr;
        }

        const HRESULT eventHr = HandleEvent(runtime, event.get(), context);
        if (FAILED(eventHr) && eventHr != MF_E_TRANSFORM_NEED_MORE_INPUT) {
            return eventHr;
        }
    }
}

HRESULT EncoderRuntimePump::ArmBeginGetEvent(Runtime& runtime) {
    if (!runtime.useBeginGetEventLoop || !runtime.eventGenerator) {
        return S_OK;
    }
    return m_owner.ArmEncoderEvent(runtime);
}

HRESULT EncoderRuntimePump::HandleEvent(
    Runtime& runtime,
    IMFMediaEvent* event,
    std::string_view context) {
    if (!event) {
        return E_POINTER;
    }

    MediaEventType eventType = MEUnknown;
    HRESULT hr = event->GetType(&eventType);
    if (FAILED(hr)) {
        log_debug(
            m_owner.DescribeEncoderRuntimeLabel(runtime) +
            " event missing type in " + std::string(context) +
            ". HR: " + util::to_hex_string(hr)
        );
        runtime.lastErrorHr = static_cast<int32_t>(hr);
        return hr;
    }

    HRESULT status = S_OK;
    (void)event->GetStatus(&status);
    if (FAILED(status)) {
        log_debug(
            m_owner.DescribeEncoderRuntimeLabel(runtime) +
            " event status failed in " + std::string(context) +
            ". EventType=" + std::to_string(eventType) +
            ", HR: " + util::to_hex_string(status)
        );
        runtime.lastErrorHr = static_cast<int32_t>(status);
        return status;
    }

    auto recordPrimaryAsyncEvent = [&]() {
        if (runtime.primary) {
            CaptureMetrics::GetInstance().RecordVideoAsyncEvent(
                static_cast<uint32_t>(eventType),
                runtime.pendingNeedInput.load(std::memory_order_acquire)
            );
        }
    };

    switch (eventType) {
        case METransformNeedInput: {
            if (runtime.inputFenced.load(std::memory_order_acquire)) return S_OK;
            const int32_t pendingInputs = runtime.pendingNeedInput.fetch_add(1, std::memory_order_acq_rel) + 1;
            if (runtime.primary) {
                CaptureMetrics::GetInstance().RecordVideoAsyncEvent(
                    static_cast<uint32_t>(eventType),
                    pendingInputs
                );
            }
            const HRESULT submitHr = TrySubmitPendingSample(runtime, std::string(context) + ":NeedInput");
            if (FAILED(submitHr) && submitHr != S_FALSE) {
                log_debug(
                    m_owner.DescribeEncoderRuntimeLabel(runtime) +
                    " pending submit on NeedInput failed in " + std::string(context) +
                    ". HR: " + util::to_hex_string(submitHr)
                );
                runtime.lastErrorHr = static_cast<int32_t>(submitHr);
                return submitHr;
            }
            return S_OK;
        }
        case METransformHaveOutput:
            recordPrimaryAsyncEvent();
            return DrainOutput(runtime, std::string(context) + "_HaveOutput", OutputAdmission::HaveOutputEvent);
        case METransformDrainComplete: {
            recordPrimaryAsyncEvent();
            m_owner.LogEncoderRuntimeStage(runtime, "mft-drain-event", "complete");
            {
                std::lock_guard lock(runtime.retirementMutex);
                if (runtime.drainRequested) runtime.drainComplete = true;
            }
            runtime.retirementChanged.notify_all();
            return S_OK;
        }
        default:
            recordPrimaryAsyncEvent();
            return S_OK;
    }
}

HRESULT EncoderRuntimePump::DrainOutput(Runtime& runtime, std::string_view context, OutputAdmission admission) {
    if (!runtime.encoderMft || (runtime.async && admission != OutputAdmission::HaveOutputEvent)) {
        return E_UNEXPECTED;
    }
    std::lock_guard<std::mutex> lock(runtime.encoderMutex);

    while (true) {
        const auto sampleDrainStart = std::chrono::high_resolution_clock::now();
        if (!runtime.cachedOutputStreamInfoValid) {
            MFT_OUTPUT_STREAM_INFO freshStreamInfo = {};
            HRESULT infoHr = runtime.encoderMft->GetOutputStreamInfo(0, &freshStreamInfo);
            if (FAILED(infoHr)) {
                log_debug(
                    m_owner.DescribeEncoderRuntimeLabel(runtime) +
                    " GetOutputStreamInfo failed in " + std::string(context) +
                    ". HR: " + util::to_hex_string(infoHr)
                );
                runtime.lastErrorHr = static_cast<int32_t>(infoHr);
                if (runtime.primary) {
                    CaptureMetrics::GetInstance().RecordVideoOutputError(static_cast<int32_t>(infoHr));
                }
                return infoHr;
            }
            runtime.cachedOutputStreamInfo = freshStreamInfo;
            runtime.cachedOutputStreamInfoValid = true;
        }
        const MFT_OUTPUT_STREAM_INFO& streamInfo = runtime.cachedOutputStreamInfo;
        HRESULT hr = S_OK;

        winrt::com_ptr<IMFSample> callerSample;
        MFT_OUTPUT_DATA_BUFFER outputBuffer = {};
        outputBuffer.dwStreamID = 0;
        const bool callerMustProvide =
            (streamInfo.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES) == 0 &&
            (streamInfo.dwFlags & MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES) == 0;
        if (callerMustProvide) {
            DWORD bufferSize = streamInfo.cbSize > 0 ? streamInfo.cbSize : 8 * 1024 * 1024;
            DWORD alignment = streamInfo.cbAlignment;
            if (alignment < 0x10000) {
                alignment = 0x10000;
            }
            if (!runtime.reusableOutputSample || runtime.reusableOutputBufferCapacity < bufferSize) {
                runtime.reusableOutputSample = nullptr;
                runtime.reusableOutputBuffer = nullptr;
                runtime.reusableOutputBufferCapacity = 0;
                winrt::com_ptr<IMFSample> pooledSample;
                winrt::com_ptr<IMFMediaBuffer> pooledBuffer;
                RETURN_IF_FAILED(MFCreateSample(pooledSample.put()));
                RETURN_IF_FAILED(MFCreateAlignedMemoryBuffer(bufferSize, alignment, pooledBuffer.put()));
                RETURN_IF_FAILED(pooledSample->AddBuffer(pooledBuffer.get()));
                runtime.reusableOutputSample = pooledSample;
                runtime.reusableOutputBuffer = pooledBuffer;
                runtime.reusableOutputBufferCapacity = bufferSize;
            } else {
                (void)runtime.reusableOutputSample->DeleteAllItems();
                (void)runtime.reusableOutputBuffer->SetCurrentLength(0);
            }
            callerSample = runtime.reusableOutputSample;
            outputBuffer.pSample = callerSample.get();
        }

        DWORD outputStatus = 0;
        hr = runtime.encoderMft->ProcessOutput(0, 1, &outputBuffer, &outputStatus);
        const int64_t outputAtUs = CaptureMetrics::BoundaryNowUs();

        auto releaseOutputSample = [&]() {
            if (outputBuffer.pSample && (!callerSample || outputBuffer.pSample != callerSample.get())) {
                outputBuffer.pSample->Release();
                outputBuffer.pSample = nullptr;
            }
            if (outputBuffer.pEvents) {
                outputBuffer.pEvents->Release();
                outputBuffer.pEvents = nullptr;
            }
        };

        if (hr == MF_E_TRANSFORM_NEED_MORE_INPUT) {
            releaseOutputSample();
            return hr;
        }

        if (hr == MF_E_TRANSFORM_STREAM_CHANGE) {
            releaseOutputSample();
            runtime.cachedOutputStreamInfoValid = false;
            runtime.reusableOutputSample = nullptr;
            runtime.reusableOutputBuffer = nullptr;
            runtime.reusableOutputBufferCapacity = 0;
            winrt::com_ptr<IMFMediaType> newOutputType;
            RETURN_IF_FAILED(runtime.encoderMft->GetOutputAvailableType(0, 0, newOutputType.put()));
            RETURN_IF_FAILED(runtime.encoderMft->SetOutputType(0, newOutputType.get(), 0));
            runtime.outputTypeSummary = DescribeMediaTypeSummary(newOutputType.get());
            (void)m_owner.UpdateEncoderRuntimeSequenceHeader(
                runtime,
                newOutputType.get(),
                std::string(context) + "_stream_change");
            log_debug(
                m_owner.DescribeEncoderRuntimeLabel(runtime) +
                " output stream changed in " + std::string(context) +
                ". NewType=" + runtime.outputTypeSummary
            );
            if (runtime.async) return S_OK;
            continue;
        }

        if (FAILED(hr)) {
            log_debug(
                m_owner.DescribeEncoderRuntimeLabel(runtime) +
                " ProcessOutput failed in " + std::string(context) +
                ". HR: " + util::to_hex_string(hr)
            );
            runtime.lastErrorHr = static_cast<int32_t>(hr);
            if (runtime.primary) {
                CaptureMetrics::GetInstance().RecordVideoOutputError(static_cast<int32_t>(hr));
            }
            releaseOutputSample();
            return hr;
        }

        winrt::com_ptr<IMFSample> actualOutputSample;
        if (outputBuffer.pSample == callerSample.get()) {
            actualOutputSample = callerSample;
        } else if (outputBuffer.pSample) {
            actualOutputSample.attach(outputBuffer.pSample);
            outputBuffer.pSample = nullptr;
        }

        if (!actualOutputSample) {
            releaseOutputSample();
            log_debug(
                m_owner.DescribeEncoderRuntimeLabel(runtime) +
                " ProcessOutput returned success without a sample in " + std::string(context) +
                ". Treating as E_UNEXPECTED."
            );
            runtime.lastErrorHr = static_cast<int32_t>(E_UNEXPECTED);
            if (runtime.primary) {
                CaptureMetrics::GetInstance().RecordVideoOutputError(static_cast<int32_t>(E_UNEXPECTED));
            }
            return E_UNEXPECTED;
        }

        RecordSampleBoundary(runtime, captureBoundary::Stage::EncoderOutput, actualOutputSample.get(), outputAtUs);
        winrt::com_ptr<IMFMediaBuffer> mediaBuffer;
        DWORD outputBufferCount = 0;
        hr = actualOutputSample->GetBufferCount(&outputBufferCount);
        if (SUCCEEDED(hr) && outputBufferCount == 1) {
            hr = actualOutputSample->GetBufferByIndex(0, mediaBuffer.put());
        } else if (SUCCEEDED(hr)) {
            hr = actualOutputSample->ConvertToContiguousBuffer(mediaBuffer.put());
        }
        if (FAILED(hr)) {
            releaseOutputSample();
            log_debug(
                m_owner.DescribeEncoderRuntimeLabel(runtime) +
                " contiguous output buffer access failed in " + std::string(context) +
                ". HR: " + util::to_hex_string(hr)
            );
            runtime.lastErrorHr = static_cast<int32_t>(hr);
            if (runtime.primary) {
                CaptureMetrics::GetInstance().RecordVideoOutputError(static_cast<int32_t>(hr));
            }
            return hr;
        }

        BYTE* data = nullptr;
        DWORD currentLength = 0;
        hr = mediaBuffer->Lock(&data, nullptr, &currentLength);
        if (FAILED(hr)) {
            releaseOutputSample();
            log_debug(
                m_owner.DescribeEncoderRuntimeLabel(runtime) +
                " output buffer lock failed in " + std::string(context) +
                ". HR: " + util::to_hex_string(hr)
            );
            runtime.lastErrorHr = static_cast<int32_t>(hr);
            if (runtime.primary) {
                CaptureMetrics::GetInstance().RecordVideoOutputError(static_cast<int32_t>(hr));
            }
            return hr;
        }

        const bool isKeyframe =
            MFGetAttributeUINT32(actualOutputSample.get(), MFSampleExtension_CleanPoint, FALSE) != FALSE;
        runtime.outputSamples++;
        runtime.outputBytes += currentLength;
        runtime.lastOutputAt.store(std::chrono::steady_clock::now(), std::memory_order_release);
        runtime.frameProcessCountAtLastOutput.store(runtime.frameProcessCount, std::memory_order_release);
        if (isKeyframe) {
            runtime.keyframes++;
        }
        if (!runtime.firstOutputSeen) {
            runtime.firstOutputSeen = true;
            if (runtime.firstInputSeen) {
                runtime.firstOutputLatencyMs = std::chrono::duration_cast<std::chrono::microseconds>(
                    std::chrono::steady_clock::now() - runtime.firstInputAt
                ).count() / 1000.0;
            }
        }

        runtime.maxEncodedFrameBytes.store(
            std::max<uint32_t>(runtime.maxEncodedFrameBytes.load(std::memory_order_relaxed), currentLength),
            std::memory_order_relaxed);
        if (currentLength > kMaxEncodedFrameBytes) {
            {
                std::lock_guard lock(runtime.outputMutex);
                ++runtime.outputOversizedDiscarded;
                ++runtime.outputAdmitted;
                ++runtime.outputDiscarded;
                runtime.outputResyncPending = true;
                runtime.forceKeyframePending.store(true, std::memory_order_release);
                CaptureMetrics::GetInstance().RecordVideoBridgeOffered(runtime.branchIndex, currentLength, currentLength, 0);
                CaptureMetrics::GetInstance().RecordVideoBridgeResult(runtime.branchIndex, currentLength, false);
                runtime.RecordStopQueueLocked("oversized");
            }
            (void)mediaBuffer->Unlock();
            releaseOutputSample();
            if (runtime.async) return S_OK;
            continue;
        }

        LONGLONG sampleTimestamp = 0;
        if (FAILED(actualOutputSample->GetSampleTime(&sampleTimestamp))) {
            sampleTimestamp = 0;
        }
        LONGLONG sampleDuration = 0;
        if (FAILED(actualOutputSample->GetSampleDuration(&sampleDuration))) {
            sampleDuration = 0;
        }

        const BYTE* queuedData = data;
        DWORD queuedLength = currentLength;
        std::vector<uint8_t> queuedKeyframeData;
        if (isKeyframe) {
            std::vector<uint8_t> inlineSequenceHeader;
            if (TryExtractH264ParameterSets(data, currentLength, inlineSequenceHeader)) {
                runtime.sequenceHeader = inlineSequenceHeader;
                if (runtime.primary) {
                    std::lock_guard<std::mutex> sequenceLock(m_owner.m_primaryVideoSequenceHeaderMutex);
                    m_owner.m_primaryVideoSequenceHeader = inlineSequenceHeader;
                }
            } else if (!runtime.sequenceHeader.empty()) {
                queuedKeyframeData.reserve(runtime.sequenceHeader.size() + currentLength);
                queuedKeyframeData.insert(
                    queuedKeyframeData.end(),
                    runtime.sequenceHeader.begin(),
                    runtime.sequenceHeader.end());
                queuedKeyframeData.insert(
                    queuedKeyframeData.end(),
                    data,
                    data + currentLength);
                queuedData = queuedKeyframeData.data();
                queuedLength = static_cast<DWORD>(queuedKeyframeData.size());
                runtime.cachedParameterSetPrefixAddedFrames++;
                runtime.cachedParameterSetPrefixAddedBytes += runtime.sequenceHeader.size();
                log_debug(
                    m_owner.DescribeEncoderRuntimeLabel(runtime) +
                    " prepended cached SPS/PPS to keyframe in " + std::string(context) + "."
                );
            }
        }

        HRESULT deliveryHr = S_OK;
        if (!runtime.inputFenced.load(std::memory_order_acquire) && m_output.HasStream()) {
            try {
                EncoderOutputDelivery delivery;
                delivery.payload.assign(queuedData, queuedData + queuedLength);
                delivery.timestamp = static_cast<uint64_t>(sampleTimestamp);
                delivery.duration = static_cast<uint64_t>(sampleDuration);
                delivery.keyframe = isKeyframe;
                delivery.width = runtime.width;
                delivery.height = runtime.height;
                delivery.branchIndex = runtime.branchIndex;
                delivery.encoderPayloadBytes = currentLength;
                delivery.prefixBytes = queuedLength - currentLength;
                if (runtime.primary && isKeyframe && !runtime.sequenceHeader.empty()) {
                    delivery.configuration = runtime.sequenceHeader;
                }
                deliveryHr = QueueOutput(runtime, std::move(delivery));
            } catch (const std::bad_alloc&) {
                deliveryHr = E_OUTOFMEMORY;
            }
        }

        if (runtime.primary && !runtime.loggedBitstreamProfile) {
            m_owner.LogH264BitstreamProfileLevel("first_output_sample", data, currentLength);
            runtime.loggedBitstreamProfile = true;
            m_owner.m_loggedVideoEncoderBitstreamProfile = true;
        }
        if (runtime.primary && !runtime.loggedRuntimeCapacity) {
            m_owner.LogVideoEncoderCapacity("first_output");
            runtime.loggedRuntimeCapacity = true;
            m_owner.m_loggedVideoEncoderRuntimeCapacity = true;
        }

        (void)mediaBuffer->Unlock();
        releaseOutputSample();

        if (runtime.primary) {
            const double drainMs = std::chrono::duration_cast<std::chrono::microseconds>(
                std::chrono::high_resolution_clock::now() - sampleDrainStart
            ).count() / 1000.0;
            CaptureMetrics::GetInstance().RecordVideoOutputSample(currentLength, drainMs);
        }

        if (FAILED(deliveryHr)) return deliveryHr;

        if (runtime.async) {
            return S_OK;
        }
    }
}

HRESULT EncoderExceptionHresult(std::exception_ptr failure) noexcept {
    if (!failure) return E_UNEXPECTED;
    try {
        std::rethrow_exception(failure);
    } catch (const winrt::hresult_error& error) {
        return error.code().value;
    } catch (const std::bad_alloc&) {
        return E_OUTOFMEMORY;
    } catch (const std::system_error& error) {
        const HRESULT hr = HRESULT_FROM_WIN32(static_cast<DWORD>(error.code().value()));
        return FAILED(hr) ? hr : E_FAIL;
    } catch (const std::exception&) {
        return E_FAIL;
    } catch (...) {
        return E_UNEXPECTED;
    }
}

void EncoderRuntime::RecordEventFailure(HRESULT hr, std::exception_ptr cause) noexcept {
    eventFailure.Retain(hr, std::move(cause));
    deviceLoss->Check("encoder-event", hr);
    inputFenced.store(true, std::memory_order_release);
    eventPumpRunning.store(false, std::memory_order_release);
    {
        std::lock_guard lock(callbacks->mutex);
        callbacks->rearming = false;
    }
    retirementChanged.notify_all();
    callbacks->settled.notify_all();
}

namespace {
int64_t StopAgeUs(int64_t now, int64_t origin) noexcept {
    const auto frequency = stop_diagnostic_frequency();
    return origin > 0 && now >= origin && frequency > 0
        ? static_cast<int64_t>((static_cast<long double>(now - origin) * 1000000) / frequency) : 0;
}
}

void EncoderRuntime::EnsureStopDiagnosticObserver() noexcept {
    if (stopObserverRegistered.exchange(true)) return;
    stop_diagnostic_boundary([&] {
        const auto before = stop_diagnostic_qpc();
        FILETIME utc{};
        GetSystemTimePreciseAsFileTime(&utc);
        const auto after = stop_diagnostic_qpc();
        ULARGE_INTEGER ticks{};
        ticks.LowPart = utc.dwLowDateTime;
        ticks.HighPart = utc.dwHighDateTime;
        emit_stop_diagnostic("[StopDiagnostic] event=clock pid=%lu capture=%llu runtime=%llu branch=%u qpc=%lld seq=0 frequency=%lld utc100ns=%llu qpcBefore=%lld qpcAfter=%lld uncertaintyQpc=%lld",
            GetCurrentProcessId(), captureIdentity, reinterpret_cast<uint64_t>(this), branchIndex, after,
            stop_diagnostic_frequency(), ticks.QuadPart, before, after, after - before);
        register_stop_diagnostic_observer(shared_from_this());
    });
}

StopQueueSummary EncoderRuntime::CaptureStopSummaryLocked(const NativeSinkRegistry::DiagnosticSnapshot* registration) noexcept {
    StopQueueSummary summary;
    summary.qpc = stop_diagnostic_qpc();
    summary.seq = stopDiagnostic.seq;
    summary.depth = outputDeliveries.size();
    summary.active = outputActive;
    summary.highWater = stopDiagnostic.highWater;
    summary.oldestQpc = outputDeliveries.empty() ? 0 : outputDeliveries.front().enqueueQpc;
    summary.fullSinceQpc = stopDiagnostic.fullSinceQpc;
    summary.fullDurationQpc = stopDiagnostic.fullDurationQpc;
    if (summary.fullSinceQpc) summary.fullDurationQpc += summary.qpc - summary.fullSinceQpc;
    summary.lastDequeueQpc = stopDiagnostic.lastDequeueQpc;
    summary.lastReturnQpc = stopLastReturnQpc.load();
    summary.lastAcceptedQpc = stopLastAcceptedQpc.load();
    summary.inputFenceQpc = stopInputFenceQpc.load();
    summary.outputFenceQpc = stopDiagnostic.firstFence.summary.qpc;
    summary.inputFenced = inputFenced.load();
    summary.outputClosing = outputClosing;
    summary.outputComplete = outputComplete;
    summary.admitted = outputAdmitted;
    summary.published = outputPublished;
    summary.discarded = outputDiscarded;
    summary.failure = outputFailure.Code();
    summary.publisher = stopPublisher.Snapshot();
    if (registration) summary.registration = *registration;
    else stop_diagnostic_boundary([&] {
        summary.registration = NativeSinkRegistry::ObserveRegistration(stopDiagnostic.registration.lock());
    });
    if (!summary.registration.available) summary.registration.identity = stopDiagnostic.registrationIdentity;
    return summary;
}

StopQueueSnapshot EncoderRuntime::CaptureStopSnapshotLocked(const NativeSinkRegistry::DiagnosticSnapshot* registration) noexcept {
    StopQueueSnapshot snapshot;
    snapshot.summary = CaptureStopSummaryLocked(registration);
    snapshot.firstFull = stopDiagnostic.firstFull;
    snapshot.historyCount = static_cast<size_t>((std::min)(stopDiagnostic.seq, uint64_t{1024}));
    snapshot.overwrites = stopDiagnostic.seq - snapshot.historyCount;
    for (size_t i = 0; i < snapshot.historyCount; ++i)
        snapshot.history[i] = stopDiagnostic.history[(snapshot.overwrites + i) % stopDiagnostic.history.size()];
    return snapshot;
}

void EncoderRuntime::RecordStopQueueLocked(const char* kind, const NativeSinkRegistry::DiagnosticSnapshot* registration) noexcept {
    const auto now = stop_diagnostic_qpc();
    const auto depth = outputDeliveries.size();
    const auto seq = ++stopDiagnostic.seq;
    stopDiagnostic.history[(seq - 1) % stopDiagnostic.history.size()] = {seq, now, depth, kind};
    stopDiagnostic.highWater = (std::max)(stopDiagnostic.highWater, depth);
    if (std::strcmp(kind, "dequeue") == 0) stopDiagnostic.lastDequeueQpc = now;
    if (depth >= 16 && stopDiagnostic.fullSinceQpc == 0) stopDiagnostic.fullSinceQpc = now;
    if (depth < 16 && stopDiagnostic.fullSinceQpc != 0) {
        stopDiagnostic.fullDurationQpc += now - stopDiagnostic.fullSinceQpc;
        stopDiagnostic.fullSinceQpc = 0;
    }
    if (depth >= 16 && stopDiagnostic.firstFull.qpc == 0)
        stopDiagnostic.firstFull = CaptureStopSummaryLocked(registration);
}

void EncoderRuntime::EmitStopSnapshot(const char* event, const char* phase, const StopQueueSnapshot& snapshot,
    bool includeHistory, int64_t dueQpc, int64_t observedQpc, long outcome) noexcept {
    stop_diagnostic_boundary([&] {
        const auto& s = snapshot.summary;
        if (std::strcmp(event, "registration-close") == 0) {
            emit_stop_diagnostic("[StopDiagnostic] event=registration-close pid=%lu capture=%llu runtime=%llu branch=%u qpc=%lld seq=%llu count=1 depth=%zu active=%zu oldestQpc=%lld fullSinceQpc=%lld callStartQpc=%lld closeQpc=%lld historyRef=%llu",
                GetCurrentProcessId(), captureIdentity, reinterpret_cast<uint64_t>(this), branchIndex,
                s.qpc, s.seq, s.depth, s.active, s.oldestQpc, s.fullSinceQpc, s.publisher.startQpc,
                s.registration.closeQpc, s.seq);
            return;
        }
        const auto id = reinterpret_cast<uint64_t>(this);
        emit_stop_diagnostic("[StopDiagnostic] event=%s pid=%lu capture=%llu runtime=%llu branch=%u qpc=%lld seq=%llu phase=%s chunk=1 count=6 depth=%zu active=%zu highWater=%zu oldestQpc=%lld oldestAgeUs=%lld fullSinceQpc=%lld fullAgeUs=%lld fullDurationQpc=%lld",
            event, GetCurrentProcessId(), captureIdentity, id, branchIndex, s.qpc, s.seq, phase,
            s.depth, s.active, s.highWater, s.oldestQpc, StopAgeUs(s.qpc, s.oldestQpc), s.fullSinceQpc,
            StopAgeUs(s.qpc, s.fullSinceQpc), s.fullDurationQpc);
        emit_stop_diagnostic("[StopDiagnostic] event=%s pid=%lu capture=%llu runtime=%llu branch=%u qpc=%lld seq=%llu phase=%s chunk=2 count=6 lastDequeueQpc=%lld lastReturnQpc=%lld lastAcceptedQpc=%lld inputFenced=%u outputClosing=%u inputFenceQpc=%lld outputFenceQpc=%lld",
            event, GetCurrentProcessId(), captureIdentity, id, branchIndex, s.qpc, s.seq, phase,
            s.lastDequeueQpc, s.lastReturnQpc, s.lastAcceptedQpc, static_cast<unsigned>(s.inputFenced),
            static_cast<unsigned>(s.outputClosing), s.inputFenceQpc, s.outputFenceQpc);
        emit_stop_diagnostic("[StopDiagnostic] event=%s pid=%lu capture=%llu runtime=%llu branch=%u qpc=%lld seq=%llu phase=%s chunk=3 count=6 admitted=%llu published=%llu discarded=%llu hr=0x%08lX outcome=0x%08lX joined=%u",
            event, GetCurrentProcessId(), captureIdentity, id, branchIndex, s.qpc, s.seq, phase,
            s.admitted, s.published, s.discarded, static_cast<unsigned long>(s.failure), static_cast<unsigned long>(outcome),
            static_cast<unsigned>(s.outputComplete));
        emit_stop_diagnostic("[StopDiagnostic] event=%s pid=%lu capture=%llu runtime=%llu branch=%u qpc=%lld seq=%llu phase=%s chunk=4 count=6 registration=%llu registrationAvailable=%u accepting=%u closeQpc=%lld registrationObservedQpc=%lld firstFullQpc=%lld",
            event, GetCurrentProcessId(), captureIdentity, id, branchIndex, s.qpc, s.seq, phase,
            s.registration.identity, static_cast<unsigned>(s.registration.available),
            static_cast<unsigned>(s.registration.accepting), s.registration.closeQpc, s.registration.observedQpc,
            snapshot.firstFull.qpc);
        emit_stop_diagnostic("[StopDiagnostic] event=%s pid=%lu capture=%llu runtime=%llu branch=%u qpc=%lld seq=%llu phase=%s chunk=5 count=6 firstFullDepth=%zu firstFullOldestQpc=%lld dueQpc=%lld observedQpc=%lld lateUs=%lld missed=%lld",
            event, GetCurrentProcessId(), captureIdentity, id, branchIndex, s.qpc, s.seq, phase,
            snapshot.firstFull.depth, snapshot.firstFull.oldestQpc, dueQpc, observedQpc,
            StopAgeUs(observedQpc, dueQpc), StopAgeUs(observedQpc, dueQpc) / 1000000);
        const auto& p = s.publisher;
        emit_stop_diagnostic("[StopDiagnostic] event=%s pid=%lu capture=%llu runtime=%llu branch=%u qpc=%lld seq=%llu phase=%s chunk=6 count=6 publisherAvailable=%u publisherPhase=%s callStartQpc=%lld callAgeUs=%lld publisherTID=%u call=%llu",
            event, GetCurrentProcessId(), captureIdentity, id, branchIndex, s.qpc, s.seq, phase,
            static_cast<unsigned>(p.available), p.operation, p.startQpc, StopAgeUs(s.qpc, p.startQpc), p.tid, p.call);
        emit_stop_diagnostic("[StopDiagnostic] event=publisher pid=%lu capture=%llu runtime=%llu branch=%u qpc=%lld seq=%llu snapshot=%s snapshotPhase=%s phase=pending available=%u publisherTID=%u call=%llu operation=%s start=%lld end=0 durationUs=%lld outcome=pending",
            GetCurrentProcessId(), captureIdentity, id, branchIndex, s.qpc, s.seq, event, phase,
            static_cast<unsigned>(p.available), p.tid, p.call, p.operation, p.startQpc, StopAgeUs(s.qpc, p.startQpc));
        emit_stop_diagnostic("[StopDiagnostic] event=publisher pid=%lu capture=%llu runtime=%llu branch=%u qpc=%lld seq=%llu snapshot=%s snapshotPhase=%s phase=%s available=%u publisherTID=%u call=%llu operation=%s start=%lld end=%lld durationUs=%lld outcome=%ld",
            GetCurrentProcessId(), captureIdentity, id, branchIndex, s.qpc, s.seq, event, phase,
            p.completedPhase, static_cast<unsigned>(p.available), p.tid, p.completedCall, p.completedOperation,
            p.completedStartQpc, p.completedEndQpc, StopAgeUs(p.completedEndQpc, p.completedStartQpc), static_cast<long>(p.outcome));
        if (!includeHistory) return;
        const auto& f = snapshot.firstFull;
        if (f.qpc) {
            emit_stop_diagnostic("[StopDiagnostic] event=queue-history pid=%lu capture=%llu runtime=%llu branch=%u qpc=%lld seq=%llu snapshot=first-full trigger=%s chunk=1 count=4 depth=%zu active=%zu oldestQpc=%lld fullSinceQpc=%lld fullDurationQpc=%lld",
                GetCurrentProcessId(), captureIdentity, id, branchIndex, f.qpc, f.seq, event,
                f.depth, f.active, f.oldestQpc, f.fullSinceQpc, f.fullDurationQpc);
            emit_stop_diagnostic("[StopDiagnostic] event=queue-history pid=%lu capture=%llu runtime=%llu branch=%u qpc=%lld seq=%llu snapshot=first-full trigger=%s chunk=2 count=4 lastDequeueQpc=%lld lastReturnQpc=%lld lastAcceptedQpc=%lld inputFenceQpc=%lld outputFenceQpc=%lld",
                GetCurrentProcessId(), captureIdentity, id, branchIndex, f.qpc, f.seq, event,
                f.lastDequeueQpc, f.lastReturnQpc, f.lastAcceptedQpc, f.inputFenceQpc, f.outputFenceQpc);
            emit_stop_diagnostic("[StopDiagnostic] event=queue-history pid=%lu capture=%llu runtime=%llu branch=%u qpc=%lld seq=%llu snapshot=first-full trigger=%s chunk=3 count=4 inputFenced=%u outputClosing=%u registration=%llu registrationAvailable=%u accepting=%u closeQpc=%lld registrationObservedQpc=%lld",
                GetCurrentProcessId(), captureIdentity, id, branchIndex, f.qpc, f.seq, event,
                static_cast<unsigned>(f.inputFenced), static_cast<unsigned>(f.outputClosing), f.registration.identity,
                static_cast<unsigned>(f.registration.available), static_cast<unsigned>(f.registration.accepting),
                f.registration.closeQpc, f.registration.observedQpc);
            emit_stop_diagnostic("[StopDiagnostic] event=queue-history pid=%lu capture=%llu runtime=%llu branch=%u qpc=%lld seq=%llu snapshot=first-full trigger=%s chunk=4 count=4 publisherAvailable=%u publisherTID=%u call=%llu publisherPhase=%s callStartQpc=%lld lastCompletedCall=%llu lastCompletedEndQpc=%lld",
                GetCurrentProcessId(), captureIdentity, id, branchIndex, f.qpc, f.seq, event,
                static_cast<unsigned>(f.publisher.available), f.publisher.tid, f.publisher.call, f.publisher.operation,
                f.publisher.startQpc, f.publisher.completedCall, f.publisher.completedEndQpc);
        }
        const auto chunks = (snapshot.historyCount + 2) / 3;
        for (size_t chunk = 0; chunk < chunks; ++chunk) {
            std::string entries;
            for (size_t i = chunk * 3; i < (std::min)(snapshot.historyCount, (chunk + 1) * 3); ++i) {
                const auto& entry = snapshot.history[i];
                entries += "(" + std::to_string(entry.qpc - s.qpc) + "," + std::to_string(entry.depth) + "," + entry.kind + ")";
            }
            emit_stop_diagnostic("[StopDiagnostic] event=queue-history pid=%lu capture=%llu runtime=%llu branch=%u qpc=%lld seq=%llu snapshot=%s chunk=%zu count=%zu seqBegin=%llu seqEnd=%llu overwrites=%llu entries=%s",
                GetCurrentProcessId(), captureIdentity, id, branchIndex, s.qpc, s.seq, event, chunk + 1, chunks,
                snapshot.history[0].seq, snapshot.history[snapshot.historyCount - 1].seq, snapshot.overwrites, entries.c_str());
        }
        if (chunks == 0)
            emit_stop_diagnostic("[StopDiagnostic] event=queue-history pid=%lu capture=%llu runtime=%llu branch=%u qpc=%lld seq=%llu snapshot=%s chunk=1 count=1 seqBegin=0 seqEnd=0 overwrites=%llu entries=empty",
                GetCurrentProcessId(), captureIdentity, id, branchIndex, s.qpc, s.seq, event, snapshot.overwrites);
    });
}

void EncoderRuntime::ObserveStopHeartbeat(int64_t dueQpc, int64_t observedQpc) noexcept {
    std::unique_lock lock(outputMutex, std::try_to_lock);
    if (!lock.owns_lock()) {
        emit_stop_diagnostic("[StopDiagnostic] event=heartbeat pid=%lu capture=%llu runtime=%llu branch=%u qpc=%lld seq=unavailable available=0 lastObservedQpc=%lld dueQpc=%lld lateUs=%lld missed=%lld",
            GetCurrentProcessId(), captureIdentity, reinterpret_cast<uint64_t>(this), branchIndex, observedQpc,
            stopLastObservedQpc.load(), dueQpc, StopAgeUs(observedQpc, dueQpc), StopAgeUs(observedQpc, dueQpc) / 1000000);
        const auto p = stopPublisher.Snapshot();
        emit_stop_diagnostic("[StopDiagnostic] event=publisher pid=%lu capture=%llu runtime=%llu branch=%u qpc=%lld seq=unavailable phase=pending available=%u publisherTID=%u call=%llu operation=%s start=%lld end=0 durationUs=%lld outcome=pending",
            GetCurrentProcessId(), captureIdentity, reinterpret_cast<uint64_t>(this), branchIndex, observedQpc,
            static_cast<unsigned>(p.available), p.tid, p.call, p.operation, p.startQpc, StopAgeUs(observedQpc, p.startQpc));
        return;
    }
    const auto snapshot = CaptureStopSnapshotLocked();
    lock.unlock();
    stopLastObservedQpc.store(snapshot.summary.qpc);
    EmitStopSnapshot("heartbeat", "complete", snapshot, false, dueQpc, observedQpc);
}

void EncoderRuntime::EmitStopState(const char* event, const char* phase, long outcome, int64_t startQpc) noexcept {
    const auto endQpc = stop_diagnostic_qpc();
    emit_stop_diagnostic("[StopDiagnostic] event=%s pid=%lu capture=%llu runtime=%llu branch=%u qpc=%lld seq=unavailable record=operation phase=%s operation=%s start=%lld end=%lld duration=%lld outcome=0x%08lX",
        event, GetCurrentProcessId(), captureIdentity, reinterpret_cast<uint64_t>(this), branchIndex, endQpc,
        phase, event, startQpc, endQpc, startQpc ? endQpc - startQpc : int64_t{0}, static_cast<unsigned long>(outcome));
    StopQueueSnapshot snapshot;
    {
        std::unique_lock lock(outputMutex, std::try_to_lock);
        if (!lock.owns_lock()) {
            emit_stop_diagnostic("[StopDiagnostic] event=%s pid=%lu capture=%llu runtime=%llu branch=%u qpc=%lld seq=unavailable phase=%s available=0 lastObservedQpc=%lld outcome=0x%08lX",
                event, GetCurrentProcessId(), captureIdentity, reinterpret_cast<uint64_t>(this), branchIndex,
                stop_diagnostic_qpc(), phase, stopLastObservedQpc.load(), static_cast<unsigned long>(outcome));
            return;
        }
        snapshot = CaptureStopSnapshotLocked();
    }
    EmitStopSnapshot(event, phase, snapshot, false, 0, 0, outcome);
}

void EncoderRuntime::StopInputFence() noexcept {
    inputFenced.store(true, std::memory_order_release);
    int64_t expected = 0;
    if (stopInputFenceQpc.compare_exchange_strong(expected, stop_diagnostic_qpc()))
        emit_stop_diagnostic("[StopDiagnostic] event=input-fence pid=%lu capture=%llu runtime=%llu branch=%u qpc=%lld seq=unavailable phase=complete inputFenceQpc=%lld",
            GetCurrentProcessId(), captureIdentity, reinterpret_cast<uint64_t>(this), branchIndex,
            stopInputFenceQpc.load(), stopInputFenceQpc.load());
}

namespace {
void SettleBridgeDelivery(EncoderRuntime& runtime, const EncoderOutputDelivery& delivery, bool accepted) noexcept {
    try {
        CaptureMetrics::GetInstance().RecordVideoBridgeResult(delivery.branchIndex, delivery.payload.size(), accepted);
    } catch (...) {
        auto cause = std::current_exception();
        runtime.outputFailure.Retain(EncoderExceptionHresult(cause), cause);
    }
}

void SettleActiveOutput(EncoderRuntime& runtime, const EncoderOutputDelivery& delivery, bool published, bool accepted) noexcept {
    SettleBridgeDelivery(runtime, delivery, accepted);
    std::lock_guard lock(runtime.outputMutex);
    --runtime.outputActive;
    if (published) ++runtime.outputPublished;
    else {
        ++runtime.outputDiscarded;
        runtime.RecordStopQueueLocked("discard");
    }
}

void PublishEncoderOutput(std::shared_ptr<EncoderRuntime> owner, winrt::com_ptr<CInMemoryByteStream> stream) noexcept {
    EncoderOutputDelivery delivery;
    bool active = false;
    uint64_t dequeueCall = 0;
    CInMemoryByteStream::VideoPublicationResult publication;
    RunOwnedBoundary(owner->outputFailure, "encoder-output-publisher", [&] {
    try {
        for (;;) {
            {
                std::unique_lock lock(owner->outputMutex);
                owner->outputChanged.wait(lock, [&] { return owner->outputClosing || !owner->outputDeliveries.empty(); });
                if (owner->outputDeliveries.empty()) break;
                delivery = std::move(owner->outputDeliveries.front());
                owner->outputDeliveries.pop_front();
                owner->RecordStopQueueLocked("dequeue");
                dequeueCall = owner->stopDiagnostic.seq;
                ++owner->outputActive;
                active = true;
                publication = {};
            }
            if (!owner->inputFenced.load(std::memory_order_acquire)) {
                StopPublisherContext context(owner->stopPublisher, dequeueCall);
                if (!delivery.configuration.empty()) {
                    StopPublisherCall configuration("EnqueueVideoConfig");
                    stream->EnqueueVideoConfig(delivery.configuration.data(), static_cast<ULONG>(delivery.configuration.size()));
                    configuration.Complete();
                }
                StopPublisherCall nal("EnqueueNalUnit");
                stream->EnqueueNalUnit(delivery.payload.data(), static_cast<ULONG>(delivery.payload.size()),
                    delivery.timestamp, delivery.duration, delivery.keyframe, delivery.width, delivery.height,
                    delivery.branchIndex, publication);
                owner->stopLastReturnQpc.store(stop_diagnostic_qpc());
                if (publication.accepted) owner->stopLastAcceptedQpc.store(stop_diagnostic_qpc());
                nal.Complete(publication.accepted ? S_OK : S_FALSE);
            }
            SettleActiveOutput(*owner, delivery, publication.published, publication.accepted);
            active = false;
            if (owner->outputFailure.Code() != S_OK) break;
        }
    } catch (...) {
        auto cause = std::current_exception();
        owner->outputFailure.Retain(EncoderExceptionHresult(cause), cause);
        fprintf(stderr, "[NativeOutputDeliveryFailure] branch=%u hr=0x%08X\n", owner->branchIndex,
            static_cast<unsigned>(owner->outputFailure.Code()));
        fflush(stderr);
    }
    if (active) SettleActiveOutput(*owner, delivery, publication.published, publication.accepted);
    if (owner->outputFailure.Code() != S_OK) {
        owner->inputFenced.store(true, std::memory_order_release);
        owner->FenceOutputPublication();
    }
    stream = nullptr;
    {
        std::lock_guard lock(owner->outputMutex);
        owner->outputComplete = true;
    }
    }, [&](bool completed) noexcept {
        if (!completed) {
            if (active) SettleActiveOutput(*owner, delivery, publication.published, publication.accepted);
            owner->inputFenced.store(true, std::memory_order_release);
            owner->FenceOutputPublication();
            std::lock_guard lock(owner->outputMutex);
            owner->outputComplete = true;
        }
        owner->outputChanged.notify_all();
    });
}
}

void EncoderRuntime::FenceOutputPublication() noexcept {
    StopQueueSnapshot snapshot;
    bool first = false;
    {
        std::lock_guard lock(outputMutex);
        if (!stopDiagnostic.firstFence.summary.qpc) {
            snapshot = CaptureStopSnapshotLocked();
            snapshot.summary.outputFenceQpc = snapshot.summary.qpc;
            stopDiagnostic.firstFence = snapshot;
            first = true;
        }
        outputClosing = true;
        while (!outputDeliveries.empty()) {
            SettleBridgeDelivery(*this, outputDeliveries.front(), false);
            ++outputDiscarded;
            outputDeliveries.pop_front();
            RecordStopQueueLocked("discard");
        }
        outputChanged.notify_all();
    }
    if (first) EmitStopSnapshot("publisher-fence", "enter", snapshot, true);
}

void EncoderRuntime::JoinOutputPublication() {
    std::unique_lock<std::mutex> joinLock(outputJoinMutex);
    {
        std::unique_lock lock(outputMutex);
        outputChanged.wait(lock, [&] { return outputComplete; });
    }
    if (outputDeliveryThread.joinable()) outputDeliveryThread.join();
}

HRESULT EncoderRuntimePump::QueueOutput(Runtime& runtime, EncoderOutputDelivery delivery) {
    runtime.EnsureStopDiagnosticObserver();
    std::unique_lock lock(runtime.outputMutex);
    bool admitted = false;
    bool queued = false;
    bool resyncDiscard = false;
    try {
        auto stream = m_output.StreamSnapshot();
        if (!stream) return E_UNEXPECTED;
        runtime.stopDiagnostic.registration = stream->SinkRegistration();
        runtime.stopDiagnostic.registrationIdentity = reinterpret_cast<uint64_t>(stream->SinkRegistration().get());
        CaptureMetrics::GetInstance().RecordVideoBridgeOffered(delivery.branchIndex, delivery.payload.size(),
            delivery.encoderPayloadBytes > 0 ? delivery.encoderPayloadBytes : delivery.payload.size(), delivery.prefixBytes);
        ++runtime.outputAdmitted;
        admitted = true;
        if (runtime.outputClosing || runtime.inputFenced.load(std::memory_order_acquire)) {
            ++runtime.outputDiscarded;
            runtime.RecordStopQueueLocked("discard");
            SettleBridgeDelivery(runtime, delivery, false);
            return S_FALSE;
        }
        if (runtime.outputFailure.Code() != S_OK) {
            ++runtime.outputDiscarded;
            runtime.RecordStopQueueLocked("discard");
            SettleBridgeDelivery(runtime, delivery, false);
            return runtime.outputFailure.Code();
        }
        NativeSinkRegistry::DiagnosticSnapshot registrationSnapshot;
        const auto enqueue = [&] {
            if (runtime.outputResyncPending && !delivery.keyframe) {
                resyncDiscard = true;
                return;
            }
            if (runtime.outputDeliveries.size() >= 16) return;
            delivery.enqueueQpc = stop_diagnostic_qpc();
            runtime.outputDeliveries.push_back(std::move(delivery));
            runtime.outputResyncPending = false;
            queued = true;
        };
        const auto registration = stream->SinkRegistration();
        if (registration) {
            const bool accepting = NativeSinkRegistry::OfferPublisherOutput(registration, runtime.shared_from_this(),
                [&](const NativeSinkRegistry::DiagnosticSnapshot& snapshot) {
                    registrationSnapshot = snapshot;
                    if (snapshot.accepting) enqueue();
                });
            if (!accepting) {
                const bool first = runtime.stopDiagnostic.firstRegistrationClose.summary.qpc == 0;
                if (first) runtime.stopDiagnostic.firstRegistrationClose = runtime.CaptureStopSnapshotLocked(&registrationSnapshot);
                ++runtime.outputDiscarded;
                runtime.RecordStopQueueLocked("discard", &registrationSnapshot);
                SettleBridgeDelivery(runtime, delivery, false);
                lock.unlock();
                if (first) runtime.EmitStopSnapshot("registration-close", "complete", runtime.stopDiagnostic.firstRegistrationClose, false, 0, 0, S_FALSE);
                return S_FALSE;
            }
        } else enqueue();
        if (resyncDiscard) {
            ++runtime.outputDiscarded;
            runtime.RecordStopQueueLocked("resync", registration ? &registrationSnapshot : nullptr);
            SettleBridgeDelivery(runtime, delivery, false);
            return S_FALSE;
        }
        if (!queued) {
            const auto snapshot = runtime.CaptureStopSnapshotLocked(registration ? &registrationSnapshot : nullptr);
            const bool first = runtime.stopDiagnostic.firstOverflow.summary.qpc == 0;
            if (first) runtime.stopDiagnostic.firstOverflow = snapshot;
            while (!runtime.outputDeliveries.empty()) {
                SettleBridgeDelivery(runtime, runtime.outputDeliveries.front(), false);
                ++runtime.outputDiscarded;
                runtime.outputDeliveries.pop_front();
                runtime.RecordStopQueueLocked("discard", registration ? &registrationSnapshot : nullptr);
            }
            ++runtime.outputDiscarded;
            runtime.RecordStopQueueLocked("discard", registration ? &registrationSnapshot : nullptr);
            SettleBridgeDelivery(runtime, delivery, false);
            runtime.outputResyncPending = true;
            runtime.forceKeyframePending.store(true, std::memory_order_release);
            lock.unlock();
            if (first) runtime.EmitStopSnapshot("overflow", "complete", snapshot, true, 0, 0, S_FALSE);
            return S_FALSE;
        }
        runtime.RecordStopQueueLocked("enqueue", registration ? &registrationSnapshot : nullptr);
        if (!runtime.outputDeliveryThread.joinable()) {
            auto owner = runtime.shared_from_this();
            auto worker = std::thread([owner, stream = std::move(stream)]() mutable noexcept {
                RunOwnedBoundary(owner->outputFailure, "encoder-output-thread", [&] {
                    PublishEncoderOutput(owner, std::move(stream));
                }, OwnedBoundaryCompletion{});
            });
            runtime.outputDeliveryThread = std::move(worker);
            runtime.outputComplete = false;
        }
    } catch (...) {
        auto cause = std::current_exception();
        runtime.outputFailure.Retain(EncoderExceptionHresult(cause), cause);
        if (admitted && !queued) {
            ++runtime.outputDiscarded;
            runtime.RecordStopQueueLocked("discard");
            SettleBridgeDelivery(runtime, delivery, false);
        }
        auto snapshot = runtime.CaptureStopSnapshotLocked();
        snapshot.summary.outputFenceQpc = snapshot.summary.qpc;
        if (!runtime.stopDiagnostic.firstFence.summary.qpc) runtime.stopDiagnostic.firstFence = snapshot;
        runtime.outputClosing = true;
        while (!runtime.outputDeliveries.empty()) {
            SettleBridgeDelivery(runtime, runtime.outputDeliveries.front(), false);
            ++runtime.outputDiscarded;
            runtime.outputDeliveries.pop_front();
            runtime.RecordStopQueueLocked("discard");
        }
        if (!runtime.outputDeliveryThread.joinable()) runtime.outputComplete = true;
        runtime.outputChanged.notify_all();
        const auto failure = runtime.outputFailure.Code();
        lock.unlock();
        runtime.EmitStopSnapshot("retirement", "exception", snapshot, true, 0, 0, failure);
        return failure;
    }
    runtime.outputChanged.notify_one();
    return S_OK;
}

RetirementResult EncoderRuntimePump::SettleOutput(Runtime& runtime, RetirementDeadline deadline) {
    const auto stopSettleStart = stop_diagnostic_qpc();
    runtime.FenceOutputPublication();
    runtime.EmitStopState("settle", "pending", S_OK, stopSettleStart);
    std::unique_lock lock(runtime.outputMutex);
    const bool timely = SettleRetirement(runtime.outputChanged, lock, deadline, [&] { return runtime.outputComplete; });
    const HRESULT failure = runtime.outputFailure.Code();
    const bool pending = runtime.outputActive != 0 || !runtime.outputDeliveries.empty() ||
        runtime.outputAdmitted != runtime.outputPublished + runtime.outputDiscarded;
    lock.unlock();
    runtime.JoinOutputPublication();
    runtime.EmitStopState("settle", "complete", failure, stopSettleStart);
    if (FAILED(failure) || pending) return {RetirementDisposition::Failed, FAILED(failure) ? failure : E_UNEXPECTED};
    return {timely ? RetirementDisposition::Retired : RetirementDisposition::DeadlineExceeded, S_OK};
}

HRESULT EncoderRuntimePump::Start(Runtime& runtime) noexcept {
    try {
        std::lock_guard launchLock(runtime.retirementMutex);
        if ((!runtime.useDedicatedEventPump && !runtime.inputFenced.load(std::memory_order_acquire)) ||
            !runtime.async || !runtime.eventGenerator || runtime.useBeginGetEventLoop) return S_OK;
        if (runtime.eventFailure.Code() != S_OK) return runtime.eventFailure.Code();
        if (runtime.eventPumpThread.joinable()) return S_OK;
        auto* owner = &m_owner;
        auto* output = &m_output;
        auto admittedRuntime = runtime.shared_from_this();
        auto worker = std::thread([owner, output, admittedRuntime]() noexcept {
            auto& runtime = *admittedRuntime;
            HRESULT apartmentHr = E_FAIL;
            RunOwnedBoundary(runtime.eventFailure, "encoder-event-pump-thread", [&] {
            try {
                {
                    std::lock_guard launchLock(runtime.retirementMutex);
                }
                apartmentHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
                if (FAILED(apartmentHr)) runtime.RecordEventFailure(apartmentHr);
                EncoderRuntimePump pump(*owner, *output);
                const std::string context = owner->GetEncoderRuntimeMftName(runtime) + "_BackgroundPump";
                while (SUCCEEDED(apartmentHr) && runtime.eventPumpRunning.load(std::memory_order_acquire)) {
                    HRESULT pumpHr;
                    {
                        std::lock_guard<std::mutex> lifecycleLock(runtime.lifecycleMutex);
                        {
                            std::lock_guard lock(runtime.callbacks->mutex);
                            if (!runtime.callbacks->rearming) break;
                        }
                        pumpHr = pump.PumpEvents(runtime, context);
                    }
                    {
                        std::lock_guard lock(runtime.callbacks->mutex);
                        if (!runtime.callbacks->rearming) break;
                    }
                    if (FAILED(pumpHr) && pumpHr != MF_E_NO_EVENTS_AVAILABLE && pumpHr != MF_E_TRANSFORM_NEED_MORE_INPUT) {
                        runtime.RecordEventFailure(pumpHr);
                        log_debug(context + ": Pump failed. HR: " + util::to_hex_string(pumpHr));
                        break;
                    }
                    std::this_thread::sleep_for(std::chrono::milliseconds(1));
                }
            } catch (...) {
                auto cause = std::current_exception();
                runtime.RecordEventFailure(EncoderExceptionHresult(cause), cause);
            }
            if (SUCCEEDED(apartmentHr)) CoUninitialize();
            {
                std::lock_guard lock(runtime.retirementMutex);
                runtime.eventPumpRunning.store(false, std::memory_order_release);
                runtime.pumpComplete = true;
            }
            }, [&](bool completed) noexcept {
                if (!completed) {
                    runtime.RecordEventFailure(EncoderExceptionHresult(runtime.eventFailure.Cause()), runtime.eventFailure.Cause());
                    if (SUCCEEDED(apartmentHr)) CoUninitialize();
                    std::lock_guard lock(runtime.retirementMutex);
                    runtime.eventPumpRunning.store(false, std::memory_order_release);
                    runtime.pumpComplete = true;
                }
                runtime.retirementChanged.notify_all();
            });
        });
        runtime.eventPumpThread = std::move(worker);
        runtime.pumpComplete = false;
        runtime.eventPumpRunning.store(true, std::memory_order_release);
        log_debug("Started dedicated async event pump for " + m_owner.DescribeEncoderRuntimeLabel(runtime) + ".");
        return S_OK;
    } catch (...) {
        auto cause = std::current_exception();
        runtime.RecordEventFailure(EncoderExceptionHresult(cause), cause);
        runtime.retirementChanged.notify_all();
        return runtime.eventFailure.Code();
    }
}

RetirementResult EncoderRuntimePump::Settle(Runtime& runtime, RetirementDeadline deadline) {
    runtime.eventPumpRunning.store(false, std::memory_order_release);
    std::unique_lock lock(runtime.retirementMutex);
    const bool timely = SettleRetirement(runtime.retirementChanged, lock, deadline, [&] { return runtime.pumpComplete; });
    lock.unlock();
    if (runtime.eventPumpThread.joinable()) runtime.eventPumpThread.join();
    const HRESULT hr = runtime.eventFailure.Code();
    if (FAILED(hr)) return {RetirementDisposition::Failed, hr};
    return {timely ? RetirementDisposition::Retired : RetirementDisposition::DeadlineExceeded, S_OK};
}

bool EncoderRuntimePump::TryConsumeNeedInput(Runtime& runtime) noexcept {
    int32_t current = runtime.pendingNeedInput.load(std::memory_order_acquire);
    while (current > 0) {
        if (runtime.pendingNeedInput.compare_exchange_weak(
                current,
                current - 1,
                std::memory_order_acq_rel,
                std::memory_order_acquire)) {
            return true;
        }
    }
    return false;
}

void EncoderRuntimePump::RestoreNeedInput(Runtime& runtime) noexcept {
    runtime.pendingNeedInput.fetch_add(1, std::memory_order_acq_rel);
}

void EncoderRuntimePump::ReleaseDeferredTextureSlot(Runtime& runtime, int slotIndex) noexcept {
    if (slotIndex < 0 || static_cast<size_t>(slotIndex) >= runtime.deferredTextureSlots.size()) {
        return;
    }
    runtime.deferredTextureSlots[slotIndex].inUse = false;
}

HRESULT EncoderRuntimePump::QueuePendingSample(
    Runtime& runtime,
    IMFSample* sample,
    ID3D11Texture2D* surface,
    LONGLONG timestamp,
    LONGLONG duration,
    std::string_view context) {
    if (!sample) {
        return E_POINTER;
    }

    auto finishPending = [&](HRESULT outcome) {
        RecordSampleBoundary(runtime, outcome == S_OK ? captureBoundary::Stage::PendingQueued : captureBoundary::Stage::PendingRetired,
            sample, CaptureMetrics::BoundaryNowUs(), 0, outcome);
        return outcome;
    };
    PendingVideoSampleEntry nextEntry;
    std::lock_guard<std::mutex> pendingLock(runtime.pendingSampleMutex);
    if (runtime.inputFenced.load(std::memory_order_acquire)) return finishPending(S_FALSE);

    if (runtime.pendingSample.sample) {
        RecordSampleBoundary(runtime, captureBoundary::Stage::PendingReplaced, runtime.pendingSample.sample.get(), CaptureMetrics::BoundaryNowUs());
        if (runtime.primary) {
            CaptureMetrics::GetInstance().RecordFrameDropped(CaptureMetrics::FrameDropReason::PendingReplace);
        } else {
            CaptureMetrics::GetInstance().RecordEncoderInputDropped(runtime.branchIndex);
        }
        ReleaseDeferredTextureSlot(runtime, runtime.pendingSample.textureSlotIndex);
        runtime.pendingSample = {};
    }

    if (!runtime.useD3D11SurfaceInput || !surface) {
        nextEntry.sample.copy_from(sample);
        runtime.pendingSample = std::move(nextEntry);
        return finishPending(S_OK);
    }

    if (!m_owner.m_d3dDevice || !m_owner.m_contextGate || !m_owner.m_contextGate->IsReady()) {
        log_debug(std::string(context) + ": Cannot queue pending DXGI sample without D3D device/context.");
        return finishPending(E_UNEXPECTED);
    }

    int availableSlot = -1;
    for (size_t i = 0; i < runtime.deferredTextureSlots.size(); ++i) {
        if (!runtime.deferredTextureSlots[i].inUse) {
            availableSlot = static_cast<int>(i);
            break;
        }
    }
    if (availableSlot < 0) {
        if (runtime.primary) {
            CaptureMetrics::GetInstance().RecordFrameDropped(CaptureMetrics::FrameDropReason::NoDeferredTextureSlot);
        } else {
            CaptureMetrics::GetInstance().RecordEncoderInputDropped(runtime.branchIndex);
        }
        log_debug(std::string(context) + ": No deferred video texture slot available for pending sample.");
        return finishPending(HRESULT_FROM_WIN32(ERROR_BUSY));
    }

    auto& slot = runtime.deferredTextureSlots[availableSlot];
    D3D11_TEXTURE2D_DESC sourceDesc = {};
    surface->GetDesc(&sourceDesc);
    bool recreateTexture = !slot.texture;
    if (!recreateTexture) {
        D3D11_TEXTURE2D_DESC slotDesc = {};
        slot.texture->GetDesc(&slotDesc);
        recreateTexture =
            slotDesc.Width != sourceDesc.Width ||
            slotDesc.Height != sourceDesc.Height ||
            slotDesc.Format != sourceDesc.Format ||
            slotDesc.ArraySize != sourceDesc.ArraySize ||
            slotDesc.MipLevels != sourceDesc.MipLevels ||
            slotDesc.SampleDesc.Count != sourceDesc.SampleDesc.Count ||
            slotDesc.SampleDesc.Quality != sourceDesc.SampleDesc.Quality ||
            slotDesc.Usage != sourceDesc.Usage;
    }
    if (recreateTexture) {
        sourceDesc.BindFlags = 0;
        sourceDesc.MiscFlags = 0;
        sourceDesc.CPUAccessFlags = 0;
        sourceDesc.Usage = D3D11_USAGE_DEFAULT;
        slot.texture = nullptr;
        HRESULT createHr = m_owner.m_d3dDevice->CreateTexture2D(&sourceDesc, nullptr, slot.texture.put());
        if (FAILED(createHr) || !slot.texture) {
            log_debug(
                std::string(context) + ": Failed to create deferred video texture slot. HR: " +
                util::to_hex_string(createHr));
            return finishPending(FAILED(createHr) ? createHr : E_FAIL);
        }
    }

    {
        auto immediateContext = m_owner.m_contextGate->Lock();
        immediateContext->CopyResource(slot.texture.get(), surface);
    }

    winrt::com_ptr<IMFMediaBuffer> retainedBuffer;
    HRESULT hr = MFCreateDXGISurfaceBuffer(
        __uuidof(ID3D11Texture2D),
        slot.texture.get(),
        0,
        FALSE,
        retainedBuffer.put());
    if (FAILED(hr)) {
        log_debug(
            std::string(context) + ": MFCreateDXGISurfaceBuffer for deferred sample failed. HR: " +
            util::to_hex_string(hr));
        return finishPending(hr);
    }

    winrt::com_ptr<IMFSample> retainedSample;
    hr = MFCreateSample(retainedSample.put());
    if (FAILED(hr)) {
        log_debug(std::string(context) + ": MFCreateSample for deferred sample failed. HR: " + util::to_hex_string(hr));
        return finishPending(hr);
    }
    hr = retainedSample->AddBuffer(retainedBuffer.get());
    if (FAILED(hr)) {
        log_debug(std::string(context) + ": AddBuffer for deferred sample failed. HR: " + util::to_hex_string(hr));
        return finishPending(hr);
    }
    hr = retainedSample->SetSampleTime(timestamp);
    if (FAILED(hr)) {
        log_debug(std::string(context) + ": SetSampleTime for deferred sample failed. HR: " + util::to_hex_string(hr));
        return finishPending(hr);
    }
    hr = retainedSample->SetSampleDuration(duration);
    if (FAILED(hr)) {
        log_debug(std::string(context) + ": SetSampleDuration for deferred sample failed. HR: " + util::to_hex_string(hr));
        return finishPending(hr);
    }

    slot.inUse = true;
    nextEntry.sample = std::move(retainedSample);
    nextEntry.textureSlotIndex = availableSlot;
    runtime.pendingSample = std::move(nextEntry);
    return finishPending(S_OK);
}

HRESULT EncoderRuntimePump::TrySubmitPendingSample(Runtime& runtime, std::string_view context) {
    PendingVideoSampleEntry entry;
    {
        std::lock_guard<std::mutex> pendingLock(runtime.pendingSampleMutex);
        if (runtime.inputFenced.load(std::memory_order_acquire) ||
            !runtime.pendingSample.sample || !TryConsumeNeedInput(runtime)) {
            return S_FALSE;
        }
        entry = std::move(runtime.pendingSample);
        runtime.pendingSample = {};
    }

    const auto submitStart = std::chrono::high_resolution_clock::now();
    HRESULT hr = E_UNEXPECTED;
    {
        std::lock_guard<std::mutex> lock(runtime.encoderMutex);
        if (runtime.encoderMft) {
            hr = ProcessInput(runtime, entry.sample.get());
        }
    }

    if (runtime.primary) {
        CaptureMetrics::GetInstance().RecordVideoInputCall(
            std::chrono::duration_cast<std::chrono::microseconds>(
                std::chrono::high_resolution_clock::now() - submitStart).count() / 1000.0,
            hr == S_OK,
            hr == MF_E_NOTACCEPTING,
            true);
    }

    if (hr == S_OK || hr == S_FALSE) {
        if (entry.textureSlotIndex >= 0) {
            std::lock_guard<std::mutex> pendingLock(runtime.pendingSampleMutex);
            ReleaseDeferredTextureSlot(runtime, entry.textureSlotIndex);
        }
        return hr;
    }

    RestoreNeedInput(runtime);
    std::lock_guard<std::mutex> pendingLock(runtime.pendingSampleMutex);
    if (!runtime.pendingSample.sample) {
        RecordSampleBoundary(runtime, captureBoundary::Stage::PendingRequeued, entry.sample.get(), CaptureMetrics::BoundaryNowUs());
        runtime.pendingSample = std::move(entry);
    } else {
        RecordSampleBoundary(runtime, captureBoundary::Stage::PendingRetired, entry.sample.get(), CaptureMetrics::BoundaryNowUs(), 0, 1);
        if (runtime.primary) {
            CaptureMetrics::GetInstance().RecordFrameDropped(
                CaptureMetrics::FrameDropReason::DeferredRequeueCollision);
        } else {
            CaptureMetrics::GetInstance().RecordEncoderInputDropped(runtime.branchIndex);
        }
        ReleaseDeferredTextureSlot(runtime, entry.textureSlotIndex);
    }

    if (hr == MF_E_NOTACCEPTING) {
        log_debug(
            std::string(context) +
            ": Deferred pending sample hit MF_E_NOTACCEPTING; token restored and sample re-queued.");
        return S_OK;
    }

    log_debug(
        std::string(context) + ": Deferred pending sample ProcessInput failed. HR: " +
        util::to_hex_string(hr));
    return hr;
}

}
