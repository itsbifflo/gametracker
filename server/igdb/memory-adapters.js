class MemoryResponseCache {
  constructor({
    maxItems = 500,
    maxBytes = 50 * 1024 * 1024,
    now = () => Date.now()
  } = {}) {
    this.entries = new Map();
    this.maxItems = maxItems;
    this.maxBytes = maxBytes;
    this.totalBytes = 0;
    this.now = now;
  }

  delete(key) {
    const entry = this.entries.get(key);
    if (!entry) return false;

    this.totalBytes -= entry.body.byteLength;
    return this.entries.delete(key);
  }

  async get(key) {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.delete(key);
      return null;
    }

    this.entries.delete(key);
    this.entries.set(key, entry);
    return new Response(entry.body.slice(0), {
      status: entry.status,
      headers: entry.headers
    });
  }

  async put(key, response, ttlSeconds) {
    const body = await response.arrayBuffer();
    if (body.byteLength > this.maxBytes) return;

    const entry = {
      body,
      status: response.status,
      headers: [...response.headers],
      expiresAt: this.now() + ttlSeconds * 1000
    };

    this.delete(key);
    this.entries.set(key, entry);
    this.totalBytes += body.byteLength;
    while (
      this.entries.size > this.maxItems ||
      this.totalBytes > this.maxBytes
    ) {
      this.delete(this.entries.keys().next().value);
    }
  }
}

class FixedWindowRateLimiter {
  constructor({ limit, periodSeconds, now = () => Date.now(), maxKeys = 10_000 }) {
    this.entries = new Map();
    this.limitCount = limit;
    this.periodMs = periodSeconds * 1000;
    this.now = now;
    this.maxKeys = maxKeys;
  }

  async limit(key) {
    const currentTime = this.now();
    const existing = this.entries.get(key);
    const entry = !existing || existing.resetAt <= currentTime
      ? { count: 0, resetAt: currentTime + this.periodMs }
      : existing;

    entry.count += 1;
    this.entries.set(key, entry);

    if (this.entries.size > this.maxKeys) {
      for (const [entryKey, value] of this.entries) {
        if (value.resetAt <= currentTime || this.entries.size > this.maxKeys) {
          this.entries.delete(entryKey);
        }
      }
    }

    return entry.count <= this.limitCount;
  }
}

export { FixedWindowRateLimiter, MemoryResponseCache };
