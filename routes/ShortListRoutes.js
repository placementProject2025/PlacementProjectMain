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
  getPlacedStudentsReport
} = require("../controllers/shortListController");

router.post("/addshortlist", requireAdmin, addShortlist);
router.put("/update-rounds", requireAdmin, updateRounds);
router.get("/getshortlist/:year/:companyId", getShortlisted);
router.get("/:id/companies", getSelectedCompanyIdsForStudent);
router.get("/:id/companies-rounds", getStudentCompaniesWithRounds);
router.get("/student-history/:studentId", requireAdmin, getStudentPlacementHistory);
router.delete("/deleteshortlist/:year/:companyId", requireAdmin, deleteShortlistStudent);
router.get("/final-selected-students/:year", getFinalSelectedCompaniesForStudentByYear);
router.get("/placed-students", getPlacedStudentsReport);

module.exports = router;
