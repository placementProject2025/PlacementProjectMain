const express = require('express');
const {
  uploadExcel,
  getStudentInformation,
  getStudentById,
  updateStudent,
} = require('../controllers/StudentController');
const { requireAdmin } = require('../middleware/adminAuth');
const multer = require('multer');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage() });

router.post('/upload', requireAdmin, upload.single("excel"), uploadExcel);
router.get('/getStudentInfo', getStudentInformation);
router.get('/:id', requireAdmin, getStudentById);
router.put('/:id', requireAdmin, updateStudent);

module.exports = router;
