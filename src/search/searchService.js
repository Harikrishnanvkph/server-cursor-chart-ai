import { GoogleGenerativeAI } from '@google/generative-ai';
import { OpenAI } from 'openai';
import { createTavilyProvider } from './tavilyProvider.js';
import { createBraveProvider } from './braveProvider.js';
import { createDeepSeekSearchProvider } from './deepseekSearchProvider.js';
import { combineAbortSignals, raceWithAbort, throwIfAborted } from '../utils/abortUtils.js';

// Provider Registry
const PROVIDERS = {
  tavily: createTavilyProvider,
  brave: createBraveProvider,
  deepseek: createDeepSeekSearchProvider,
  // Future providers like exa can be mapped here:
  // exa: createExaProvider
};

class SearchService {
  constructor() {
    this._activeProvider = null;
    this._genAI = null;
    this._openai = null;
  }

  get activeProvider() {
    if (!this._activeProvider) {
      const providerName = process.env.SEARCH_PROVIDER || 'tavily';
      const creator = PROVIDERS[providerName];
      if (!creator) {
        throw new Error(`Unknown search provider: ${providerName}`);
      }
      this._activeProvider = creator();
    }
    return this._activeProvider;
  }

  get genAI() {
    if (!this._genAI && process.env.GEMINI_API_KEY) {
      this._genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
    }
    return this._genAI;
  }

  get openai() {
    if (!this._openai && process.env.DEEPSEEK_API_KEY) {
      this._openai = new OpenAI({
        apiKey: process.env.DEEPSEEK_API_KEY,
        baseURL: 'https://api.deepseek.com/v1'
      });
    }
    return this._openai;
  }

  async search(query, options = {}) {
    console.log(`🔍 Web search query via ${this.activeProvider.name}: "${query}"`);
    return await this.activeProvider.search(query, options);
  }

  /**
   * Search using a specific provider by name (overrides the default)
   * @param {string} query - The search query string
   * @param {string} providerName - Provider key ('tavily' | 'brave')
   * @param {Object} options - Optional abort signal options
   * @returns {Promise<string>} - Formatted search results
   */
  async searchWithProvider(query, providerName, options = {}) {
    const creator = PROVIDERS[providerName];
    if (!creator) {
      console.warn(`⚠️ Unknown search provider '${providerName}', falling back to default`);
      return this.search(query, options);
    }
    const provider = creator();
    console.log(`🔍 Web search query via ${provider.name}: "${query}"`);
    return await provider.search(query, options);
  }

  /**
   * Evaluates if a search is needed, and returns either a search query or "NO_SEARCH"
   * @param {string} serviceName - The service being used ('deepseek' or 'gemini')
   * @returns {Promise<string>} - The search query or "NO_SEARCH"
   */
  async determineSearchQuery(inputText, messageHistory = [], serviceName = 'deepseek', options = {}) {
    const parentSignal = options?.signal;
    throwIfAborted(parentSignal);
    const systemPrompt = `You are a search query optimizer for a chart generation AI. Your task is to analyze the user request and recent history, then decide if we need to search the web for new factual data, statistics, or real-world information.

Rules:
1. If the request is purely visual, formatting-related, or structural (e.g., changing colors, changing chart type like bar to pie, sorting data, updating text titles, styling, or requesting simple explanations of existing data), output exactly: NO_SEARCH
2. If the request requires looking up facts, figures, rankings, stock prices, or statistics from the web, output ONLY concise search keywords (no punctuation, no explanation, no quotes).
   - Produce high-signal keywords that return verified, current data and real-world statistics.
   - For fast-moving data like stock prices, crypto, or net worth, you may include "latest" or "real time".
   - For technology benchmarks, rankings, or market shares, use natural search terms (e.g. "benchmark leaderboard", "market share", "latest") without forcing speculative future dates.
   - Keep queries concise and under 100 characters.
3. If the user explicitly requests images, photos, logos, or flags of specific entities, ensure the generated search query includes the names of the entities followed by "official photo" or "logo" or "flag" (e.g. "Virat Kohli official photo") to help the search provider locate valid image URLs.

Examples:
- Request: "Make the bars blue" -> NO_SEARCH
- Request: "Change the chart to a line chart" -> NO_SEARCH
- Request: "Top 5 billionaires" -> top 5 billionaires net worth latest
- Request: "Top 10 AI models for reasoning" -> top AI models for reasoning benchmark leaderboard
- Request: "Bitcoin price" -> bitcoin price latest real time
- Request: "Top tech companies by market cap" -> top tech companies market cap
- Request: "Add GDP of Germany" -> Germany GDP latest
- Request: "Global EV market share" -> global electric vehicle market share latest
- Request: "Compare revenue of Apple and Microsoft in 2021" -> Apple Microsoft revenue 2021
- Request: "Compare revenue of Apple and Microsoft" -> Apple Microsoft revenue latest
- Request: "Sort the data ascending" -> NO_SEARCH
- Request: "Show Virat Kohli, Steve Smith, Joe Root with pictures" -> Virat Kohli Steve Smith Joe Root official photo`;

    const recentHistoryText = messageHistory.slice(-3).map(m => `${m.role}: ${m.content}`).join('\n');
    const userContent = `CONVERSATION HISTORY:\n${recentHistoryText}\n\nUSER REQUEST: ${inputText}\n\nDecision:`;

    // 1. Try to use DeepSeek if requested and available
    if (serviceName === 'deepseek' && process.env.DEEPSEEK_API_KEY) {
      const { signal: combinedSignal, cleanup } = combineAbortSignals(parentSignal, 10000);
      try {
        const response = await this.openai.chat.completions.create({
          model: 'deepseek-chat',
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userContent }
          ],
          max_tokens: 60,
          temperature: 0.1
        }, {
          signal: combinedSignal
        });
        const decision = response.choices[0]?.message?.content?.trim();
        if (decision) {
          console.log(`🤖 Search Query Generator (DeepSeek) Decision: "${decision}"`);
          return decision;
        }
      } catch (error) {
        if (parentSignal?.aborted) throw error;
        console.error('Error in DeepSeek search query determination:', error);
      } finally {
        cleanup();
      }
    }

    // 2. Fallback to Gemini if available
    throwIfAborted(parentSignal);
    if (process.env.GEMINI_API_KEY) {
      const { signal: combinedSignal, cleanup } = combineAbortSignals(parentSignal, 10000);
      try {
        const model = this.genAI.getGenerativeModel({ model: 'gemini-3.5-flash-lite' });
        const result = await raceWithAbort(model.generateContent(`${systemPrompt}\n\n${userContent}`), combinedSignal);
        const decision = result.response.text()?.trim();
        if (decision) {
          console.log(`🤖 Search Query Generator (Gemini) Decision: "${decision}"`);
          return decision;
        }
      } catch (error) {
        if (parentSignal?.aborted) throw error;
        console.error('Error in Gemini search query determination:', error);
      } finally {
        cleanup();
      }
    }

    console.warn('⚠️ No active API key found for search query generator. Defaulting to direct search.');
    return inputText;
  }
}

export const searchService = new SearchService();
