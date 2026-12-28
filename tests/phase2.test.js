const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const { requireAdmin } = require("../middleware/adminAuth");
const {
  normalizeRegisterNumber,
  parseRoundResultValue,
  buildShortlistPreview,
  buildRoundResultPreview,
} = require("../utils/excelMatching");

test("normalizeRegisterNumber handles numbers, whitespace, and trailing .0", () => {
  assert.equal(normalizeRegisterNumber(913123104001), "913123104001");
  assert.equal(normalizeRegisterNumber(" 913123104001.0 "), "913123104001");
  assert.equal(normalizeRegisterNumber("9131 2310 4002"), "913123104002");
  assert.equal(normalizeRegisterNumber(""), "");
  assert.equal(normalizeRegisterNumber(null), "");
});

test("parseRoundResultValue supports standard selected/rejected terminology", () => {
  assert.equal(parseRoundResultValue("Selected"), true);
  assert.equal(parseRoundResultValue("pass"), true);
  assert.equal(parseRoundResultValue("Cleared"), true);
  assert.equal(parseRoundResultValue("Rejected"), false);
  assert.equal(parseRoundResultValue("Not Selected"), false);
  assert.equal(parseRoundResultValue("fail"), false);
  assert.equal(parseRoundResultValue("Maybe"), null);
});

test("buildShortlistPreview categorizes new, existing, duplicate, unmatched, and missing students", () => {
  const s1 = { _id: new mongoose.Types.ObjectId(), studentRegisterNumber: 913123104001, studentName: "Alice" };
  const s2 = { _id: new mongoose.Types.ObjectId(), studentRegisterNumber: 913123104002, studentName: "Bob" };
  const s3 = { _id: new mongoose.Types.ObjectId(), studentRegisterNumber: 913123104003, studentName: "Charlie" };

  const preview = buildShortlistPreview({
    rawRegisterNumbers: ["913123104001", "913123104002", "913123104002", "999999999999", ""],
    students: [s1, s2, s3],
    existingShortlistStudentIds: [s1._id, s3._id],
  });

  assert.equal(preview.totalUploaded, 5);
  assert.equal(preview.matched.length, 2);
  assert.equal(preview.newlyShortlisted.length, 1);
  assert.equal(preview.newlyShortlisted[0].studentName, "Bob");
  assert.equal(preview.alreadyShortlisted.length, 1);
  assert.equal(preview.alreadyShortlisted[0].studentName, "Alice");
  assert.equal(preview.duplicates.length, 1);
  assert.equal(preview.unmatched.length, 2);
  assert.equal(preview.existingMissing.length, 1);
  assert.equal(preview.existingMissing[0].studentName, "Charlie");
});

test("buildRoundResultPreview explicit mode detects changes, unchanged, conflicts, invalid, and not shortlisted", () => {
  const s1 = { _id: new mongoose.Types.ObjectId(), studentRegisterNumber: 1001, studentName: "Alice" };
  const s2 = { _id: new mongoose.Types.ObjectId(), studentRegisterNumber: 1002, studentName: "Bob" };
  const s3 = { _id: new mongoose.Types.ObjectId(), studentRegisterNumber: 1003, studentName: "NotShortlisted" };

  const shortlists = [
    { studentId: s1._id, rounds: new Map([["round1", false]]) },
    { studentId: s2._id, rounds: new Map([["round1", true]]) },
  ];

  const preview = buildRoundResultPreview({
    method: "explicit",
    roundKey: "round1",
    students: [s1, s2, s3],
    shortlists,
    rows: [
      { registerNumber: "1001", result: "Selected" },   // change false -> true
      { registerNumber: "1002", result: "Selected" },   // unchanged true -> true
      { registerNumber: "1001", result: "Rejected" },   // conflict
      { registerNumber: "1003", result: "Selected" },   // not shortlisted
      { registerNumber: "9999", result: "Selected" },   // unmatched
      { registerNumber: "1002", result: "Unknown" },    // invalid result
    ],
  });

  assert.equal(preview.changes.length, 1);
  assert.equal(preview.changes[0].studentName, "Alice");
  assert.equal(preview.changes[0].proposedResult, "selected");
  assert.equal(preview.unchanged.length, 1);
  assert.equal(preview.conflicts.length, 1);
  assert.equal(preview.notShortlisted.length, 1);
  assert.equal(preview.unmatched.length, 1);
  assert.equal(preview.invalidResults.length, 1);
});

test("buildRoundResultPreview selected_only mode always leaves omitted students unchanged", () => {
  const s1 = { _id: new mongoose.Types.ObjectId(), studentRegisterNumber: 1001, studentName: "Cleared" };
  const s2 = { _id: new mongoose.Types.ObjectId(), studentRegisterNumber: 1002, studentName: "Omitted" };

  const shortlists = [
    { studentId: s1._id, rounds: new Map([["round1", false]]) },
    { studentId: s2._id, rounds: new Map([["round1", true]]) },
  ];

  const preview = buildRoundResultPreview({
    method: "selected_only",
    roundKey: "round1",
    students: [s1, s2],
    shortlists,
    rows: [{ registerNumber: "1001" }],
  });
  assert.equal(preview.omittedCount, 1);
  assert.equal(preview.changes.length, 1);
  assert.equal(preview.changes[0].studentName, "Cleared");
  assert.equal(preview.changes[0].proposedBoolean, true);
});

test("New Phase 2 shortlist/result routes enforce requireAdmin", () => {
  const shortlistRouter = require("../routes/ShortListRoutes");
  const routes = shortlistRouter.stack
    .filter((l) => l.route)
    .map((l) => ({
      path: l.route.path,
      methods: Object.keys(l.route.methods).map((m) => m.toUpperCase()),
      hasRequireAdmin: l.route.stack.some((s) => s.handle === requireAdmin),
    }));

  for (const [method, path] of [
    ["POST", "/import-preview"],
    ["POST", "/import-results-preview"],
    ["PUT", "/bulk-round-update"],
  ]) {
    const found = routes.find((r) => r.path === path && r.methods.includes(method));
    assert.ok(found, `Missing route ${method} ${path}`);
    assert.equal(found.hasRequireAdmin, true, `${method} ${path} must enforce requireAdmin`);
  }
});

test("buildRoundResultPreview enforces previous-round eligibility for Round 2+", () => {
  const s1 = { _id: new mongoose.Types.ObjectId(), studentRegisterNumber: 2001, studentName: "Eligible" };
  const s2 = { _id: new mongoose.Types.ObjectId(), studentRegisterNumber: 2002, studentName: "RejectedR1" };
  const s3 = { _id: new mongoose.Types.ObjectId(), studentRegisterNumber: 2003, studentName: "EligibleOmitted" };

  const shortlists = [
    { studentId: s1._id, rounds: new Map([["round1", true], ["round2", false]]) },
    { studentId: s2._id, rounds: new Map([["round1", false]]) },
    { studentId: s3._id, rounds: new Map([["round1", true]]) },
  ];

  const preview = buildRoundResultPreview({
    method: "selected_only",
    roundKey: "round2",
    students: [s1, s2, s3],
    shortlists,
    rows: [{ registerNumber: "2001" }, { registerNumber: "2002" }],
  });

  // s2 rejected in Round 1 -> flagged as unusualProgression, NOT updated
  assert.equal(preview.unusualProgression.length, 1);
  assert.equal(preview.unusualProgression[0].studentName, "RejectedR1");
  // s1 updated to selected; s3 (eligible omitted) left unchanged
  assert.equal(preview.omittedCount, 1);
  assert.equal(preview.changes.length, 1);
  assert.equal(preview.changes[0].studentName, "Eligible");
});
