const mongoose = require('mongoose');

const roleSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true },
    ctc: { type: String, default: null, trim: true },
    description: { type: String, default: null, trim: true },
    rounds: { type: Number, min: 0, max: 10, default: null },
    isLegacy: { type: Boolean, default: false },
  },
  { timestamps: true }
);

const companySchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    description: { type: String, required: true },
    position: { type: String, required: true },
    recruitmentType: {
      type: String,
      enum: ["On Campus", "Off Campus", null],
      default: "On Campus",
    },
    ctc: { type: String, default: null, trim: true },
    jobLocation: { type: String, default: null, trim: true },
    roles: { type: [roleSchema], default: [] },
    tenth: { type: Number, required: true, min: 0, max: 100 },
    twelfth: { type: Number, min: 0, max: 100 },
    diploma: { type: Number, min: 0, max: 100 },
    cgpa: { type: Number, required: true, min: 0, max: 100 },
    historyofArrears: { type: String, required: true },
    currentArrears: { type: String, required: true },
    interviewDate: { type: String, required: true },
    rounds: { type: Number, required: true, min: 0, max: 10 },
  },
  { timestamps: true }
);

module.exports = mongoose.model("Company", companySchema);
