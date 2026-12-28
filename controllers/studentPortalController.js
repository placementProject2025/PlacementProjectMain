const mongoose = require("mongoose");
const mongodbConnection = require("../config/db");
const getStudentModel = require("../models/Student");
const shortListModel = require("../models/ShortList");
const companyModel = require("../models/Company");
const finalSelectedModel = require("../models/FinalSelected");
const { deriveOffersFromShortlists, makeOfferKey } = require("./shortListController");

// GET /api/student-portal/profile
exports.getProfile = async (req, res) => {
    try {
        const { studentId, year } = req;
        const conn = await mongodbConnection(year);
        const Student = getStudentModel(conn);

        const student = await Student.findById(studentId).select("-__v");
        if (!student) return res.status(404).json({ message: "Student not found" });

        res.status(200).json(student);
    } catch (err) {
        console.error("Student Profile Error:", err);
        res.status(500).json({ message: "Server error" });
    }
};

// GET /api/student-portal/courses
exports.getEnrolledCourses = async (req, res) => {
    try {
        const { studentId, year } = req;
        const conn = await mongodbConnection(year);

        const ShortList = conn.models.shortList || conn.model("shortList", shortListModel.schema);
        const Company = conn.models.Company || conn.model("Company", companyModel.schema);
        const Student = getStudentModel(conn);

        const shortlisted = await ShortList.find({ studentId })
            .populate({ path: "companyId", model: Company })
            .lean();

        const courses = shortlisted
            .filter((entry) => entry.companyId)
            .map((entry) => ({
                companyId: entry.companyId._id,
                companyName: entry.companyId.name,
                position: entry.companyId.position,
                interviewDate: entry.companyId.interviewDate,
                finalResult: entry.finalResult,
                role: entry.studentRole,
            }));

        res.status(200).json(courses);
    } catch (err) {
        console.error("Enrolled Courses Error:", err);
        res.status(500).json({ message: "Server error" });
    }
};

// GET /api/student-portal/progress
exports.getProgress = async (req, res) => {
    try {
        const { studentId, year } = req;
        const conn = await mongodbConnection(year);

        const ShortList = conn.models.shortList || conn.model("shortList", shortListModel.schema);
        const Company = conn.models.Company || conn.model("Company", companyModel.schema);
        const FinalSelected = conn.models.FinalSelected || conn.model("FinalSelected", finalSelectedModel.schema);
        getStudentModel(conn);

        const [shortlisted, finalSelection] = await Promise.all([
            ShortList.find({ studentId })
                .populate({ path: "companyId", model: Company })
                .sort({ updatedAt: -1 })
                .lean(),
            FinalSelected.findOne({ studentId })
                .populate({ path: "companyId", model: Company })
                .lean(),
        ]);

        const derivedOffers = deriveOffersFromShortlists(shortlisted, finalSelection);
        const offerMap = new Map();
        derivedOffers.forEach((o) => {
            offerMap.set(makeOfferKey(o.companyId, o.roleId), o);
        });

        const progress = shortlisted
            .filter((entry) => entry.companyId)
            .map((entry) => {
                let rounds = {};
                if (entry.rounds) {
                    if (entry.rounds instanceof Map) {
                        rounds = Object.fromEntries(entry.rounds);
                    } else if (typeof entry.rounds === "object") {
                        rounds = entry.rounds;
                    }
                }

                const cId = String(entry.companyId._id);
                const rId = entry.roleId ? String(entry.roleId) : null;
                const matchedRole =
                    rId && Array.isArray(entry.companyId.roles)
                        ? entry.companyId.roles.find((r) => String(r._id) === rId)
                        : null;
                const matchedOffer = offerMap.get(makeOfferKey(cId, rId)) || null;

                const isFinalSelected =
                    finalSelection &&
                    finalSelection.companyId &&
                    finalSelection.companyId._id.toString() === cId;

                return {
                    recordId: String(entry._id),
                    companyId: cId,
                    companyName: entry.companyId.name,
                    position: entry.roleTitle || matchedRole?.title || entry.companyId.position,
                    roleId: rId,
                    roleTitle: entry.roleTitle || matchedRole?.title || entry.companyId.position || null,
                    ctc: entry.ctc || matchedRole?.ctc || entry.companyId.ctc || null,
                    interviewDate: entry.companyId.interviewDate,
                    totalRounds: matchedRole?.rounds ?? entry.companyId.rounds,
                    rounds,
                    finalResult: entry.finalResult,
                    role: entry.studentRole,
                    isFinalSelected: !!isFinalSelected,
                    finalStatus: isFinalSelected
                        ? "Selected"
                        : entry.finalResult
                            ? "Cleared All Rounds"
                            : "In Progress",
                    offer: matchedOffer,
                    updatedAt: entry.updatedAt || null,
                };
            });

        // Summary stats
        const totalCompanies = new Set(progress.map((p) => p.companyId)).size;
        const selectedCount = progress.filter((p) => p.isFinalSelected).length;
        const clearedCount = progress.filter((p) => p.finalResult && !p.isFinalSelected).length;
        const pendingCount = progress.filter((p) => !p.finalResult).length;

        const finalSelectedCompany = finalSelection && finalSelection.companyId
            ? {
                companyName: finalSelection.companyId.name,
                position: finalSelection.companyId.position,
                role: finalSelection.studentRole || "Selected",
            }
            : null;

        res.status(200).json({
            summary: {
                totalCompanies,
                totalApplications: progress.length,
                totalOffers: derivedOffers.length,
                selectedCount,
                clearedCount,
                pendingCount,
            },
            finalSelectedCompany,
            offers: derivedOffers,
            progress,
        });
    } catch (err) {
        console.error("Student Progress Error:", err);
        res.status(500).json({ message: "Server error" });
    }
};

// GET /api/student-portal/all-companies
exports.getAllCompaniesWithPlacements = async (req, res) => {
    try {
        const { year } = req;
        const conn = await mongodbConnection(year);

        const Company = conn.models.Company || conn.model("Company", companyModel.schema);
        const ShortList = conn.models.shortList || conn.model("shortList", shortListModel.schema);
        const Student = getStudentModel(conn);

        // Get all companies
        const companies = await Company.find({}).lean();

        // For each company, find placed students (finalResult === true)
        const result = await Promise.all(
            companies.map(async (company) => {
                const placedEntries = await ShortList.find({
                    companyId: company._id,
                    finalResult: true,
                })
                    .populate({ path: "studentId", model: Student, select: "studentName studentRegisterNumber studentBranch" })
                    .lean();

                const placedStudents = placedEntries
                    .filter((e) => e.studentId)
                    .map((e) => ({
                        name: e.studentId.studentName,
                        registerNumber: e.studentId.studentRegisterNumber,
                        branch: e.studentId.studentBranch,
                        role: e.studentRole || "Selected",
                    }));

                return {
                    _id: company._id,
                    name: company.name,
                    position: company.position,
                    interviewDate: company.interviewDate,
                    description: company.description,
                    placedCount: placedStudents.length,
                    placedStudents,
                };
            })
        );

        res.status(200).json(result);
    } catch (err) {
        console.error("All Companies Error:", err);
        res.status(500).json({ message: "Server error" });
    }
};
