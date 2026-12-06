"""G.711 mu-law for signed 16-bit PCM, matching the TypeScript gateway."""

BIAS = 0x84


def encode_sample(sample: int) -> int:
    magnitude = min(32635, abs(sample)) + BIAS
    exponent = max(0, magnitude.bit_length() - 8)
    mantissa = (magnitude >> (exponent + 3)) & 0x0F
    sign = 0x80 if sample < 0 else 0
    return ~(sign | (exponent << 4) | mantissa) & 0xFF


def decode_sample(byte: int) -> int:
    code = ~byte & 0xFF
    magnitude = (((code & 0x0F) << 3) + BIAS) << ((code >> 4) & 7)
    return BIAS - magnitude if code & 0x80 else magnitude - BIAS
