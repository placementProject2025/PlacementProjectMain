const test = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");

const CompanyModel = require("../models/Company");
const ShortListModel = require("../models/ShortList");
const { requireAdmin, optionalAdmin } = require("../middleware/adminAuth");
const { deriveOffersFromShortlists } = require("../controllers/shortListController");
const { normalizeRecruitmentType, normalizeCtc } = require("../controllers/CompanyController");

test("Company schema supports multiple roles and legacy position", () => {
  const company = new CompanyModel({
    name: "ABC Technologies",
    description: "Product company",
    position: "Software Engineer",
    ctc: "6 LPA",
    roles: [
      { title: "Software Engineer", ctc: "6 LPA", rounds: 3 },
      { title: "Associate Developer", ctc: "4.5 LPA", rounds: 2 },
    ],
    tenth: 60,
    twelfth: 60,
    cgpa: 7.0,
    historyofArrears: "0",
    currentArrears: "0",
    interviewDate: "2026-12-30",
    rounds: 3,
  });

  assert.equal(company.validateSync(), undefined);
  assert.equal(company.roles.length, 2);
  assert.ok(company.roles[0]._id);
});

test("Company schema and validators support recruitmentType, decimal CTC (LPA), and jobLocation", () => {
  const base = {
    name: "Zoho Corp",
    description: "Product company",
    position: "SDE",
    tenth: 60,
    twelfth: 60,
    cgpa: 7.0,
    historyofArrears: "0",
    currentArrears: "0",
    interviewDate: "2026-12-30",
    rounds: 4,
  };

  for (const rt of ["On Campus", "Off Campus", null]) {
    const c = new CompanyModel({ ...base, recruitmentType: rt, ctc: "6.5", jobLocation: "Madurai" });
    assert.equal(c.validateSync(), undefined);
  }
  assert.ok(new CompanyModel({ ...base, recruitmentType: "Walk In" }).validateSync()?.errors?.recruitmentType);

  assert.equal(normalizeRecruitmentType("On Campus").value, "On Campus");
  assert.equal(normalizeRecruitmentType("Off Campus").value, "Off Campus");
  assert.equal(normalizeRecruitmentType("").value, null);
  assert.ok(normalizeRecruitmentType("Invalid").error);

  assert.equal(normalizeCtc("4.05").value, "4.05");
  assert.equal(normalizeCtc("6.5").value, "6.5");
  assert.equal(normalizeCtc("12").value, "12");
  assert.equal(normalizeCtc("8.4 LPA").value, "8.4");
  assert.equal(normalizeCtc("").value, null);
  assert.ok(normalizeCtc("-2").error);
  assert.ok(normalizeCtc("abc").error);
});

test("ShortList schema supports optional roleId, roleTitle, ctc, and legacy entries", () => {
  const legacy = new ShortListModel({
    studentId: new mongoose.Types.ObjectId(),
    companyId: new mongoose.Types.ObjectId(),
    rounds: new Map([["round1", true]]),
    finalResult: true,
    studentRole: "Role Offered",
  });
  assert.equal(legacy.validateSync(), undefined);
  assert.equal(legacy.roleId, null);
});

test("deriveOffersFromShortlists matches Achuthan (1 offer) and Surya (2 offers, including Trainee)", () => {
  const zohoMaduraiId = new mongoose.Types.ObjectId();
  const zohoTseId = new mongoose.Types.ObjectId();
  const hclId = new mongoose.Types.ObjectId();
  const aciesId = new mongoose.Types.ObjectId();

  // Achuthan: ZOHO MADURAI - SDE (Selected, Role Offered) -> 1 offer
  const achuthanShortlists = [
    {
      _id: new mongoose.Types.ObjectId(),
      companyId: { _id: zohoMaduraiId, name: "ZOHO MADURAI", position: "SDE" },
      roleId: null,
      finalResult: true,
      studentRole: "Role Offered",
    },
  ];
  const achuthanOffers = deriveOffersFromShortlists(achuthanShortlists, { companyId: zohoMaduraiId });
  assert.equal(achuthanOffers.length, 1);
  assert.equal(achuthanOffers[0].companyName, "ZOHO MADURAI");
  assert.equal(achuthanOffers[0].isSelectedOffer, true);

  // Surya: ZOHO - TSE (Rejected), HCL Tech (Selected, Trainee), ACIES GLOBAL (Selected, Role Offered)
  const suryaShortlists = [
    {
      _id: new mongoose.Types.ObjectId(),
      companyId: { _id: zohoTseId, name: "ZOHO", position: "TSE" },
      roleId: null,
      finalResult: false,
      studentRole: null,
    },
    {
      _id: new mongoose.Types.ObjectId(),
      companyId: { _id: hclId, name: "HCL Tech", position: "Trainee" },
      roleId: null,
      finalResult: true,
      studentRole: "Trainee",
    },
    {
      _id: new mongoose.Types.ObjectId(),
      companyId: { _id: aciesId, name: "ACIES GLOBAL", position: "SDE" },
      roleId: null,
      finalResult: true,
      studentRole: "Role Offered",
    },
  ];
  const suryaOffersHclSelected = deriveOffersFromShortlists(suryaShortlists, { companyId: hclId });
  assert.equal(suryaOffersHclSelected.length, 2);
  assert.deepEqual(
    suryaOffersHclSelected.map((o) => o.companyName).sort(),
    ["ACIES GLOBAL", "HCL Tech"]
  );
  assert.equal(suryaOffersHclSelected.find((o) => o.companyName === "HCL Tech").isSelectedOffer, true);
  assert.equal(suryaOffersHclSelected.find((o) => o.companyName === "ACIES GLOBAL").isSelectedOffer, false);

  // Changing Selected Offer to ACIES GLOBAL does NOT change total offer count (still 2)
  const suryaOffersAciesSelected = deriveOffersFromShortlists(suryaShortlists, { companyId: aciesId });
  assert.equal(suryaOffersAciesSelected.length, 2);
  assert.equal(suryaOffersAciesSelected.find((o) => o.companyName === "ACIES GLOBAL").isSelectedOffer, true);
  assert.equal(suryaOffersAciesSelected.find((o) => o.companyName === "HCL Tech").isSelectedOffer, false);
});

test("deriveOffersFromShortlists deduplicates same company+role and keeps distinct roles separate", () => {
  const companyId = new mongoose.Types.ObjectId();
  const roleA = new mongoose.Types.ObjectId();
  const roleB = new mongoose.Types.ObjectId();

  const shortlists = [
    { _id: new mongoose.Types.ObjectId(), companyId: { _id: companyId, name: "ABC" }, roleId: roleA, finalResult: true },
    { _id: new mongoose.Types.ObjectId(), companyId: { _id: companyId, name: "ABC" }, roleId: roleA, finalResult: true },
    { _id: new mongoose.Types.ObjectId(), companyId: { _id: companyId, name: "ABC" }, roleId: roleB, finalResult: true },
  ];
  const offers = deriveOffersFromShortlists(shortlists, null);
  assert.equal(offers.length, 2);
});

test("adminAuth enforces admin role and rejects missing/expired/student tokens", () => {
  const secret = process.env.JWT_SECRET || "supersecret";
  const adminToken = jwt.sign({ adminId: "admin1", role: "admin" }, secret);
  const studentToken = jwt.sign({ studentId: "stu1", role: "student" }, secret);
  const expiredToken = jwt.sign({ adminId: "admin1", role: "admin" }, secret, { expiresIn: "-1s" });

  const makeRes = () => {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (data) => { res.body = data; return res; };
    return res;
  };

  let called = false;
  let res = makeRes();
  requireAdmin({ headers: {} }, res, () => { called = true; });
  assert.equal(called, false);
  assert.equal(res.statusCode, 401);

  called = false;
  res = makeRes();
  requireAdmin({ headers: { authorization: `Bearer ${studentToken}` } }, res, () => { called = true; });
  assert.equal(called, false);
  assert.equal(res.statusCode, 403);

  called = false;
  res = makeRes();
  requireAdmin({ headers: { authorization: `Bearer ${expiredToken}` } }, res, () => { called = true; });
  assert.equal(called, false);
  assert.equal(res.statusCode, 401);

  called = false;
  const req = { headers: { authorization: `Bearer ${adminToken}` } };
  requireAdmin(req, makeRes(), () => { called = true; });
  assert.equal(called, true);
  assert.equal(req.admin.adminId, "admin1");

  called = false;
  optionalAdmin({ headers: {} }, makeRes(), () => { called = true; });
  assert.equal(called, true);
});

test("All mutating admin routers enforce requireAdmin middleware", () => {
  const companyRouter = require("../routes/companyRoute");
  const studentRouter = require("../routes/studentRoute");
  const shortlistRouter = require("../routes/ShortListRoutes");
  const finalRouter = require("../routes/FinalCompanyRoute");

  const getRoutes = (router) =>
    router.stack
      .filter((l) => l.route)
      .map((l) => ({
        path: l.route.path,
        methods: Object.keys(l.route.methods).map((m) => m.toUpperCase()),
        hasRequireAdmin: l.route.stack.some((s) => s.handle === requireAdmin),
      }));

  const required = [
    [companyRouter, "POST", "/addcompany"],
    [companyRouter, "PUT", "/updatecompany/:id"],
    [companyRouter, "DELETE", "/deletecompany/:id"],
    [studentRouter, "POST", "/upload"],
    [studentRouter, "GET", "/:id"],
    [studentRouter, "PUT", "/:id"],
    [shortlistRouter, "POST", "/addshortlist"],
    [shortlistRouter, "PUT", "/update-rounds"],
    [shortlistRouter, "DELETE", "/deleteshortlist/:year/:companyId"],
    [shortlistRouter, "GET", "/student-history/:studentId"],
    [finalRouter, "POST", "/set-company-as-final"],
  ];

  for (const [router, method, path] of required) {
    const found = getRoutes(router).find((r) => r.path === path && r.methods.includes(method));
    assert.ok(found, `Missing route ${method} ${path}`);
    assert.equal(found.hasRequireAdmin, true, `${method} ${path} must enforce requireAdmin`);
  }
});
