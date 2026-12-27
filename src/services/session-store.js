import fs from 'node:fs/promises';
import path from 'node:path';

export class SessionStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.sessions = new Map(); // sessionId -> { id, createdAt, updatedAt }
    this.locks = new Map(); // sessionId -> Promise
    this._loaded = false;
    this._writeQueue = Promise.resolve();
  }

  async init() {
    if (this._loaded) return;
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const data = JSON.parse(raw);
      const entries = Array.isArray(data?.sessions) ? data.sessions : [];
      for (const s of entries) {
        if (s && typeof s.id === 'string') {
          this.sessions.set(s.id, {
            id: s.id,
            createdAt: s.createdAt || new Date().toISOString(),
            updatedAt: s.updatedAt || s.createdAt || new Date().toISOString(),
          });
        }
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        // Corrupt or unreadable store - start fresh but don't crash.
        console.error('[session-store] Failed to load store, starting fresh:', err.message);
      }
    }
    this._loaded = true;
  }

  async _persist() {
    const payload = {
      version: 1,
      sessions: Array.from(this.sessions.values()),
    };
    const tmp = `${this.filePath}.tmp`;
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    await fs.writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8');
    await fs.rename(tmp, this.filePath);
  }

  _enqueueWrite() {
    this._writeQueue = this._writeQueue.then(() => this._persist()).catch((err) => {
      console.error('[session-store] Failed to persist store:', err.message);
    });
    return this._writeQueue;
  }

  async has(id) {
    await this.init();
    return this.sessions.has(id);
  }

  async get(id) {
    await this.init();
    return this.sessions.get(id) || null;
  }

  async remember(id) {
    await this.init();
    const now = new Date().toISOString();
    const existing = this.sessions.get(id);
    if (existing) {
      existing.updatedAt = now;
    } else {
      this.sessions.set(id, { id, createdAt: now, updatedAt: now });
    }
    await this._enqueueWrite();
    return this.sessions.get(id);
  }

  async touch(id) {
    await this.init();
    const existing = this.sessions.get(id);
    if (existing) {
      existing.updatedAt = new Date().toISOString();
      await this._enqueueWrite();
    }
  }

  async remove(id) {
    await this.init();
    if (this.sessions.delete(id)) {
      await this._enqueueWrite();
    }
  }

  /**
   * Per-session mutex to prevent concurrent prompts from interleaving in the same conversation.
   */
  async withLock(id, fn) {
    const prev = this.locks.get(id) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => { release = resolve; });
    const queued = prev.then(() => current);
    this.locks.set(id, queued);

    // Wait for previous holder.
    await prev.catch(() => {});

    try {
      return await fn();
    } finally {
      release();
      // Clean up lock if we're the tail.
      if (this.locks.get(id) === queued) {
        this.locks.delete(id);
      }
    }
  }
}

export default SessionStore;
