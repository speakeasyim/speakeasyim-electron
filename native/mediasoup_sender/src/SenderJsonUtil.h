#pragma once

#include <nlohmann/json.hpp>

#include <algorithm>
#include <cctype>
#include <cstddef>
#include <stdexcept>
#include <string>

namespace nativesender {

inline void ValidateJsonPayloadSize(
    const std::string& label,
    const std::string& jsonText,
    size_t maxBytes)
{
    if (jsonText.size() > maxBytes) {
        throw std::runtime_error(
            label + " exceeds maximum size of " + std::to_string(maxBytes) + " bytes");
    }
}

inline std::string DumpJsonWithLimit(
    const nlohmann::json& value,
    const std::string& label,
    size_t maxBytes)
{
    std::string serialized = value.dump();
    ValidateJsonPayloadSize(label, serialized, maxBytes);
    return serialized;
}

inline std::string ToLowerCopy(std::string value)
{
    std::transform(
        value.begin(),
        value.end(),
        value.begin(),
        [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
    return value;
}

} // namespace nativesender
