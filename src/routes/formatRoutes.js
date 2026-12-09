import express from 'express';
import { requireAuth, requireAdmin } from '../middleware/authMiddleware.js';
import formatService from '../services/formatService.js';
import {
  sanitizeFormatSkeleton,
  validateCreateFormatBody,
  validateUpdateFormatBody,
  validateBulkCreateFormatsBody,
} from '../utils/formatValidation.js';

const router = express.Router();

// =============================================
// PUBLIC FORMAT ROUTES (official formats - no auth needed)
// =============================================

// Get all official formats (for gallery display - no auth required)
router.get('/formats/official', async (req, res) => {
  try {
    const formats = await formatService.getOfficialFormats();
    // Cache on Vercel Edge CDN for 1 hour, serve stale and refresh in background up to 24 hours
    res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
    res.json(formats);
  } catch (error) {
    console.error('Error fetching official formats:', error);
    res.status(500).json({ error: 'Failed to fetch formats' });
  }
});

// =============================================
// AUTHENTICATED FORMAT ROUTES
// =============================================

// Get only the user's own custom formats (non-official)
router.get('/formats/mine', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const formats = await formatService.getUserFormats(userId);
    res.json(formats);
  } catch (error) {
    console.error('Error fetching user formats:', error);
    res.status(500).json({ error: 'Failed to fetch user formats' });
  }
});

// Get all formats (official + user's own - requires auth)
router.get('/formats', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const formats = await formatService.getFormats(userId);
    res.json(formats);
  } catch (error) {
    console.error('Error fetching formats:', error);
    res.status(500).json({ error: 'Failed to fetch formats' });
  }
});

// Admin-only list of all private, public, and official blueprints.
router.get('/formats/admin', requireAuth, requireAdmin, async (req, res) => {
  try {
    const formats = await formatService.getAllFormatsForAdmin();
    res.setHeader('Cache-Control', 'private, no-store');
    res.json(formats);
  } catch (error) {
    console.error('Error fetching all formats for admin:', error);
    res.status(500).json({ error: 'Failed to fetch all formats' });
  }
});

// Get specific format by ID
router.get('/formats/:id', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;
    const format = await formatService.getFormatById(id, userId, req.user?.is_admin === true);
    res.json(format);
  } catch (error) {
    console.error('Error fetching format:', error);
    const status = error.statusCode || (error.message?.includes('not found') ? 404 : 500);
    res.status(status).json({ error: status === 404 ? 'Format not found' : 'Failed to fetch format' });
  }
});

// Create a new format blueprint
router.post('/formats', requireAuth, async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ error: 'User not authenticated' });
    }

    const validation = validateCreateFormatBody(req.body);
    if (!validation.ok) {
      return res.status(400).json({ error: validation.error });
    }

    const sanitizedPayload = {
      ...validation.data,
      skeleton: sanitizeFormatSkeleton(validation.data.skeleton),
    };

    const isAdmin = req.user?.is_admin === true;
    const format = await formatService.createFormat(userId, sanitizedPayload, isAdmin);
    res.status(201).json(format);
  } catch (error) {
    console.error('Error creating format:', error);
    res.status(500).json({
      error: 'Failed to create format',
      details: error.message
    });
  }
});

// Update a format blueprint
router.patch('/formats/:id', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;
    const validation = validateUpdateFormatBody(req.body);
    if (!validation.ok) {
      return res.status(400).json({ error: validation.error });
    }

    const sanitizedUpdates = {
      ...validation.data,
      ...(validation.data.skeleton !== undefined
        ? { skeleton: sanitizeFormatSkeleton(validation.data.skeleton) }
        : {}),
    };

    const format = await formatService.updateFormat(id, userId, sanitizedUpdates, req.user?.is_admin === true);
    res.json(format);
  } catch (error) {
    console.error('Error updating format:', error);
    const status =
      error.statusCode ||
      (error.message?.includes('access denied') || error.message?.includes('Access denied')
        ? 403
        : error.message?.includes('not found')
          ? 404
          : 500);
    res.status(status).json({ error: status === 500 ? 'Failed to update format' : error.message });
  }
});

// Delete a format blueprint
router.delete('/formats/:id', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ error: 'User not authenticated' });
    }

    await formatService.deleteFormat(id, userId, req.user?.is_admin === true);
    res.json({ success: true });
  } catch (error) {
    console.error('Error deleting format:', error);
    const statusCode = error.message?.includes('not found') ? 404 :
                        error.message?.includes('access denied') ? 403 : 500;
    res.status(statusCode).json({
      error: error.message || 'Failed to delete format'
    });
  }
});

// Toggle official status (admin only)
router.patch('/formats/:id/official', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { isOfficial } = req.body;

    if (typeof isOfficial !== 'boolean') {
      return res.status(400).json({ error: 'isOfficial must be a boolean' });
    }

    const format = await formatService.setFormatOfficial(id, isOfficial);
    res.json(format);
  } catch (error) {
    console.error('Error updating format official status:', error);
    res.status(500).json({ error: 'Failed to update format official status' });
  }
});

// Bulk create formats (for seeding - admin only)
router.post('/formats/bulk', requireAuth, requireAdmin, async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ error: 'User not authenticated' });
    }

    const validation = validateBulkCreateFormatsBody(req.body);
    if (!validation.ok) {
      return res.status(400).json({ error: validation.error });
    }

    const sanitizedFormats = validation.data.formats.map((f) => ({
      ...f,
      skeleton: sanitizeFormatSkeleton(f.skeleton),
    }));

    const created = await formatService.bulkCreateFormats(userId, sanitizedFormats);
    res.status(201).json({ success: true, count: created.length, formats: created });
  } catch (error) {
    console.error('Error bulk creating formats:', error);
    res.status(500).json({
      error: 'Failed to bulk create formats',
      details: error.message
    });
  }
});

export default router;
