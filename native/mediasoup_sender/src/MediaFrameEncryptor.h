#pragma once

#include <api/crypto/frame_encryptor_interface.h>
#include <api/media_types.h>
#include <json.hpp>

#include <cstdint>
#include <atomic>
#include <array>
#include <deque>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <vector>

#include "RidDeliveryEvidence.h"
#include "SsrcEncryptionDiagnostics.h"
#include "../../shared_abi/OwnedBoundary.h"

namespace nativesender {

struct MediaFrameSignatureIdentity;

struct MediaEncryptionContext {
    std::string serverProfileId;
    std::string roomId;
    std::string roomIncarnationId;
    std::string mlsGroupId;
    std::string mediaSurfaceType;
    std::string mediaSurfaceId;
    std::string senderDeviceId;
    std::string mediaStreamId;
    std::string kind;
    std::string codec;
    std::string frameKeyPublicKey;
    std::string frameKeyCertificate;
    std::vector<uint8_t> frameSigningPrivateKeyBytes;
};

struct MediaEncryptionKey {
    std::string roomIncarnationId;
    std::string mlsGroupId;
    uint32_t epoch{0};
    std::vector<uint8_t> keyBytes;
};

MediaEncryptionContext ParseMediaEncryptionContextJson(const std::string& contextJson);
MediaEncryptionKey ParseMediaEncryptionKeyJson(const std::string& keyJson);
bool RetainNewerMediaEncryptionKey(std::optional<MediaEncryptionKey>& retained, const MediaEncryptionKey& key);
void WipeMediaEncryptionKey(std::optional<MediaEncryptionKey>& retained);

class MediaFrameEncryptor : public webrtc::FrameEncryptorInterface {
public:
    static constexpr uint64_t MinimumVideoCryptoOverheadBytesPerFrame = 160;
    explicit MediaFrameEncryptor(const MediaEncryptionContext& context);
    ~MediaFrameEncryptor() override;

    bool InstallMediaEncryptionKey(const MediaEncryptionKey& key);
    bool HasMediaEncryptionKey() const;
    void SetRidDeliveryEvidenceLedger(RidDeliveryEvidenceLedger& ledger);

    int Encrypt(
        webrtc::MediaType mediaType,
        uint32_t ssrc,
        webrtc::ArrayView<const uint8_t> additionalData,
        webrtc::ArrayView<const uint8_t> frame,
        webrtc::ArrayView<uint8_t> encryptedFrame,
        size_t* bytesWritten) override;

    size_t GetMaxCiphertextByteSize(webrtc::MediaType mediaType, size_t frameSize) override;
    nlohmann::json GetDebugStatsSnapshot() const;

private:
    RetainedOwnerFailure boundaryFailure_;
    RetainedOwnerFailure settlementFailure_;
    struct CryptoState;
    struct EpochMaterial;
    struct KeyOwner;

    struct TimingStats {
        std::atomic<uint64_t> count{0};
        std::atomic<int64_t> totalWallUs{0};
        std::atomic<int64_t> totalThreadCpuUs{0};
        std::atomic<int64_t> totalOffCpuUs{0};
        std::atomic<int64_t> lastWallUs{0};
        std::atomic<int64_t> lastThreadCpuUs{0};
        std::atomic<int64_t> lastOffCpuUs{0};
        std::atomic<int64_t> maxWallUs{0};
        std::atomic<int64_t> maxThreadCpuUs{0};
        std::atomic<int64_t> maxOffCpuUs{0};
    };

    struct EncryptionRecord {
        uint64_t sequence{0};
        int64_t startedWallUs{0};
        int64_t endedWallUs{0};
        uint64_t inputBytes{0};
        uint64_t outputBytes{0};
        int32_t result{0};
        uint32_t epoch{0};
        bool video{false};
        uint64_t threadId{0};
        int32_t processorNumber{-1};
        int64_t lockWaitWallUs{0};
        int64_t lockWaitThreadCpuUs{0};
        int64_t workWallUs{0};
        int64_t workThreadCpuUs{0};
        int64_t totalWallUs{0};
        int64_t totalThreadCpuUs{0};
        uint64_t counter{0};
        uint32_t inputThreeByteAnnexBCount{0};
        uint32_t inputFourByteAnnexBCount{0};
        uint32_t canonicalAnnexBGrowthBytes{0};
        uint32_t outputAnnexBDelimiterWidth{0};
        bool observedThreeByteAnnexB{false};
    };

    static void RecordTiming(TimingStats& stats, int64_t wallUs, int64_t threadCpuUs);
    static nlohmann::json TimingStatsJson(const TimingStats& stats);
    void RecordEncryption(EncryptionRecord record);
    std::vector<uint8_t> HmacSha256(
        const std::vector<uint8_t>& key,
        const std::vector<uint8_t>& data);
    std::vector<uint8_t> Hkdf(
        const std::vector<uint8_t>& ikm,
        const std::vector<uint8_t>& info,
        size_t length);
    std::array<uint8_t, 32> Sha256(const uint8_t* data, size_t size);
    EpochMaterial& EpochMaterialForKey(KeyOwner& owner);
    const std::array<uint8_t, 4>& NoncePrefix(KeyOwner& owner, EpochMaterial& material, size_t segmentIndex);
    bool EncryptProtectedPayload(
        EpochMaterial& material,
        const uint8_t* plaintext,
        size_t plaintextSize,
        const std::vector<uint8_t>& additionalData,
        const std::array<uint8_t, 12>& nonce,
        std::vector<uint8_t>* output);
    bool SignFrame(const std::vector<uint8_t>& frame, std::array<uint8_t, 64>* signature) const;

    MediaEncryptionContext context_;
    std::unique_ptr<MediaFrameSignatureIdentity> signatureIdentity_;
    std::array<uint8_t, 64> frameSigningSecret_{};
    std::shared_ptr<KeyOwner> activeOwner_;
    mutable std::mutex keyMutex_;
    std::atomic<uint64_t> keyInstalls_{0};
    std::atomic<uint64_t> keyInstallRejections_{0};
    std::unique_ptr<CryptoState> cryptoState_;
    std::mutex mutex_;
    TimingStats lockWaitStats_;
    TimingStats encryptWorkStats_;
    TimingStats totalEncryptStats_;
    std::atomic<uint64_t> videoEncryptCalls_{0};
    std::atomic<uint64_t> audioEncryptCalls_{0};
    std::atomic<uint64_t> encryptFailures_{0};
    std::atomic<uint64_t> inputBytes_{0};
    std::atomic<uint64_t> outputBytes_{0};
    std::atomic<int32_t> lastResult_{0};
    std::atomic<uint32_t> currentEpoch_{0};
    std::atomic<uint64_t> lastThreadId_{0};
    std::atomic<int32_t> lastProcessorNumber_{-1};
    std::array<std::atomic<uint64_t>, 7> resultCounts_{};
    std::atomic<uint64_t> encryptionSequence_{0};
    std::atomic<uint64_t> signingKeyDerivations_{0};
    std::atomic<uint64_t> frameKeyDerivations_{0};
    std::atomic<uint64_t> noncePrefixDerivations_{0};
    std::atomic<uint64_t> aesKeyCreations_{0};
    mutable std::atomic<bool> diagnosticsEnabled_{false};
    SsrcEncryptionDiagnostics ssrcEncryptionDiagnostics_;
    mutable std::mutex recordMutex_;
    std::deque<EncryptionRecord> recentEncryptionRecords_;
    std::deque<EncryptionRecord> worstEncryptionRecords_;
};

} // namespace nativesender
