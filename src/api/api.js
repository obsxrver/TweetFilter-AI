/**
 * Formats description text for the tooltip.
 * Copy of the function from ui.js to ensure it's available for streaming.
 */
const safetySettings = [
    {
        category: "HARM_CATEGORY_HARASSMENT",
        threshold: "BLOCK_NONE",
    },
    {
        category: "HARM_CATEGORY_HATE_SPEECH",
        threshold: "BLOCK_NONE",
    },
    {
        category: "HARM_CATEGORY_SEXUALLY_EXPLICIT",
        threshold: "BLOCK_NONE",
    },
    {
        category: "HARM_CATEGORY_DANGEROUS_CONTENT",
        threshold: "BLOCK_NONE",
    },
    {
        category: "HARM_CATEGORY_CIVIC_INTEGRITY",
        threshold: "BLOCK_NONE",
    },
];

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
    const tweets = context?.tweet ? [...(context.ancestors || []), context.tweet] : [];
    const urls = tweets.flatMap(tweet => [tweet, tweet.quotedTweet].filter(Boolean)
        .flatMap(item => [...(item.media || []).map(media => media.url),
            ...(item.linkPreviews || []).map(preview => preview.imageUrl)]));
    return [...new Set([...urls, ...mediaUrls].filter(url => typeof url === 'string' &&
        /^(https?:\/\/|data:image\/|data:application\/pdf)/.test(url)))];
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
    const cleanupRequest = () => {
        tweetProcessingState.decrementPending();
        showStatus(`Rating tweet... (${pendingRequests} pending)`);
    };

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

    const reasoningEffort = browserGet('reasoningEffort', 'none');

    const requestBody = {
        model: selectedModel,
        messages: [
            {
                role: "system",
                content: [{ type: "text", text: REVIEW_SYSTEM_PROMPT + `

USER'S CUSTOM INSTRUCTIONS:
${currentInstructions}`}]
            },
            {
                role: "user",
                content: [
                    {
                        type: "text",
                        text: JSON.stringify(tweetContext)
                    }
                ]
            }
        ],
        temperature: modelTemperature,
        top_p: modelTopP,
        max_tokens: maxTokens,
    };

    if (reasoningEffort !== 'none') {
        requestBody.reasoning = { effort: reasoningEffort };
    }
    if(browserGet('enableWebSearch',false)){
        requestBody.tools = [{type: "openrouter:web_search"}];
    }
    if (selectedModel.includes('gemini')) {
        requestBody.config = { safetySettings: safetySettings };
    }
    const ratingImageUrls = collectRatingImageUrls(mediaUrls, tweetContext);
    let ratingMediaForModel = [];
    if (ratingImageUrls.length > 0 && modelSupportsImages(selectedModel)) {
        ratingMediaForModel = await encodeImageUrlsAsDataUrls(ratingImageUrls);
        appendRatingMediaContent(requestBody.messages[1].content, ratingMediaForModel);
    }
    if (providerSort) {
        requestBody.provider = { sort: providerSort, allow_fallbacks: true };
    }

    const useStreaming = browserGet('enableStreaming', false);

    tweetCache.set(tweetId, {
        streaming: true,
        timestamp: Date.now(),
        mediaUrls: mediaUrls
    }, saveCacheImmediately);

    let attempt = 0;
    while (attempt < maxRetries) {
        attempt++;

        const now = Date.now();
        const timeElapsed = now - lastAPICallTime;
        if (timeElapsed < API_CALL_DELAY_MS) {
            await new Promise(resolve => setTimeout(resolve, Math.max(0, API_CALL_DELAY_MS - timeElapsed)));
        }
        lastAPICallTime = now;

        tweetProcessingState.incrementPending();
        showStatus(`Rating tweet... (${pendingRequests} pending)`);

        try {
            let result;
            if (useStreaming) {
                result = await rateTweetStreaming(requestBody, apiKey, tweetId, indicatorInstance);
            } else {
                result = await rateTweet(requestBody, apiKey);
            }
            if (!result.error && result.content) {
                indicatorInstance.updateInitialReviewAndBuildHistory({
                    fullContext: tweetContext,
                    mediaUrls: mediaUrls,
                    apiResponseContent: result.content,
                    reviewSystemPrompt: REVIEW_SYSTEM_PROMPT,
                    followUpSystemPrompt: FOLLOW_UP_SYSTEM_PROMPT,
                    userInstructions: currentInstructions
                });

                const finalScore = indicatorInstance.score;
                const finalQuestions = indicatorInstance.questions;
                const finalDescription = indicatorInstance.description;
                const finalQaHistory = indicatorInstance.qaConversationHistory;

                tweetCache.set(tweetId, {
                    score: finalScore,
                    description: finalDescription,
                    reasoning: result.reasoning || "",
                    questions: finalQuestions,
                    lastAnswer: "",
                    mediaUrls: mediaUrls,
                    streaming: false,
                    timestamp: Date.now(),
                    metadata: result.metadata || null,
                    qaConversationHistory: finalQaHistory
                }, saveCacheImmediately);

                return {
                    score: finalScore,
                    content: result.content,
                    reasoning: result.reasoning || "",
                    questions: finalQuestions,
                    error: false,
                    cached: false,
                    data: result.data,
                    metadata: result.metadata || null,
                    qaConversationHistory: finalQaHistory
                };
            }

            throw new Error(result.content || "Failed to get valid rating content after multiple attempts");
        } catch (error) {
            console.error(`API error during attempt ${attempt}:`, error);
            if (attempt === maxRetries) {
                const errorContent = `Failed to get valid rating after multiple attempts: ${error.message}`;
                indicatorInstance.updateInitialReviewAndBuildHistory({
                    fullContext: tweetContext,
                    mediaUrls: mediaUrls,
                    apiResponseContent: JSON.stringify({
                        Response: errorContent,
                        Score: 5,
                        Question1: 'N/A',
                        Question2: 'N/A',
                        Question3: 'N/A'
                    }),
                    reviewSystemPrompt: REVIEW_SYSTEM_PROMPT,
                    followUpSystemPrompt: FOLLOW_UP_SYSTEM_PROMPT,
                    userInstructions: currentInstructions
                });
                tweetCache.set(tweetId, {
                    score: 5,
                    description: errorContent,
                    reasoning: "",
                    questions: [],
                    lastAnswer: "",
                    error: true,
                    mediaUrls: mediaUrls,
                    streaming: false,
                    timestamp: Date.now(),
                    qaConversationHistory: indicatorInstance.qaConversationHistory
                }, saveCacheImmediately);
                return {
                    score: 5,
                    content: errorContent,
                    reasoning: "",
                    questions: [],
                    lastAnswer: "",
                    error: true,
                    data: null,
                    qaConversationHistory: indicatorInstance.qaConversationHistory
                };
            }
        } finally {
            cleanupRequest();
        }
        await new Promise(resolve => setTimeout(resolve, attempt ** 2 * 1000));
    }
}

/**
 * Performs a non-streaming tweet rating request
 *
 * @param {Object} request - The formatted request body
 * @param {string} apiKey - API key for authentication
 * @returns {Promise<{content: string, reasoning: string, error: boolean, data: any}>} The rating result
 */
async function rateTweet(request, apiKey) {
    const result = await getCompletion(request, apiKey);

    if (!result.error && result.data?.choices?.[0]?.message) {
        const content = result.data.choices[0].message.content || "";
        const reasoning = result.data.choices[0].message.reasoning || "";
        const parsedResponse = parseTweetFilterResponse(content);

        if (!isCompleteTweetAnalysisResponse(parsedResponse)) {
            return {
                error: true,
                content: 'The model returned an invalid tweet-analysis JSON response.',
                reasoning,
                data: result.data
            };
        }

        return {
            content,
            reasoning,
            data: result.data,
            metadata: extractCompletionMetadata(result.data)
        };
    }

    return {
        error: true,
        content: result.error || "Unknown error",
        reasoning: "",
        data: null
    };
}

/**
 * Performs a streaming tweet rating request with real-time UI updates
 *
 * @param {Object} request - The formatted request body
 * @param {string} apiKey - API key for authentication
 * @param {string} tweetId - The tweet ID
 * @param {ScoreIndicator} indicatorInstance - Receives interim streaming updates.
 */
function rateTweetStreaming(request, apiKey, tweetId, indicatorInstance) {
    return new Promise((resolve, reject) => {
        let score = null;
        getCompletionStreaming(
            request,
            apiKey,

            ({ content, reasoning }) => {
                score = extractTweetFilterScore(content) ?? score;
                indicatorInstance.update({
                    status: TweetRatingStatus.STREAMING, score,
                    description: content || "Rating in progress...", reasoning, questions: []
                });
                if (tweetCache.has(tweetId)) {
                    tweetCache.set(tweetId, { description: content, reasoning, score, streaming: true });
                }
            },
            ({ content, reasoning, data }) => {
                if (!isCompleteTweetAnalysisResponse(parseTweetFilterResponse(content))) {
                    reject(new Error('The model returned an invalid tweet-analysis JSON response.'));
                    return;
                }
                // The caller saves the final score and conversation together.
                resolve({ content, reasoning, data, metadata: extractCompletionMetadata(data) });
            },
            error => reject(new Error(error.message)),
            30000,
            tweetId
        );
    });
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
        const clonedMessage = {
            ...message,
            content: Array.isArray(message.content)
                ? message.content.map(contentItem => ({ ...contentItem }))
                : []
        };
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
    const questionTextForLogging = qaHistoryForApiCall.find(m => m.role === 'user' && m === qaHistoryForApiCall[qaHistoryForApiCall.length - 1])?.content.find(c => c.type === 'text')?.text || "User's question";
    const useStreaming = browserGet('enableStreaming', false);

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

    const messagesForApi = await encodeMessageImagesAsDataUrls(qaHistoryForApiCall);

    const request = {
        model: selectedModel,
        messages: messagesForApi,
        temperature: modelTemperature,
        top_p: modelTopP,
        max_tokens: maxTokens,
        stream: useStreaming
    };
    const reasoningEffort = browserGet('reasoningEffort', 'none');
    if (reasoningEffort !== 'none') {
        request.reasoning = { effort: reasoningEffort };
    }
    if(browserGet('enableWebSearch',false)){
        request.tools = [{type: "openrouter:web_search"}];
    }

    if (selectedModel.includes('gemini')) {
        request.config = { safetySettings: safetySettings };
    }
    if (providerSort) {
        request.provider = { sort: providerSort, allow_fallbacks: true };
    }

    try {
        let answer;
        if (useStreaming) {
            answer = await new Promise((resolve, reject) => {
                getCompletionStreaming(
                    request, apiKey,
                    ({ content, reasoning }) => indicatorInstance.renderStreamingAnswer(content, reasoning),
                    resolve, error => reject(new Error(error.message)), 60000, `followup-${tweetId}`
                );
            });
        } else {
            const result = await getCompletion(request, apiKey, 60000);
            answer = result.data?.choices?.[0]?.message;
            if (result.error || !answer?.content) throw new Error(result.message || "Failed to get follow-up answer.");
        }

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
        console.error(`[FollowUp] Error answering question for ${tweetId}:`, error);
        const message = `Error answering question: ${error.message}`;
        indicatorInstance.updateConversationHistoryEntry(questionTextForLogging, message);
        indicatorInstance.setFollowUpQuestions(tweetCache.get(tweetId)?.questions || []);
        tweetCache.set(tweetId, { lastAnswer: message });
    } finally {
        indicatorInstance.finalizeFollowUpInteraction();
    }
}
