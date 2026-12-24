const express = require('express');
const router = express.Router();
const holidayController = require('../controllers/holidayController');
const { 
    authenticateToken, 
    requireAuth,
    requireRole 
} = require('../middlewares/authMiddleware');
const { validateRequest } = require('../middlewares/schemaValidator');
const {
    createHolidaySchema,
    updateHolidaySchema,
    deleteHolidaySchema
} = require('../validators/coreSchemas');

router.get('/', authenticateToken, requireAuth, (req, res, next) => holidayController.getHolidays(req, res, next));
router.post('/', authenticateToken, requireRole(['admin']), validateRequest(createHolidaySchema), (req, res, next) => holidayController.createHoliday(req, res, next));
router.put('/:id', authenticateToken, requireRole(['admin']), validateRequest(updateHolidaySchema), (req, res, next) => holidayController.updateHoliday(req, res, next));
router.delete('/:id', authenticateToken, requireRole(['admin']), validateRequest(deleteHolidaySchema), (req, res, next) => holidayController.deleteHoliday(req, res, next));

module.exports = router;
