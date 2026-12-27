// Web Worker that computes SHA-256 of a File/Blob in chunks without blocking the UI thread.
// One reusable worker instance handles jobs one at a time; every job carries a jobId so the
// page can match results and cancel a running job. Small files on secure origins (localhost or
// HTTPS) use the hardware crypto.subtle digest, while large files and plain HTTP LAN origins
// fall back to an optimized incremental JavaScript implementation.

const CHUNK_SIZE = 2 * 1024 * 1024; // Read and hash 2 MB at a time, then yield to the event loop.
const PROGRESS_INTERVAL = 8 * 1024 * 1024; // Throttle progress messages to keep the channel quiet.
const SUBTLE_SIZE_LIMIT = 8 * 1024 * 1024; // Hardware digest is only used for small files; larger files stream to limit memory.

function createSha256() {
  const constants = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ]);
  const state = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  // Allocated once per hash instance: processBlock never allocates on the hot path.
  const words = new Uint32Array(64);
  const buffer = new Uint8Array(64);
  let bufferLength = 0;
  let totalBytes = 0;

  function processBlock(bytes, offset) {
    for (let index = 0; index < 16; index++) {
      const position = offset + (index << 2);
      words[index] = ((bytes[position] << 24) | (bytes[position + 1] << 16) | (bytes[position + 2] << 8) | bytes[position + 3]) >>> 0;
    }
    for (let index = 16; index < 64; index++) {
      const x = words[index - 15];
      const y = words[index - 2];
      const sigma0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const sigma1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      words[index] = (words[index - 16] + sigma0 + words[index - 7] + sigma1) >>> 0;
    }

    let a = state[0];
    let b = state[1];
    let c = state[2];
    let d = state[3];
    let e = state[4];
    let f = state[5];
    let g = state[6];
    let h = state[7];
    for (let index = 0; index < 64; index++) {
      const sum1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const choose = (e & f) ^ (~e & g);
      const temp1 = (h + sum1 + choose + constants[index] + words[index]) >>> 0;
      const sum0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (sum0 + majority) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    state[0] = (state[0] + a) >>> 0;
    state[1] = (state[1] + b) >>> 0;
    state[2] = (state[2] + c) >>> 0;
    state[3] = (state[3] + d) >>> 0;
    state[4] = (state[4] + e) >>> 0;
    state[5] = (state[5] + f) >>> 0;
    state[6] = (state[6] + g) >>> 0;
    state[7] = (state[7] + h) >>> 0;
  }

  function update(data) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    totalBytes += bytes.byteLength;
    let offset = 0;
    if (bufferLength) {
      const copied = Math.min(64 - bufferLength, bytes.length);
      buffer.set(bytes.subarray(0, copied), bufferLength);
      bufferLength += copied;
      offset += copied;
      if (bufferLength === 64) {
        processBlock(buffer, 0);
        bufferLength = 0;
      }
    }
    while (offset + 64 <= bytes.length) {
      processBlock(bytes, offset);
      offset += 64;
    }
    if (offset < bytes.length) {
      buffer.set(bytes.subarray(offset), 0);
      bufferLength = bytes.length - offset;
    }
  }

  function digestHex() {
    const paddingLength = bufferLength < 56 ? 64 : 128;
    const tail = new Uint8Array(paddingLength);
    tail.set(buffer.subarray(0, bufferLength));
    tail[bufferLength] = 0x80;
    const bitLength = BigInt(totalBytes) * 8n;
    for (let index = 0; index < 8; index++) {
      tail[paddingLength - 8 + index] = Number((bitLength >> BigInt(56 - index * 8)) & 0xffn);
    }
    for (let offset = 0; offset < paddingLength; offset += 64) processBlock(tail, offset);
    let hex = '';
    for (let index = 0; index < 8; index++) hex += state[index].toString(16).padStart(8, '0');
    return hex;
  }

  return { update, digestHex };
}

let activeJob = null;

function yieldToEventLoop() {
  return new Promise(resolve => setTimeout(resolve, 0));
}

async function hashWithSubtle(file, job) {
  const subtle = self.crypto?.subtle;
  if (!subtle) return null;
  self.postMessage({ type: 'progress', jobId: job.id, loaded: 0, total: file.size });
  const buffer = await file.arrayBuffer();
  if (job.cancelled) return null;
  const digest = await subtle.digest('SHA-256', buffer);
  if (job.cancelled) return null;
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function hashIncremental(file, job) {
  const hash = createSha256();
  let offset = 0;
  let lastProgressPost = 0;
  while (offset < file.size) {
    if (job.cancelled) return null;
    const chunk = await file.slice(offset, Math.min(file.size, offset + CHUNK_SIZE)).arrayBuffer();
    if (job.cancelled) return null;
    if (!chunk.byteLength) break;
    hash.update(new Uint8Array(chunk));
    offset += chunk.byteLength;
    if (offset - lastProgressPost >= PROGRESS_INTERVAL || offset >= file.size) {
      lastProgressPost = offset;
      self.postMessage({ type: 'progress', jobId: job.id, loaded: offset, total: file.size });
    }
    // Give the event loop a turn between chunks: cancellation messages arrive promptly and the
    // worker does not compete with uploads or the UI on slower mobile devices.
    await yieldToEventLoop();
  }
  return hash.digestHex();
}

async function runJob(jobId, file) {
  const job = { id: jobId ?? null, cancelled: false };
  activeJob = job;
  try {
    let sha256 = null;
    if (file.size <= SUBTLE_SIZE_LIMIT) {
      try {
        sha256 = await hashWithSubtle(file, job);
      } catch {
        sha256 = null; // Fall back to the incremental implementation.
      }
    }
    if (job.cancelled) {
      self.postMessage({ type: 'cancelled', jobId: job.id });
      return;
    }
    if (!sha256) {
      sha256 = await hashIncremental(file, job);
    }
    if (job.cancelled || !sha256) {
      self.postMessage({ type: 'cancelled', jobId: job.id });
      return;
    }
    self.postMessage({ type: 'done', jobId: job.id, sha256 });
  } catch (error) {
    self.postMessage({ type: 'error', jobId: job.id, message: error?.message || 'Failed to compute the checksum.' });
  } finally {
    if (activeJob === job) activeJob = null;
  }
}

self.onmessage = event => {
  const data = event.data || {};
  if (data.type === 'cancel') {
    if (activeJob && (data.jobId === undefined || data.jobId === null || data.jobId === activeJob.id)) {
      activeJob.cancelled = true;
    }
    return;
  }

  const file = data.file;
  if (!(file instanceof Blob)) {
    self.postMessage({ type: 'error', jobId: data.jobId ?? null, message: 'No file received by the hash worker.' });
    return;
  }
  if (activeJob) {
    self.postMessage({ type: 'error', jobId: data.jobId ?? null, message: 'The hash worker is busy.' });
    return;
  }
  void runJob(data.jobId ?? null, file);
};
