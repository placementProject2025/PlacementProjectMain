const { MongoClient } = require("mongodb");
const mongodbConnection = require("../config/db");
const connectAdminDB = require("../config/admindb");
const AdminModel = require("../models/Admin");
const studentModel = require("../models/Student");
const companyModel = require("../models/Company");
const shortListModel = require("../models/ShortList");
const finalSelectedModel = require("../models/FinalSelected");
const { clearCacheForYear } = require("../utils/technicalProfiles");

const PROTECTED_DBS = new Set(["admin", "local", "config", "adminpass"]);
const MAX_DELETE_ATTEMPTS = 5;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const deleteAttempts = new Map(); // key -> { count, resetAt }

function isValidBatchYear(year) {
  return /^\d{4}$/.test(String(year || "").trim());
}

function checkRateLimit(key) {
  const now = Date.now();
  const entry = deleteAttempts.get(key);
  if (!entry || now > entry.resetAt) {
    return { blocked: false, remaining: MAX_DELETE_ATTEMPTS };
  }
  if (entry.count >= MAX_DELETE_ATTEMPTS) {
    return { blocked: true, retryAfterMs: entry.resetAt - now };
  }
  return { blocked: false, remaining: MAX_DELETE_ATTEMPTS - entry.count };
}

function recordFailedAttempt(key) {
  const now = Date.now();
  const entry = deleteAttempts.get(key);
  if (!entry || now > entry.resetAt) {
    deleteAttempts.set(key, { count: 1, resetAt: now + ATTEMPT_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

function clearAttempts(key) {
  deleteAttempts.delete(key);
}

async function listValidBatchYears() {
  const uri = process.env.URL;
  const mongoClient = new MongoClient(uri);
  try {
    await mongoClient.connect();
    const dbs = await mongoClient.db().admin().listDatabases();
    return dbs.databases
      .filter((db) => !PROTECTED_DBS.has(db.name))
      .filter((db) => /^batch-\d{4}$/.test(db.name))
      .map((db) => db.name.slice("batch-".length))
      .sort((a, b) => Number(b) - Number(a));
  } finally {
    await mongoClient.close();
  }
}

/**
 * GET /api/admin/batches-overview
 * Returns compact cross-batch statistics using explicit batch years (never req.app.locals.dbYear).
 */
const getBatchesOverview = async (req, res) => {
  try {
    const years = await listValidBatchYears();

    let overallStudents = 0;
    let overallCompanies = 0;
    let overallPlaced = 0;

    const batches = [];
    for (const year of years) {
      try {
        const conn = await mongodbConnection(year);
        const Student = conn.models.Student || studentModel(conn);
        const Company = conn.models.Company || conn.model("Company", companyModel.schema);
        const ShortList = conn.models.shortList || conn.model("shortList", shortListModel.schema);
        const FinalSelected = conn.models.FinalSelected || conn.model("FinalSelected", finalSelectedModel.schema);

        const [
          totalStudents,
          placementInterested,
          totalCompanies,
          shortlistCount,
          finalSelectedCount,
          placedShortlists,
          finalSelections,
        ] = await Promise.all([
          Student.countDocuments(),
          Student.countDocuments({
            studentPlacementInterest: { $regex: /^yes$/i },
          }),
          Company.countDocuments(),
          ShortList.countDocuments(),
          FinalSelected.countDocuments(),
          ShortList.find({ finalResult: true }).select("studentId").lean(),
          FinalSelected.find({}).select("studentId").lean(),
        ]);

        const uniquePlacedIds = new Set();
        placedShortlists.forEach((s) => {
          if (s.studentId) uniquePlacedIds.add(String(s.studentId));
        });
        finalSelections.forEach((s) => {
          if (s.studentId) uniquePlacedIds.add(String(s.studentId));
        });
        const studentsPlaced = uniquePlacedIds.size;
        const placementPercentage =
          placementInterested > 0
            ? Number(((studentsPlaced / placementInterested) * 100).toFixed(1))
            : 0;

        overallStudents += totalStudents;
        overallCompanies += totalCompanies;
        overallPlaced += studentsPlaced;

        batches.push({
          name: `batch-${year}`,
          startYear: String(Number(year) - 4),
          endYear: String(year),
          available: true,
          totalStudents,
          totalCompanies,
          placementInterested,
          studentsPlaced,
          placementPercentage,
          shortlistCount,
          finalSelectedCount,
        });
      } catch (err) {
        console.error(`Error loading overview for batch-${year}:`, err.message);
        batches.push({
          name: `batch-${year}`,
          startYear: String(Number(year) - 4),
          endYear: String(year),
          available: false,
          totalStudents: null,
          totalCompanies: null,
          placementInterested: null,
          studentsPlaced: null,
          placementPercentage: null,
          shortlistCount: null,
          finalSelectedCount: null,
        });
      }
    }

    return res.status(200).json({
      summary: {
        totalBatches: batches.length,
        totalStudents: overallStudents,
        totalCompanies: overallCompanies,
        studentsPlaced: overallPlaced,
      },
      batches,
    });
  } catch (err) {
    console.error("Error in getBatchesOverview:", err.message);
    return res.status(500).json({ error: "Failed to load batches overview" });
  }
};

/**
 * DELETE /api/admin/batches/:year
 * Permanently deletes ONLY the explicitly specified batch-YYYY database after
 * server-side admin password verification and rate limiting.
 * Never reads req.app.locals.dbYear.
 */
const deleteBatch = async (req, res) => {
  try {
    const targetYear = String(req.params.year || "").trim();
    const { password } = req.body || {};

    if (!isValidBatchYear(targetYear)) {
      return res.status(400).json({ error: "Invalid batch graduation year. Must be 4 digits." });
    }

    const targetDbName = `batch-${targetYear}`;
    if (PROTECTED_DBS.has(targetDbName)) {
      return res.status(403).json({ error: "Protected system database cannot be deleted." });
    }

    if (!password || typeof password !== "string" || password.trim() === "") {
      return res.status(400).json({ error: "Admin password is required to confirm deletion." });
    }

    const rateKey = `${req.admin?.adminId || "admin"}:${req.ip || "local"}`;
    const rate = checkRateLimit(rateKey);
    if (rate.blocked) {
      return res.status(429).json({
        error: "Too many failed password attempts. Please try again in 15 minutes.",
      });
    }

    // Verify admin password server-side against adminpass.credentials
    const adminConnection = await connectAdminDB();
    const Admin =
      adminConnection.models.Admin ||
      adminConnection.model("Admin", AdminModel.schema, "credentials");
    const adminId = String(req.admin?.adminId || "").trim();
    const escapedId = adminId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

    const admin = await Admin.findOne({
      id: { $regex: `^${escapedId}$`, $options: "i" },
      password,
    });

    if (!admin) {
      recordFailedAttempt(rateKey);
      return res.status(401).json({ error: "Incorrect admin password. Batch was not deleted." });
    }

    // Confirm target batch actually exists before dropping
    const existingYears = await listValidBatchYears();
    if (!existingYears.includes(targetYear)) {
      return res.status(404).json({ error: `Batch database ${targetDbName} does not exist.` });
    }

    // Drop ONLY the explicitly verified batch-YYYY database
    const conn = await mongodbConnection(targetYear);
    if (conn.db.databaseName !== targetDbName) {
      return res.status(400).json({ error: "Resolved database name mismatch. Deletion aborted." });
    }

    await conn.db.dropDatabase();
    if (typeof mongodbConnection.closeBatchConnection === "function") {
      await mongodbConnection.closeBatchConnection(targetYear);
    }
    clearCacheForYear(targetYear);
    clearAttempts(rateKey);

    return res.status(200).json({
      message: `Batch ${Number(targetYear) - 4}–${targetYear} (${targetDbName}) deleted permanently.`,
      deletedBatch: targetDbName,
      deletedYear: targetYear,
    });
  } catch (err) {
    console.error("Error in deleteBatch:", err.message);
    return res.status(500).json({ error: "Failed to delete batch database." });
  }
};

module.exports = {
  getBatchesOverview,
  deleteBatch,
  isValidBatchYear,
  PROTECTED_DBS,
};
