# TweetFilter-AI

Analyze and discuss tweets with an LLM. Custom AI-Powered analysis for X.com

<div align="center">
  <img src="https://raw.githubusercontent.com/obsxrver/TweetFilter-AI/refs/heads/main/images/UI-General.jpg" width="800" alt="General UI"/>
</div>


## Key Features

- 🧠 **AI-Powered Rating**: Rates tweets from 1-10 based on quality
- 🎯 **Smart Filtering**: Hides low-quality content based on your threshold
- 💬 **Conversations**: Chat with AI about any tweet to learn more 
- ↗ **OpenRouter export**: Export a rating and its conversation from the score tooltip. The button downloads an OpenRouter-compatible JSON file and opens [OpenRouter Chat](https://openrouter.ai/chat). **Click the New chat button first**, then choose **Room settings → Import** and select the downloaded file. Opening the blank landing page alone does not create a room and importing there causes “Could not find the target room to import into.” The export includes tweet context, readable replies and ratings, reasoning, and image/PDF attachments. Exported system prompts retain user preferences with TweetFilter's JSON-response schema removed.
- 📝 **Custom Instructions**: Define your own rating criteria
- 🧵 **Thread Context**: Understands full conversation context

## Installation

1. Download Tampermonkey https://www.tampermonkey.net/
2. Install the UserScript https://greasyfork.org/en/scripts/532459-tweetfilter-ai?version=1916539
3. Add your https://openrouter.ai API key in settings


## Configuration

<div align="center">
  <img src="https://raw.githubusercontent.com/obsxrver/TweetFilter-AI/refs/heads/main/images/UI-Instructions.jpg" width="400" alt="Custom Instructions" style="margin-right: 10px;"/>
  <img src="https://raw.githubusercontent.com/obsxrver/TweetFilter-AI/refs/heads/main/images/UI-Models.jpg" width="400" alt="Model Selection" style="margin-left: 10px;"/>
</div>


### AI Rating System
- Uses advanced language models to evaluate tweet quality
- Considers text, images, and full conversation context
- Live streaming shows the AI's thought process in real-time

<div align="center">
  <img src="https://raw.githubusercontent.com/obsxrver/TweetFilter-AI/refs/heads/main/images/Streaming-Description.jpg" width="800" alt="Live Streaming Analysis"/>
</div>

### Customization
- Choose from multiple AI models
- Set custom rating criteria
- Adjust filtering threshold
- Fine-tune model parameters
- Whitelist favorite accounts

### Thread Analysis
- Maps conversation hierarchies
- Analyzes full context of replies
- Processes all media in threads
- Optimized for performance

## Requirements

- Twitter/X web interface
- Userscript manager extension
- OpenRouter API key

---

Made with ❤️ for a better social media experience


## Cache behavior

Ratings and follow-up conversations are stored under independent tweet keys with a
small index. There is no application entry-count, age, or per-conversation size cutoff.
Completed ratings and conversations are saved immediately. Intermediate streaming
updates are batched for 1.5 seconds; hiding or leaving the page flushes them.
If one storage write fails, other ratings can still save and the failed entry is
retried on the next update or page hide. The browser's storage quota still applies.

Legacy `tweetRatings` data and numbered `tweetRatings.v2.*` buckets are imported
and removed only after their replacement entries and index are saved. Interrupted
streams are discarded. Image-capable model metadata is kept only for the two
selected models instead of storing the full list of model IDs.
Cache reads return independent snapshots. Use `tweetCache.set(id, patch)` for changes.
Stored entries omit empty fields. Streaming patches reuse unchanged conversation
data, and the index only needs a write when its membership changes or needs repair.
The script keeps up to 64 recently used saved ratings in memory and reloads others
on demand. Pending writes and live streams stay in memory until saved. This limit
does not remove ratings or restrict the size of a conversation.
The old immediate-save argument is accepted for compatibility; completed results save
immediately regardless of that flag.

Run regression tests with `node --test tests/*.test.js` and rebuild the userscript
with `python combine-src.py`. Use `python combine-src.py --minify` to rebuild both
versions locally. This option uses Node.js and npx to run Terser 5.39.0.
