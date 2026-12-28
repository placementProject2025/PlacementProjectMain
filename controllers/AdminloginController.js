// controllers/AdminloginController.js
const jwt = require("jsonwebtoken");
const connectAdminDB = require('../config/admindb.js');
const AdminModel = require('../models/Admin.js');

const adminLogin = async (req, res) => {
  try {
    const { adminId, password } = req.body;

    if (!adminId || !password) {
      return res.status(400).json({ ok: false, error: "Missing credentials" });
    }

    const adminConnection = await connectAdminDB();
    const Admin =
      adminConnection.models.Admin ||
      adminConnection.model("Admin", AdminModel.schema, "credentials");
    const cleanId = String(adminId).trim();
    const escapedId = cleanId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

    const admin = await Admin.findOne({
      password,
      id: { $regex: `^${escapedId}$`, $options: "i" }
    });

    if (admin) {
      const token = jwt.sign(
        { adminId: admin.id || cleanId, role: "admin" },
        process.env.JWT_SECRET || "supersecret",
        { expiresIn: "8h" }
      );
      return res.status(200).json({
        ok: true,
        token,
        adminId: admin.id || cleanId,
        role: "admin",
      });
    } else {
      return res.status(401).json({ ok: false, error: "Invalid credentials" });
    }
  } catch (err) {
    return res.status(500).json({ ok: false, error: "Server error" });
  }
};

module.exports = adminLogin;
