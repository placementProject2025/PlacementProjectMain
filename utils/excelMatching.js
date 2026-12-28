/**
 * Pure helpers for Excel shortlist matching and round result imports.
 * Shared across controllers and unit tests.
 */

function normalizeRegisterNumber(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "";
    // Avoid decimal suffix like "913123104001.0"
    return Math.trunc(value).toString();
  }
  const trimmed = String(value).trim();
  if (!trimmed) return "";
  // Strip trailing ".0" from numeric strings exported by Excel
  const cleaned = trimmed.replace(/\.0+$/, "").replace(/\s+/g, "");
  return cleaned;
}

function parseRoundResultValue(value) {
  if (typeof value === "boolean") return value;
  if (value === null || value === undefined) return null;
  const normalized = String(value).trim().toLowerCase();
  if (!normalized) return null;

  if (["selected", "pass", "passed", "cleared", "shortlisted", "yes", "true", "1"].includes(normalized)) {
    return true;
  }
  if (["rejected", "fail", "failed", "not selected", "no", "false", "0"].includes(normalized)) {
    return false;
  }
  return null;
}

function buildShortlistPreview({ rawRegisterNumbers = [], students = [], existingShortlistStudentIds = [] }) {
  const studentByReg = new Map();
  for (const s of students) {
    const regKey = normalizeRegisterNumber(s.studentRegisterNumber);
    if (regKey) studentByReg.set(regKey, s);
  }

  const existingSet = new Set(existingShortlistStudentIds.map((id) => String(id)));
  const seenRegs = new Set();

  const matched = [];
  const newlyShortlisted = [];
  const alreadyShortlisted = [];
  const duplicates = [];
  const unmatched = [];

  for (const raw of rawRegisterNumbers) {
    const reg = normalizeRegisterNumber(raw);
    if (!reg) {
      unmatched.push({ registerNumber: raw === null || raw === undefined ? "" : String(raw), reason: "Empty or invalid" });
      continue;
    }

    if (seenRegs.has(reg)) {
      duplicates.push(reg);
      continue;
    }
    seenRegs.add(reg);

    const student = studentByReg.get(reg);
    if (!student) {
      unmatched.push({ registerNumber: reg, reason: "Not found in selected batch" });
      continue;
    }

    const entry = {
      _id: String(student._id),
      studentRegisterNumber: reg,
      studentName: student.studentName,
    };
    matched.push(entry);

    if (existingSet.has(entry._id)) {
      alreadyShortlisted.push(entry);
    } else {
      newlyShortlisted.push(entry);
    }
  }

  const matchedIdSet = new Set(matched.map((m) => m._id));
  const existingMissing = students
    .filter((s) => existingSet.has(String(s._id)) && !matchedIdSet.has(String(s._id)))
    .map((s) => ({
      _id: String(s._id),
      studentRegisterNumber: normalizeRegisterNumber(s.studentRegisterNumber),
      studentName: s.studentName,
    }));

  return {
    totalUploaded: rawRegisterNumbers.length,
    matched,
    newlyShortlisted,
    alreadyShortlisted,
    duplicates,
    unmatched,
    existingMissing,
  };
}

function buildRoundResultPreview({
  rows = [],
  method = "explicit",
  roundKey,
  students = [],
  shortlists = [],
}) {
  const studentByReg = new Map();
  const studentById = new Map();
  for (const s of students) {
    const regKey = normalizeRegisterNumber(s.studentRegisterNumber);
    if (regKey) studentByReg.set(regKey, s);
    studentById.set(String(s._id), s);
  }

  const shortlistByStudentId = new Map();
  for (const entry of shortlists) {
    const sId = entry.studentId?._id ? String(entry.studentId._id) : String(entry.studentId || "");
    if (sId) shortlistByStudentId.set(sId, entry);
  }

  const getRoundVal = (entry, key) => {
    if (!entry || !entry.rounds) return undefined;
    if (entry.rounds instanceof Map) return entry.rounds.get(key);
    return entry.rounds[key];
  };

  const getRoundBool = (entry) => getRoundVal(entry, roundKey);

  const roundNum = Number(String(roundKey).replace("round", "")) || 1;
  const prevRoundKey = roundNum > 1 ? `round${roundNum - 1}` : null;

  const isEligibleForRound = (entry) => {
    if (!prevRoundKey) return true;
    return getRoundVal(entry, prevRoundKey) === true;
  };

  const seenMap = new Map(); // reg -> parsedResult
  const duplicates = [];
  const conflicts = [];
  const unmatched = [];
  const notShortlisted = [];
  const invalidResults = [];
  const unusualProgression = [];
  const matchedStudentIds = new Set();

  const changes = [];
  const unchanged = [];

  for (const row of rows) {
    const rawReg = row?.registerNumber;
    const reg = normalizeRegisterNumber(rawReg);
    if (!reg) {
      unmatched.push({ registerNumber: rawReg == null ? "" : String(rawReg), reason: "Empty or invalid" });
      continue;
    }

    const proposed =
      method === "selected_only" ? true : parseRoundResultValue(row?.result);

    if (proposed === null) {
      invalidResults.push({ registerNumber: reg, rawResult: row?.result ?? "" });
      continue;
    }

    if (seenMap.has(reg)) {
      const prevProposed = seenMap.get(reg);
      if (prevProposed !== proposed) {
        conflicts.push({ registerNumber: reg, firstResult: prevProposed, conflictingResult: proposed });
      } else {
        duplicates.push(reg);
      }
      continue;
    }
    seenMap.set(reg, proposed);

    const student = studentByReg.get(reg);
    if (!student) {
      unmatched.push({ registerNumber: reg, reason: "Not found in selected batch" });
      continue;
    }

    const sId = String(student._id);
    const shortlistEntry = shortlistByStudentId.get(sId);
    if (!shortlistEntry) {
      notShortlisted.push({
        _id: sId,
        studentRegisterNumber: reg,
        studentName: student.studentName,
      });
      continue;
    }

    matchedStudentIds.add(sId);

    // Flag students who did NOT clear the previous round for admin review instead of silently updating
    if (prevRoundKey && !isEligibleForRound(shortlistEntry)) {
      const prevStatus = getRoundVal(shortlistEntry, prevRoundKey);
      unusualProgression.push({
        studentId: sId,
        studentRegisterNumber: reg,
        studentName: student.studentName,
        previousRound: prevRoundKey,
        previousRoundStatus: prevStatus === true ? "selected" : prevStatus === false ? "rejected" : "pending",
        proposedResult: proposed ? "selected" : "rejected",
      });
      continue;
    }

    const existingVal = getRoundBool(shortlistEntry);
    const item = {
      studentId: sId,
      studentRegisterNumber: reg,
      studentName: student.studentName,
      existingResult: existingVal === true ? "selected" : existingVal === false ? "rejected" : "pending",
      proposedResult: proposed ? "selected" : "rejected",
      proposedBoolean: proposed,
    };

    if (existingVal === proposed) {
      unchanged.push(item);
    } else {
      changes.push(item);
    }
  }

  // Count eligible shortlisted students absent from a selected_only file (always left unchanged)
  let omittedCount = 0;
  if (method === "selected_only") {
    for (const [sId, entry] of shortlistByStudentId.entries()) {
      if (matchedStudentIds.has(sId)) continue;
      if (!isEligibleForRound(entry)) continue;
      omittedCount++;
    }
  }

  return {
    totalRows: rows.length,
    roundKey,
    method,
    changes,
    unchanged,
    unmatched,
    notShortlisted,
    invalidResults,
    unusualProgression,
    duplicates,
    conflicts,
    omittedCount,
    affectedCount: changes.length,
  };
}

module.exports = {
  normalizeRegisterNumber,
  parseRoundResultValue,
  buildShortlistPreview,
  buildRoundResultPreview,
};
