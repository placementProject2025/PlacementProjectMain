const mongoose = require('mongoose');
const mongodbConnection = require('../config/db.js');
const CompanyModel = require('../models/Company.js');

const VALID_RECRUITMENT_TYPES = ["On Campus", "Off Campus"];

const getYear = (req) =>
  req.query.year || req.body?.year || req.app?.locals?.dbYear || req.headers["x-db-year"];

const normalizeRecruitmentType = (val) => {
  if (val === undefined) return { provided: false };
  if (val === null || String(val).trim() === "") return { provided: true, value: null };
  const trimmed = String(val).trim();
  if (!VALID_RECRUITMENT_TYPES.includes(trimmed)) {
    return {
      provided: true,
      error: `Invalid recruitmentType. Allowed values: ${VALID_RECRUITMENT_TYPES.join(", ")}`,
    };
  }
  return { provided: true, value: trimmed };
};

const normalizeCtc = (val) => {
  if (val === undefined) return { provided: false };
  if (val === null || String(val).trim() === "") return { provided: true, value: null };
  const raw = String(val).trim().replace(/\s*lpa$/i, "").trim();
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    return { provided: true, error: "CTC must be a valid non-negative number in LPA (e.g. 4.05, 6.5, 12)" };
  }
  return { provided: true, value: raw };
};

const normalizeOptionalText = (val) => {
  if (val === undefined) return { provided: false };
  if (val === null || String(val).trim() === "") return { provided: true, value: null };
  return { provided: true, value: String(val).trim() };
};

const validateNumericField = (val, label, { min = 0, max = 100, required = false } = {}) => {
  if (val === undefined) return { provided: false };
  if (val === null || String(val).trim() === "") {
    if (required) return { provided: true, error: `${label} is required` };
    return { provided: true, value: null };
  }
  const num = Number(val);
  if (!Number.isFinite(num) || num < min || num > max) {
    return { provided: true, error: `${label} must be a number between ${min} and ${max}` };
  }
  return { provided: true, value: num };
};

const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const addcompany = async (req, res) => {
  try {
    const year = getYear(req);
    if (!year) return res.status(400).json({ error: "Year is required" });

    const payload = { ...req.body };

    const recType = normalizeRecruitmentType(payload.recruitmentType);
    if (recType.error) return res.status(400).json({ error: recType.error });
    payload.recruitmentType = recType.provided && recType.value ? recType.value : "On Campus";

    const ctcCheck = normalizeCtc(payload.ctc);
    if (ctcCheck.error) return res.status(400).json({ error: ctcCheck.error });
    payload.ctc = ctcCheck.provided ? ctcCheck.value : null;

    const locCheck = normalizeOptionalText(payload.jobLocation);
    payload.jobLocation = locCheck.provided ? locCheck.value : null;

    for (const [key, label, opts] of [
      ["tenth", "10th percentage", { min: 0, max: 100, required: true }],
      ["twelfth", "12th percentage", { min: 0, max: 100 }],
      ["diploma", "Diploma percentage", { min: 0, max: 100 }],
      ["cgpa", "CGPA", { min: 0, max: 100, required: true }],
      ["rounds", "Rounds", { min: 0, max: 10, required: true }],
    ]) {
      const check = validateNumericField(payload[key], label, opts);
      if (check.error) return res.status(400).json({ error: check.error });
      if (check.provided) payload[key] = check.value;
    }

    const conn = await mongodbConnection(year);
    const Company = conn.models.Company || conn.model('Company', CompanyModel.schema);

    if (payload.name && payload.position && payload.interviewDate) {
      const duplicate = await Company.findOne({
        name: { $regex: `^${escapeRegex(payload.name.trim())}$`, $options: "i" },
        position: { $regex: `^${escapeRegex(payload.position.trim())}$`, $options: "i" },
        interviewDate: String(payload.interviewDate).trim(),
      }).lean();
      if (duplicate) {
        return res.status(409).json({
          error: "A company record with the same name, position, and interview date already exists",
        });
      }
    }

    const newcompany = await Company.create(payload);
    res.json(newcompany);
  } catch (err) {
    console.error("Error adding company:", err);
    res.status(500).json({ error: "Failed to Insert data" });
  }
};

const updatecompany = async (req, res) => {
  try {
    const { id } = req.params;
    const year = getYear(req);
    if (!year) return res.status(400).json({ error: "Year is required" });
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: "Invalid ID format" });
    }

    const conn = await mongodbConnection(year);
    const Company = conn.models.Company || conn.model('Company', CompanyModel.schema);

    const existing = await Company.findById(id);
    if (!existing) return res.status(404).json({ error: "Company not found" });

    const body = req.body || {};

    const recType = normalizeRecruitmentType(body.recruitmentType);
    if (recType.error) return res.status(400).json({ error: recType.error });

    const ctcCheck = normalizeCtc(body.ctc);
    if (ctcCheck.error) return res.status(400).json({ error: ctcCheck.error });

    const locCheck = normalizeOptionalText(body.jobLocation);

    const numericChecks = {
      tenth: validateNumericField(body.tenth, "10th percentage", { min: 0, max: 100, required: true }),
      twelfth: validateNumericField(body.twelfth, "12th percentage", { min: 0, max: 100 }),
      diploma: validateNumericField(body.diploma, "Diploma percentage", { min: 0, max: 100 }),
      cgpa: validateNumericField(body.cgpa, "CGPA", { min: 0, max: 100, required: true }),
      rounds: validateNumericField(body.rounds, "Rounds", { min: 0, max: 10, required: true }),
    };
    for (const check of Object.values(numericChecks)) {
      if (check.error) return res.status(400).json({ error: check.error });
    }

    const nextName = body.name !== undefined ? String(body.name).trim() : existing.name;
    const nextPosition = body.position !== undefined ? String(body.position).trim() : existing.position;
    const nextInterviewDate =
      body.interviewDate !== undefined ? String(body.interviewDate).trim() : existing.interviewDate;

    if (!nextName) return res.status(400).json({ error: "Company name is required" });
    if (!nextPosition) return res.status(400).json({ error: "Position is required" });
    if (!nextInterviewDate) return res.status(400).json({ error: "Interview date is required" });

    const duplicate = await Company.findOne({
      _id: { $ne: existing._id },
      name: { $regex: `^${escapeRegex(nextName)}$`, $options: "i" },
      position: { $regex: `^${escapeRegex(nextPosition)}$`, $options: "i" },
      interviewDate: nextInterviewDate,
    }).lean();
    if (duplicate) {
      return res.status(409).json({
        error: "Another company record already exists with the same name, position, and interview date",
      });
    }

    existing.name = nextName;
    existing.position = nextPosition;
    existing.interviewDate = nextInterviewDate;

    if (body.description !== undefined) {
      const desc = String(body.description).trim();
      if (!desc) return res.status(400).json({ error: "Description is required" });
      existing.description = desc;
    }
    if (body.historyofArrears !== undefined) {
      existing.historyofArrears = String(body.historyofArrears);
    }
    if (body.currentArrears !== undefined) {
      existing.currentArrears = String(body.currentArrears);
    }
    if (recType.provided) existing.recruitmentType = recType.value;
    if (ctcCheck.provided) existing.ctc = ctcCheck.value;
    if (locCheck.provided) existing.jobLocation = locCheck.value;

    for (const [key, check] of Object.entries(numericChecks)) {
      if (check.provided) existing[key] = check.value;
    }

    await existing.save();
    res.status(200).json(existing);
  } catch (err) {
    console.error("Error updating company:", err);
    res.status(500).json({ error: "Failed to update company" });
  }
};

const showAllcompanies = async (req, res) => {
  try {
    const year = getYear(req);
    if (!year) return res.status(400).json({ error: "Year is required" });
    const conn = await mongodbConnection(year);
    const Company = conn.models.Company || conn.model('Company', CompanyModel.schema);
    const companies = await Company.find();
    res.json(companies);
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch data" });
  }
};

const deletecompany = async (req, res) => {
  try {
    const { id } = req.params;
    const year = getYear(req);
    const conn = await mongodbConnection(year);
    const Company = conn.models.Company || conn.model('Company', CompanyModel.schema);
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid ID format' });
    }
    const deleted = await Company.findByIdAndDelete(id);

    if (!deleted) {
      return res.status(404).json({ message: 'Company not found' });
    }

    res.status(200).json({ message: 'Company deleted successfully' });
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err });
  }
};

module.exports = {
  addcompany,
  updatecompany,
  showAllcompanies,
  deletecompany,
  normalizeRecruitmentType,
  normalizeCtc,
  VALID_RECRUITMENT_TYPES,
};
