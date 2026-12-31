const safetySettings = [
    'HARASSMENT', 'HATE_SPEECH', 'SEXUALLY_EXPLICIT', 'DANGEROUS_CONTENT', 'CIVIC_INTEGRITY'
].map(name => ({ category: 'HARM_CATEGORY_' + name, threshold: 'BLOCK_NONE' }));

function buildChatRequest(messages) {
    const request = {
        model: selectedModel, messages, temperature: modelTemperature,
        top_p: modelTopP, max_tokens: maxTokens
    };
    const effort = browserGet('reasoningEffort', 'none');
    if (effort !== 'none') request.reasoning = { effort };
    if (appSettings.getBoolean('enableWebSearch')) request.tools = [{ type: 'openrouter:web_search' }];
    if (selectedModel.includes('gemini')) request.config = { safetySettings };
    if (providerSort) request.provider = { sort: providerSort, allow_fallbacks: true };
    return request;
}

/**
 * Extracts display-ready metadata from an OpenRouter completion response object.
 * @param {object|null} responseData
 * @returns {object|null}
 */
function extractCompletionMetadata(responseData) {
    if (!responseData) return null;

    const usage = responseData.usage || {};
    const completionTokenDetails = usage.completion_tokens_details || {};
    const explicitMediaInputs = responseData.num_media_prompt ?? responseData.media_inputs ?? responseData.mediaInputs;
    const totalCost = usage.cost ?? usage.total_cost ?? usage.cost_details?.upstream_inference_cost ?? responseData.total_cost;
    const latencyMs = responseData.latency ?? responseData.latency_ms;

    const metadata = {
        generationId: responseData.id || null,
        model: responseData.model || 'N/A',
        promptTokens: usage.prompt_tokens ?? responseData.tokens_prompt ?? 0,
        completionTokens: usage.completion_tokens ?? responseData.tokens_completion ?? 0,
        reasoningTokens: completionTokenDetails.reasoning_tokens ?? responseData.native_tokens_reasoning ?? 0,
        latency: latencyMs !== undefined ? (latencyMs / 1000).toFixed(2) + 's' : 'N/A',
        mediaInputs: explicitMediaInputs ?? 0,
        price: totalCost !== undefined ? `$${Number(totalCost).toFixed(6)}` : 'N/A',
        providerName: responseData.provider || responseData.provider_name || 'N/A'
    };

    return metadata.generationId || metadata.model !== 'N/A' || Object.keys(usage).length > 0
        ? metadata
        : null;
}

/** Media comes from parsed content, in ancestor/target/quote order. */
function collectRatingImageUrls(mediaUrls = [], context = null) {
    const urls = new Set();
    const add = url => {
        if (typeof url === 'string' && /^(https?:\/\/|data:image\/|data:application\/pdf)/.test(url)) urls.add(url);
    };
    const collect = tweet => {
        for (const media of tweet.media || []) add(media.url);
        for (const preview of tweet.linkPreviews || []) add(preview.imageUrl);
    };
    const visit = tweet => {
        collect(tweet);
        if (tweet.quotedTweet) collect(tweet.quotedTweet);
    };
    if (context?.tweet) {
        context.ancestors?.forEach(visit);
        visit(context.tweet);
    }
    mediaUrls.forEach(add);
    return [...urls];
}

function appendRatingMediaContent(content, mediaUrls) {
    mediaUrls.forEach(url => {
        if (url.startsWith('data:application/pdf')) {
            content.push({
                type: "file",
                file: {
                    filename: "attachment.pdf",
                    file_data: url
                }
            });
        } else if (url.startsWith('http://') || url.startsWith('https://') || url.startsWith('data:image/')) {
            const modelImageUrl = stripImageUrlNameParam(url);
            content.push({
                type: "image_url",
                image_url: { "url": modelImageUrl }
            });
        } else {
            console.warn(`[API] Skipping invalid URL for image processing: ${url.substring(0, 100)}...`);
        }
    });
}

/**
 * Rates a tweet using the OpenRouter API with automatic retry functionality.
 *
 * @param {{tweet: object, ancestors: object[]}} tweetContext - Parsed target and its reply ancestry
 * @param {string} tweetId - The unique tweet ID
 * @param {string} apiKey - The API key for authentication
 * @param {string[]} mediaUrls - Array of media URLs associated with the tweet
 * @param {number} [maxRetries=3] - Maximum number of retry attempts
 * @param {Element} [tweetArticle=null] - Optional: The tweet article DOM element (for streaming updates)
 * @returns {Promise<{score: number, content: string, error: boolean, cached?: boolean, data?: any, questions?: string[]}>} The rating result
 */
async function rateTweetWithOpenRouter(tweetContext, tweetId, apiKey, mediaUrls, maxRetries = 3, tweetArticle = null, authorHandle="", saveCacheImmediately = true) {
    const indicatorInstance = ScoreIndicatorRegistry.get(tweetId, tweetArticle);
    if (!indicatorInstance) {
        console.error(`[API rateTweetWithOpenRouter] Could not get/create ScoreIndicator for ${tweetId}.`);

        return {
            score: 5,
            content: "Failed to initialize UI components for rating.",
            reasoning: "",
            questions: [],
            lastAnswer: "",
            error: true,
            cached: false,
            data: null,
            qaConversationHistory: []
        };
    }

    const currentInstructions = instructionsManager.getCurrentInstructions() || DEFAULT_INSTRUCTIONS;

    if (adAuthorCache.has(authorHandle)) {

        const adResponseContent = JSON.stringify({
            Response: 'This tweet is from an ad author.',
            Score: 0,
            Question1: 'N/A',
            Question2: 'N/A',
            Question3: 'N/A'
        });

        indicatorInstance.updateInitialReviewAndBuildHistory({
            fullContext: tweetContext,
            mediaUrls: [],
            apiResponseContent: adResponseContent,
            reviewSystemPrompt: REVIEW_SYSTEM_PROMPT,
            followUpSystemPrompt: FOLLOW_UP_SYSTEM_PROMPT,
            userInstructions: currentInstructions
        });
        return {
            score: 0,
            content: indicatorInstance.description,
            reasoning: "",
            error: false,
            cached: false,
            questions: indicatorInstance.questions,
            qaConversationHistory: indicatorInstance.qaConversationHistory
        };
    }

    const userContent = [{ type: 'text', text: JSON.stringify(tweetContext) }];
    const requestBody = buildChatRequest([
        { role: 'system', content: [{ type: 'text', text: REVIEW_SYSTEM_PROMPT + "\n\nUSER'S CUSTOM INSTRUCTIONS:\n" + currentInstructions }] },
        { role: 'user', content: userContent }
    ]);
    if (mediaUrls.length && modelSupportsImages(selectedModel)) {
        appendRatingMediaContent(userContent, await encodeImageUrlsAsDataUrls(mediaUrls));
    }
    const active = () => ScoreIndicatorRegistry.get(tweetId) === indicatorInstance;
    if (!active()) return;
    tweetCache.set(tweetId, { streaming: true, mediaUrls });
    const streaming = appSettings.getBoolean('enableStreaming');
    let score = null;
    const preview = ({ content, reasoning }) => {
        if (!active()) return;
        score = extractTweetFilterScore(content) ?? score;
        indicatorInstance.update({
            status: TweetRatingStatus.STREAMING, score, reasoning,
            description: content || 'Rating in progress...', questions: []
        });
        if (tweetCache.has(tweetId)) tweetCache.set(tweetId, { description: content, reasoning, score, streaming: true });
    };

    let answer;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        if (attempt > 1) await new Promise(resolve => setTimeout(resolve, (attempt - 1) ** 2 * 1000));
        const delay = lastAPICallTime + API_CALL_DELAY_MS - Date.now();
        if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
        if (!active()) return;
        lastAPICallTime = Date.now();
        showStatus(`Rating tweet... (${tweetProcessingState.incrementPending()} pending)`);
        try {
            answer = await requestAnswer(requestBody, apiKey, tweetId, 30000, streaming && preview);
            if (!isCompleteTweetAnalysisResponse(parseTweetFilterResponse(answer.content))) {
                throw new Error('The model returned an invalid tweet-analysis JSON response.');
            }
            break;
        } catch (error) {
            if (error.aborted || !active()) return;
            if (attempt < maxRetries) continue;
            const message = `Failed to get valid rating after multiple attempts: ${error.message}`;
            answer = {
                error: message,
                content: JSON.stringify({ Response: message, Score: 5, Question1: 'N/A', Question2: 'N/A', Question3: 'N/A' })
            };
        } finally {
            showStatus(`Rating tweet... (${tweetProcessingState.decrementPending()} pending)`);
        }
    }
    if (!active() || !answer) return;
    indicatorInstance.updateInitialReviewAndBuildHistory({
        fullContext: tweetContext, mediaUrls, apiResponseContent: answer.content,
        followUpSystemPrompt: FOLLOW_UP_SYSTEM_PROMPT, userInstructions: currentInstructions
    });
    const rating = {
        score: indicatorInstance.score,
        description: indicatorInstance.description,
        reasoning: answer.reasoning || '',
        questions: answer.error ? [] : indicatorInstance.questions,
        lastAnswer: '', streaming: false, error: answer.error || null,
        metadata: extractCompletionMetadata(answer.data),
        qaConversationHistory: indicatorInstance.qaConversationHistory
    };
    tweetCache.set(tweetId, rating, saveCacheImmediately);
    return { ...rating, content: answer.error || answer.content, data: answer.data };
}

// Each streaming event already contains the cumulative answer. Only the latest
// preview in each frame is useful; a terminal result always wins immediately.
async function requestAnswer(request, apiKey, id, timeout, preview) {
    if (!preview) {
        const result = await getCompletion(request, apiKey, timeout);
        const answer = result.data?.choices?.[0]?.message;
        if (result.error || !answer?.content) throw new Error(result.message || 'No answer received.');
        return { ...answer, data: result.data };
    }
    let frame, latest;
    try {
        return await new Promise((resolve, reject) => {
            getCompletionStreaming(request, apiKey, chunk => {
                latest = chunk;
                frame ??= requestAnimationFrame(() => {
                    frame = null;
                    preview(latest);
                });
            }, resolve, error => reject(Object.assign(new Error(error.message), { aborted: error.aborted })), timeout, id);
        });
    } finally {
        if (frame != null) cancelAnimationFrame(frame);
    }
}

/**
 * Builds the initial conversation context when a question is asked before the
 * tweet has been rated.
 *
 * @param {string} tweetId - The ID of the tweet being discussed.
 * @param {string} apiKey - The OpenRouter API key.
 * @param {Element|null} tweetArticle - The DOM element for the tweet article.
 * @returns {Promise<{systemMessage: object, tweetContextContent: object[]}>} The system prompt and tweet context content.
 */
async function buildUnratedTweetConversationHistory(tweetId, apiKey, tweetArticle) {
    const cachedEntry = tweetArticle ? null : tweetCache.get(tweetId);
    const fullContext = tweetArticle ? await getFullContext(tweetArticle, tweetId, apiKey)
        : cachedEntry?.fullContext?.tweet ? cachedEntry.fullContext
        : cachedEntry?.tweet ? { tweet: cachedEntry.tweet, ancestors: [] } : null;
    if (!fullContext) throw new Error('Could not collect tweet context for this conversation.');

    const currentInstructions = instructionsManager.getCurrentInstructions() || DEFAULT_INSTRUCTIONS;
    const conversationSystemPrompt = FOLLOW_UP_SYSTEM_PROMPT.replace(
        '{USER_INSTRUCTIONS_PLACEHOLDER}',
        currentInstructions
    );
    const tweetContextContent = [{ type: 'text', text: JSON.stringify(fullContext) }];

    if (modelSupportsImages(selectedModel)) {
        appendRatingMediaContent(tweetContextContent, collectRatingImageUrls([], fullContext));
    }

    return {
        systemMessage: { role: 'system', content: [{ type: 'text', text: conversationSystemPrompt }] },
        tweetContextContent
    };
}

/**
 * Migrates older unrated conversation histories that stored tweet context and
 * the first question as adjacent user messages.
 *
 * @param {object[]} messages - Conversation messages.
 * @returns {object[]} Messages without consecutive user roles.
 */
function mergeConsecutiveUserMessages(messages) {
    return (messages || []).reduce((mergedMessages, message) => {
        const clonedMessage = { ...message, content: Array.isArray(message.content) ? message.content : [] };
        const previousMessage = mergedMessages[mergedMessages.length - 1];
        if (!previousMessage || previousMessage.role !== 'user' || clonedMessage.role !== 'user') {
            mergedMessages.push(clonedMessage);
            return mergedMessages;
        }

        const previousText = previousMessage.content
            .filter(contentItem => contentItem.type === 'text')
            .map(contentItem => contentItem.text || '')
            .join('\n\n');
        const currentText = clonedMessage.content
            .filter(contentItem => contentItem.type === 'text')
            .map(contentItem => contentItem.text || '')
            .join('\n\n');
        const previousLooksLikeTweetContext = previousText.includes('[TWEET ') || previousText.startsWith('Tweet context:');
        const combinedText = previousLooksLikeTweetContext && !previousText.includes('\n\nQuestion:\n')
            ? `Tweet context:\n${previousText}\n\nQuestion:\n${currentText}`
            : `${previousText}\n\n${currentText}`.trim();

        previousMessage.content = [
            { type: 'text', text: combinedText },
            ...previousMessage.content.filter(contentItem => contentItem.type !== 'text'),
            ...clonedMessage.content.filter(contentItem => contentItem.type !== 'text')
        ];
        return mergedMessages;
    }, []);
}

/**
 * Answers a follow-up question about a tweet and generates new questions.
 *
 * @param {string} tweetId - The ID of the tweet being discussed.
 * @param {object[]} qaHistoryForApiCall - The conversation history array, including the latest user message.
 * @param {string} apiKey - The OpenRouter API key.
 * @param {Element} [tweetArticle=null] - The DOM element for the tweet article.
 * @param {ScoreIndicator} indicatorInstance - The ScoreIndicator instance to update.
 * @returns {Promise<void>} Resolves when the answer is generated and UI updated.
 */
async function answerFollowUpQuestion(tweetId, qaHistoryForApiCall, apiKey, tweetArticle, indicatorInstance) {
    const questionTextForLogging = qaHistoryForApiCall.at(-1)?.content.find(c => c.type === 'text')?.text || "User's question";
    const useStreaming = appSettings.getBoolean('enableStreaming');

    if (!qaHistoryForApiCall.some(message => message.role === 'system')) {
        try {
            const { systemMessage, tweetContextContent } = await buildUnratedTweetConversationHistory(tweetId, apiKey, tweetArticle);
            const firstUserMessageIndex = qaHistoryForApiCall.findIndex(message => message.role === 'user');

            if (firstUserMessageIndex === -1) {
                throw new Error('Could not find the question message for this conversation.');
            }

            const firstUserMessage = qaHistoryForApiCall[firstUserMessageIndex];
            const firstQuestion = firstUserMessage.content.find(contentItem => contentItem.type === 'text')?.text || '';
            const combinedUserContent = [
                {
                    type: 'text',
                    text: `Tweet context:\n${tweetContextContent[0].text}\n\nQuestion:\n${firstQuestion}`
                },
                ...tweetContextContent.slice(1),
                ...firstUserMessage.content.filter(contentItem => contentItem.type !== 'text')
            ];
            const combinedHistory = qaHistoryForApiCall.map((message, index) =>
                index === firstUserMessageIndex
                    ? { ...message, content: combinedUserContent }
                    : message
            );

            qaHistoryForApiCall = [systemMessage, ...combinedHistory];
        } catch (error) {
            console.error(`[FollowUp] Failed to initialize conversation for ${tweetId}:`, error);
            const errorMessage = `Error starting conversation: ${error.message}`;
            indicatorInstance.updateConversationHistoryEntry(questionTextForLogging, errorMessage);
            showStatus(errorMessage, 'error');
            indicatorInstance.finalizeFollowUpInteraction();
            return;
        }
    }

    qaHistoryForApiCall = mergeConsecutiveUserMessages(qaHistoryForApiCall);

    try {
        const request = buildChatRequest(await encodeMessageImagesAsDataUrls(qaHistoryForApiCall));
        if (!indicatorInstance.indicatorElement) return;
        const answer = await requestAnswer(request, apiKey, `followup-${tweetId}`, 60000,
            useStreaming && (({ content, reasoning }) => indicatorInstance.renderStreamingAnswer(content, reasoning)));
        if (!indicatorInstance.indicatorElement) return;
        const parsed = parseTweetFilterResponse(answer.content);
        if (!isCompleteConversationResponse(parsed)) {
            throw new Error('The model returned an invalid conversation JSON response.');
        }
        const lastTurn = indicatorInstance.conversationHistory.at(-1);
        if (lastTurn?.answer === 'pending') lastTurn.reasoning = answer.reasoning || '';
        const history = [...qaHistoryForApiCall, {
            role: 'assistant', content: [{ type: 'text', text: answer.content }]
        }];
        indicatorInstance.updateAfterFollowUp({
            assistantResponseContent: answer.content, updatedQaHistory: history
        });
        tweetCache.set(tweetId, {
            qaConversationHistory: history,
            lastAnswer: parsed.response || answer.content,
            questions: parsed.questions
        });
    } catch (error) {
        if (error.aborted || !indicatorInstance.indicatorElement) return;
        console.error(`[FollowUp] Error answering question for ${tweetId}:`, error);
        const message = `Error answering question: ${error.message}`;
        indicatorInstance.updateConversationHistoryEntry(questionTextForLogging, message);
        indicatorInstance.setFollowUpQuestions(tweetCache.get(tweetId)?.questions || []);
        tweetCache.set(tweetId, { lastAnswer: message });
    } finally {
        indicatorInstance.finalizeFollowUpInteraction();
    }
}
