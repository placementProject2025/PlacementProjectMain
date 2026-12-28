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
    const year = req.body.year;
    console.log("Year:", year);

    if (!req.file || !year) {
      return res.status(400).send("❌ File or year missing");
    }
    req.app.locals.dbYear = year;

    const workbook = XLSX.read(req.file.buffer, { type: "buffer" });
    const sheet = workbook.Sheets[workbook.SheetNames[1]];
    const rows = XLSX.utils.sheet_to_json(sheet, { header: 1 });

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
        studentRegisterNumber: r[1],
        studentName: r[2],
        studentDegree: r[3],
        studentBranch: r[4],
        studentGender: r[5],
        studentDOB: dob,
        studentTenthPercentage: r[7],
        studentTwelthPercentage: r[8],
        studentDiploma: r[9],
        studentUGCGPA: r[10],
        studentCurrentArrears:
          (typeof r[11] === 'string' && r[11].toLowerCase() === 'na') ? 0 :
          (isNaN(r[11]) || r[11] === null || r[11] === undefined) ? 0 :
          Number(r[11]),
        studentMobileNumber: r[12],
        studentEmailID: r[13],
        studentCollegeName: r[14],
        studentGraduationYear: r[15],
        studentHistoryOfArrears:
          (typeof r[16] === 'string' && r[16].toLowerCase() === 'na') ? 0 :
          (isNaN(r[16]) || r[16] === null || r[16] === undefined) ? 0 :
          Number(r[16]),
        studentPlacementInterest: r[17],
      };
    }).filter((d) => d && d.studentRegisterNumber && d.studentName);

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
    res.status(500).send("Server error");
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

module.exports = {
  uploadExcel,
  getStudentInformation,
  getStudentById,
  updateStudent,
  previewBulkStudentUpdate,
  applyBulkStudentUpdate,
};
