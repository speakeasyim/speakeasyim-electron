#include "AudioEncoderPipeline.h"

#include "MediaFoundationOutput.h"
#include "VideoEncoderTypeConfig.h"
#include "../debug_log.h"
#include "../util.h"

#include <strmif.h>
#include <codecapi.h>
#include <mferror.h>

#include <cstring>
#include <exception>
#include <string>

#ifndef RETURN_IF_FAILED
#define RETURN_IF_FAILED(hr) do { HRESULT _hr = (hr); if (FAILED(_hr)) return _hr; } while(0)
#endif

namespace mediaSession {

namespace {

class ActivateArray final {
public:
    ActivateArray(IMFActivate** values, UINT32 count) noexcept
        : m_values(values), m_count(count) {}

    ~ActivateArray() {
        if (!m_values) {
            return;
        }
        for (UINT32 i = 0; i < m_count; ++i) {
            if (m_values[i]) {
                m_values[i]->Release();
            }
        }
        CoTaskMemFree(m_values);
    }

private:
    IMFActivate** m_values;
    UINT32 m_count;
};

class OutputBufferCleanup final {
public:
    OutputBufferCleanup(MFT_OUTPUT_DATA_BUFFER& buffer, bool callerProvidesSample) noexcept
        : m_buffer(buffer), m_callerProvidesSample(callerProvidesSample) {}

    ~OutputBufferCleanup() {
        if (m_buffer.pEvents) {
            m_buffer.pEvents->Release();
            m_buffer.pEvents = nullptr;
        }
        if (m_buffer.pSample && !m_callerProvidesSample) {
            m_buffer.pSample->Release();
            m_buffer.pSample = nullptr;
        }
    }

private:
    MFT_OUTPUT_DATA_BUFFER& m_buffer;
    bool m_callerProvidesSample;
};

} // namespace

AudioEncoderPipeline::~AudioEncoderPipeline() {
    if (FAILED(Shutdown())) std::terminate();
}

void AudioEncoderPipeline::FenceRetirement() noexcept {
    m_retired.store(true, std::memory_order_release);
    m_stopping.store(true, std::memory_order_release);
}

HRESULT AudioEncoderPipeline::Configure() {
    if (m_retired.load(std::memory_order_acquire)) return S_FALSE;
    std::lock_guard<std::mutex> lifecycleLock(m_lifecycleMutex);
    if (m_retired.load(std::memory_order_acquire)) {
        return S_FALSE;
    }
    RETURN_IF_FAILED(ShutdownLocked());
    if (!m_enabled) {
        log_debug("AudioEncoderPipeline: audio disabled; skipping PCM/AAC configuration.");
        return S_OK;
    }
    if (!m_output.HasStream()) {
        log_debug("AudioEncoderPipeline: Media Foundation output stream is unavailable.");
        return E_UNEXPECTED;
    }

    m_stopping.store(false, std::memory_order_release);

    winrt::com_ptr<IMFMediaType> outputType;
    RETURN_IF_FAILED(MFCreateMediaType(m_inputType.put()));
    RETURN_IF_FAILED(ConfigureAudioInputType(m_inputType.get()));
    RETURN_IF_FAILED(MFCreateMediaType(outputType.put()));
    RETURN_IF_FAILED(ConfigureAudioOutputType(outputType.get()));

    MFT_REGISTER_TYPE_INFO inputInfo{};
    inputInfo.guidMajorType = MFMediaType_Audio;
    inputInfo.guidSubtype = MFAudioFormat_PCM;
    MFT_REGISTER_TYPE_INFO outputInfo{};
    outputInfo.guidMajorType = MFMediaType_Audio;
    outputInfo.guidSubtype = MFAudioFormat_AAC;

    IMFActivate** activates = nullptr;
    UINT32 activateCount = 0;
    HRESULT hr = MFTEnumEx(
        MFT_CATEGORY_AUDIO_ENCODER,
        MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_LOCALMFT | MFT_ENUM_FLAG_SORTANDFILTER,
        &inputInfo,
        &outputInfo,
        &activates,
        &activateCount);
    ActivateArray activateOwner(activates, activateCount);
    if (FAILED(hr) || activateCount == 0) {
        log_debug(
            "AudioEncoderPipeline: no AAC encoder found. HR=" + util::to_hex_string(hr) +
            ", count=" + std::to_string(activateCount));
        return SUCCEEDED(hr) ? MF_E_TOPO_CODEC_NOT_FOUND : hr;
    }
    if (!activates[0]) {
        log_debug("AudioEncoderPipeline: first AAC encoder activation is null.");
        return MF_E_TOPO_CODEC_NOT_FOUND;
    }

    LPWSTR friendlyName = nullptr;
    const HRESULT friendlyNameHr = activates[0]->GetAllocatedString(
        MFT_FRIENDLY_NAME_Attribute,
        &friendlyName,
        nullptr);
    std::string friendlyNameUtf8 = "Unknown AAC Encoder";
    if (SUCCEEDED(friendlyNameHr) && friendlyName) {
        const std::wstring friendlyNameWide(friendlyName);
        friendlyNameUtf8.assign(friendlyNameWide.begin(), friendlyNameWide.end());
        CoTaskMemFree(friendlyName);
    }

    RETURN_IF_FAILED(activates[0]->ActivateObject(IID_PPV_ARGS(m_encoderMft.put())));
    log_debug("AudioEncoderPipeline: activated AAC MFT: " + friendlyNameUtf8);
    RETURN_IF_FAILED(m_encoderMft->SetInputType(0, m_inputType.get(), 0));
    RETURN_IF_FAILED(m_encoderMft->SetOutputType(0, outputType.get(), 0));

    winrt::com_ptr<ICodecAPI> codecApi;
    if (SUCCEEDED(m_encoderMft->QueryInterface(IID_PPV_ARGS(codecApi.put())))) {
        log_debug("AudioEncoderPipeline: AAC MFT exposes ICodecAPI.");
    } else {
        log_debug("AudioEncoderPipeline: AAC MFT does not expose ICodecAPI.");
    }

    RETURN_IF_FAILED(m_encoderMft->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0));
    RETURN_IF_FAILED(m_encoderMft->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0));

    const HRESULT initialDrainHr = DrainOutput();
    if (FAILED(initialDrainHr)) {
        log_debug(
            "AudioEncoderPipeline: initial AAC drain failed. HR=" +
            util::to_hex_string(initialDrainHr));
    }

    winrt::com_ptr<IMFMediaType> currentOutputType;
    hr = m_encoderMft->GetOutputCurrentType(0, currentOutputType.put());
    if (SUCCEEDED(hr) && currentOutputType) {
        UINT32 configSize = 0;
        BYTE* configData = nullptr;
        hr = currentOutputType->GetAllocatedBlob(MF_MT_USER_DATA, &configData, &configSize);
        if (SUCCEEDED(hr) && configData && configSize > 0 && !m_retired.load(std::memory_order_acquire)) {
            m_output.EnqueueAudioConfig(configData, configSize);
            CoTaskMemFree(configData);
            log_debug(
                "AudioEncoderPipeline: enqueued AudioSpecificConfig. Size=" +
                std::to_string(configSize));
        } else {
            if (configData) {
                CoTaskMemFree(configData);
            }
            log_debug(
                "AudioEncoderPipeline: AudioSpecificConfig unavailable. HR=" +
                util::to_hex_string(hr));
        }
    } else {
        log_debug(
            "AudioEncoderPipeline: current AAC output type unavailable. HR=" +
            util::to_hex_string(hr));
    }

    log_debug("AudioEncoderPipeline: AAC pipeline configured.");
    return S_OK;
}

HRESULT AudioEncoderPipeline::ProcessSample(
    const BYTE* audioData,
    UINT32 bufferSize,
    LONGLONG timestamp) {
    if (m_retired.load(std::memory_order_acquire) || m_stopping.load(std::memory_order_acquire)) {
        return S_OK;
    }
    if (!audioData || bufferSize == 0) {
        log_debug("AudioEncoderPipeline::ProcessSample received invalid PCM input.");
        return E_INVALIDARG;
    }
    std::lock_guard<std::mutex> lifecycleLock(m_lifecycleMutex);
    if (m_retired.load(std::memory_order_acquire) || m_stopping.load(std::memory_order_acquire)) {
        return S_OK;
    }
    if (!m_encoderMft) {
        log_debug("AudioEncoderPipeline::ProcessSample called before AAC configuration.");
        return E_UNEXPECTED;
    }

    try {
        winrt::com_ptr<IMFSample> sample;
        winrt::com_ptr<IMFMediaBuffer> buffer;
        RETURN_IF_FAILED(MFCreateSample(sample.put()));
        RETURN_IF_FAILED(MFCreateMemoryBuffer(bufferSize, buffer.put()));

        BYTE* destination = nullptr;
        DWORD maximumLength = 0;
        DWORD currentLength = 0;
        RETURN_IF_FAILED(buffer->Lock(&destination, &maximumLength, &currentLength));
        std::memcpy(destination, audioData, bufferSize);
        RETURN_IF_FAILED(buffer->Unlock());
        RETURN_IF_FAILED(buffer->SetCurrentLength(bufferSize));
        RETURN_IF_FAILED(sample->AddBuffer(buffer.get()));
        RETURN_IF_FAILED(sample->SetSampleTime(timestamp));

        const LONGLONG duration = (bufferSize * 10000000LL) /
            (kSamplesPerSecond * kChannels * (kBitsPerSample / 8));
        RETURN_IF_FAILED(sample->SetSampleDuration(duration));

        static int processAudioLogCount = 0;
        ++processAudioLogCount;
        if (processAudioLogCount < 5) {
            log_debug(
                "AudioEncoderPipeline::ProcessSample (sample " +
                std::to_string(processAudioLogCount) + "): sampleTS=" +
                std::to_string(timestamp) + ", duration=" + std::to_string(duration) +
                ", size=" + std::to_string(bufferSize));
        }

        HRESULT hr = m_encoderMft->ProcessInput(0, sample.get(), 0);
        if (hr == MF_E_NOTACCEPTING) {
            RETURN_IF_FAILED(DrainOutput());
            hr = m_encoderMft->ProcessInput(0, sample.get(), 0);
        }
        RETURN_IF_FAILED(hr);
        RETURN_IF_FAILED(DrainOutput());
        return S_OK;
    } catch (const std::exception& error) {
        log_debug("AudioEncoderPipeline::ProcessSample exception: " + std::string(error.what()));
        return E_FAIL;
    }
}

HRESULT AudioEncoderPipeline::DrainOutput() {
    if (!m_encoderMft) {
        return S_OK;
    }

    MFT_OUTPUT_STREAM_INFO streamInfo{};
    bool streamInfoValid = false;
    winrt::com_ptr<IMFSample> reusableSample;
    winrt::com_ptr<IMFMediaBuffer> reusableBuffer;

    while (true) {
        if (!streamInfoValid) {
            RETURN_IF_FAILED(m_encoderMft->GetOutputStreamInfo(0, &streamInfo));
            streamInfoValid = true;
        }

        const bool mftProvidesSamples =
            (streamInfo.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES) != 0;
        const bool mftCanProvideSamples =
            (streamInfo.dwFlags & MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES) != 0;
        const bool callerProvidesSample = !mftProvidesSamples && !mftCanProvideSamples;

        MFT_OUTPUT_DATA_BUFFER outputBuffer{};
        outputBuffer.dwStreamID = 0;
        if (callerProvidesSample) {
            if (!reusableSample) {
                DWORD bufferSize = streamInfo.cbSize > 0 ? streamInfo.cbSize : 64 * 1024;
                DWORD alignment = streamInfo.cbAlignment;
                if (alignment < 0x10000) {
                    alignment = 0x10000;
                }
                RETURN_IF_FAILED(MFCreateSample(reusableSample.put()));
                RETURN_IF_FAILED(MFCreateAlignedMemoryBuffer(
                    bufferSize,
                    alignment,
                    reusableBuffer.put()));
                RETURN_IF_FAILED(reusableSample->AddBuffer(reusableBuffer.get()));
            } else {
                (void)reusableSample->DeleteAllItems();
                RETURN_IF_FAILED(reusableBuffer->SetCurrentLength(0));
            }
            outputBuffer.pSample = reusableSample.get();
        }

        DWORD status = 0;
        HRESULT hr = m_encoderMft->ProcessOutput(0, 1, &outputBuffer, &status);
        OutputBufferCleanup outputCleanup(outputBuffer, callerProvidesSample);

        if (hr == MF_E_TRANSFORM_NEED_MORE_INPUT) {
            return S_OK;
        }
        if (hr == MF_E_TRANSFORM_STREAM_CHANGE) {
            reusableSample = nullptr;
            reusableBuffer = nullptr;
            streamInfoValid = false;
            winrt::com_ptr<IMFMediaType> newOutputType;
            RETURN_IF_FAILED(m_encoderMft->GetOutputAvailableType(0, 0, newOutputType.put()));
            RETURN_IF_FAILED(m_encoderMft->SetOutputType(0, newOutputType.get(), 0));
            continue;
        }
        if (FAILED(hr)) {
            return hr;
        }

        if (outputBuffer.pSample) {
            LONGLONG timestamp = 0;
            LONGLONG duration = 0;
            (void)outputBuffer.pSample->GetSampleTime(&timestamp);
            (void)outputBuffer.pSample->GetSampleDuration(&duration);

            DWORD bufferCount = 0;
            RETURN_IF_FAILED(outputBuffer.pSample->GetBufferCount(&bufferCount));
            if (bufferCount > 0) {
                winrt::com_ptr<IMFMediaBuffer> mediaBuffer;
                if (bufferCount == 1) {
                    RETURN_IF_FAILED(outputBuffer.pSample->GetBufferByIndex(0, mediaBuffer.put()));
                } else {
                    RETURN_IF_FAILED(outputBuffer.pSample->ConvertToContiguousBuffer(mediaBuffer.put()));
                }

                BYTE* encodedData = nullptr;
                DWORD maximumLength = 0;
                DWORD encodedSize = 0;
                RETURN_IF_FAILED(mediaBuffer->Lock(&encodedData, &maximumLength, &encodedSize));
                if (encodedData && encodedSize > 0 && !m_retired.load(std::memory_order_acquire) && !m_stopping.load(std::memory_order_acquire)) {
                    m_output.EnqueueAacPacket(encodedData, encodedSize, timestamp, duration);
                }
                RETURN_IF_FAILED(mediaBuffer->Unlock());
            }
        }

    }
}

HRESULT AudioEncoderPipeline::Shutdown() {
    m_stopping.store(true, std::memory_order_release);
    std::lock_guard<std::mutex> lifecycleLock(m_lifecycleMutex);
    return ShutdownLocked();
}

HRESULT AudioEncoderPipeline::ShutdownLocked() {
    m_stopping.store(true, std::memory_order_release);

    if (m_encoderMft) {
        RETURN_IF_FAILED(m_encoderMft->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0));
        RETURN_IF_FAILED(m_encoderMft->ProcessMessage(MFT_MESSAGE_COMMAND_DRAIN, 0));
        RETURN_IF_FAILED(DrainOutput());
        RETURN_IF_FAILED(m_encoderMft->ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0));
        m_encoderMft = nullptr;
    }
    m_inputType = nullptr;
    return S_OK;
}

} // namespace mediaSession
