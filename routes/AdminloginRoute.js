const express = require('express');
const adminLogin = require("../controllers/AdminloginController.js");
const { requireAdmin } = require("../middleware/adminAuth");
const { getBatchesOverview, deleteBatch } = require("../controllers/batchController");
const { handleAdminChat } = require("../controllers/adminChatController");

const router = express.Router();

router.post("/login", adminLogin);
router.get("/batches-overview", requireAdmin, getBatchesOverview);
router.delete("/batches/:year", requireAdmin, deleteBatch);
router.post("/chat", requireAdmin, handleAdminChat);

module.exports = router;
