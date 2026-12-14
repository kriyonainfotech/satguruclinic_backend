const express = require('express');
const router = express.Router();
const dashboardController = require('../controllers/dashboardController');
const authMiddleware = require('../middleware/authMiddleware');

router.get('/superadmin', authMiddleware, dashboardController.getSuperadminDashboard);

router.get('/team-performance', authMiddleware, dashboardController.getTeamMemberPerformance);

router.get('/ideas', authMiddleware, dashboardController.getIdeas);
router.post('/ideas', authMiddleware, dashboardController.createIdea);

router.put('/ideas/:id', authMiddleware, dashboardController.updateIdea);
router.delete('/ideas/:id', authMiddleware, dashboardController.deleteIdea);

module.exports = router;
