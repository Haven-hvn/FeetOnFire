// Haven FEE (FRC-0120) envelope opening.
import * as fee from 'filecoin-encryption-envelope';

export function isFeeEnvelope(data: Uint8Array): boolean {
  if (data.length < 2) return false;
  return (data[0] === 0xd8 && data[1] === 0x60) || data[0] === 0xd0;
}

function streamFromBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.length > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
}

async function collectStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export async function openFeeBytes(sealed: Uint8Array, kek: Uint8Array): Promise<Uint8Array> {
  if (kek.length !== fee.constants.KEY_SIZE) {
    throw new Error(`AES key must be ${fee.constants.KEY_SIZE} bytes`);
  }
  if (!isFeeEnvelope(sealed)) {
    throw new Error('Payload is not a FEE (FRC-0120) COSE envelope');
  }
  const unwrapper = await fee.recipients.createA256KWUnwrapper([{ kek }]);
  const decryptedStream = streamFromBytes(sealed).pipeThrough(fee.decryptWith(unwrapper));
  return collectStream(decryptedStream);
}

export async function openSealedBytes(sealed: Uint8Array, aesKey: Uint8Array, onProgress?: (done: number, total: number) => void): Promise<Uint8Array> {
  const plain = await openFeeBytes(sealed, aesKey);
  onProgress?.(1, 1);
  return plain;
}
