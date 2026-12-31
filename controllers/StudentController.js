const XLSX = require("xlsx");
const mongoose = require("mongoose");
const mongodbConnection = require("../config/db");
const {
  validateStudentFieldValue,
  buildBulkStudentUpdatePreview,
  BULK_FIELD_SPECS,
} = require("../utils/analyticsAndStudentHelpers");
const studentModel = require("../models/Student");

const uploadExcel = async (req, res) => {
  try {
    const year = String(req.body.year || "").trim();
    console.log("Year:", year);

    if (!req.file || !/^\d{4}$/.test(year)) {
      return res.status(400).json({ error: "Valid 4-digit graduation year and Excel file are required." });
    }

    const workbook = XLSX.read(req.file.buffer, { type: "buffer" });
    if (!workbook.SheetNames || workbook.SheetNames.length === 0) {
      return res.status(400).json({ error: "Excel workbook contains no sheets." });
    }
    // Support both legacy 2-sheet workbooks (sheet index 1) and 1-sheet Student_Import_Template.xlsx
    let targetSheetName = workbook.SheetNames[0];
    if (workbook.SheetNames.length > 1) {
      const secondSheetRows = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[1]], { header: 1 });
      if (secondSheetRows.length > 1) targetSheetName = workbook.SheetNames[1];
    }
    const sheet = workbook.Sheets[targetSheetName];
    const rows = XLSX.utils.sheet_to_json(sheet, { header: 1 });

    const seenRegs = new Set();
    const docs = rows.slice(1).map((r) => {
      const dobStr = r[6]?.toString().trim();
      let dob = null;

      if (dobStr && (dobStr.includes(".") || dobStr.includes("-"))) {
        const separator = dobStr.includes(".") ? "." : "-";
        const [dd, mm, yyyy] = dobStr.split(separator);
        if (dd && mm && yyyy) {
          const parsedDate = new Date(`${yyyy}-${mm.padStart(2, "0")}-${dd.padStart(2, "0")}`);
          if (!isNaN(parsedDate)) {
            dob = parsedDate;
          }
        }
      }

      return {
        studentRegisterNumber: r[1] !== undefined && r[1] !== null ? Number(String(r[1]).trim()) : NaN,
        studentName: r[2] !== undefined && r[2] !== null ? String(r[2]).trim() : "",
        studentDegree: r[3] !== undefined && r[3] !== null ? String(r[3]).trim() : "",
        studentBranch: r[4] !== undefined && r[4] !== null ? String(r[4]).trim() : "",
        studentGender: r[5] !== undefined && r[5] !== null ? String(r[5]).trim() : "",
        studentDOB: dob,
        studentTenthPercentage: r[7],
        studentTwelthPercentage: r[8],
        studentDiploma: r[9],
        studentUGCGPA: r[10],
        studentCurrentArrears:
          (typeof r[11] === 'string' && r[11].toLowerCase() === 'na') ? 0 :
          (isNaN(r[11]) || r[11] === null || r[11] === undefined) ? 0 :
          Number(r[11]),
        studentMobileNumber: r[12] !== undefined && r[12] !== null ? Number(String(r[12]).trim()) : NaN,
        studentEmailID: r[13] !== undefined && r[13] !== null ? String(r[13]).trim() : "",
        studentCollegeName: r[14] !== undefined && r[14] !== null ? String(r[14]).trim() : "",
        studentGraduationYear: r[15] !== undefined && r[15] !== null ? Number(String(r[15]).trim()) : Number(year),
        studentHistoryOfArrears:
          (typeof r[16] === 'string' && r[16].toLowerCase() === 'na') ? 0 :
          (isNaN(r[16]) || r[16] === null || r[16] === undefined) ? 0 :
          Number(r[16]),
        studentPlacementInterest: r[17] !== undefined && r[17] !== null ? String(r[17]).trim() : "",
      };
    }).filter((d) => d && !Number.isNaN(d.studentRegisterNumber) && d.studentName);

    if (docs.length === 0) {
      return res.status(400).json({ error: "No valid student rows found in Excel file." });
    }

    // Detect duplicate register numbers inside the uploaded file before touching MongoDB
    const duplicateRegs = [];
    for (const d of docs) {
      const k = String(d.studentRegisterNumber);
      if (seenRegs.has(k)) duplicateRegs.push(k);
      else seenRegs.add(k);
    }
    if (duplicateRegs.length > 0) {
      return res.status(400).json({
        error: `Duplicate register numbers found in Excel file: ${[...new Set(duplicateRegs)].slice(0, 10).join(", ")}`,
      });
    }

    const conn = await mongodbConnection(year);
    const Student = studentModel(conn);
    const start = Date.now();

    const BATCH_SIZE = 50;
    let insertedDocs = [];
    for (let i = 0; i < docs.length; i += BATCH_SIZE) {
      const batch = docs.slice(i, i + BATCH_SIZE);
      const operations = batch.map(doc => ({ insertOne: { document: doc } }));
      insertedDocs = insertedDocs.concat(batch);
      await Student.bulkWrite(operations);
    }
    console.log("⏱️ Time taken:", (Date.now() - start) / 1000, "s");

    res.json({
      inserted: insertedDocs.length,
      students: insertedDocs
    });
  } catch (e) {
    console.error("❌ Upload Error:", e.message);
    res.status(500).json({ error: e.message || "Server error" });
  }
};

const getStudentInformation = async (req, res) => {
  try {
    const year = req.query.year || req.app.locals.dbYear;

    if (!year) {
      return res.status(400).json({ error: "❌ Missing graduation year" });
    }

    const conn = await mongodbConnection(year);
    const Student = studentModel(conn);

    const students = await Student.find({});
    res.status(200).json(students);
  } catch (error) {
    console.error("❌ Fetch error:", error.message);
    res.status(500).json({ error: "Server error" });
  }
};

const getStudentById = async (req, res) => {
  try {
    const year = req.query.year || req.app.locals.dbYear || req.headers["x-db-year"];
    const { id } = req.params;

    if (!year) return res.status(400).json({ error: "Missing graduation year" });
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: "Invalid student ID" });
    }

    const conn = await mongodbConnection(year);
    const Student = studentModel(conn);
    const student = await Student.findById(id).select("-__v").lean();

    if (!student) return res.status(404).json({ error: "Student not found" });
    res.status(200).json(student);
  } catch (error) {
    console.error("❌ Fetch student error:", error.message);
    res.status(500).json({ error: "Server error" });
  }
};

const updateStudent = async (req, res) => {
  try {
    const year = req.query.year || req.body?.year || req.app.locals.dbYear || req.headers["x-db-year"];
    const { id } = req.params;

    if (!year) return res.status(400).json({ error: "Missing graduation year" });
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: "Invalid student ID" });
    }

    const conn = await mongodbConnection(year);
    const Student = studentModel(conn);
    const existing = await Student.findById(id);
    if (!existing) return res.status(404).json({ error: "Student not found" });

    const allowedFields = Object.keys(BULK_FIELD_SPECS);
    const updates = {};

    for (const field of allowedFields) {
      if (req.body[field] === undefined) continue;
      const check = validateStudentFieldValue(field, req.body[field]);
      if (check.error) {
        return res.status(400).json({ error: check.error });
      }
      if (!check.skip) {
        updates[field] = check.value;
      } else if (field === "studentTwelthPercentage" || field === "studentDiploma") {
        updates[field] = "";
      }
    }

    for (const [field, value] of Object.entries(updates)) {
      existing[field] = value;
    }

    await existing.save();

    res.status(200).json(existing);
  } catch (error) {
    console.error("❌ Update student error:", error.message);
    res.status(500).json({ error: "Failed to update student" });
  }
};

const previewBulkStudentUpdate = async (req, res) => {
  try {
    const year = req.body?.year || req.query.year || req.app?.locals?.dbYear || req.headers["x-db-year"];
    const { rows } = req.body || {};
    if (!year) return res.status(400).json({ error: "Year is required" });
    if (!Array.isArray(rows)) return res.status(400).json({ error: "rows array is required" });

    const conn = await mongodbConnection(year);
    const Student = studentModel(conn);
    const students = await Student.find({}).select("-__v").lean();

    const preview = buildBulkStudentUpdatePreview({ rows, students });
    return res.status(200).json(preview);
  } catch (err) {
    console.error("❌ Bulk student preview error:", err.message);
    return res.status(500).json({ error: "Failed to preview student updates" });
  }
};

const applyBulkStudentUpdate = async (req, res) => {
  try {
    const year = req.body?.year || req.query.year || req.app?.locals?.dbYear || req.headers["x-db-year"];
    const { rows } = req.body || {};
    if (!year) return res.status(400).json({ error: "Year is required" });
    if (!Array.isArray(rows) || rows.length === 0) {
      return res.status(400).json({ error: "rows array is required" });
    }

    const conn = await mongodbConnection(year);
    const Student = studentModel(conn);
    const students = await Student.find({}).select("-__v").lean();

    const preview = buildBulkStudentUpdatePreview({ rows, students });
    if (preview.invalidEntries.length > 0 || preview.conflicts.length > 0) {
      return res.status(400).json({
        error: "Import contains invalid or conflicting entries. Fix them before applying.",
        invalidEntries: preview.invalidEntries,
        conflicts: preview.conflicts,
      });
    }

    if (preview.changes.length === 0) {
      return res.status(200).json({
        message: "No changes to apply",
        updatedCount: 0,
        unchangedCount: preview.unchangedCount,
      });
    }

    const bulkOps = preview.changes.map((item) => ({
      updateOne: {
        filter: { _id: new mongoose.Types.ObjectId(item.studentId) },
        update: { $set: item.updates },
      },
    }));

    const writeResult = await Student.bulkWrite(bulkOps, { ordered: false });

    return res.status(200).json({
      message: "Student records updated successfully",
      updatedCount: writeResult.modifiedCount || 0,
      matchedCount: writeResult.matchedCount || 0,
      unchangedCount: preview.unchangedCount,
      unmatchedCount: preview.unmatched.length,
    });
  } catch (err) {
    console.error("❌ Bulk student update error:", err.message);
    return res.status(500).json({ error: "Failed to apply bulk student updates" });
  }
};

const {
  ALLOWED_PLATFORMS,
  validateTechnicalProfilesPayload,
  getCachedAnalyticsSnapshot,
  fetchLeetCodeAnalytics,
  fetchGitHubAnalytics,
} = require("../utils/technicalProfiles");

const updateStudentTechnicalProfiles = async (req, res) => {
  try {
    const year = req.body?.year || req.query.year || req.app?.locals?.dbYear || req.headers["x-db-year"];
    const { id } = req.params;
    if (!year) return res.status(400).json({ error: "Year is required" });
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: "Invalid student ID" });
    }

    const validation = validateTechnicalProfilesPayload(req.body || {});
    if (!validation.valid) {
      return res.status(400).json({ error: "Invalid technical profile link(s)", errors: validation.errors });
    }

    const setObj = {};
    for (const [k, v] of Object.entries(validation.updates)) {
      setObj[`technicalProfiles.${k}`] = v;
    }

    const conn = await mongodbConnection(year);
    const Student = studentModel(conn);
    const updated = await Student.findByIdAndUpdate(
      id,
      { $set: setObj },
      { new: true, runValidators: true }
    ).select("studentRegisterNumber studentName technicalProfiles");

    if (!updated) return res.status(404).json({ error: "Student not found" });

    return res.status(200).json({
      message: "Technical profiles updated successfully",
      technicalProfiles: {
        leetcode: updated.technicalProfiles?.leetcode || "",
        github: updated.technicalProfiles?.github || "",
      },
    });
  } catch (err) {
    console.error("❌ Update student technical profiles error:", err.message);
    return res.status(500).json({ error: "Failed to update technical profiles" });
  }
};

const getStudentTechnicalProfileAnalytics = async (req, res) => {
  try {
    const year = req.query.year || req.app?.locals?.dbYear || req.headers["x-db-year"];
    const { id, platform } = req.params;
    const refresh = req.query.refresh === "true";

    if (!year) return res.status(400).json({ error: "Year is required" });
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: "Invalid student ID" });
    }
    if (!ALLOWED_PLATFORMS.includes(platform)) {
      return res.status(400).json({ error: "Unsupported platform. Only LeetCode and GitHub are supported." });
    }

    const conn = await mongodbConnection(year);
    const Student = studentModel(conn);
    const student = await Student.findById(id)
      .select("studentRegisterNumber studentGraduationYear technicalProfiles leetcodeAnalyticsCache githubAnalyticsCache")
      .lean();
    if (!student) return res.status(404).json({ error: "Student not found" });

    const profileUrl = student.technicalProfiles?.[platform] || "";
    const result =
      platform === "leetcode"
        ? await fetchLeetCodeAnalytics({
            profileUrl,
            registerNumber: student.studentRegisterNumber,
            graduationYear: student.studentGraduationYear || Number(year),
            refresh,
            persistentCache: student.leetcodeAnalyticsCache || null,
            onCacheSave: async (snapshot) => {
              await Student.findByIdAndUpdate(id, {
                $set: { leetcodeAnalyticsCache: snapshot },
              });
            },
          })
        : await fetchGitHubAnalytics({
            profileUrl,
            year: student.studentGraduationYear || Number(year),
            refresh,
            persistentCache: student.githubAnalyticsCache || null,
            onCacheSave: async (snapshot) => {
              await Student.findByIdAndUpdate(id, {
                $set: { githubAnalyticsCache: snapshot },
              });
            },
          });

    return res.status(200).json(result);
  } catch (err) {
    console.error("❌ Fetch student technical analytics error:", err.message);
    return res.status(500).json({ error: "Failed to fetch technical profile analytics" });
  }
};

const getTechnicalProfilesOverview = async (req, res) => {
  try {
    const year = req.query.year || req.app?.locals?.dbYear || req.headers["x-db-year"];
    if (!year) return res.status(400).json({ error: "Year is required" });

    const conn = await mongodbConnection(year);
    const Student = studentModel(conn);
    const students = await Student.find({})
      .select("studentRegisterNumber studentName studentGraduationYear technicalProfiles leetcodeAnalyticsCache githubAnalyticsCache")
      .sort({ studentRegisterNumber: 1 })
      .lean();

    let lcLinked = 0;
    let ghLinked = 0;
    let bothLinked = 0;
    let noneLinked = 0;

    let lcSolvedSum = 0;
    let lcSolvedCount = 0;
    let lcRatingSum = 0;
    let lcRatingCount = 0;
    let ghContribSum = 0;
    let ghContribCount = 0;

    const rows = students.map((stu) => {
      const lcUrl = stu.technicalProfiles?.leetcode || "";
      const ghUrl = stu.technicalProfiles?.github || "";
      const hasLc = Boolean(lcUrl);
      const hasGh = Boolean(ghUrl);

      if (hasLc) lcLinked += 1;
      if (hasGh) ghLinked += 1;
      if (hasLc && hasGh) bothLinked += 1;
      if (!hasLc && !hasGh) noneLinked += 1;

      const gradYear = stu.studentGraduationYear || Number(year);
      const lcCached = hasLc
        ? stu.leetcodeAnalyticsCache?.data ||
          getCachedAnalyticsSnapshot({
            platform: "leetcode",
            profileUrl: lcUrl,
            registerNumber: stu.studentRegisterNumber,
            year: gradYear,
          })
        : null;
      const ghCached = hasGh
        ? stu.githubAnalyticsCache?.data ||
          getCachedAnalyticsSnapshot({
            platform: "github",
            profileUrl: ghUrl,
            year: gradYear,
          })
        : null;

      if (typeof lcCached?.totalSolved === "number") {
        lcSolvedSum += lcCached.totalSolved;
        lcSolvedCount += 1;
      }
      if (typeof lcCached?.contest?.rating === "number") {
        lcRatingSum += lcCached.contest.rating;
        lcRatingCount += 1;
      }
      if (typeof ghCached?.contributions?.totalContributions === "number") {
        ghContribSum += ghCached.contributions.totalContributions;
        ghContribCount += 1;
      }

      return {
        _id: String(stu._id),
        studentRegisterNumber: stu.studentRegisterNumber,
        studentName: stu.studentName,
        leetcodeUrl: lcUrl,
        githubUrl: ghUrl,
        leetcode: lcCached
          ? {
              username: lcCached.username || "",
              totalSolved: lcCached.totalSolved ?? null,
              easySolved: lcCached.easySolved ?? null,
              mediumSolved: lcCached.mediumSolved ?? null,
              hardSolved: lcCached.hardSolved ?? null,
              contestRating: lcCached.contest?.rating ?? null,
              contestsAttended: lcCached.contest?.attendedCount ?? null,
              lastAcceptedIST: lcCached.consistency?.lastAcceptedIST || null,
              lastActivityDate: lcCached.consistency?.mostRecentActivityDate || null,
              lastFetchedIST: lcCached.lastFetchedIST || null,
            }
          : null,
        github: ghCached
          ? {
              username: ghCached.username || "",
              publicRepos: ghCached.publicRepos ?? null,
              contributions: ghCached.contributions?.totalContributions ?? null,
              lastPublicPushIST: ghCached.lastPublicPushIST || null,
              lastActivityDate: ghCached.contributions?.consistency?.mostRecentActivityDate || null,
              lastFetchedIST: ghCached.lastFetchedIST || null,
            }
          : null,
      };
    });

    return res.status(200).json({
      year: String(year),
      summary: {
        totalStudents: students.length,
        leetcodeLinked: lcLinked,
        githubLinked: ghLinked,
        bothLinked,
        noneLinked,
        totalLeetCodeSolved: lcSolvedCount > 0 ? lcSolvedSum : null,
        avgLeetCodeSolved: lcSolvedCount > 0 ? Number((lcSolvedSum / lcSolvedCount).toFixed(1)) : null,
        lcSolvedSampleCount: lcSolvedCount,
        avgContestRating: lcRatingCount > 0 ? Math.round(lcRatingSum / lcRatingCount) : null,
        lcRatingSampleCount: lcRatingCount,
        totalGitHubContributions: ghContribCount > 0 ? ghContribSum : null,
        ghContribSampleCount: ghContribCount,
      },
      students: rows,
    });
  } catch (err) {
    console.error("❌ Technical profiles overview error:", err.message);
    return res.status(500).json({ error: "Failed to load technical profiles overview" });
  }
};

const refreshTechnicalProfilesOverview = async (req, res) => {
  try {
    const year = req.query.year || req.body?.year || req.app?.locals?.dbYear || req.headers["x-db-year"];
    if (!year) return res.status(400).json({ error: "Year is required" });

    // Only force re-fetch of fresh (<6h) cached profiles when explicitly requested
    const force = req.query.force === "true" || req.body?.force === true;
    const CONCURRENCY = 6;

    const conn = await mongodbConnection(year);
    const Student = studentModel(conn);
    const students = await Student.find({})
      .select("studentRegisterNumber studentName studentGraduationYear technicalProfiles leetcodeAnalyticsCache githubAnalyticsCache")
      .sort({ studentRegisterNumber: 1 })
      .lean();

    let refreshedCount = 0;
    let cachedCount = 0;
    let failedCount = 0;

    const processStudent = async (stu) => {
      const gradYear = stu.studentGraduationYear || Number(year);
      const lcUrl = stu.technicalProfiles?.leetcode || "";
      const ghUrl = stu.technicalProfiles?.github || "";

      const tasks = [];

      if (lcUrl) {
        tasks.push(
          fetchLeetCodeAnalytics({
            profileUrl: lcUrl,
            registerNumber: stu.studentRegisterNumber,
            graduationYear: gradYear,
            refresh: force,
            persistentCache: stu.leetcodeAnalyticsCache || null,
            onCacheSave: async (snapshot) => {
              await Student.findByIdAndUpdate(stu._id, {
                $set: { leetcodeAnalyticsCache: snapshot },
              });
            },
          })
            .then((result) => {
              if (result?.cached) cachedCount += 1;
              else if (result?.liveAnalyticsAvailable) refreshedCount += 1;
              else failedCount += 1;
            })
            .catch(() => {
              failedCount += 1;
            })
        );
      }

      if (ghUrl) {
        tasks.push(
          fetchGitHubAnalytics({
            profileUrl: ghUrl,
            year: gradYear,
            refresh: force,
            persistentCache: stu.githubAnalyticsCache || null,
            onCacheSave: async (snapshot) => {
              await Student.findByIdAndUpdate(stu._id, {
                $set: { githubAnalyticsCache: snapshot },
              });
            },
          })
            .then((result) => {
              if (result?.cached) cachedCount += 1;
              else if (result?.liveAnalyticsAvailable) refreshedCount += 1;
              else failedCount += 1;
            })
            .catch(() => {
              failedCount += 1;
            })
        );
      }

      if (tasks.length > 0) {
        await Promise.allSettled(tasks);
      }
    };

    // Bounded worker pool: up to CONCURRENCY students in parallel
    let nextIndex = 0;
    const workers = Array.from({ length: Math.min(CONCURRENCY, students.length) }, async () => {
      while (nextIndex < students.length) {
        const current = students[nextIndex];
        nextIndex += 1;
        await processStudent(current);
      }
    });
    await Promise.all(workers);

    // Re-read fresh overview snapshot from MongoDB/cache
    req.query.year = String(year);
    const originalJson = res.json.bind(res);
    res.json = (payload) =>
      originalJson({
        ...payload,
        refreshStats: { refreshedCount, cachedCount, failedCount },
      });
    return getTechnicalProfilesOverview(req, res);
  } catch (err) {
    console.error("❌ Refresh technical profiles overview error:", err.message);
    return res.status(500).json({ error: "Failed to refresh technical profiles" });
  }
};

module.exports = {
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
};
