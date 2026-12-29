const express = require('express');
const {
  uploadExcel,
  getStudentInformation,
  getStudentById,
  updateStudent,
  previewBulkStudentUpdate,
  applyBulkStudentUpdate,
  updateStudentTechnicalProfiles,
  getStudentTechnicalProfileAnalytics,
  getTechnicalProfilesOverview,
  refreshTechnicalProfilesOverview,
} = require('../controllers/StudentController');
const { requireAdmin } = require('../middleware/adminAuth');
const multer = require('multer');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage() });

router.post('/upload', requireAdmin, upload.single("excel"), uploadExcel);
router.get('/getStudentInfo', getStudentInformation);
router.post('/bulk-update-preview', requireAdmin, previewBulkStudentUpdate);
router.put('/bulk-update', requireAdmin, applyBulkStudentUpdate);
router.get('/technical-profiles-overview', requireAdmin, getTechnicalProfilesOverview);
router.post('/technical-profiles-refresh', requireAdmin, refreshTechnicalProfilesOverview);
router.put('/:id/technical-profiles', requireAdmin, updateStudentTechnicalProfiles);
router.get('/:id/technical-profiles/:platform', requireAdmin, getStudentTechnicalProfileAnalytics);
router.get('/:id', requireAdmin, getStudentById);
router.put('/:id', requireAdmin, updateStudent);

module.exports = router;
