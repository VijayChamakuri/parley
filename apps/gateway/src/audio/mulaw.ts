// G.711 mu-law. Each byte expands to one signed PCM sample.
const BIAS = 0x84;

export function decodeMulawSample(byte: number): number {
  const code = ~byte & 0xff;
  const magnitude = (((code & 0x0f) << 3) + BIAS) << ((code >> 4) & 7);
  return code & 0x80 ? BIAS - magnitude : magnitude - BIAS;
}

export function decodeMulaw(bytes: Uint8Array): Int16Array {
  return Int16Array.from(bytes, decodeMulawSample);
}

export function encodeMulaw(samples: Int16Array): Uint8Array {
  return Uint8Array.from(samples, (sample) => {
    const magnitude = Math.min(32635, Math.abs(sample)) + BIAS;
    const exponent = Math.max(0, 24 - Math.clz32(magnitude));
    const mantissa = (magnitude >> (exponent + 3)) & 0x0f;
    const sign = sample < 0 ? 0x80 : 0;
    return ~(sign | (exponent << 4) | mantissa) & 0xff;
  });
}
