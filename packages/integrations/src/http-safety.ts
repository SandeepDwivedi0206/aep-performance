export const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB

export interface BoundedResponseTextResult {
  readonly text: string;
  readonly bytesRead: number;
  readonly truncated: boolean;
}

/**
 * Reads an HTTP `Response` body through a bounded streaming byte reader so oversized
 * or malicious responses can never exhaust Node.js memory.
 */
export async function readBoundedResponseText(
  response: Response,
  maxBytes: number = DEFAULT_MAX_RESPONSE_BYTES,
): Promise<BoundedResponseTextResult> {
  const limit = Math.max(1, Math.floor(maxBytes));

  // Stream via ReadableStream when available (native undici / Web Fetch)
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytesRead = 0;
    let truncated = false;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (!value || value.byteLength === 0) {
          continue;
        }
        const remaining = limit - bytesRead;
        if (value.byteLength > remaining) {
          if (remaining > 0) {
            chunks.push(value.subarray(0, remaining));
            bytesRead += remaining;
          }
          truncated = true;
          await reader
            .cancel('Response exceeded policy maxResponseBytes limit')
            .catch(() => undefined);
          break;
        }
        chunks.push(value);
        bytesRead += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }

    const merged = Buffer.concat(
      chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)),
    );
    return {
      text: merged.toString('utf8'),
      bytesRead,
      truncated,
    };
  }

  // Fallback for mocked Response objects without a ReadableStream body
  const fullText = await response.text();
  const fullBuf = Buffer.from(fullText, 'utf8');
  if (fullBuf.byteLength > limit) {
    return {
      text: fullBuf.subarray(0, limit).toString('utf8'),
      bytesRead: limit,
      truncated: true,
    };
  }
  return {
    text: fullText,
    bytesRead: fullBuf.byteLength,
    truncated: false,
  };
}
