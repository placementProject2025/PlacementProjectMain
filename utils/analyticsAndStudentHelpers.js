const { normalizeRegisterNumber } = require("./excelMatching");
const { validateTechnicalProfileLink } = require("./technicalProfiles");

/**
 * Parses a CTC value into a valid non-negative finite number (LPA),
 * or returns null when missing/empty/invalid. Never treats missing as 0.
 */
function parseNumericCtc(value) {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim().replace(/\s*lpa$/i, "").trim();
  if (!raw) return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return null;
  return num;
}

function computeCtcMetrics(values = []) {
  const valid = values.filter((v) => typeof v === "number" && Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (valid.length === 0) {
    return {
      recordedCount: 0,
      highest: null,
      lowest: null,
      average: null,
      median: null,
      bands: [],
    };
  }

  const sum = valid.reduce((acc, n) => acc + n, 0);
  const mid = Math.floor(valid.length / 2);
  const median =
    valid.length % 2 === 1 ? valid[mid] : Number(((valid[mid - 1] + valid[mid]) / 2).toFixed(2));

  const bandDefs = [
    { label: "< 4 LPA", test: (v) => v < 4 },
    { label: "4 – 6 LPA", test: (v) => v >= 4 && v < 6 },
    { label: "6 – 10 LPA", test: (v) => v >= 6 && v < 10 },
    { label: "10+ LPA", test: (v) => v >= 10 },
  ];

  const bands = bandDefs.map((b) => ({
    label: b.label,
    count: valid.filter(b.test).length,
  }));

  return {
    recordedCount: valid.length,
    highest: valid[valid.length - 1],
    lowest: valid[0],
    average: Number((sum / valid.length).toFixed(2)),
    median,
    bands,
  };
}

function isPlacementInterested(student) {
  return String(student?.studentPlacementInterest || "").trim().toLowerCase() === "yes";
}

function computeAnalyticsSummary({ students = [], companies = [], shortlists = [], finalSelections = [] }) {
  const studentById = new Map();
  let placementInterested = 0;
  let notInterested = 0;

  for (const s of students) {
    const id = String(s._id);
    studentById.set(id, s);
    if (isPlacementInterested(s)) {
      placementInterested++;
    } else {
      notInterested++;
    }
  }

  const companyById = new Map();
  let onCampusCompanies = 0;
  let offCampusCompanies = 0;
  const companyCtcValues = [];

  for (const c of companies) {
    const id = String(c._id);
    companyById.set(id, c);
    if (c.recruitmentType === "Off Campus") {
      offCampusCompanies++;
    } else {
      onCampusCompanies++;
    }
    const ctcNum = parseNumericCtc(c.ctc);
    if (ctcNum !== null) companyCtcValues.push(ctcNum);
  }

  // Deduplicate selected offers by (studentId, companyId, roleId)
  const seenOfferKeys = new Set();
  const offersByStudent = new Map();
  const outcomeCounts = {};
  const onCampusStudents = new Set();
  const offCampusStudents = new Set();
  let onCampusOffers = 0;
  let offCampusOffers = 0;

  for (const entry of shortlists) {
    if (!(entry && (entry.finalResult === true || entry.finalResult === "Selected"))) continue;
    const sId = entry.studentId?._id ? String(entry.studentId._id) : String(entry.studentId || "");
    const cId = entry.companyId?._id ? String(entry.companyId._id) : String(entry.companyId || "");
    if (!sId || !cId || !companyById.has(cId)) continue;

    const rId = entry.roleId ? String(entry.roleId) : "legacy";
    const offerKey = `${sId}::${cId}::${rId}`;
    if (seenOfferKeys.has(offerKey)) continue;
    seenOfferKeys.add(offerKey);

    offersByStudent.set(sId, (offersByStudent.get(sId) || 0) + 1);

    const outcome = String(entry.studentRole || "").trim() || "Unspecified";
    outcomeCounts[outcome] = (outcomeCounts[outcome] || 0) + 1;

    const comp = companyById.get(cId);
    if (comp.recruitmentType === "Off Campus") {
      offCampusOffers++;
      offCampusStudents.add(sId);
    } else {
      onCampusOffers++;
      onCampusStudents.add(sId);
    }
  }

  // Unique placed student IDs from qualifying shortlisted selections
  const placedStudentIds = Array.from(offersByStudent.keys());
  const uniquePlacedCount = placedStudentIds.length;
  const totalOffers = seenOfferKeys.size;
  const multiOfferStudentsCount = Array.from(offersByStudent.values()).filter((cnt) => cnt > 1).length;

  // Placement percentage: numerator & denominator both scoped to placement-interested population
  const placedInterestedCount = placedStudentIds.filter((id) => {
    const s = studentById.get(id);
    return s ? isPlacementInterested(s) : false;
  }).length;
  const unplacedInterestedCount = Math.max(0, placementInterested - placedInterestedCount);
  const placementPercentage =
    placementInterested > 0
      ? Number(((placedInterestedCount / placementInterested) * 100).toFixed(2))
      : 0;

  // Student Selected Offer CTC stats (from FinalSelected -> Company.ctc)
  const studentSelectedCtcValues = [];
  for (const fs of finalSelections) {
    const cId = fs.companyId?._id ? String(fs.companyId._id) : String(fs.companyId || "");
    const comp = companyById.get(cId);
    const ctcNum = parseNumericCtc(comp?.ctc);
    if (ctcNum !== null) studentSelectedCtcValues.push(ctcNum);
  }

  return {
    overall: {
      totalStudents: students.length,
      placementInterested,
      notInterested,
      totalCompanies: companies.length,
      uniquePlacedCount,
      placedInterestedCount,
      unplacedInterestedCount,
      totalOffers,
      multiOfferStudentsCount,
      placementPercentage,
    },
    outcomes: Object.entries(outcomeCounts)
      .map(([label, count]) => ({ label, count }))
      .sort((a, b) => b.count - a.count),
    recruitmentTypes: {
      onCampus: {
        companies: onCampusCompanies,
        offers: onCampusOffers,
        uniquePlaced: onCampusStudents.size,
      },
      offCampus: {
        companies: offCampusCompanies,
        offers: offCampusOffers,
        uniquePlaced: offCampusStudents.size,
      },
    },
    ctc: {
      companyLevel: computeCtcMetrics(companyCtcValues),
      studentSelectedLevel: computeCtcMetrics(studentSelectedCtcValues),
    },
    placedStudentIds,
  };
}

// Supported bulk student update fields & validators
const BULK_FIELD_SPECS = {
  studentName: { label: "Student Name", type: "string" },
  studentEmailID: { label: "Email", type: "email" },
  studentMobileNumber: { label: "Mobile Number", type: "mobile" },
  studentTenthPercentage: { label: "10th %", type: "percentage" },
  studentTwelthPercentage: { label: "12th %", type: "percentageString" },
  studentDiploma: { label: "Diploma %", type: "percentageString" },
  studentUGCGPA: { label: "UG CGPA", type: "cgpa" },
  studentCurrentArrears: { label: "Current Arrears", type: "nonNegInt" },
  studentHistoryOfArrears: { label: "History of Arrears", type: "nonNegInt" },
  studentPlacementInterest: { label: "Placement Interest", type: "interest" },
  "technicalProfiles.leetcode": { label: "LeetCode Profile", type: "leetcodeUrl" },
  "technicalProfiles.github": { label: "GitHub Profile", type: "githubUrl" },
};

const getNestedValue = (obj, path) =>
  String(path)
    .split(".")
    .reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);

function validateStudentFieldValue(field, rawValue) {
  const spec = BULK_FIELD_SPECS[field];
  if (!spec) return { error: `Unsupported field: ${field}` };

  // Treat null/undefined/empty string as blank (preserve existing value)
  if (rawValue === null || rawValue === undefined || String(rawValue).trim() === "") {
    return { skip: true };
  }

  if (spec.type === "string") {
    return { value: String(rawValue).trim() };
  }

  if (spec.type === "email") {
    const email = String(rawValue).trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return { error: `Invalid email "${email}"` };
    }
    return { value: email };
  }

  if (spec.type === "mobile") {
    const digits = String(rawValue).trim().replace(/\.0+$/, "").replace(/\s+/g, "");
    const num = Number(digits);
    if (!/^\d{7,15}$/.test(digits) || !Number.isFinite(num)) {
      return { error: `Invalid mobile number "${rawValue}"` };
    }
    return { value: num };
  }

  if (spec.type === "percentage") {
    const num = Number(rawValue);
    if (!Number.isFinite(num) || num < 0 || num > 100) {
      return { error: `${spec.label} must be between 0 and 100` };
    }
    return { value: num };
  }

  if (spec.type === "percentageString") {
    const trimmed = String(rawValue).trim();
    if (/^(na|n\/a|-)$/i.test(trimmed)) return { value: trimmed };
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < 0 || num > 100) {
      return { error: `${spec.label} must be between 0 and 100` };
    }
    return { value: String(num) };
  }

  if (spec.type === "cgpa") {
    const num = Number(rawValue);
    if (!Number.isFinite(num) || num < 0 || num > 10) {
      return { error: `UG CGPA must be between 0 and 10` };
    }
    return { value: Number(num.toFixed(2)) };
  }

  if (spec.type === "nonNegInt") {
    const num = Number(rawValue);
    if (!Number.isFinite(num) || !Number.isInteger(num) || num < 0) {
      return { error: `${spec.label} must be a non-negative integer` };
    }
    return { value: num };
  }

  if (spec.type === "interest") {
    const norm = String(rawValue).trim().toLowerCase();
    if (norm === "yes") return { value: "Yes" };
    if (norm === "no") return { value: "No" };
    return { error: `Placement Interest must be "Yes" or "No"` };
  }

  if (spec.type === "leetcodeUrl" || spec.type === "githubUrl") {
    const trimmed = String(rawValue).trim();
    if (/^(-|—|–|na|n\/a|nil|none|null|not\s*available|not\s*linked)$/i.test(trimmed)) {
      return { skip: true };
    }
    const platform = spec.type === "leetcodeUrl" ? "leetcode" : "github";
    const parsed = validateTechnicalProfileLink(platform, trimmed);
    if (!parsed.valid) {
      return { warning: parsed.error || `Invalid ${spec.label}` };
    }
    return { value: parsed.url };
  }

  return { error: `Unsupported field type for ${field}` };
}

function buildBulkStudentUpdatePreview({ rows = [], students = [] }) {
  const studentByReg = new Map();
  for (const s of students) {
    const reg = normalizeRegisterNumber(s.studentRegisterNumber);
    if (reg) studentByReg.set(reg, s);
  }

  const seenRows = new Map(); // reg -> normalized updates map
  const duplicates = [];
  const conflicts = [];
  const unmatched = [];
  const invalidEntries = [];
  const warnings = [];
  const studentChanges = [];
  const unchanged = [];

  for (const row of rows) {
    const rawReg = row?.registerNumber;
    const reg = normalizeRegisterNumber(rawReg);
    if (!reg) {
      unmatched.push({ registerNumber: rawReg == null ? "" : String(rawReg), reason: "Empty or invalid" });
      continue;
    }

    const rawUpdates = row?.updates && typeof row.updates === "object" ? row.updates : {};
    const validatedUpdates = {};
    let rowHasInvalid = false;

    for (const [field, rawVal] of Object.entries(rawUpdates)) {
      if (!BULK_FIELD_SPECS[field]) continue;
      const check = validateStudentFieldValue(field, rawVal);
      if (check.skip) continue;
      if (check.warning) {
        const matchedStudent = studentByReg.get(reg);
        warnings.push({
          registerNumber: reg,
          studentName: matchedStudent?.studentName || "",
          field,
          label: BULK_FIELD_SPECS[field].label,
          rawValue: String(rawVal ?? "").trim(),
          warning: check.warning,
        });
        continue;
      }
      if (check.error) {
        invalidEntries.push({ registerNumber: reg, field, label: BULK_FIELD_SPECS[field].label, error: check.error });
        rowHasInvalid = true;
      } else {
        validatedUpdates[field] = check.value;
      }
    }

    if (rowHasInvalid) continue;

    if (seenRows.has(reg)) {
      const prev = seenRows.get(reg);
      const isSame = JSON.stringify(prev) === JSON.stringify(validatedUpdates);
      if (isSame) {
        duplicates.push(reg);
      } else {
        conflicts.push({ registerNumber: reg, firstUpdates: prev, conflictingUpdates: validatedUpdates });
      }
      continue;
    }
    seenRows.set(reg, validatedUpdates);

    const student = studentByReg.get(reg);
    if (!student) {
      unmatched.push({ registerNumber: reg, reason: "Not found in selected batch" });
      continue;
    }

    const fieldChanges = [];
    for (const [field, nextVal] of Object.entries(validatedUpdates)) {
      const prevVal = getNestedValue(student, field);
      const prevNorm = prevVal === undefined || prevVal === null ? "" : String(prevVal);
      const nextNorm = nextVal === undefined || nextVal === null ? "" : String(nextVal);
      if (prevNorm !== nextNorm) {
        fieldChanges.push({
          field,
          label: BULK_FIELD_SPECS[field].label,
          previousValue: prevVal ?? null,
          nextValue: nextVal,
        });
      }
    }

    if (fieldChanges.length > 0) {
      studentChanges.push({
        studentId: String(student._id),
        studentRegisterNumber: reg,
        studentName: student.studentName,
        updates: validatedUpdates,
        fieldChanges,
      });
    } else {
      unchanged.push({
        studentId: String(student._id),
        studentRegisterNumber: reg,
        studentName: student.studentName,
      });
    }
  }

  return {
    totalUploaded: rows.length,
    matchedCount: studentChanges.length + unchanged.length,
    changedStudentsCount: studentChanges.length,
    unchangedCount: unchanged.length,
    duplicates,
    conflicts,
    unmatched,
    invalidEntries,
    warnings,
    changes: studentChanges,
  };
}

module.exports = {
  parseNumericCtc,
  computeCtcMetrics,
  computeAnalyticsSummary,
  BULK_FIELD_SPECS,
  validateStudentFieldValue,
  buildBulkStudentUpdatePreview,
};
