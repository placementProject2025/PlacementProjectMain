const express = require("express");
const studentAuth = require("../middleware/studentAuth");
const {
    getProfile,
    getEnrolledCourses,
    getProgress,
    getAllCompaniesWithPlacements,
    getTechnicalProfiles,
    updateTechnicalProfiles,
    getTechnicalProfileAnalytics,
} = require("../controllers/studentPortalController");

const router = express.Router();

router.get("/profile", studentAuth, getProfile);
router.get("/courses", studentAuth, getEnrolledCourses);
router.get("/progress", studentAuth, getProgress);
router.get("/all-companies", studentAuth, getAllCompaniesWithPlacements);
router.get("/technical-profiles", studentAuth, getTechnicalProfiles);
router.put("/technical-profiles", studentAuth, updateTechnicalProfiles);
router.get("/technical-profiles/:platform", studentAuth, getTechnicalProfileAnalytics);

module.exports = router;
