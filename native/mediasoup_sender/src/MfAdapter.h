#pragma once

#include <cstdint>
#include <mutex>
#include <optional>
#include <vector>

namespace nativesender {

/**
 * MfAdapter - Media Foundation H.264 adapter utilities
 *
 * Handles conversion between Annex-B (start code delimited) format
 * used by the capture addon and AVCC (length-prefixed) format
 * expected by WebRTC's RTP packetizer.
 *
 * Also manages SPS/PPS extraction and caching for keyframes.
 */
class MfAdapter {
public:
    /**
     * NAL unit types from H.264 specification
     */
    enum class NalType : uint8_t {
        Unspecified = 0,
        NonIdrSlice = 1,
        SlicePartA = 2,
        SlicePartB = 3,
        SlicePartC = 4,
        IdrSlice = 5,       // Keyframe
        Sei = 6,
        Sps = 7,            // Sequence Parameter Set
        Pps = 8,            // Picture Parameter Set
        AccessUnitDelimiter = 9,
        EndOfSequence = 10,
        EndOfStream = 11,
        Filler = 12,
        SpsExtension = 13,
        Prefix = 14,
        SubsetSps = 15,
        // 16-18 reserved
        AuxiliarySlice = 19,
        SliceExtension = 20,
        DepthSlice = 21,
        // 22-23 reserved
        // 24-31 unspecified
    };

    /**
     * NALU info structure returned by FindNalUnits
     */
    struct NaluInfo {
        const uint8_t* data;    // Pointer to NALU payload (after start code)
        size_t size;            // Size of NALU payload
        NalType type;           // NAL unit type
        size_t startCodeSize;   // 3 or 4 bytes
    };

    struct TemporalLayerInfo {
        uint8_t temporalId;
        bool discardableFlag;
        bool outputFlag;
    };

    MfAdapter() = default;
    ~MfAdapter() = default;

    /**
     * Convert Annex-B format to AVCC format
     *
     * Annex-B uses start codes (0x00 0x00 0x01 or 0x00 0x00 0x00 0x01)
     * to delimit NAL units.
     *
     * AVCC uses 4-byte length prefixes before each NAL unit.
     *
     * For keyframes, SPS/PPS should be prepended.
     *
     * @param annexB Input data in Annex-B format
     * @param isKeyFrame If true, prepend cached SPS/PPS
     * @param spsPps Optional SPS/PPS to use (if provided, overrides cache)
     * @return AVCC formatted data
     */
    std::vector<uint8_t> AnnexBToAvcc(
        const std::vector<uint8_t>& annexB,
        bool isKeyFrame,
        const std::vector<uint8_t>& spsPps = {}
    );

    /**
     * Overload taking raw pointers
     */
    std::vector<uint8_t> AnnexBToAvcc(
        const uint8_t* data,
        size_t size,
        bool isKeyFrame,
        const std::vector<uint8_t>& spsPps = {}
    );

    /**
     * Extract SPS and PPS from Annex-B data
     * Updates internal cache if found
     * @return Combined SPS+PPS in Annex-B format (with start codes)
     */
    std::optional<std::vector<uint8_t>> ExtractSpsPps(
        const uint8_t* data,
        size_t size
    );

    /**
     * Get cached SPS/PPS
     * @return Cached SPS+PPS or empty vector if none cached
     */
    std::vector<uint8_t> GetCachedSpsPps() const;

    /**
     * Set SPS/PPS cache explicitly (e.g., from init segment)
     */
    void SetSpsPps(const std::vector<uint8_t>& spsPps);

    /**
     * Clear cached SPS/PPS
     */
    void ClearCache();

    /**
     * Find all NAL units in Annex-B data
     * @return Vector of NALU info structures
     */
    std::vector<NaluInfo> FindNalUnits(const uint8_t* data, size_t size);

    /**
     * Check if NAL type represents a keyframe (IDR)
     */
    static bool IsKeyFrameNalType(NalType type) {
        return type == NalType::IdrSlice;
    }

    /**
     * Check if NAL type is SPS or PPS
     */
    static bool IsParameterSetNalType(NalType type) {
        return type == NalType::Sps || type == NalType::Pps;
    }

    /**
     * Get NAL type from the first byte of NAL unit
     */
    static NalType GetNalType(uint8_t firstByte) {
        return static_cast<NalType>(firstByte & 0x1F);
    }

    /**
     * Extract H.264 SVC temporal-layer metadata from Annex-B data when present.
     * Returns nullopt for flat AVC streams without prefix NAL SVC headers.
     */
    static std::optional<TemporalLayerInfo> ExtractTemporalLayerInfo(
        const uint8_t* data,
        size_t size
    );
    static std::optional<TemporalLayerInfo> ExtractTemporalLayerInfo(
        const std::vector<uint8_t>& data
    );

private:
    mutable std::mutex cacheMutex_;
    std::vector<uint8_t> cachedSpsPps_;

    /**
     * Find next start code in data
     * @return Position of start code, or size if not found
     */
    size_t FindStartCode(const uint8_t* data, size_t size, size_t offset = 0);

    /**
     * Get start code size at position (3 or 4 bytes)
     */
    size_t GetStartCodeSize(const uint8_t* data, size_t size, size_t pos);

    /**
     * Write 4-byte big-endian length prefix
     */
    static void WriteLengthPrefix(std::vector<uint8_t>& out, uint32_t length);
};

} // namespace nativesender
