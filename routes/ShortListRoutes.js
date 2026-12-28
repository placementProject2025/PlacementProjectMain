const express = require("express");
const router = express.Router();
const { requireAdmin } = require("../middleware/adminAuth");

const {
  updateRounds,
  getShortlisted,
  getSelectedCompanyIdsForStudent,
  getStudentCompaniesWithRounds,
  getStudentPlacementHistory,
  addShortlist,
  deleteShortlistStudent,
  getFinalSelectedCompaniesForStudentByYear,
  getPlacedStudentsReport,
  previewShortlistImport,
  previewRoundResultImport,
  bulkUpdateRoundResults,
  getAnalyticsSummary,
  getBatchExportData,
} = require("../controllers/shortListController");

router.post("/addshortlist", requireAdmin, addShortlist);
router.post("/import-preview", requireAdmin, previewShortlistImport);
router.post("/import-results-preview", requireAdmin, previewRoundResultImport);
router.put("/bulk-round-update", requireAdmin, bulkUpdateRoundResults);
router.put("/update-rounds", requireAdmin, updateRounds);
router.get("/getshortlist/:year/:companyId", getShortlisted);
router.get("/:id/companies", getSelectedCompanyIdsForStudent);
router.get("/:id/companies-rounds", getStudentCompaniesWithRounds);
router.get("/student-history/:studentId", requireAdmin, getStudentPlacementHistory);
router.delete("/deleteshortlist/:year/:companyId", requireAdmin, deleteShortlistStudent);
router.get("/final-selected-students/:year", getFinalSelectedCompaniesForStudentByYear);
router.get("/placed-students", getPlacedStudentsReport);
router.get("/analytics-summary", requireAdmin, getAnalyticsSummary);
router.get("/batch-export-data", requireAdmin, getBatchExportData);

module.exports = router;
