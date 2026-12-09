import express from 'express';
import {
  generateChartDataWithOpenRouter,
  getAvailableOpenRouterModels,
  validateOpenRouterApiKey,
  getOpenRouterAccountInfo
} from '../services/openrouterService.js';
import { createProcessChartHandler } from '../controllers/processChartController.js';
import { requireAdmin } from '../middleware/authMiddleware.js';

const router = express.Router();

// ========== OPENROUTER AI ROUTES ==========

/**
 * POST /api/openrouter/process-chart
 * Process chart request using OpenRouter AI
 */
router.post('/process-chart', createProcessChartHandler({
  fixedService: 'openrouter',
  defaultModel: 'openai/gpt-4o-mini',
  includeSuggestions: true,
  preserveModificationConfig: true
}));

/**
 * GET /api/openrouter/models
 * Get available OpenRouter models
 */
router.get('/models', (req, res) => {
  try {
    const models = getAvailableOpenRouterModels();

    // Group models by provider
    const modelsByProvider = models.reduce((acc, model) => {
      if (!acc[model.provider]) {
        acc[model.provider] = [];
      }
      acc[model.provider].push(model);
      return acc;
    }, {});

    res.json({
      models,
      total: models.length,
      by_provider: modelsByProvider,
      recommended: 'openai/gpt-4o-mini',
      providers: Object.keys(modelsByProvider)
    });
  } catch (error) {
    console.error('Error fetching OpenRouter models:', error);
    res.status(500).json({
      error: 'Failed to fetch available models',
      details: error.message
    });
  }
});

/**
 * GET /api/openrouter/validate
 * Validate OpenRouter API key (admin only)
 */
router.get('/validate', requireAdmin, async (req, res) => {
  try {
    if (!process.env.OPENROUTER_API_KEY) {
      return res.status(400).json({
        valid: false,
        error: 'OpenRouter API key not configured in environment variables'
      });
    }

    const isValid = await validateOpenRouterApiKey();

    if (isValid) {
      res.json({
        valid: true,
        message: 'OpenRouter API key is valid and working',
        timestamp: new Date().toISOString()
      });
    } else {
      res.status(401).json({
        valid: false,
        error: 'OpenRouter API key is invalid or service unavailable'
      });
    }
  } catch (error) {
    console.error('Error validating OpenRouter API key:', error);
    res.status(500).json({
      valid: false,
      error: 'Failed to validate API key',
      details: error.message
    });
  }
});

/**
 * GET /api/openrouter/status
 * Get OpenRouter service status and configuration info
 */
router.get('/status', async (req, res) => {
  try {
    const hasApiKey = !!process.env.OPENROUTER_API_KEY;
    const models = getAvailableOpenRouterModels();

    // Only expose account balance/usage details to admins
    let accountInfo = null;
    if (hasApiKey && req.user?.is_admin) {
      accountInfo = await getOpenRouterAccountInfo();
    }

    res.json({
      service: 'openrouter',
      version: '1.0.0',
      status: hasApiKey ? 'configured' : 'not_configured',
      api_key_configured: hasApiKey,
      available_models: models.length,
      providers: [...new Set(models.map(m => m.provider))],
      supported_features: [
        'chart_generation',
        'chart_modification',
        'multi_provider_access',
        'conversation_context',
        'advanced_models'
      ],
      limitations: [
        'api_costs_apply',
        'rate_limits_may_apply'
      ],
      account_info: accountInfo,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Error getting OpenRouter status:', error);
    res.status(500).json({
      error: 'Failed to get service status',
      details: error.message
    });
  }
});

/**
 * GET /api/openrouter/account
 * Get OpenRouter account information (admin only)
 */
router.get('/account', requireAdmin, async (req, res) => {
  try {
    if (!process.env.OPENROUTER_API_KEY) {
      return res.status(400).json({
        error: 'OpenRouter API key not configured'
      });
    }

    const accountInfo = await getOpenRouterAccountInfo();

    if (accountInfo) {
      res.json({
        success: true,
        account: accountInfo,
        timestamp: new Date().toISOString()
      });
    } else {
      res.status(404).json({
        success: false,
        error: 'Unable to fetch account information'
      });
    }
  } catch (error) {
    console.error('Error fetching OpenRouter account info:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch account information',
      details: error.message
    });
  }
});

/**
 * POST /api/openrouter/test
 * Test endpoint for development and debugging (disabled in production)
 */
router.post('/test', async (req, res) => {
  if (process.env.NODE_ENV === 'production') {
    return res.status(404).json({ error: 'Not found' });
  }

  try {
    const {
      query = 'Create a simple bar chart showing monthly sales data',
      model = 'openai/gpt-4o-mini'
    } = req.body;

    if (!process.env.OPENROUTER_API_KEY) {
      return res.status(400).json({
        error: 'OpenRouter API key not configured for testing'
      });
    }

    // Test chart generation
    const testResponse = await generateChartDataWithOpenRouter(query, model);

    res.json({
      test: 'success',
      query: query,
      model_used: model,
      response_type: testResponse.chartType,
      has_data: !!(testResponse.data || testResponse.chartData),
      provider: testResponse._metadata?.provider,
      tokens_used: testResponse._metadata?.tokens_used,
      timestamp: new Date().toISOString()
    });

  } catch (error) {
    console.error('Error in OpenRouter test:', error);
    res.status(500).json({
      test: 'failed',
      error: error.message,
      timestamp: new Date().toISOString()
    });
  }
});

/**
 * GET /api/openrouter/models/:provider
 * Get models from a specific provider
 */
router.get('/models/:provider', (req, res) => {
  try {
    const { provider } = req.params;
    const allModels = getAvailableOpenRouterModels();
    const providerModels = allModels.filter(model =>
      model.provider.toLowerCase() === provider.toLowerCase()
    );

    if (providerModels.length === 0) {
      return res.status(404).json({
        error: `No models found for provider: ${provider}`,
        available_providers: [...new Set(allModels.map(m => m.provider))]
      });
    }

    res.json({
      provider: provider,
      models: providerModels,
      total: providerModels.length,
      recommended: providerModels.find(m => m.cost_tier === 'low')?.id || providerModels[0].id
    });
  } catch (error) {
    console.error('Error fetching provider models:', error);
    res.status(500).json({
      error: 'Failed to fetch provider models',
      details: error.message
    });
  }
});

export default router; 