import express from 'express';
import {
  getAvailableDeepSeekModels,
  validateDeepSeekApiKey
} from '../services/deepseekService.js';
import { createProcessChartHandler } from '../controllers/processChartController.js';
import { requireAdmin } from '../middleware/authMiddleware.js';

const router = express.Router();

/**
 * POST /api/deepseek/process-chart
 */
router.post('/process-chart', createProcessChartHandler({
  fixedService: 'deepseek',
  includeSuggestions: true,
  preserveModificationConfig: true
}));

/**
 * GET /api/deepseek/models
 */
router.get('/models', (req, res) => {
  try {
    const models = getAvailableDeepSeekModels();
    res.json({ models, total: models.length, recommended: 'deepseek-chat' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch models', details: error.message });
  }
});

/**
 * GET /api/deepseek/validate
 */
router.get('/validate', requireAdmin, async (req, res) => {
  try {
    if (!process.env.DEEPSEEK_API_KEY) {
      return res.status(400).json({ valid: false, error: 'DeepSeek API key not configured' });
    }
    const isValid = await validateDeepSeekApiKey();
    isValid
      ? res.json({ valid: true, message: 'DeepSeek API key is valid' })
      : res.status(401).json({ valid: false, error: 'DeepSeek API key is invalid' });
  } catch (error) {
    res.status(500).json({ valid: false, error: 'Validation failed', details: error.message });
  }
});

/**
 * GET /api/deepseek/status
 */
router.get('/status', (req, res) => {
  res.json({
    service: 'deepseek',
    status: process.env.DEEPSEEK_API_KEY ? 'configured' : 'not_configured',
    api_key_configured: !!process.env.DEEPSEEK_API_KEY,
    available_models: getAvailableDeepSeekModels().length,
    timestamp: new Date().toISOString()
  });
});

export default router;
