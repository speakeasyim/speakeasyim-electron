#pragma once

#include <cstdint>
#include <utility>

#include "RidDeliveryEvidence.h"

namespace nativesender {

class SsrcEncryptionDiagnostics {
public:
    void SetLedger(RidDeliveryEvidenceLedger& ledger)
    {
        ledger_ = &ledger;
    }

    RidDeliveryEncryptionToken RecordInput(uint32_t ssrc, uint64_t h264CallbackPayloadBytes)
    {
        if (!ledger_) throw std::logic_error("Video encryption requires RID delivery ledger ownership");
        return ledger_->BeginEncryption(ssrc, h264CallbackPayloadBytes);
    }

    void RecordResult(
        RidDeliveryEncryptionToken&& token,
        bool success,
        uint64_t encryptedFrameBytes)
    {
        if (!ledger_) throw std::logic_error("Video encryption requires RID delivery ledger ownership");
        ledger_->EndEncryption(std::move(token), success, encryptedFrameBytes);
    }

private:
    RidDeliveryEvidenceLedger* ledger_{nullptr};
};

}
