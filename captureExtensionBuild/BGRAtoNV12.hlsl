// Input BGRA texture (e.g., DXGI_FORMAT_B8G8R8A8_UNORM)
Texture2D<float4> InputBGRA : register(t0);
SamplerState LinearClampSampler : register(s0);

// Output Y plane (full width, full height, e.g., DXGI_FORMAT_R8_UNORM)
RWTexture2D<float> OutputY : register(u0);

// Output UV plane (half width, half height, e.g., DXGI_FORMAT_R8G8_UNORM, stores U then V)
RWTexture2D<float2> OutputUV : register(u1);

// BT.709 color space conversion coefficients (for HDTV)
// Y = 0.2126 * R + 0.7152 * G + 0.0722 * B
// U = Cb = -0.114572 * R - 0.385428 * G + 0.500000 * B
// V = Cr =  0.500000 * R - 0.454153 * G - 0.045847 * B
// For 0-1 range output for U and V, add 0.5 to Cb and Cr values that are typically in [-0.5, 0.5]

#define THREAD_GROUP_SIZE_X 8
#define THREAD_GROUP_SIZE_Y 8

// BGRA2NV12_FORCE_EXACT compiles a dedicated exact-size variant with no per-pixel
// branch; the math is byte-identical to the runtime exactCopy path below. The
// default compile keeps the runtime branch and serves the resize case.
float3 SampleRgbAtOutputCoord(uint2 outputCoord, float2 outputSize, uint2 sourceSize, bool exactCopy)
{
#if defined(BGRA2NV12_FORCE_EXACT)
    uint2 clampedCoord = min(outputCoord, sourceSize - uint2(1, 1));
    float4 bgra = InputBGRA.Load(int3(clampedCoord, 0));
    return float3(bgra.r, bgra.g, bgra.b);
#else
    if (exactCopy)
    {
        uint2 clampedCoord = min(outputCoord, sourceSize - uint2(1, 1));
        float4 bgra = InputBGRA.Load(int3(clampedCoord, 0));
        return float3(bgra.r, bgra.g, bgra.b);
    }

    float2 uv = (float2(outputCoord) + 0.5f) / outputSize;
    float4 bgra = InputBGRA.SampleLevel(LinearClampSampler, uv, 0.0f);
    return float3(bgra.r, bgra.g, bgra.b);
#endif
}

[numthreads(THREAD_GROUP_SIZE_X, THREAD_GROUP_SIZE_Y, 1)]
void CSMain(uint3 dispatchThreadID : SV_DispatchThreadID)
{
    uint outputWidth;
    uint outputHeight;
    OutputY.GetDimensions(outputWidth, outputHeight);
    uint sourceWidth;
    uint sourceHeight;
    InputBGRA.GetDimensions(sourceWidth, sourceHeight);

    uint2 uvCoord = dispatchThreadID.xy; // Coordinates in the UV plane (half resolution)
    uint2 yBaseCoord = uvCoord * 2;   // Top-left coordinate in the Y plane (and original BGRA)
    if (yBaseCoord.x + 1 >= outputWidth || yBaseCoord.y + 1 >= outputHeight)
    {
        return;
    }

    float2 outputSize = float2(outputWidth, outputHeight);
    uint2 sourceSize = uint2(sourceWidth, sourceHeight);
    bool exactCopy = (sourceWidth == outputWidth) && (sourceHeight == outputHeight);

    // --- Read 2x2 block of BGRA pixels ---
    // Use exact texel loads when source and target sizes match. When the output
    // size is smaller than the source, fall back to linear sampling to downscale.
    float3 rgb00 = SampleRgbAtOutputCoord(yBaseCoord + uint2(0, 0), outputSize, sourceSize, exactCopy);
    float3 rgb10 = SampleRgbAtOutputCoord(yBaseCoord + uint2(1, 0), outputSize, sourceSize, exactCopy);
    float3 rgb01 = SampleRgbAtOutputCoord(yBaseCoord + uint2(0, 1), outputSize, sourceSize, exactCopy);
    float3 rgb11 = SampleRgbAtOutputCoord(yBaseCoord + uint2(1, 1), outputSize, sourceSize, exactCopy);

    // --- Convert to Y (Luminance) and write to Y plane ---
    // Y = Kr*R + Kg*G + Kb*B
    // Kr = 0.2126, Kg = 0.7152, Kb = 0.0722 for BT.709
    float Y00 = dot(rgb00, float3(0.2126f, 0.7152f, 0.0722f));
    float Y10 = dot(rgb10, float3(0.2126f, 0.7152f, 0.0722f));
    float Y01 = dot(rgb01, float3(0.2126f, 0.7152f, 0.0722f));
    float Y11 = dot(rgb11, float3(0.2126f, 0.7152f, 0.0722f));

    OutputY[yBaseCoord + uint2(0, 0)] = Y00;
    OutputY[yBaseCoord + uint2(1, 0)] = Y10;
    OutputY[yBaseCoord + uint2(0, 1)] = Y01;
    OutputY[yBaseCoord + uint2(1, 1)] = Y11;
    
    // --- Convert to U and V (Chrominance), average for the 2x2 block, and write to UV plane ---
    // Average RGB values for chrominance calculation (common for 4:2:0 subsampling)
    float3 avgRgb = (rgb00 + rgb10 + rgb01 + rgb11) * 0.25f;

    // Cb (U) = (B' - Y') / (2 - 2*Kb)  where B' is B/max_val
    // Cr (V) = (R' - Y') / (2 - 2*Kr)
    // More directly from RGB:
    // U = Cb = -0.114572 * R - 0.385428 * G + 0.500000 * B
    // V = Cr =  0.500000 * R - 0.454153 * G - 0.045847 * B
    // These Cb, Cr are in [-0.5, 0.5] range. Add 0.5 to map to [0, 1] for UNORM formats.
    float Cb = dot(avgRgb, float3(-0.114572f, -0.385428f,  0.500000f));
    float Cr = dot(avgRgb, float3( 0.500000f, -0.454153f, -0.045847f));

    float U_norm = Cb + 0.5f;
    float V_norm = Cr + 0.5f;

    // For DXGI_FORMAT_R8G8_UNORM (which NV12's UV plane uses), U maps to the first component (R), V to the second (G).
    OutputUV[uvCoord] = float2(U_norm, V_norm);
}
