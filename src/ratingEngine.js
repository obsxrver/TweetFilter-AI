function cacheTweetContent(tweet, extra) {
    tweetCache.set(tweet.id, {
        tweet, authorHandle: tweet.author.handle, individualTweetText: tweet.text,
        individualMediaUrls: collectRatingImageUrls([], { tweet, ancestors: [] }),
        ...extra
    });
}

/** Reuse the content already captured for a completed request. */
function filterSingleTweet(tweetArticle, capturedTweet = null) {
    const cell = tweetArticle.closest('[data-testid="cellInnerDiv"]');
    if (!cell) return;
    const tweet = capturedTweet || parseTweet(tweetArticle);
    const authorHandle = tweet.author.handle;
    if (!capturedTweet) cacheTweetContent(tweet);
    if (adAuthorCache.has(authorHandle) || isAd(tweetArticle)) {
        ScoreIndicatorRegistry.get(tweet.id)?.destroy();
        filteredCells.add(cell);
        cell.replaceChildren();
        return;
    }
    const indicator = ScoreIndicatorRegistry.get(tweet.id, tweetArticle);
    const keep = isUserBlacklisted(authorHandle);
    indicator?.setAuthorBlacklistState(keep);
    const score = indicator?.score ?? tweetCache.scoreOf(tweet.id);
    if (!keep && score != null && !isActiveTweetStatus(indicator?.status) &&
        score < appSettings.getInteger('filterThreshold')) {
        indicator?.destroy();
        filteredCells.add(cell);
        cell.replaceChildren();
    } else {
        filteredCells.delete(cell);
        indicator?.ensureIndicatorAttached();
        indicator?.refreshIndicatorUI();
    }
}

function applyTweetCachedRating(tweetArticle, tweetId) {
    const cached = tweetCache.get(tweetId);
    if (!cached || cached.streaming) return false;
    if (cached.score == null) {
        if (appSettings.getBoolean('enableAutoRating') ||
            !cached.qaConversationHistory.some(message => message.role === 'system')) return false;
        cached.status = TweetRatingStatus.MANUAL;
        cached.description ||= 'This tweet has not been rated yet.';
    }

    const indicator = ScoreIndicatorRegistry.get(tweetId, tweetArticle);
    if (!indicator) return false;
    indicator.rehydrateFromCache(cached);
    filterSingleTweet(tweetArticle);
    tweetProcessingState.resetRetries(tweetId);
    return true;
}

/**
 * Checks if a given user handle is in the blacklist.
 * @param {string} handle - The Twitter handle.
 * @returns {boolean} True if blacklisted, false otherwise.
 */
function isUserBlacklisted(handle) {
    if (!handle) return false;
    handle = handle.toLowerCase().trim();
    return blacklistedHandles.some(h => h.toLowerCase().trim() === handle);
}

const getFullContextPromises = new Map();

async function delayedProcessTweet(tweetArticle, tweetId, authorHandle, saveCacheImmediately = true) {
    const indicator = ScoreIndicatorRegistry.get(tweetId);
    if (!indicator) return;
    let capturedTweet;
    let success = false;
    try {
        const apiKey = browserGet('openrouter-api-key', '');
        if (!apiKey) {
            indicator.update({ status: TweetRatingStatus.ERROR, score: 9, description: 'No API key', questions: [] });
            success = true;
        } else {
            const context = await getFullContext(tweetArticle, tweetId, apiKey);
            capturedTweet = context.tweet;
            if (ScoreIndicatorRegistry.get(tweetId) !== indicator) return;
            // Another request may have finished while the context was being collected.
            if (tweetCache.hasCompleteRating(tweetId)) {
                indicator.rehydrateFromCache(tweetCache.get(tweetId));
                success = true;
            } else {
                const media = collectRatingImageUrls([], context);
                const rating = await rateTweetWithOpenRouter(context, tweetId, apiKey, media, 3, tweetArticle, authorHandle, saveCacheImmediately);
                if (!rating || ScoreIndicatorRegistry.get(tweetId) !== indicator) return;
                success = !rating.error;
                indicator.update({
                    status: rating.error ? TweetRatingStatus.ERROR : rating.cached ? TweetRatingStatus.CACHED : TweetRatingStatus.RATED,
                    score: rating.score, description: rating.content, reasoning: rating.reasoning || '',
                    questions: rating.questions || [], metadata: rating.metadata || null
                });
            }
        }
    } catch (error) {
        if (ScoreIndicatorRegistry.get(tweetId) !== indicator) return;
        console.error(`Error processing tweet ${tweetId}:`, error);
        const description = 'Error during processing: ' + error.message;
        indicator.update({ status: TweetRatingStatus.ERROR, score: 5, description, questions: [] });
        if (tweetCache.isStreaming(tweetId)) tweetCache.delete(tweetId);
    }
    if (success) tweetProcessingState.resetRetries(tweetId);
    else tweetProcessingState.clear(tweetId);
    if (getTweetID(tweetArticle) !== tweetId) return;
    filterSingleTweet(tweetArticle, capturedTweet);
    if (!success && ScoreIndicatorRegistry.get(tweetId) === indicator && tweetProcessingState.shouldRetry(tweetId)) {
        setTimeout(() => {
            if (ScoreIndicatorRegistry.get(tweetId) === indicator && !isFinalTweetStatus(indicator.status)) {
                scheduleTweetProcessing(tweetArticle);
            }
        }, PROCESSING_DELAY_MS * 2);
    }
}

const pendingThreadTweets = new Map();

async function scheduleTweetProcessing(tweetArticle, rateAnyway = false) {

    const tweetId = getTweetID(tweetArticle);
    if (!tweetId) {
        return;
    }

    if (window.activeStreamingRequests && window.activeStreamingRequests[tweetId]) {
        console.log(`Tweet ${tweetId} has an active streaming request, skipping processing`);
        return;
    }

    const authorHandle = getAuthorHandle(tweetArticle);

    if ((authorHandle && adAuthorCache.has(authorHandle)) || isAd(tweetArticle)) {
        if (authorHandle && !adAuthorCache.has(authorHandle)) adAuthorCache.add(authorHandle);
        ScoreIndicatorRegistry.get(tweetId, tweetArticle)?.update({
            status: TweetRatingStatus.AD,
            score: 0,
            description: "Advertisement",
            questions: [],
            lastAnswer: ""
        });
        filterSingleTweet(tweetArticle);
        return;
    }

    const existingInstance = ScoreIndicatorRegistry.get(tweetId);
    if (existingInstance && !rateAnyway) {
        if (isFinalTweetStatus(existingInstance.status) || (isActiveTweetStatus(existingInstance.status) && tweetProcessingState.isScheduled(tweetId))) {
            filterSingleTweet(tweetArticle);
            return;
        }

        tweetProcessingState.clear(tweetId);
    }
    const conversation = document.querySelector('div[aria-label="Timeline: Conversation"]') ||
        document.querySelector('div[aria-label^="Timeline: Conversation"]');
    const thread = conversation && conversationStates.get(conversation);
    const pageId = location.pathname.match(/status\/(\d+)/)?.[1];
    if (conversation && (thread?.pageId !== pageId || !thread?.tweets.has(tweetId))) {
        pendingThreadTweets.set(tweetId, rateAnyway);
        ScoreIndicatorRegistry.get(tweetId, tweetArticle)?.update({
            status: TweetRatingStatus.PENDING,
            score: null,
            description: 'Waiting for thread context...',
            questions: [],
            lastAnswer: ''
        });
        handleThreads();
        return;
    }
    if (!rateAnyway && applyTweetCachedRating(tweetArticle, tweetId)) return;

    if (tweetProcessingState.isScheduled(tweetId)) {
        const instance = ScoreIndicatorRegistry.get(tweetId);
        if (instance) {
            instance.ensureIndicatorAttached();
            if (isActiveTweetStatus(instance.status)) {
                filterSingleTweet(tweetArticle);
                return;
            }
        }

        tweetProcessingState.clear(tweetId);
    }

    const indicatorInstance = ScoreIndicatorRegistry.get(tweetId, tweetArticle);
    if (indicatorInstance) {
        if (indicatorInstance.status !== TweetRatingStatus.BLACKLISTED &&
            indicatorInstance.status !== TweetRatingStatus.CACHED &&
            indicatorInstance.status !== TweetRatingStatus.RATED &&
            indicatorInstance.status !== TweetRatingStatus.AD) {
            indicatorInstance.update({ status: TweetRatingStatus.PENDING, score: null, description: 'Rating scheduled...', questions: [], lastAnswer: "" });
        } else {

            indicatorInstance.ensureIndicatorAttached();
            filterSingleTweet(tweetArticle);
            return;
        }
    } else {
        console.error(`Failed to get/create indicator instance for tweet ${tweetId} during scheduling.`);
    }

    tweetProcessingState.markScheduled(tweetId);
    setTimeout(() => {
        if (ScoreIndicatorRegistry.get(tweetId) !== indicatorInstance) return;
        try {
            if (!appSettings.getBoolean('enableAutoRating') && !rateAnyway) {

                if (indicatorInstance) {
                    indicatorInstance.update({
                        status: TweetRatingStatus.MANUAL,
                        score: null,
                        description: 'Click the Rate button to rate this tweet',
                        reasoning: '',
                        questions: [],
                        lastAnswer: ""
                    });
                    filterSingleTweet(tweetArticle);
                }
                return;
            }

            const saveCacheImmediately = shouldSaveRatingCacheImmediately(rateAnyway);
            delayedProcessTweet(tweetArticle, tweetId, authorHandle, saveCacheImmediately);
        } catch (e) {
            console.error(`Error in delayed processing of tweet ${tweetId}:`, e);
            tweetProcessingState.clear(tweetId);
        }
    }, PROCESSING_DELAY_MS);
}

let threadRelationships = {};

function loadThreadRelationships() {
    try {
        const savedRelationships = browserGet('threadRelationships', '{}');
        threadRelationships = JSON.parse(savedRelationships);
        console.log(`Loaded ${Object.keys(threadRelationships).length} thread relationships`);
    } catch (e) {
        console.error('Error loading thread relationships:', e);
        threadRelationships = {};
    }
}

function saveThreadRelationships() {
    try {

        const relationshipCount = Object.keys(threadRelationships).length;
        if (relationshipCount > 1000) {

            const entries = Object.entries(threadRelationships);

            entries.sort((a, b) => (b[1].timestamp || 0) - (a[1].timestamp || 0));
            const recent = entries.slice(0, 500);
            threadRelationships = Object.fromEntries(recent);
        }

        browserSet('threadRelationships', JSON.stringify(threadRelationships));
    } catch (e) {
        console.error('Error saving thread relationships:', e);
    }
}

loadThreadRelationships();

function getStoredReplyInfo(tweetId, cached = tweetCache.getTweetData(tweetId)) {
    const relationship = threadRelationships[tweetId];
    const context = cached?.threadContext;
    if (!relationship && !context) return null;
    const replyTo = relationship?.replyTo || context?.replyToId || null;
    return {
        replyTo,
        to: relationship?.to || context?.replyTo || '',
        isRoot: !replyTo && (relationship?.isRoot || context?.isRoot)
    };
}

/** Returns a defined rating context; serialize only at the API boundary. */
async function getFullContext(tweetArticle, tweetId, apiKey) {
    if (getFullContextPromises.has(tweetId)) return getFullContextPromises.get(tweetId);
    const promise = (async () => {
        const tweet = parseTweet(tweetArticle);
        if (tweet.id !== tweetId) throw new Error('Timeline article changed during processing');
        const ancestors = [];
        const visited = new Set([tweetId]);
        let child = tweet;
        let reply = getStoredReplyInfo(tweetId);
        // Index the visible articles once, and only for actual replies.
        const articles = new Map();
        if (reply?.replyTo) {
            for (const article of document.querySelectorAll(TWEET_ARTICLE_SELECTOR)) {
                const id = getTweetID(article);
                if (!articles.has(id)) articles.set(id, article);
            }
        }
        while (reply?.replyTo && !visited.has(reply.replyTo)) {
            const id = reply.replyTo;
            visited.add(id);
            child.replyTo = { id, handle: reply.to };
            const cached = tweetCache.getTweetData(id);
            const article = articles.get(id);
            child = article ? parseTweet(article) : cached?.tweet || {
                id, author: { handle: reply.to, name: '' },
                text: cached?.individualTweetText || '',
                createdAt: null, url: null,
                media: (cached?.individualMediaUrls || []).map(url => ({ type: 'image', url, alt: '' })),
                linkPreviews: [], engagement: {}, quotedTweet: null,
                unavailable: !cached?.individualTweetText
            };
            ancestors.push(child);
            reply = getStoredReplyInfo(id, cached);
        }
        child.replyTo = null;
        ancestors.reverse();
        const context = { tweet, ancestors };
        if (appSettings.getBoolean('enableImageDescriptions')) {
            for (const item of [...ancestors, tweet].flatMap(item => [item, item.quotedTweet]).filter(Boolean)) {
                const media = item.media.filter(media => !media.description);
                if (media.length) {
                    const descriptions = await getImageDescriptions(media.map(media => media.url), apiKey);
                    media.forEach((media, index) => { media.description = descriptions[index] || ''; });
                }
            }
        }
        cacheTweetContent(tweet, { fullContext: context });
        return context;
    })();
    getFullContextPromises.set(tweetId, promise);
    try { return await promise; }
    finally { getFullContextPromises.delete(tweetId); }
}

/**
 * Applies filtering to all tweets currently in the observed container.
 */
function applyFilteringToAll() {
    if (!observedTargetNode) return;
    const tweets = observedTargetNode.querySelectorAll(TWEET_ARTICLE_SELECTOR);
    for (const article of tweets) {
        const cell = article.closest('[data-testid="cellInnerDiv"]');
        const captured = cellTweets.get(cell);
        filterSingleTweet(article, captured?.id === getTweetID(article) ? captured : null);
    }
}

async function handleThreads() {
    const conversation = document.querySelector('div[aria-label^="Timeline: Conversation"]');
    const pageId = location.pathname.match(/status\/(\d+)/)?.[1];
    if (!conversation || !pageId) return;
    await mapThreadStructure(conversation, pageId);
}

/** Separator cells start a new branch under the page tweet; adjacent tweets form a chain. */
async function mapThreadStructure(conversation, pageId) {
    const cells = Array.from(conversation.querySelectorAll('[data-testid="cellInnerDiv"]'));
    const position = cell => parseFloat(cell.style.transform.match(/translateY\((-?[\d.]+)/)?.[1] || '0');
    cells.sort((a, b) => position(a) - position(b));
    const pageIndex = cells.findIndex(cell => {
        const article = cell.querySelector(TWEET_ARTICLE_SELECTOR);
        return (article ? getTweetID(article) : cellTweets.get(cell)?.id) === pageId;
    });
    const tweets = new Map();
    const articles = new Map();
    let previous = null;
    const timestamp = Date.now();
    for (const [index, cell] of cells.entries()) {
        const article = cell.querySelector(TWEET_ARTICLE_SELECTOR);
        const tweet = article ? parseTweet(article) : cellTweets.get(cell);
        if (!tweet || !tweet.author.handle || (article && isAd(article))) {
            previous = null;
            continue;
        }
        const stored = getStoredReplyInfo(tweet.id);
        const parentId = previous?.id || stored?.replyTo ||
            (index > pageIndex && tweet.id !== pageId && !stored?.isRoot ? pageId : null);
        const parentHandle = previous?.author.handle || tweets.get(parentId)?.author.handle ||
            (parentId && tweetCache.getTweetData(parentId)?.authorHandle) || stored?.to || '';
        // Keep known ancestry for the page tweet when its ancestors have scrolled out of view.
        const replyToId = parentId === tweet.id ? null : parentId || null;
        tweet.replyTo = replyToId ? { id: replyToId, handle: parentHandle } : null;
        threadRelationships[tweet.id] = {
            replyTo: replyToId, from: tweet.author.handle, to: parentHandle || null,
            isRoot: !replyToId, timestamp
        };
        cacheTweetContent(tweet, {
            threadContext: { replyTo: parentHandle || null, replyToId, isRoot: !replyToId }
        });
        tweets.set(tweet.id, tweet);
        if (article) articles.set(tweet.id, article);
        previous = tweet;
    }
    conversationStates.set(conversation, { pageId, tweets });
    saveThreadRelationships();
    for (const [tweetId, article] of articles) {
        const rateAnyway = pendingThreadTweets.get(tweetId) || false;
        if (pendingThreadTweets.delete(tweetId)) tweetProcessingState.clear(tweetId);
        scheduleTweetProcessing(article, rateAnyway);
    }
}
