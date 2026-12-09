import express from 'express';
import {
    getAvailableGeminiModels,
    validateGeminiApiKey
} from '../services/geminiService.js';
import { createProcessChartHandler } from '../controllers/processChartController.js';
import { requireAdmin } from '../middleware/authMiddleware.js';

const router = express.Router();

/**
 * POST /api/gemini/process-chart
 */
router.post('/process-chart', createProcessChartHandler({
    fixedService: 'gemini',
    includeSuggestions: true,
    preserveModificationConfig: true
}));

/**
 * GET /api/gemini/models
 */
router.get('/models', (req, res) => {
    try {
        const models = getAvailableGeminiModels();
        res.json({ models, total: models.length, recommended: 'gemini-3.5-flash-lite' });
    } catch (error) {
        res.status(500).json({ error: 'Failed to fetch models', details: error.message });
    }
});

/**
 * GET /api/gemini/validate
 */
router.get('/validate', requireAdmin, async (req, res) => {
    try {
        if (!process.env.GEMINI_API_KEY) {
            return res.status(400).json({ valid: false, error: 'Gemini API key not configured' });
        }
        const isValid = await validateGeminiApiKey();
        isValid
            ? res.json({ valid: true, message: 'Gemini API key is valid' })
            : res.status(401).json({ valid: false, error: 'Gemini API key is invalid' });
    } catch (error) {
        res.status(500).json({ valid: false, error: 'Validation failed', details: error.message });
    }
});

/**
 * GET /api/gemini/status
 */
router.get('/status', (req, res) => {
    res.json({
        service: 'gemini',
        status: process.env.GEMINI_API_KEY ? 'configured' : 'not_configured',
        api_key_configured: !!process.env.GEMINI_API_KEY,
        available_models: getAvailableGeminiModels().length,
        timestamp: new Date().toISOString()
    });
});

export default router;
