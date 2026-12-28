const mongoose = require("mongoose");

const ShortListSchema = new mongoose.Schema(
  {
    studentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Student",
      required: true,
    },
    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      required: true,
    },
    roleId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },
    roleTitle: {
      type: String,
      default: null,
      trim: true,
    },
    ctc: {
      type: String,
      default: null,
      trim: true,
    },
    shortlistStatus: {
      type: String,
      enum: ["Shortlisted", "Selected", "Not Selected", "In Progress", "Pending"],
      default: "Shortlisted",
    },
    rounds: {
      type: Map,
      of: Boolean,
      default: {},
    },
    finalResult: {
      type: Boolean,
      default: false,
    },
    studentRole: {
      type: String,
      default: null,
    },
  },
  { timestamps: true }
);

ShortListSchema.index({ studentId: 1, companyId: 1, roleId: 1 });
ShortListSchema.index({ companyId: 1, roleId: 1 });

module.exports = mongoose.model("shortList", ShortListSchema);
