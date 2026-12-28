const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const { requireAdmin } = require("../middleware/adminAuth");
const {
  parseNumericCtc,
  computeCtcMetrics,
  computeAnalyticsSummary,
  validateStudentFieldValue,
  buildBulkStudentUpdatePreview,
} = require("../utils/analyticsAndStudentHelpers");

test("parseNumericCtc and computeCtcMetrics handle decimals, LPA suffix, and missing values", () => {
  assert.equal(parseNumericCtc("4.05"), 4.05);
  assert.equal(parseNumericCtc("6.5 LPA"), 6.5);
  assert.equal(parseNumericCtc(12), 12);
  assert.equal(parseNumericCtc(""), null);
  assert.equal(parseNumericCtc(null), null);
  assert.equal(parseNumericCtc("-3"), null);
  assert.equal(parseNumericCtc("N/A"), null);

  const empty = computeCtcMetrics([]);
  assert.equal(empty.recordedCount, 0);
  assert.equal(empty.highest, null);
  assert.equal(empty.average, null);

  const metrics = computeCtcMetrics([4.05, 6.5, 12, 5.5]);
  assert.equal(metrics.recordedCount, 4);
  assert.equal(metrics.highest, 12);
  assert.equal(metrics.lowest, 4.05);
  assert.equal(metrics.average, 7.01);
  assert.equal(metrics.median, 6);
  assert.deepEqual(
    metrics.bands.map((b) => [b.label, b.count]),
    [
      ["< 4 LPA", 0],
      ["4 – 6 LPA", 2],
      ["6 – 10 LPA", 1],
      ["10+ LPA", 1],
    ]
  );
});

test("computeAnalyticsSummary handles unique placements, multi-offers, overlap across On/Off Campus, and outcomes", () => {
  const s1 = { _id: new mongoose.Types.ObjectId(), studentPlacementInterest: "Yes" };
  const s2 = { _id: new mongoose.Types.ObjectId(), studentPlacementInterest: "Yes" };
  const s3 = { _id: new mongoose.Types.ObjectId(), studentPlacementInterest: "Yes" };
  const s4 = { _id: new mongoose.Types.ObjectId(), studentPlacementInterest: "No" };

  const cOn = { _id: new mongoose.Types.ObjectId(), recruitmentType: "On Campus", ctc: "6.5" };
  const cOff = { _id: new mongoose.Types.ObjectId(), recruitmentType: "Off Campus", ctc: "12" };

  const shortlists = [
    // s1 has 2 offers: one On Campus (Trainee) and one Off Campus (Role Offered)
    { studentId: s1._id, companyId: cOn._id, finalResult: true, studentRole: "Trainee" },
    { studentId: s1._id, companyId: cOff._id, finalResult: true, studentRole: "Role Offered" },
    // s2 has 1 On Campus offer (Internship)
    { studentId: s2._id, companyId: cOn._id, finalResult: true, studentRole: "Internship" },
    // s3 rejected (must NOT count)
    { studentId: s3._id, companyId: cOn._id, finalResult: false, studentRole: null },
  ];

  const finalSelections = [
    { studentId: s1._id, companyId: cOff._id },
    { studentId: s2._id, companyId: cOn._id },
  ];

  const summary = computeAnalyticsSummary({
    students: [s1, s2, s3, s4],
    companies: [cOn, cOff],
    shortlists,
    finalSelections,
  });

  assert.equal(summary.overall.totalStudents, 4);
  assert.equal(summary.overall.placementInterested, 3);
  assert.equal(summary.overall.notInterested, 1);
  assert.equal(summary.overall.uniquePlacedCount, 2); // s1 counted once even with On+Off overlap
  assert.equal(summary.overall.totalOffers, 3);
  assert.equal(summary.overall.multiOfferStudentsCount, 1);
  assert.equal(summary.overall.unplacedInterestedCount, 1);
  assert.equal(summary.overall.placementPercentage, 66.67);

  assert.equal(summary.recruitmentTypes.onCampus.offers, 2);
  assert.equal(summary.recruitmentTypes.onCampus.uniquePlaced, 2);
  assert.equal(summary.recruitmentTypes.offCampus.offers, 1);
  assert.equal(summary.recruitmentTypes.offCampus.uniquePlaced, 1);

  assert.equal(summary.ctc.companyLevel.recordedCount, 2);
  assert.equal(summary.ctc.companyLevel.highest, 12);
  assert.equal(summary.ctc.companyLevel.lowest, 6.5);
  assert.equal(summary.ctc.studentSelectedLevel.recordedCount, 2);
});

test("validateStudentFieldValue accepts valid zero and rejects out-of-range values", () => {
  assert.equal(validateStudentFieldValue("studentCurrentArrears", 0).value, 0);
  assert.equal(validateStudentFieldValue("studentHistoryOfArrears", "0").value, 0);
  assert.equal(validateStudentFieldValue("studentUGCGPA", 8.25).value, 8.25);
  assert.equal(validateStudentFieldValue("studentUGCGPA", "").skip, true);
  assert.ok(validateStudentFieldValue("studentUGCGPA", 11).error);
  assert.ok(validateStudentFieldValue("studentCurrentArrears", -1).error);
  assert.ok(validateStudentFieldValue("studentCurrentArrears", 1.5).error);
  assert.equal(validateStudentFieldValue("studentPlacementInterest", "no").value, "No");
  assert.ok(validateStudentFieldValue("studentPlacementInterest", "maybe").error);
  assert.ok(validateStudentFieldValue("studentEmailID", "bad-email").error);
});

test("buildBulkStudentUpdatePreview supports partial updates, zero values, blank skipping, and conflict detection", () => {
  const s1 = {
    _id: new mongoose.Types.ObjectId(),
    studentRegisterNumber: 913123104001,
    studentName: "Alice",
    studentUGCGPA: 7.5,
    studentCurrentArrears: 2,
    studentEmailID: "alice@example.com",
  };
  const s2 = {
    _id: new mongoose.Types.ObjectId(),
    studentRegisterNumber: 913123104002,
    studentName: "Bob",
    studentUGCGPA: 8.0,
    studentCurrentArrears: 0,
    studentEmailID: "bob@example.com",
  };

  const preview = buildBulkStudentUpdatePreview({
    students: [s1, s2],
    rows: [
      { registerNumber: "913123104001", updates: { studentUGCGPA: 8.1, studentCurrentArrears: 0 } }, // valid change including 0
      { registerNumber: "913123104002", updates: { studentUGCGPA: 8.0 } }, // unchanged
      { registerNumber: "913123104002", updates: { studentUGCGPA: 8.5 } }, // conflicting duplicate
      { registerNumber: "999999999999", updates: { studentUGCGPA: 7.0 } }, // unmatched
      { registerNumber: "913123104001", updates: { studentUGCGPA: 12 } },  // invalid
    ],
  });

  assert.equal(preview.changedStudentsCount, 1);
  assert.equal(preview.changes[0].studentName, "Alice");
  assert.equal(preview.changes[0].fieldChanges.length, 2);
  assert.equal(preview.changes[0].updates.studentCurrentArrears, 0);
  assert.equal(preview.unchangedCount, 1);
  assert.equal(preview.conflicts.length, 1);
  assert.equal(preview.unmatched.length, 1);
  assert.equal(preview.invalidEntries.length, 1);
});

test("New Phase 3 analytics & bulk student routes enforce requireAdmin", () => {
  const shortlistRouter = require("../routes/ShortListRoutes");
  const studentRouter = require("../routes/studentRoute");

  const check = (router, method, path) => {
    const found = router.stack
      .filter((l) => l.route)
      .find((l) => l.route.path === path && Object.keys(l.route.methods).map((m) => m.toUpperCase()).includes(method));
    assert.ok(found, `Missing route ${method} ${path}`);
    assert.equal(found.route.stack.some((s) => s.handle === requireAdmin), true);
  };

  check(shortlistRouter, "GET", "/analytics-summary");
  check(studentRouter, "POST", "/bulk-update-preview");
  check(studentRouter, "PUT", "/bulk-update");
});
