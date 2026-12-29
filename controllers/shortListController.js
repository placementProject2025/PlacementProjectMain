const mongoose = require("mongoose");
const mongodbConnection = require("../config/db.js");
const shortListModel = require("../models/ShortList.js");
const studentModel = require("../models/Student.js");
const companyModel = require("../models/Company.js");
const finalSelectedModel = require("../models/FinalSelected.js");
const {
  buildShortlistPreview,
  buildRoundResultPreview,
} = require("../utils/excelMatching");
const { computeAnalyticsSummary } = require("../utils/analyticsAndStudentHelpers");
const { Types } = require("mongoose");

const makeOfferKey = (companyId, roleId) => `${companyId || ""}::${roleId || "legacy"}`;

/**
 * Derives received offers directly from authoritative ShortList records
 * using the same eligibility rule as the Selected Offer dropdown:
 * finalResult === true || finalResult === "Selected".
 * Excludes rejected companies and intermediate-round clears.
 * Includes all valid selected outcomes (Role Offered, Trainee, Internship, Incubation, etc.).
 * Deduplicates by (companyId, roleId).
 */
const isEligibleOffer = (entry) =>
  Boolean(entry && (entry.finalResult === true || entry.finalResult === "Selected"));

const deriveOffersFromShortlists = (shortlists = [], finalSelection = null) => {
  const finalCompanyId = finalSelection?.companyId?._id
    ? String(finalSelection.companyId._id)
    : finalSelection?.companyId
    ? String(finalSelection.companyId)
    : null;

  const offerMap = new Map();

  for (const entry of shortlists) {
    if (!isEligibleOffer(entry)) continue;
    const company = entry.companyId && typeof entry.companyId === "object" ? entry.companyId : null;
    const cId = company?._id ? String(company._id) : String(entry.companyId || "");
    if (!cId) continue;
    const rId = entry.roleId ? String(entry.roleId) : null;
    const key = makeOfferKey(cId, rId);
    if (offerMap.has(key)) continue;

    const matchedRole =
      rId && company && Array.isArray(company.roles)
        ? company.roles.find((r) => String(r._id) === rId)
        : null;

    offerMap.set(key, {
      _id: String(entry._id),
      companyId: cId,
      companyName: company?.name || null,
      roleId: rId,
      roleTitle: entry.roleTitle || matchedRole?.title || company?.position || null,
      ctc: entry.ctc || matchedRole?.ctc || company?.ctc || null,
      studentRole: entry.studentRole || null,
      isSelectedOffer: finalCompanyId === cId,
      updatedAt: entry.updatedAt || null,
    });
  }

  return Array.from(offerMap.values());
};

const toObjectIdOrNull = (val) => {
  if (!val) return null;
  if (!Types.ObjectId.isValid(val)) return undefined;
  return new Types.ObjectId(val);
};

const roundsToPlainObject = (rounds) => {
  if (!rounds) return {};
  if (rounds instanceof Map) return Object.fromEntries(rounds);
  if (typeof rounds === "object") return { ...rounds };
  return {};
};

const deriveShortlistStatus = (roundsObj, finalResult) => {
  if (finalResult === true) return "Selected";
  const values = Object.values(roundsObj || {});
  if (values.length === 0) return "Shortlisted";
  if (values.some((v) => v === false)) return "Not Selected";
  if (values.every((v) => v === true)) return "Selected";
  return "In Progress";
};

const resolveRoleInfo = (company, roleId, explicitRoleTitle, explicitCtc) => {
  const parsedRoleId = toObjectIdOrNull(roleId);
  if (parsedRoleId === undefined) {
    return { error: "Invalid roleId format" };
  }

  let roleTitle = explicitRoleTitle ? String(explicitRoleTitle).trim() : null;
  let ctc = explicitCtc ? String(explicitCtc).trim() : null;

  if (parsedRoleId && company && Array.isArray(company.roles)) {
    const matched = company.roles.find((r) => String(r._id) === String(parsedRoleId));
    if (matched) {
      if (!roleTitle) roleTitle = matched.title;
      if (!ctc && matched.ctc) ctc = matched.ctc;
    }
  }

  if (!roleTitle && company?.position) roleTitle = company.position;
  if (!ctc && company?.ctc) ctc = company.ctc;

  return { roleId: parsedRoleId, roleTitle, ctc };
};

const addShortlist = async (req, res) => {
  try {
    const year =
      req.body.year ||
      req.params.year ||
      req.query.year ||
      req.headers["x-db-year"] ||
      req.app.locals.dbYear;

    const { companyId, studentIds, roleId, roleTitle, ctc } = req.body;

    if (!companyId) {
      return res.status(400).json({ error: "companyId is required" });
    }
    if (!Array.isArray(studentIds) || studentIds.length === 0) {
      return res.status(400).json({ error: "studentIds array is required" });
    }

    const conn = await mongodbConnection(year);
    const ShortList = conn.models.shortList || conn.model("shortList", shortListModel.schema);
    const Company = conn.models.Company || conn.model("Company", companyModel.schema);

    const company = await Company.findById(new Types.ObjectId(companyId));
    if (!company) return res.status(404).json({ message: "Company not found" });

    const roleInfo = resolveRoleInfo(company, roleId, roleTitle, ctc);
    if (roleInfo.error) {
      return res.status(400).json({ error: roleInfo.error });
    }

    const bulkOps = studentIds.map((id) => {
      const filter = {
        studentId: new Types.ObjectId(id),
        companyId: new Types.ObjectId(companyId),
      };
      if (roleInfo.roleId) {
        filter.roleId = roleInfo.roleId;
      } else {
        filter.$or = [{ roleId: null }, { roleId: { $exists: false } }];
      }
      return {
        updateOne: {
          filter,
          update: {
            $setOnInsert: {
              studentId: new Types.ObjectId(id),
              companyId: new Types.ObjectId(companyId),
              roleId: roleInfo.roleId,
              roleTitle: roleInfo.roleTitle,
              ctc: roleInfo.ctc,
              shortlistStatus: "Shortlisted",
              rounds: {},
              finalResult: false,
            },
          },
          upsert: true,
        },
      };
    });

    if (bulkOps.length > 0) {
      await ShortList.bulkWrite(bulkOps, { ordered: false });
    }

    const Student = studentModel(conn);
    const shortListed = await ShortList.find({ companyId: new Types.ObjectId(companyId) })
      .populate({ path: "studentId", model: Student });

    res.status(200).json(shortListed);
  } catch (error) {
    console.error("Error in addShortlist:", error);
    res.status(500).json({
      error: process.env.NODE_ENV === "development" ? error.message : "Server error",
    });
  }
};

const updateRounds = async (req, res) => {
  try {
    const year =
      req.body?.year ||
      req.params.year ||
      req.query.year ||
      req.headers["x-db-year"] ||
      req.app.locals.dbYear;

    if (!year) {
      return res.status(400).json({ error: "Year is required" });
    }

    const updates = req.body.updates;
    if (!Array.isArray(updates)) {
      return res.status(400).json({ error: "updates array is required" });
    }

    const conn = await mongodbConnection(year);
    const ShortList = conn.models.shortList || conn.model("shortList", shortListModel.schema);
    let modifiedCount = 0;

    for (const update of updates) {
      const {
        studentId,
        companyId,
        roleId,
        roleTitle,
        ctc,
        rounds: newRounds,
        finalResult,
        studentRole,
      } = update;

      const parsedRoleId = toObjectIdOrNull(roleId);
      const query = {
        studentId: new mongoose.Types.ObjectId(studentId),
        companyId: new mongoose.Types.ObjectId(companyId),
      };
      if (parsedRoleId) {
        query.roleId = parsedRoleId;
      } else {
        query.$or = [{ roleId: null }, { roleId: { $exists: false } }];
      }

      const existing = await ShortList.findOne(query);

      if (existing) {
        if (newRounds) {
          for (const [roundKey, status] of Object.entries(newRounds)) {
            existing.rounds.set(roundKey, status);
          }
        }

        if (typeof finalResult === "boolean") {
          existing.finalResult = finalResult;
        }

        if (studentRole !== undefined) {
          existing.studentRole = studentRole || null;
        }

        if (roleTitle !== undefined) {
          existing.roleTitle = roleTitle || null;
        }
        if (ctc !== undefined) {
          existing.ctc = ctc || null;
        }

        existing.shortlistStatus = deriveShortlistStatus(
          roundsToPlainObject(existing.rounds),
          existing.finalResult
        );

        await existing.save();
        modifiedCount++;
      } else {
        const roundsMap = new Map(Object.entries(newRounds || {}));
        await ShortList.create({
          studentId,
          companyId,
          roleId: parsedRoleId || null,
          roleTitle: roleTitle || null,
          ctc: ctc || null,
          rounds: roundsMap,
          finalResult: !!finalResult,
          studentRole: studentRole || null,
          shortlistStatus: deriveShortlistStatus(newRounds || {}, !!finalResult),
        });
        modifiedCount++;
      }
    }

    res.status(200).json({ message: "Rounds updated successfully", modifiedCount });
  } catch (err) {
    console.error("🔥 Error updating rounds:", err);
    res.status(500).json({ error: "Internal server error" });
  }
};

const getShortlisted = async (req, res) => {
  try {
    const year =
      req.params.year ||
      req.query.year ||
      req.headers["x-db-year"] ||
      req.app.locals.dbYear;

    const { companyId } = req.params;
    const { roleId } = req.query;

    if (!companyId) {
      return res.status(400).json({ error: "companyId is required" });
    }

    const conn = await mongodbConnection(year);
    const ShortList = conn.models.shortList || conn.model("shortList", shortListModel.schema);
    const Student = studentModel(conn);

    const matchStage = { companyId: new mongoose.Types.ObjectId(companyId) };
    if (roleId && roleId !== "all") {
      if (roleId === "legacy") {
        matchStage.$or = [{ roleId: null }, { roleId: { $exists: false } }];
      } else if (Types.ObjectId.isValid(roleId)) {
        matchStage.roleId = new Types.ObjectId(roleId);
      }
    }

    const shortlisted = await ShortList.aggregate([
      { $match: matchStage },
      { $sort: { updatedAt: -1 } },
      {
        $group: {
          _id: {
            studentId: "$studentId",
            roleId: { $ifNull: ["$roleId", null] },
          },
          latest: { $first: "$$ROOT" },
        },
      },
      { $replaceRoot: { newRoot: "$latest" } },
    ]);

    await ShortList.populate(shortlisted, {
      path: "studentId",
      model: Student,
    });

    res.status(200).json(shortlisted);
  } catch (err) {
    console.error("Error fetching shortlisted students:", err);
    res.status(500).json({ error: "Server error" });
  }
};

const getSelectedCompanyIdsForStudent = async (req, res) => {
  try {
    const year =
      req.query.year ||
      req.params.year ||
      req.headers["x-db-year"] ||
      req.app.locals.dbYear;

    const studentId = req.params.id;

    if (!year || !studentId) {
      return res.status(400).json({ error: "Year and studentId are required" });
    }

    const conn = await mongodbConnection(year);
    const ShortList = conn.models.shortList || conn.model("shortList", shortListModel.schema);

    const selected = await ShortList.find({
      studentId,
      finalResult: true,
    }).select("companyId -_id");

    const companyIds = [...new Set(selected.map((entry) => entry.companyId.toString()))];

    res.status(200).json(companyIds);
  } catch (err) {
    console.error("Error fetching student company IDs:", err);
    res.status(500).json({ error: "Something went wrong" });
  }
};

const deleteShortlistStudent = async (req, res) => {
  try {
    const year =
      req.params.year ||
      req.query.year ||
      req.headers["x-db-year"] ||
      req.app.locals.dbYear;

    const companyId = req.params.companyId;

    if (!year || !companyId) {
      return res.status(400).json({ error: "Year and companyId are required" });
    }

    const conn = await mongodbConnection(year);
    const ShortList = conn.models.shortList || conn.model("shortList", shortListModel.schema);
    await ShortList.deleteMany({ companyId: new mongoose.Types.ObjectId(companyId) });

    res.status(200).json({ message: "success" });
    console.log(`Deleted shortlist docs for company ${companyId}`);
  } catch (err) {
    console.error("Error deleting shortlist:", err);
    res.status(500).json({ error: "Server error" });
  }
};

const getStudentCompaniesWithRounds = async (req, res) => {
  try {
    const year =
      req.app.locals.dbYear ||
      req.query.year ||
      req.params.year ||
      req.headers["x-db-year"];

    const studentId = req.params.id;
    if (!studentId) {
      return res.status(400).json({ error: "studentId is required" });
    }

    const conn = await mongodbConnection(year);
    const ShortList = conn.models.shortList || conn.model("shortList", shortListModel.schema);
    const Company = conn.models.Company || conn.model("Company", companyModel.schema);

    const companyColl = Company.collection.name;

    const agg = [
      { $match: { studentId: new mongoose.Types.ObjectId(studentId), companyId: { $ne: null } } },
      { $sort: { updatedAt: -1 } },
      {
        $group: {
          _id: {
            companyId: "$companyId",
            roleId: { $ifNull: ["$roleId", null] },
          },
          latest: { $first: "$$ROOT" },
        },
      },
      { $replaceRoot: { newRoot: "$latest" } },
      { $lookup: { from: companyColl, localField: "companyId", foreignField: "_id", as: "company" } },
      { $unwind: { path: "$company", preserveNullAndEmptyArrays: false } },
      {
        $project: {
          _id: 1,
          companyId: "$company._id",
          companyName: "$company.name",
          companyPosition: "$company.position",
          companyCtc: "$company.ctc",
          interviewDate: "$company.interviewDate",
          roleId: "$roleId",
          roleTitle: "$roleTitle",
          ctc: "$ctc",
          shortlistStatus: "$shortlistStatus",
          rounds: "$rounds",
          finalResult: "$finalResult",
          studentRole: "$studentRole",
          createdAt: "$createdAt",
          updatedAt: "$updatedAt",
        },
      },
    ];

    const records = await ShortList.aggregate(agg);

    const companies = records.map((r) => {
      const roundsObj = roundsToPlainObject(r.rounds);
      return {
        recordId: r._id ? r._id.toString() : null,
        companyId: r.companyId ? r.companyId.toString() : null,
        companyName: r.companyName || null,
        roleId: r.roleId ? r.roleId.toString() : null,
        roleTitle: r.roleTitle || r.companyPosition || null,
        ctc: r.ctc || r.companyCtc || null,
        interviewDate: r.interviewDate || null,
        rounds: roundsObj,
        finalResult: !!r.finalResult,
        studentRole: r.studentRole || null,
        shortlistStatus: r.shortlistStatus || deriveShortlistStatus(roundsObj, !!r.finalResult),
        createdAt: r.createdAt || null,
        updatedAt: r.updatedAt || null,
      };
    });

    return res.status(200).json({ studentId, companies });
  } catch (err) {
    console.error("Error in getStudentCompaniesWithRounds:", err);
    return res.status(500).json({ error: "Server error" });
  }
};

// Centralized complete student placement history (Admin)
const getStudentPlacementHistory = async (req, res) => {
  try {
    const year =
      req.query.year ||
      req.params.year ||
      req.headers["x-db-year"] ||
      req.app.locals.dbYear;
    const { studentId } = req.params;

    if (!year) return res.status(400).json({ error: "Year is required" });
    if (!Types.ObjectId.isValid(studentId)) {
      return res.status(400).json({ error: "Invalid studentId" });
    }

    const conn = await mongodbConnection(year);
    const Student = studentModel(conn);
    const ShortList = conn.models.shortList || conn.model("shortList", shortListModel.schema);
    const Company = conn.models.Company || conn.model("Company", companyModel.schema);
    const FinalSelected = conn.models.FinalSelected || conn.model("FinalSelected", finalSelectedModel.schema);

    const student = await Student.findById(studentId).select("-__v").lean();
    if (!student) return res.status(404).json({ error: "Student not found" });

    const [shortlists, finalSelection] = await Promise.all([
      ShortList.find({ studentId: new Types.ObjectId(studentId) })
        .populate({ path: "companyId", model: Company })
        .sort({ updatedAt: -1 })
        .lean(),
      FinalSelected.findOne({ studentId: new Types.ObjectId(studentId) })
        .populate({ path: "companyId", model: Company, select: "name position ctc" })
        .lean(),
    ]);

    const derivedOffers = deriveOffersFromShortlists(shortlists, finalSelection);
    const offerMap = new Map();
    derivedOffers.forEach((offer) => {
      offerMap.set(makeOfferKey(offer.companyId, offer.roleId), offer);
    });

    const history = shortlists
      .filter((entry) => entry.companyId)
      .map((entry) => {
        const company = entry.companyId;
        const cId = String(company._id);
        const rId = entry.roleId ? String(entry.roleId) : null;
        const matchedRole =
          rId && Array.isArray(company.roles)
            ? company.roles.find((r) => String(r._id) === rId)
            : null;
        const matchedOffer = offerMap.get(makeOfferKey(cId, rId)) || null;
        const roundsObj = roundsToPlainObject(entry.rounds);

        return {
          recordId: String(entry._id),
          companyId: cId,
          companyName: company.name,
          roleId: rId,
          roleTitle: entry.roleTitle || matchedRole?.title || company.position || null,
          ctc: entry.ctc || matchedRole?.ctc || company.ctc || null,
          totalRounds: matchedRole?.rounds ?? company.rounds ?? null,
          interviewDate: company.interviewDate || null,
          rounds: roundsObj,
          shortlistStatus: entry.shortlistStatus || deriveShortlistStatus(roundsObj, !!entry.finalResult),
          finalResult: !!entry.finalResult,
          studentRole: entry.studentRole || null,
          offer: matchedOffer,
          createdAt: entry.createdAt || null,
          updatedAt: entry.updatedAt || null,
        };
      });

    const uniqueCompanyIds = new Set(history.map((h) => h.companyId));

    const currentPlacementStatus =
      finalSelection || derivedOffers.length > 0
        ? "Selected"
        : history.length > 0
        ? "In Recruitment"
        : "Not Placed";

    return res.status(200).json({
      student,
      overview: {
        placementStatus: currentPlacementStatus,
        uniqueCompaniesCount: uniqueCompanyIds.size,
        totalRecordsCount: history.length,
        totalOffersCount: derivedOffers.length,
        finalSelection: finalSelection && finalSelection.companyId
          ? {
              companyId: String(finalSelection.companyId._id),
              companyName: finalSelection.companyId.name,
              studentRole: finalSelection.studentRole || null,
            }
          : null,
      },
      history,
      offers: derivedOffers,
    });
  } catch (err) {
    console.error("Error in getStudentPlacementHistory:", err);
    return res.status(500).json({ error: "Server error" });
  }
};

const getFinalSelectedCompaniesForStudentByYear = async (req, res) => {
  try {
    const year = req.params.year || req.query.year || req.app.locals.dbYear || req.headers["x-db-year"];

    if (!year) {
      return res.status(400).json({ error: "Year required in params" });
    }

    const conn = await mongodbConnection(year);
    const ShortList = conn.models.shortList || conn.model("shortList", shortListModel.schema);

    const agg = [
      { $match: { finalResult: true } },
      { $sort: { updatedAt: -1 } },
      {
        $group: {
          _id: { studentId: "$studentId", companyId: "$companyId" },
          latest: { $first: "$$ROOT" },
        },
      },
      { $replaceRoot: { newRoot: "$latest" } },
      {
        $project: {
          _id: 0,
          studentId: "$studentId",
          companyId: "$companyId",
        },
      },
    ];

    const records = await ShortList.aggregate(agg);

    const results = records.map((r) => ({
      studentId: r.studentId ? r.studentId.toString() : null,
      companyId: r.companyId ? r.companyId.toString() : null,
    }));

    return res.status(200).json({ results });
  } catch (err) {
    console.error("Error in getFinalSelectedCompaniesForStudentByYear:", err);
    return res.status(500).json({ error: "Server error" });
  }
};

const getPlacedStudentsReport = async (req, res) => {
  try {
    const year = req.query.year || req.params.year || req.headers["x-db-year"] || req.app.locals.dbYear;
    if (!year) return res.status(400).json({ error: "Year is required" });

    const conn = await mongodbConnection(year);
    const Student = studentModel(conn);

    conn.models.shortList || conn.model("shortList", shortListModel.schema);
    conn.models.Company || conn.model("Company", companyModel.schema);

    const report = await Student.aggregate([
      {
        $lookup: {
          from: "shortlists",
          let: { studentId: "$_id" },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ["$studentId", "$$studentId"] },
                    { $eq: ["$finalResult", true] },
                  ],
                },
              },
            },
            {
              $lookup: {
                from: "companies",
                localField: "companyId",
                foreignField: "_id",
                as: "companyInfo",
              },
            },
            { $unwind: "$companyInfo" },
            {
              $project: {
                _id: 0,
                companyName: "$companyInfo.name",
                role: "$studentRole",
              },
            },
          ],
          as: "placedCompanies",
        },
      },
      {
        $match: {
          placedCompanies: { $ne: [] },
        },
      },
      {
        $project: {
          _id: 0,
          studentName: 1,
          studentRegisterNumber: 1,
          placedCompanies: 1,
        },
      },
    ]);

    res.status(200).json(report);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server Error" });
  }
};

const previewShortlistImport = async (req, res) => {
  try {
    const year = req.body?.year || req.query.year || req.app?.locals?.dbYear || req.headers["x-db-year"];
    const { companyId, registerNumbers } = req.body || {};

    if (!year) return res.status(400).json({ error: "Year is required" });
    if (!Array.isArray(registerNumbers)) {
      return res.status(400).json({ error: "registerNumbers array is required" });
    }

    const conn = await mongodbConnection(year);
    const Student = studentModel(conn);
    const students = await Student.find({})
      .select("studentRegisterNumber studentName")
      .lean();

    let existingShortlistStudentIds = [];
    if (companyId) {
      if (!Types.ObjectId.isValid(companyId)) {
        return res.status(400).json({ error: "Invalid companyId" });
      }
      const ShortList = conn.models.shortList || conn.model("shortList", shortListModel.schema);
      const existing = await ShortList.find({ companyId: new Types.ObjectId(companyId) })
        .select("studentId")
        .lean();
      existingShortlistStudentIds = existing.map((e) => e.studentId);
    }

    const preview = buildShortlistPreview({
      rawRegisterNumbers: registerNumbers,
      students,
      existingShortlistStudentIds,
    });

    return res.status(200).json(preview);
  } catch (err) {
    console.error("Error in previewShortlistImport:", err);
    return res.status(500).json({ error: "Failed to preview shortlist import" });
  }
};

const previewRoundResultImport = async (req, res) => {
  try {
    const year = req.body?.year || req.query.year || req.app?.locals?.dbYear || req.headers["x-db-year"];
    const { companyId, roundKey, method, rows } = req.body || {};

    if (!year) return res.status(400).json({ error: "Year is required" });
    if (!companyId || !Types.ObjectId.isValid(companyId)) {
      return res.status(400).json({ error: "Valid companyId is required" });
    }
    if (!roundKey || !/^round\d+$/.test(String(roundKey))) {
      return res.status(400).json({ error: "Valid roundKey (e.g. round1) is required" });
    }
    if (!Array.isArray(rows)) {
      return res.status(400).json({ error: "rows array is required" });
    }
    const importMethod = method === "selected_only" ? "selected_only" : "explicit";

    const conn = await mongodbConnection(year);
    const Company = conn.models.Company || conn.model("Company", companyModel.schema);
    const company = await Company.findById(companyId).lean();
    if (!company) return res.status(404).json({ error: "Company not found" });

    const roundNum = Number(String(roundKey).replace("round", ""));
    if (roundNum < 1 || roundNum > (company.rounds || 0)) {
      return res.status(400).json({ error: `Round ${roundNum} does not exist for this company (max ${company.rounds})` });
    }

    const Student = studentModel(conn);
    const ShortList = conn.models.shortList || conn.model("shortList", shortListModel.schema);

    const [students, shortlists] = await Promise.all([
      Student.find({}).select("studentRegisterNumber studentName").lean(),
      ShortList.find({ companyId: new Types.ObjectId(companyId) }).lean(),
    ]);

    const preview = buildRoundResultPreview({
      rows,
      method: importMethod,
      roundKey: String(roundKey),
      students,
      shortlists,
    });

    return res.status(200).json(preview);
  } catch (err) {
    console.error("Error in previewRoundResultImport:", err);
    return res.status(500).json({ error: "Failed to preview round result import" });
  }
};

const bulkUpdateRoundResults = async (req, res) => {
  try {
    const year = req.body?.year || req.query.year || req.app?.locals?.dbYear || req.headers["x-db-year"];
    const { companyId, roundKey, studentIds, result, updates } = req.body || {};

    if (!year) return res.status(400).json({ error: "Year is required" });
    if (!companyId || !Types.ObjectId.isValid(companyId)) {
      return res.status(400).json({ error: "Valid companyId is required" });
    }
    if (!roundKey || !/^round\d+$/.test(String(roundKey))) {
      return res.status(400).json({ error: "Valid roundKey (e.g. round1) is required" });
    }

    const conn = await mongodbConnection(year);
    const Company = conn.models.Company || conn.model("Company", companyModel.schema);
    const company = await Company.findById(companyId).lean();
    if (!company) return res.status(404).json({ error: "Company not found" });

    const roundNum = Number(String(roundKey).replace("round", ""));
    if (roundNum < 1 || roundNum > (company.rounds || 0)) {
      return res.status(400).json({ error: `Round ${roundNum} does not exist for this company (max ${company.rounds})` });
    }

    const normalizedUpdates = Array.isArray(updates)
      ? updates
          .filter((u) => u && Types.ObjectId.isValid(u.studentId) && typeof u.result === "boolean")
          .map((u) => ({ studentId: new Types.ObjectId(u.studentId), result: u.result }))
      : Array.isArray(studentIds) && typeof result === "boolean"
      ? studentIds
          .filter((id) => Types.ObjectId.isValid(id))
          .map((id) => ({ studentId: new Types.ObjectId(id), result }))
      : [];

    if (normalizedUpdates.length === 0) {
      return res.status(400).json({ error: "No valid student updates provided" });
    }

    const ShortList = conn.models.shortList || conn.model("shortList", shortListModel.schema);
    const bulkOps = normalizedUpdates.map(({ studentId, result: roundBool }) => {
      const setFields = { [`rounds.${roundKey}`]: roundBool };
      // Clearing Round N implies clearing all preceding rounds (Round 1 .. Round N-1)
      if (roundBool === true && roundNum > 1) {
        for (let r = 1; r < roundNum; r += 1) {
          setFields[`rounds.round${r}`] = true;
        }
      }
      return {
        updateMany: {
          filter: {
            companyId: new Types.ObjectId(companyId),
            studentId,
          },
          update: {
            $set: setFields,
          },
        },
      };
    });

    const writeResult = await ShortList.bulkWrite(bulkOps, { ordered: false });

    return res.status(200).json({
      message: "Bulk round update applied successfully",
      companyId: String(companyId),
      roundKey: String(roundKey),
      requestedCount: normalizedUpdates.length,
      matchedCount: writeResult.matchedCount || 0,
      modifiedCount: writeResult.modifiedCount || 0,
    });
  } catch (err) {
    console.error("Error in bulkUpdateRoundResults:", err);
    return res.status(500).json({ error: "Failed to apply bulk round updates" });
  }
};

const getAnalyticsSummary = async (req, res) => {
  try {
    const year = req.query.year || req.app?.locals?.dbYear || req.headers["x-db-year"];
    if (!year) return res.status(400).json({ error: "Year is required" });

    const conn = await mongodbConnection(year);
    const Student = studentModel(conn);
    const Company = conn.models.Company || conn.model("Company", companyModel.schema);
    const ShortList = conn.models.shortList || conn.model("shortList", shortListModel.schema);
    const FinalSelected = conn.models.FinalSelected || conn.model("FinalSelected", finalSelectedModel.schema);

    const [students, companies, shortlists, finalSelections] = await Promise.all([
      Student.find({}).select("studentPlacementInterest").lean(),
      Company.find({}).select("name position ctc recruitmentType").lean(),
      ShortList.find({ finalResult: true })
        .select("studentId companyId roleId studentRole finalResult")
        .lean(),
      FinalSelected.find({}).select("studentId companyId").lean(),
    ]);

    const summary = computeAnalyticsSummary({
      students,
      companies,
      shortlists,
      finalSelections,
    });

    return res.status(200).json(summary);
  } catch (err) {
    console.error("Error in getAnalyticsSummary:", err);
    return res.status(500).json({ error: "Failed to compute analytics summary" });
  }
};

const { getCachedAnalyticsSnapshot } = require("../utils/technicalProfiles");

const getBatchExportData = async (req, res) => {
  try {
    const year = req.query.year || req.app?.locals?.dbYear || req.headers["x-db-year"];
    if (!year) return res.status(400).json({ error: "Year is required" });

    const conn = await mongodbConnection(year);
    const Student = studentModel(conn);
    const Company = conn.models.Company || conn.model("Company", companyModel.schema);
    const ShortList = conn.models.shortList || conn.model("shortList", shortListModel.schema);
    const FinalSelected = conn.models.FinalSelected || conn.model("FinalSelected", finalSelectedModel.schema);

    const [students, companies, shortlists, finalSelections] = await Promise.all([
      Student.find({}).select("-__v").lean(),
      Company.find({}).select("name position rounds ctc jobLocation recruitmentType interviewDate").lean(),
      ShortList.find({}).select("studentId companyId roleId studentRole rounds finalResult").lean(),
      FinalSelected.find({}).select("studentId companyId studentRole").lean(),
    ]);

    const companyMap = new Map();
    companies.forEach((c) => companyMap.set(String(c._id), c));

    const finalMap = new Map();
    finalSelections.forEach((fs) => {
      if (fs.studentId && fs.companyId) {
        const comp = companyMap.get(String(fs.companyId));
        finalMap.set(String(fs.studentId), {
          companyId: String(fs.companyId),
          companyName: comp?.name || "",
          position: comp?.position || "",
          ctc: comp?.ctc || "",
          jobLocation: comp?.jobLocation || "",
          recruitmentType: comp?.recruitmentType || "On Campus",
          studentRole: fs.studentRole || "",
        });
      }
    });

    const shortlistByStudent = new Map();
    shortlists.forEach((sl) => {
      if (!sl.studentId || !sl.companyId) return;
      const sId = String(sl.studentId);
      if (!shortlistByStudent.has(sId)) shortlistByStudent.set(sId, []);
      shortlistByStudent.get(sId).push(sl);
    });

    const records = students.map((student) => {
      const sId = String(student._id);
      const entries = shortlistByStudent.get(sId) || [];
      const finalSel = finalMap.get(sId) || null;
      const companySummaries = {};
      const offerKeys = new Set();

      entries.forEach((entry) => {
        const cId = String(entry.companyId);
        let roundsObj = {};
        if (entry.rounds instanceof Map) {
          roundsObj = Object.fromEntries(entry.rounds);
        } else if (entry.rounds && typeof entry.rounds === "object") {
          roundsObj = entry.rounds;
        }
        const roundsCleared = Object.values(roundsObj).filter(
          (v) => v === true || v === "selected" || v === "Accepted" || v === "accepted"
        ).length;
        companySummaries[cId] = {
          rounds: roundsObj,
          roundsCleared,
          finalResult: entry.finalResult === true,
          studentRole: entry.studentRole || "",
        };
        if (entry.finalResult === true) {
          offerKeys.add(makeOfferKey(cId, entry.roleId ? String(entry.roleId) : null));
        }
      });

      const isPlaced = offerKeys.size > 0 || Boolean(finalSel);
      const isInterested =
        String(student.studentPlacementInterest || "").trim().toLowerCase() === "yes";

      return {
        _id: sId,
        studentRegisterNumber: student.studentRegisterNumber,
        studentName: student.studentName,
        studentDegree: student.studentDegree || "",
        studentBranch: student.studentBranch || "",
        studentGender: student.studentGender || "",
        studentTenthPercentage: student.studentTenthPercentage ?? "",
        studentTwelthPercentage: student.studentTwelthPercentage ?? "",
        studentDiploma: student.studentDiploma ?? "",
        studentUGCGPA: student.studentUGCGPA ?? "",
        studentCurrentArrears: student.studentCurrentArrears ?? 0,
        studentHistoryOfArrears: student.studentHistoryOfArrears ?? 0,
        studentMobileNumber: student.studentMobileNumber ?? "",
        studentEmailID: student.studentEmailID || "",
        studentPlacementInterest: student.studentPlacementInterest || "",
        placementStatus: !isInterested ? "Not Interested" : isPlaced ? "Placed" : "Unplaced",
        offersCount: offerKeys.size,
        selectedCompany: finalSel?.companyName || "",
        selectedCompanyId: finalSel?.companyId || "",
        selectedPosition: finalSel?.position || "",
        selectedRole: finalSel?.studentRole || "",
        selectedCtc: finalSel?.ctc || "",
        selectedJobLocation: finalSel?.jobLocation || "",
        selectedRecruitmentType: finalSel?.recruitmentType || "",
        technicalProfiles: {
          leetcode: student.technicalProfiles?.leetcode || "",
          github: student.technicalProfiles?.github || "",
        },
        technicalStats: {
          leetcode: student.technicalProfiles?.leetcode
            ? getCachedAnalyticsSnapshot({
                platform: "leetcode",
                profileUrl: student.technicalProfiles.leetcode,
                registerNumber: student.studentRegisterNumber,
                year: student.studentGraduationYear || Number(year),
              })
            : null,
          github: student.technicalProfiles?.github
            ? student.githubAnalyticsCache?.data ||
              getCachedAnalyticsSnapshot({
                platform: "github",
                profileUrl: student.technicalProfiles.github,
                year: student.studentGraduationYear || Number(year),
              })
            : null,
        },
        companySummaries,
      };
    });

    return res.status(200).json({
      year: String(year),
      companies: companies.map((c) => ({
        _id: String(c._id),
        name: c.name,
        position: c.position || "",
        rounds: c.rounds || 0,
        ctc: c.ctc || "",
        jobLocation: c.jobLocation || "",
        recruitmentType: c.recruitmentType || "On Campus",
        interviewDate: c.interviewDate || "",
      })),
      students: records,
    });
  } catch (err) {
    console.error("Error in getBatchExportData:", err);
    return res.status(500).json({ error: "Failed to retrieve batch export data" });
  }
};

module.exports = {
  updateRounds,
  getShortlisted,
  getSelectedCompanyIdsForStudent,
  addShortlist,
  deleteShortlistStudent,
  getStudentCompaniesWithRounds,
  getStudentPlacementHistory,
  getFinalSelectedCompaniesForStudentByYear,
  getPlacedStudentsReport,
  previewShortlistImport,
  previewRoundResultImport,
  bulkUpdateRoundResults,
  getAnalyticsSummary,
  getBatchExportData,
  isEligibleOffer,
  makeOfferKey,
  deriveOffersFromShortlists,
};
