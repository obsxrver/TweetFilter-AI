const EMPTY_TWEET_METADATA = Object.freeze({
    model: null, promptTokens: null, completionTokens: null,
    latency: null, mediaInputs: null, price: null
});

function normalizeScore(score) {
    if (score === undefined || score === null || score === '' ||
        !['number', 'string'].includes(typeof score)) return null;
    const value = Number(score);
    return Number.isFinite(value) ? Math.max(0, Math.min(10, value)) : null;
}

function copyCacheValue(value) {
    return JSON.parse(JSON.stringify(value));
}

// Only inspect fields supplied by the caller. Streaming text patches can share
// the existing context and conversation, which never escape without a copy.
function normalizeTweetCacheEntry(entry, previous = {}) {
    const result = { ...previous, timestamp: Number.isFinite(entry.timestamp) ? entry.timestamp : Date.now() };
    for (const key of ['description', 'reasoning', 'lastAnswer', 'authorHandle', 'individualTweetText', 'status', 'error']) {
        if (!(key in entry)) continue;
        const text = typeof entry[key] === 'string' ? entry[key] : '';
        if (key === 'individualTweetText' && previous[key]?.length > text.length) continue;
        if (text) result[key] = text;
        else delete result[key];
    }
    for (const key of ['questions', 'mediaUrls', 'individualMediaUrls']) {
        if (!(key in entry)) continue;
        const list = Array.isArray(entry[key]) ? entry[key].filter(value => typeof value === 'string') : [];
        if (key === 'individualMediaUrls' && previous[key]?.length > list.length) continue;
        if (list.length) result[key] = list;
        else delete result[key];
    }
    if ('qaConversationHistory' in entry) {
        const history = Array.isArray(entry.qaConversationHistory)
            ? entry.qaConversationHistory.filter(message => ['system', 'user', 'assistant'].includes(message?.role))
                .map(({ role, content }) => ({ role, content: typeof content === 'string'
                    ? [{ type: 'text', text: content }]
                    : (Array.isArray(content) ? content.filter(part => (
                        (part?.type === 'text' && typeof part.text === 'string') ||
                        (part?.type === 'image_url' && typeof part.image_url?.url === 'string') ||
                        (part?.type === 'file' && typeof part.file?.file_data === 'string')
                    )) : []) })) : [];
        if (history.length) result.qaConversationHistory = history;
        else delete result.qaConversationHistory;
    }
    for (const key of ['tweet', 'fullContext', 'threadContext']) {
        if (!(key in entry)) continue;
        const value = entry[key];
        if (value && typeof value === 'object' &&
            (key !== 'fullContext' || (value.tweet && Array.isArray(value.ancestors)))) result[key] = value;
        else delete result[key];
    }
    if ('score' in entry) result.score = normalizeScore(entry.score);
    if (entry.metadata && typeof entry.metadata === 'object') {
        result.metadata = { ...previous.metadata, ...entry.metadata };
    }
    for (const key of ['streaming', 'blacklisted', 'fromStorage']) {
        if (!(key in entry)) continue;
        if (entry[key] === true) result[key] = true;
        else delete result[key];
    }
    return result;
}

/** Each rating has an independent storage key. Reads return snapshots. */
class TweetCache {
    // Only clean in-memory copies are replaceable. Storage has no entry limit.
    static RESIDENT_LIMIT = 64;
    static SAVE_DELAY = 1500;
    static INDEX_KEY = 'tweetRating.index';
    static ENTRY_PREFIX = 'tweetRating.entry.';
    static OLD_PREFIX = 'tweetRatings.v2.';
    static OLD_BUCKETS = 16;

    constructor() {
        this.entries = new Map();
        this.recent = new Set();
        this.dirty = new Set();
        this.persistedIds = new Set();
        this.legacyKeys = new Set();
        this.indexDirty = false;
        this.timer = null;
        this.loadFromStorage();
        if (typeof document !== 'undefined') {
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState === 'hidden') this.flush();
            });
        }
        if (typeof window !== 'undefined') window.addEventListener('pagehide', () => this.flush());
    }

    oldBucket(id) {
        let hash = 0;
        for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) | 0;
        return (hash >>> 0) % TweetCache.OLD_BUCKETS;
    }

    entryKey(id) { return TweetCache.ENTRY_PREFIX + encodeURIComponent(id); }

    loadFromStorage() {
        const rawIndex = browserGet(TweetCache.INDEX_KEY, '[]');
        try {
            const ids = JSON.parse(rawIndex);
            if (!Array.isArray(ids)) throw new Error('Invalid index');
            for (const id of ids) {
                if (!this.validId(id) || this.persistedIds.has(id)) {
                    this.indexDirty = true;
                    continue;
                }
                try {
                    const entry = JSON.parse(browserGet(this.entryKey(id), null));
                    if (this.restorable(entry)) {
                        // Keep just the ID until the timeline or an export needs the data.
                        this.entries.set(id, null);
                        this.persistedIds.add(id);
                        continue;
                    }
                } catch (_) { /* Isolate damaged entries. */ }
                this.dirty.add(id);
                this.indexDirty = true;
            }
        } catch (_) { this.indexDirty = true; }
        for (let bucket = 0; bucket < TweetCache.OLD_BUCKETS; bucket++) {
            const key = TweetCache.OLD_PREFIX + bucket;
            try {
                const raw = browserGet(key, null);
                if (raw === null) continue;
                this.legacyKeys.add(key);
                const data = JSON.parse(raw);
                if (data.version !== 2 || !Array.isArray(data.entries)) continue;
                for (const pair of data.entries) {
                    if (Array.isArray(pair) && typeof pair[0] === 'string' &&
                        this.oldBucket(pair[0]) === bucket && !this.entries.has(pair[0])) {
                        if (this.restore(pair[0], pair[1])) this.dirty.add(pair[0]);
                    }
                }
            } catch (_) { /* A corrupt bucket must not prevent startup. */ }
        }
        try {
            const raw = browserGet('tweetRatings', null);
            if (raw !== null) {
                this.legacyKeys.add('tweetRatings');
                const legacy = JSON.parse(raw);
                if (legacy && typeof legacy === 'object' && !Array.isArray(legacy)) {
                    for (const [id, entry] of Object.entries(legacy)) {
                        if (!this.entries.has(id) && this.restore(id, entry)) this.dirty.add(id);
                    }
                }
            }
        } catch (_) { /* A corrupt legacy cache must not prevent startup. */ }
        this.scheduleSave();
    }

    validId(id) {
        return typeof id === 'string' && id.length > 0 && id.length <= 128 && !/[\uD800-\uDFFF]/u.test(id);
    }

    restorable(entry) {
        return entry && typeof entry === 'object' && !Array.isArray(entry) &&
            !entry.streaming && !['pending', 'streaming', 'processing'].includes(entry.status);
    }

    restore(id, entry) {
        if (!this.validId(id) || !this.restorable(entry)) return false;
        entry.fromStorage = true;
        this.entries.set(id, normalizeTweetCacheEntry(entry));
        return true;
    }

    // Insertion order gives constant-time eviction. Dirty and active entries
    // stay pinned until the corresponding successful write.
    touch(id, entry) {
        this.recent.delete(id);
        if (this.dirty.has(id) || !this.restorable(entry)) return;
        this.recent.add(id);
        if (this.recent.size > TweetCache.RESIDENT_LIMIT) {
            const oldest = this.recent.values().next().value;
            this.recent.delete(oldest);
            this.entries.set(oldest, null);
        }
    }

    read(id) {
        let entry = this.entries.get(id);
        if (entry === null) {
            try {
                const stored = JSON.parse(browserGet(this.entryKey(id), null));
                if (!this.restore(id, stored)) return null;
                entry = this.entries.get(id);
            } catch (_) { return null; }
        }
        if (entry) this.touch(id, entry);
        return entry;
    }

    get(id) {
        const entry = this.read(String(id));
        if (!entry) return null;
        const snapshot = copyCacheValue(entry);
        return {
            description: '', reasoning: '', lastAnswer: '', authorHandle: '', individualTweetText: '',
            questions: [], mediaUrls: [], individualMediaUrls: [], qaConversationHistory: [],
            tweet: null, fullContext: null, threadContext: null, score: null, status: null,
            streaming: false, blacklisted: false, fromStorage: false, error: null,
            ...snapshot, metadata: { ...EMPTY_TWEET_METADATA, ...snapshot.metadata }
        };
    }

    set(id, rating, _saveImmediately) {
        if (!id || !rating || typeof rating !== 'object') return;
        id = String(id);
        if (!this.validId(id)) return;
        const previous = this.read(id);
        // A failed read must never turn a partial update into a replacement.
        if (previous === null) return;
        let next;
        try {
            next = normalizeTweetCacheEntry(rating, previous);
            for (const key of ['tweet', 'fullContext', 'threadContext', 'metadata', 'qaConversationHistory']) {
                if (next[key] && next[key] !== previous?.[key]) next[key] = copyCacheValue(next[key]);
            }
        } catch (_) { return; }
        this.recent.delete(id);
        this.entries.set(id, next);
        this.dirty.add(id);
        if ((rating.streaming === false && next.score != null) ||
            (Array.isArray(rating.qaConversationHistory) && !next.streaming)) this.flush();
        else this.scheduleSave();
    }

    // Thread traversal never needs a copy of follow-up messages or attachments.
    getTweetData(id) {
        const entry = this.read(String(id));
        if (!entry) return null;
        const { authorHandle, individualTweetText, individualMediaUrls, threadContext } = entry;
        return copyCacheValue({ authorHandle, individualTweetText, individualMediaUrls, threadContext,
            tweet: entry.tweet || entry.fullContext?.tweet });
    }

    scoreOf(id) { return this.read(String(id))?.score ?? null; }
    isStreaming(id) { return this.entries.get(String(id))?.streaming === true; }
    has(id) { return this.entries.has(String(id)); }
    hasCompleteRating(id) { return isCompleteCachedRating(this.read(String(id))); }
    get size() { return this.entries.size; }
    get cache() { return Object.fromEntries(Array.from(this.entries.keys(), id => [id, this.get(id)])); }

    *exportParts() {
        let separator = '{';
        for (const id of this.entries.keys()) {
            const entry = this.get(id);
            if (!entry) throw new Error('Unable to read cached tweet ' + id);
            yield separator + JSON.stringify(id) + ':' + JSON.stringify(entry);
            separator = ',';
        }
        yield separator === '{' ? '{}' : '}';
    }

    delete(id) {
        id = String(id);
        this.recent.delete(id);
        if (this.entries.delete(id) || this.persistedIds.has(id)) this.dirty.add(id);
        this.scheduleSave();
    }

    clear() {
        for (const id of this.entries.keys()) this.dirty.add(id);
        for (const id of this.persistedIds) this.dirty.add(id);
        this.entries.clear();
        this.recent.clear();
        this.indexDirty = true;
        this.flush();
    }

    scheduleSave() {
        if (this.timer !== null || (!this.dirty.size && !this.indexDirty && !this.legacyKeys.size)) return;
        // Fixed deadline: continuous streaming cannot postpone persistence indefinitely.
        this.timer = setTimeout(() => { this.timer = null; this.flush(); }, TweetCache.SAVE_DELAY);
    }

    flush() {
        if (this.timer !== null) clearTimeout(this.timer);
        this.timer = null;
        let failed = false;
        for (const id of this.dirty) {
            const entry = this.entries.get(id);
            const key = this.entryKey(id);
            const saved = entry ? browserSet(key, JSON.stringify(entry)) : browserDelete(key);
            if (saved === false) { failed = true; continue; }
            if (entry && !this.persistedIds.has(id)) {
                this.persistedIds.add(id);
                this.indexDirty = true;
            } else if (!entry && this.persistedIds.delete(id)) this.indexDirty = true;
            this.dirty.delete(id);
            if (entry) this.touch(id, entry);
        }
        if (this.indexDirty && browserSet(TweetCache.INDEX_KEY, JSON.stringify([...this.persistedIds])) !== false) {
            this.indexDirty = false;
        } else if (this.indexDirty) failed = true;
        if (!failed && !this.dirty.size && !this.indexDirty) {
            for (const key of this.legacyKeys) {
                if (browserDelete(key) !== false) this.legacyKeys.delete(key);
            }
        }
        if (failed) {
            console.warn('Some tweet ratings could not be saved; the next update will retry.');
        }
        if (typeof updateCacheStatsUI === 'function') {
            try { updateCacheStatsUI(); } catch (_) { /* UI may not be initialized yet. */ }
        }
    }
}

const tweetCache = new TweetCache();
