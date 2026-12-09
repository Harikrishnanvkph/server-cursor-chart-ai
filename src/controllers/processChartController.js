import { deductAiCredit, refundAiCredit } from '../services/subscriptionService.js';
import { supabaseAdminClient } from '../supabase/client.js';

const geminiEntry = {
  canonical: 'gemini',
  apiKey: 'GEMINI_API_KEY',
  load: () => import('../services/geminiService.js').then((m) => ({
    generate: m.generateChartDataWithGemini,
    modify: m.modifyChartDataWithGemini,
  })),
};

const SERVICE_REGISTRY = {
  perplexity: {
    canonical: 'perplexity',
    apiKey: 'PERPLEXITY_API_KEY',
    load: () => import('../services/perplexityService.js').then((m) => ({
      generate: m.generateChartDataWithPerplexity,
      modify: m.modifyChartDataWithPerplexity,
    })),
  },
  gemini: geminiEntry,
  google: geminiEntry,
  openrouter: {
    canonical: 'openrouter',
    apiKey: 'OPENROUTER_API_KEY',
    load: () => import('../services/openrouterService.js').then((m) => ({
      generate: m.generateChartDataWithOpenRouter,
      modify: m.modifyChartDataWithOpenRouter,
    })),
  },
  deepseek: {
    canonical: 'deepseek',
    apiKey: 'DEEPSEEK_API_KEY',
    load: () => import('../services/deepseekService.js').then((m) => ({
      generate: m.generateChartDataWithDeepSeek,
      modify: m.modifyChartDataWithDeepSeek,
    })),
  },
};

/**
 * Shared handler for /api/process-chart-enhanced and /api/<provider>/process-chart.
 * Enforces conversation ownership, atomic credit reservation/refund, client abort handling,
 * template/format structure forwarding, and accurate 400/403/499/504 status mapping.
 */
export function createProcessChartHandler({
  fixedService = null,
  defaultModel = undefined,
  includeSuggestions = false,
  preserveModificationConfig = false,
} = {}) {
  return async function handleProcessChart(req, res) {
    const body = req.body || {};
    const requestedService = fixedService || body.service || 'deepseek';
    const {
      input,
      model = defaultModel,
      conversationId,
      currentChartState,
      messageHistory,
      templateStructure,
      formatStructure,
      mode,
      webSearch,
      searchProvider,
      includeImages,
    } = body;

    let creditDeducted = false;
    let deductDetails = null;
    const userId = req.user?.user_id || req.user?.id;
    const abortController = new AbortController();

    const isTemplateMode =
      mode === 'template' ||
      Boolean(templateStructure && Object.keys(templateStructure).length > 0) ||
      Boolean(formatStructure && Object.keys(formatStructure).length > 0);
    const requiredCredits = isTemplateMode ? 2 : 1;

    const onClose = () => {
      if (!res.writableEnded) {
        console.log(`Client aborted connection to ${req.originalUrl || '/process-chart'}. Cancelling generation.`);
        abortController.abort(new DOMException('Client disconnected', 'AbortError'));
      }
    };
    res.on('close', onClose);

    try {
      if (!input) {
        return res.status(400).json({ error: 'Input text is required' });
      }

      const svcEntry = SERVICE_REGISTRY[String(requestedService).toLowerCase()];
      if (!svcEntry) {
        return res.status(400).json({ error: `Unsupported AI service '${requestedService}'` });
      }

      const apiKeyValue = process.env[svcEntry.apiKey];
      if (!apiKeyValue || apiKeyValue.startsWith('your_') || apiKeyValue === '') {
        return res.status(500).json({
          error: `API key for '${svcEntry.canonical}' is not configured. Set ${svcEntry.apiKey} in .env`,
          service: svcEntry.canonical,
        });
      }

      if (conversationId && userId) {
        const { data: conv } = await supabaseAdminClient
          .from('conversations')
          .select('id, user_id')
          .eq('id', conversationId)
          .maybeSingle();

        if (conv && conv.user_id && String(conv.user_id) !== String(userId)) {
          return res.status(403).json({ error: 'Unauthorized: conversation does not belong to user' });
        }
      }

      let updatedSubscription = null;
      if (userId) {
        const deductResult = await deductAiCredit(userId, requiredCredits);
        if (!deductResult || deductResult.exhausted || deductResult.success === false) {
          return res.status(403).json({
            error: requiredCredits > 1
              ? `Template mode requires ${requiredCredits} AI credits, but you have ${deductResult?.ai_credits_remaining ?? 0} remaining. Top up your AI credits to continue.`
              : 'AI credit limit reached. Purchase an AI Credits pack to continue generating charts.',
            code: 'AI_CREDITS_EXHAUSTED',
            requiredCredits,
            subscription: deductResult,
          });
        }
        creditDeducted = true;
        deductDetails = {
          free: deductResult.deducted_free || 0,
          purchased: deductResult.deducted_purchased || 0,
          bucket: deductResult.deducted_bucket || 'free',
          amount: requiredCredits,
        };
        updatedSubscription = deductResult;
      }

      const svc = await svcEntry.load();
      const effectiveSearchProvider =
        searchProvider || (svcEntry.canonical === 'deepseek' && webSearch ? 'deepseek' : null);

      console.log(`🤖 Processing chart request using: ${String(requestedService).toUpperCase()} (Model: ${model || 'default'})`);

      const processorOptions = {
        signal: abortController.signal,
        ...(typeof includeImages === 'boolean' ? { includeImages } : {}),
      };

      const isModification = Boolean(currentChartState && conversationId);
      const aiResponse = isModification
        ? await svc.modify(
            input,
            currentChartState,
            messageHistory || [],
            model,
            templateStructure,
            formatStructure,
            webSearch,
            effectiveSearchProvider,
            processorOptions
          )
        : await svc.generate(
            input,
            model,
            templateStructure,
            formatStructure,
            webSearch,
            effectiveSearchProvider,
            processorOptions
          );

      if (abortController.signal.aborted || res.writableEnded) {
        if (creditDeducted && userId) {
          creditDeducted = false;
          try {
            await refundAiCredit(userId, deductDetails || 'free');
          } catch (refundErr) {
            console.error('Failed to refund AI credit after client abort:', refundErr.message);
          }
        }
        return;
      }

      if (!aiResponse || (!aiResponse.chartType && !aiResponse.chartData && !aiResponse.data)) {
        throw new Error('AI service returned an empty or invalid chart response');
      }

      const resolvedConfig =
        isModification || preserveModificationConfig
          ? (aiResponse.chartConfig || aiResponse.options || null)
          : null;

      const result = {
        chartType: aiResponse.chartType,
        chartData: aiResponse.chartData || aiResponse.data,
        chartConfig: resolvedConfig,
        user_message: aiResponse.user_message,
        action: aiResponse.action || (isModification ? 'modify' : 'create'),
        changes: aiResponse.changes || [],
        service: fixedService || requestedService,
        _metadata: aiResponse._metadata,
        templateContent: aiResponse.templateContent || null,
        formatContent: aiResponse.formatContent || null,
        title: aiResponse.title || null,
        subtitle: aiResponse.subtitle || null,
        xAxisTitle: aiResponse.xAxisTitle || null,
        yAxisTitle: aiResponse.yAxisTitle || null,
        searchWarning: aiResponse.searchWarning || null,
        grounding: aiResponse.grounding || null,
        subscription: updatedSubscription,
        ...(includeSuggestions ? { suggestions: aiResponse.suggestions || [] } : {}),
      };

      res.json(result);
    } catch (error) {
      console.error(`Error processing chart request with ${requestedService}:`, error);

      if (creditDeducted && userId) {
        try {
          await refundAiCredit(userId, deductDetails || 'free');
        } catch (refundErr) {
          console.error('Failed to refund AI credit after error:', refundErr.message);
        }
      }

      if (abortController.signal.aborted || error?.name === 'AbortError') {
        if (!res.writableEnded) {
          return res.status(499).json({ error: 'Client cancelled request' });
        }
        return;
      }

      if (!res.writableEnded) {
        if (error?.name === 'TimeoutError' || error?.status === 504) {
          return res.status(504).json({
            error: error.message || 'Upstream AI service timed out',
            ...(fixedService ? { service: fixedService, details: error.message } : {}),
          });
        }
        const statusCode = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600
          ? error.status
          : 500;
        res.status(statusCode).json({
          error: error.message || 'Failed to process chart request',
          ...(fixedService ? { service: fixedService, details: error.message } : {}),
        });
      }
    } finally {
      res.off('close', onClose);
    }
  };
}
