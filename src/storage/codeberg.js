import { unzipSync } from "../zip.js";
import {
  applyJournalOperation,
  createEmptyDatabase,
  normalizeDatabase
} from "../database.js";
import {
  journalFileName,
  parseJournalFileName,
  validateJournalOp
} from "../journal.js";

const COMPACT_CHUNK = 100;
// Small pending batches are read file-by-file: the branch archive endpoint is
// a known slow path on Gitea/Codeberg (on-demand generation) and regularly
// 504s on repos with heavy history, paying its cost on every load.
const ARCHIVE_MIN_OPS = 16;
const DEFAULT_TIMEOUT_MS = 20000;
const READ_RETRIES = 3;
// Transient gateway failures from the git host: worth one more attempt.
const RETRY_STATUSES = new Set([502, 503, 504]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class CodebergStorage {
  constructor({
    apiUrl = "https://codeberg.org/api/v1",
    owner,
    repo,
    branch = "main",
    file = "snapshot.json",
    journalDir,
    token,
    concurrency = 8,
    timeoutMs,
    compactChunk
  }) {
    if (!owner || !repo || !token) {
      throw new Error("CODEBERG_OWNER, CODEBERG_REPO and CODEBERG_TOKEN are required.");
    }

    this.apiUrl = apiUrl.replace(/\/$/, "");
    this.owner = owner;
    this.repo = repo;
    this.branch = branch;
    this.token = token;
    this.snapshotFile = file.replace(/^\/+/, "");
    this.journalDir = journalDir ?? defaultJournalDir(this.snapshotFile);
    this.snapshotUrl = this.contentsUrl(this.snapshotFile);
    this.changesUrl = this.apiUrl + "/repos/" + this.repoUrl() + "/contents";
    this.archiveUrl =
      this.apiUrl + "/repos/" + this.repoUrl() + "/archive/"
      + encodeURIComponent(this.branch) + ".zip";
    this.concurrency = Math.max(1, Number(concurrency) || 8);
    // Files deleted per bulk commit. Large chunks make slow git hosts take
    // minutes per commit; shrink it when the API is slow (JOURNAL_COMPACT_CHUNK).
    this.compactChunk = Math.max(1, Number(compactChunk) || COMPACT_CHUNK);
    // Hard cap per HTTP round trip. Without it, a hung git-host request
    // stalls the serverless invocation until the platform kills it.
    this.timeoutMs = Math.max(1000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
  }

  repoUrl() {
    return `${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}`;
  }

  contentsUrl(path) {
    return `${this.apiUrl}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/contents/${path
      .split("/")
      .filter(Boolean)
      .map(encodeURIComponent)
      .join("/")}`;
  }

  labelFor(url, options) {
    return `${(options.method ?? "GET").toUpperCase()} ${url}`;
  }

  /** Adds method + URL context to low-level (timeout/network) errors. */
  wrapError(error, url, options) {
    const message = error?.message ?? String(error);
    if (error?.status === undefined && !message.startsWith("Codeberg API")) {
      // Some fetch failures (DOMException from the abort signal) expose
      // `message` as a getter-only property: never mutate, wrap instead.
      const wrapped = new Error(`${this.labelFor(url, options)}: ${message}`);
      wrapped.cause = error;
      return wrapped;
    }
    return error;
  }

  /**
   * Shared fetch loop: hard per-request timeout, and for GETs up to
   * READ_RETRIES attempts with linear backoff on transient gateway errors
   * (502/503/504) and network failures. Writes are never retried — an
   * ambiguous failure must not duplicate a commit or journal op.
   */
  async attemptFetch(url, options, decode) {
    const isRead = (options.method ?? "GET").toUpperCase() === "GET";
    const attempts = isRead ? READ_RETRIES : 1;
    let lastError;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const startedAt = Date.now();
      try {
        const response = await fetch(url, {
          ...options,
          signal: AbortSignal.timeout(this.timeoutMs),
          headers: {
            Authorization: `token ${this.token}`,
            ...(decode === "json" ? { Accept: "application/json" } : {}),
            ...(options.body ? { "Content-Type": "application/json" } : {}),
            ...options.headers
          }
        });

        if (!response.ok) {
          const body = await response.text();
          const error = new Error(
            `Codeberg API (${this.labelFor(url, options)}) returned ${response.status}: ${body.slice(0, 500)}`
          );
          error.status = response.status;

          if (isRead && RETRY_STATUSES.has(response.status) && attempt < attempts) {
            lastError = error;
            await sleep(750 * attempt);
            continue;
          }

          throw error;
        }

        const result = decode === "json"
          ? (response.status === 204 ? null : response.json())
          : Buffer.from(await response.arrayBuffer());

        const elapsedMs = Date.now() - startedAt;
        if (elapsedMs > 2000) {
          console.log(`[codeberg] slow call: ${this.labelFor(url, options)} took ${elapsedMs}ms`);
        }

        return result;
      } catch (error) {
        const retryable =
          isRead && attempt < attempts
          && (!error.status || RETRY_STATUSES.has(error.status));

        if (!retryable) throw this.wrapError(error, url, options);

        lastError = this.wrapError(error, url, options);
        await sleep(750 * attempt);
      }
    }

    throw lastError;
  }

  async request(url, options = {}) {
    return this.attemptFetch(url, options, "json");
  }

  async requestRaw(url, options = {}) {
    return this.attemptFetch(url, options, "raw");
  }

  async readSnapshot() {
    const url = new URL(this.snapshotUrl);
    url.searchParams.set("ref", this.branch);

    try {
      const file = await this.request(url);
      if (!file.content) {
        throw new Error("Codeberg returned an empty snapshot.");
      }

      const decoded = Buffer.from(file.content.replace(/\s/g, ""), "base64").toString("utf8");
      return { database: normalizeDatabase(JSON.parse(decoded)), sha: file.sha };
    } catch (error) {
      if (error.status === 404) return null;
      throw error;
    }
  }

  async listJournalMeta() {
    const url = new URL(this.contentsUrl(this.journalDir));
    url.searchParams.set("ref", this.branch);

    try {
      const entries = await this.request(url);
      if (!Array.isArray(entries)) return [];

      return this.journalMetaFrom(entries);
    } catch (error) {
      if (error.status === 404) return [];

      // The Contents API directory listing is unreliable on Gitea for
      // populated dirs (observed: hangs and 504s after ~45s while every
      // other endpoint answers in seconds). Fall back to the git trees API.
      return this.listJournalMetaViaTrees();
    }
  }

  journalMetaFrom(entries) {
    return (Array.isArray(entries) ? entries : [])
      .map((entry) => ({ name: entry.name, sha: entry.sha }))
      .filter((entry) => parseJournalFileName(entry.name) !== null)
      .sort((a, b) => parseJournalFileName(a.name) - parseJournalFileName(b.name));
  }

  /** Walks journalDir from the branch root tree via /git/trees. */
  async listJournalMetaViaTrees() {
    const segments = this.journalDir.split("/").filter(Boolean);
    let ref = this.branch;

    for (const segment of segments) {
      const tree = await this.request(this.treeUrl(ref));
      const match = (tree.tree ?? []).find(
        (entry) => entry.type === "tree" && entry.path === segment
      );
      if (!match) return []; // directory absent → no journal entries
      ref = match.sha;
    }

    const tree = await this.request(this.treeUrl(ref));
    return this.journalMetaFrom(
      (tree.tree ?? [])
        .filter((entry) => entry.type === "blob")
        .map((entry) => ({ name: entry.path, sha: entry.sha }))
    );
  }

  treeUrl(ref) {
    return `${this.apiUrl}/repos/${this.repoUrl()}/git/trees/${encodeURIComponent(ref)}`;
  }

  async listJournal() {
    return (await this.listJournalMeta()).map((entry) => entry.name);
  }

  async readJournalOp(name) {
    const url = new URL(this.contentsUrl(`${this.journalDir}/${name}`));
    url.searchParams.set("ref", this.branch);

    const file = await this.request(url);
    if (!file.content) {
      throw new Error(`Codeberg returned an empty journal entry: ${name}`);
    }

    const decoded = Buffer.from(file.content.replace(/\s/g, ""), "base64").toString("utf8");
    return JSON.parse(decoded);
  }

  async readJournalOpsIndividually(names) {
    const results = new Array(names.length);
    let cursor = 0;

    const workers = Array.from(
      { length: Math.min(this.concurrency, names.length) },
      async () => {
        while (cursor < names.length) {
          const index = cursor;
          cursor += 1;
          results[index] = await this.readJournalOp(names[index]);
        }
      }
    );

    await Promise.all(workers);
    return results.sort((a, b) => a.seq - b.seq);
  }

  async readJournalOps(names) {
    if (names.length === 0) return [];

    if (names.length >= ARCHIVE_MIN_OPS) {
      try {
        const archive = await this.requestRaw(this.archiveUrl);
        const entries = unzipSync(archive);
        const ops = [];

        for (const name of names) {
          const entry = findZipEntry(entries, `${this.journalDir}/${name}`);
          if (!entry) {
            throw new Error(`Archive does not contain journal entry: ${name}`);
          }
          ops.push(JSON.parse(entry.toString("utf8")));
        }

        return ops.sort((a, b) => a.seq - b.seq);
      } catch (error) {
        console.log(`[codeberg] archive read failed, falling back to individual reads: ${error.message}`);
      }
    }

    return this.readJournalOpsIndividually(names);
  }

  async compactJournal(uptoSeq) {
    const doomed = (await this.listJournalMeta()).filter((entry) => {
      const seq = parseJournalFileName(entry.name);
      return seq !== null && seq <= uptoSeq;
    });

    if (doomed.length === 0) return 0;

    let removed = 0;

    for (let offset = 0; offset < doomed.length; offset += this.compactChunk) {
      const chunk = doomed.slice(offset, offset + this.compactChunk);
      const payload = {
        message: `journal: compact ${chunk.length} consolidated entries (up to seq ${uptoSeq})`,
        branch: this.branch,
        files: chunk.map((entry) => ({
          operation: "delete",
          path: `${this.journalDir}/${entry.name}`,
          sha: entry.sha
        }))
      };

      const result = await this.request(this.changesUrl, {
        method: "POST",
        body: JSON.stringify(payload)
      });

      removed += chunk.length;
    }

    return removed;
  }

  async appendJournalOp(op, { strict = false } = {}) {
    validateJournalOp(op);

    const name = journalFileName(op.seq);
    const payload = {
      message: `journal: ${op.op} ${op.key} (seq ${op.seq})`,
      content: Buffer.from(`${JSON.stringify(op, null, 2)}\n`).toString("base64"),
      branch: this.branch
    };

    const url = this.contentsUrl(`${this.journalDir}/${name}`);

    try {
      await this.request(url, { method: "POST", body: JSON.stringify(payload) });
    } catch (error) {
      // A 409/422 means the journal file already exists (another instance won
      // the race). A 403 "PushRejected" is the git host rejecting the internal
      // push the Contents API performs — under concurrent serverless writers
      // this is almost always a transient ref lock ("cannot lock ref"), not a
      // permissions problem. Both are retryable conflicts: surface a conflict
      // so the caller reloads fresh and re-attempts with a new sequence number.
      const pushRejected = error.status === 403 && /pushreject/i.test(error.message ?? "");
      if (error.status !== 409 && error.status !== 422 && !pushRejected) {
        throw error;
      }

      if (strict) {
        if (await this.journalOpExists(name)) {
          const conflict = new Error(`Journal sequence ${op.seq} already exists: ${name}`);
          conflict.status = 409;
          conflict.conflict = true;
          throw conflict;
        }
        if (pushRejected) {
          const conflict = new Error(`Push rejected by git host (transient): ${error.message}`);
          conflict.status = 409;
          conflict.conflict = true;
          throw conflict;
        }
      }

    }

    return { name };
  }

  async journalOpExists(name) {
    const url = new URL(this.contentsUrl(`${this.journalDir}/${name}`));
    url.searchParams.set("ref", this.branch);

    try {
      await this.request(url);
      return true;
    } catch (error) {
      if (error.status === 404) return false;
      throw error;
    }
  }

  async saveSnapshot(database, metadata = {}, previousSha = null) {
    const snapshot = normalizeDatabase({ ...database, ...metadata });
    let sha = previousSha;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const payload = {
        message: `Snapshot (${snapshot.updatedAt}, journal seq ${snapshot.journalSeq ?? 0})`,
        content: Buffer.from(`${JSON.stringify(snapshot, null, 2)}\n`).toString("base64"),
        branch: this.branch
      };

      if (sha) {
        payload.sha = sha;
      }

      try {
        const result = await this.request(this.snapshotUrl, {
          method: sha ? "PUT" : "POST",
          body: JSON.stringify(payload)
        });
        return { sha: result?.content?.sha ?? undefined };
      } catch (error) {
        if (error.status !== 409 && error.status !== 422) {
          throw error;
        }

        sha = (await this.readSnapshot())?.sha ?? null;
      }
    }

    const exhausted = new Error("Snapshot save exhausted conflict attempts.");
    exhausted.status = 409;
    throw exhausted;
  }

  /**
   * Incremental refresh for a warm instance: skips the (large) snapshot read
   * and only fetches journal entries newer than `journalSeq`, applying them to
   * `database` in place. Returns null when the pending entries are not
   * contiguous with what we hold (another instance compacted them into a newer
   * snapshot), in which case the caller must do a full load().
   */
  async loadSince(database, journalSeq) {
    const pending = (await this.listJournalMeta())
      .map((entry) => ({ ...entry, seq: parseJournalFileName(entry.name) }))
      .filter((entry) => entry.seq > journalSeq);

    if (pending.length === 0) return { database, journalSeq };

    if (pending[0].seq !== journalSeq + 1 || pending.some((e, i) => e.seq !== pending[0].seq + i)) {
      return null;
    }

    let seq = journalSeq;
    for (const op of await this.readJournalOps(pending.map((entry) => entry.name))) {
      applyJournalOperation(database, op);
      if (op.seq > seq) seq = op.seq;
    }
    database.journalSeq = seq;
    return { database, journalSeq: seq };
  }

  async load() {
    let base = await this.readSnapshot();

    if (!base) {
      const url = new URL(this.contentsUrl("database.json"));
      url.searchParams.set("ref", this.branch);
      try {
        const legacyFile = await this.request(url);
        const decoded = Buffer.from(legacyFile.content.replace(/\s/g, ""), "base64").toString("utf8");
        base = { database: normalizeDatabase(JSON.parse(decoded)), sha: legacyFile.sha };
      } catch (error) {
        if (error.status !== 404) throw error;
        base = null;
      }
    }

    const database = base?.database ?? createEmptyDatabase();
    let journalSeq = database.journalSeq ?? 0;

    const pending = (await this.listJournalMeta())
      .map((entry) => ({ ...entry, seq: parseJournalFileName(entry.name) }))
      .filter((entry) => entry.seq > journalSeq);

    if (pending.length > 0) {
      for (const op of await this.readJournalOps(pending.map((entry) => entry.name))) {
        applyJournalOperation(database, op);
        if (op.seq > journalSeq) journalSeq = op.seq;
      }
    }

    database.journalSeq = journalSeq;
    return { database, journalSeq, snapshotSha: base?.sha ?? null };
  }
}

function findZipEntry(entries, path) {
  if (entries.has(path)) return entries.get(path);

  const suffix = `/${path}`;
  for (const [entryPath, content] of entries) {
    if (entryPath.endsWith(suffix)) return content;
  }

  return null;
}

function defaultJournalDir(snapshotFile) {
  const dir = snapshotFile.includes("/")
    ? snapshotFile.slice(0, snapshotFile.lastIndexOf("/"))
    : "";
  return dir ? `${dir}/journal` : "journal";
}
