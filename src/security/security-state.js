import { readRequiredSecretFile } from '../storage/secret-file.js';

export class MemorySecurityState {
  #nonces = new Map();
  #limits = new Map();

  async consumeNonce(key, ttlMilliseconds, now = Date.now()) {
    this.#cleanup(now);
    if (this.#nonces.has(key)) return false;
    this.#nonces.set(key, now + ttlMilliseconds);
    return true;
  }

  async incrementRate(key, windowSeconds, now = Date.now()) {
    const current = this.#limits.get(key);
    if (!current || current.resetAt <= now) {
      this.#limits.set(key, { count: 1, resetAt: now + windowSeconds * 1000 });
      return { count: 1, retryAfter: windowSeconds };
    }
    current.count += 1;
    return { count: current.count, retryAfter: Math.max(1, Math.ceil((current.resetAt - now) / 1000)) };
  }

  async clearRate(key) {
    this.#limits.delete(key);
  }

  async ping() { return true; }

  #cleanup(now) {
    for (const [key, expiresAt] of this.#nonces) if (expiresAt <= now) this.#nonces.delete(key);
    if (this.#limits.size > 1000) {
      for (const [key, value] of this.#limits) if (value.resetAt <= now) this.#limits.delete(key);
    }
  }

  async close() {}
}

export class RedisSecurityState {
  constructor(config) {
    this.config = config;
    this.client = null;
  }

  async initialize() {
    const { createClient } = await import('redis');
    // A provider connection URL is authoritative, including its ACL username.
    const url = new URL(this.config.redis.url);
    const password = !url.password && this.config.redis.passwordFile
      ? await readRequiredSecretFile(this.config.redis.passwordFile, 'Redis password')
      : undefined;
    if (password !== undefined) url.password = encodeURIComponent(password);
    this.client = createClient({
      url: url.toString(),
      socket: {
        connectTimeout: 10_000,
        reconnectStrategy(retries, error) {
          if (/WRONGPASS|NOAUTH|AUTH failed|invalid username-password|user is disabled/i.test(error.message)) {
            return new Error('Redis authentication failed: check KMXT_REDIS_URL credentials or KMXT_REDIS_PASSWORD_FILE; confirm the ACL user is enabled.');
          }
          return retries >= 5 ? false : Math.min(250 * (2 ** retries), 3_000);
        },
      },
    });
    this.client.on('error', (error) => console.error('Redis security-state error:', error.message));
    try {
      await this.client.connect();
      await this.client.ping();
    } catch (error) {
      if (this.client.isOpen) this.client.destroy();
      throw error;
    }
    return this;
  }

  #key(kind, key) { return `${this.config.redis.keyPrefix}${kind}:${key}`; }

  async consumeNonce(key, ttlMilliseconds) {
    const result = await this.client.set(this.#key('nonce', key), '1', {
      NX: true,
      PX: ttlMilliseconds,
    });
    return result === 'OK';
  }

  async incrementRate(key, windowSeconds) {
    const script = `
      local count = redis.call('INCR', KEYS[1])
      if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
      local ttl = redis.call('TTL', KEYS[1])
      return {count, ttl}
    `;
    const result = await this.client.eval(script, {
      keys: [this.#key('rate', key)],
      arguments: [String(windowSeconds)],
    });
    return { count: Number(result[0]), retryAfter: Math.max(1, Number(result[1])) };
  }


  async clearRate(key) {
    await this.client.del(this.#key('rate', key));
  }

  async ping() {
    return (await this.client.ping()) === 'PONG';
  }

  async close() {
    if (this.client?.isOpen) await this.client.quit();
  }
}

export async function createSecurityState(config) {
  if (!config.redis.url) {
    if (config.storageDriver === 'mysql') throw new Error('KMXT_REDIS_URL is required with MySQL production storage');
    return new MemorySecurityState();
  }
  return new RedisSecurityState(config).initialize();
}
