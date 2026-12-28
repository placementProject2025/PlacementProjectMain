const express = require('express');
const router = express.Router();
const { requireAdmin } = require('../middleware/adminAuth');
const {
  addcompany,
  updatecompany,
  showAllcompanies,
  deletecompany,
} = require('../controllers/CompanyController');

router.post('/addcompany', requireAdmin, addcompany);
router.put('/updatecompany/:id', requireAdmin, updatecompany);
router.get('/showAllcompanies', showAllcompanies);
router.delete('/deletecompany/:id', requireAdmin, deletecompany);

module.exports = router;
