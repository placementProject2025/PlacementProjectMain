const mongoose = require('mongoose');

const studentSchema = new mongoose.Schema({
  studentRegisterNumber:{ type: Number, required: true, unique: true },
  studentName:{ type: String, required: true },
  studentDegree:{ type: String, required: true },
  studentBranch:{ type: String, required: true },
  studentGender:{ type: String, enum: ["Male", "Female", "Other"], required: true },
  studentDOB:{type: Date},
  studentTenthPercentage:{ type: Number, required: true, min: 0, max: 100 },
  studentTwelthPercentage:{ type: String },
  studentDiploma:{ type: String },
  studentUGCGPA:{ type: Number, required: true, min: 0, max: 10 },
  studentMobileNumber:{ type: Number, required: true },
  studentEmailID:{ type: String, required: true },
  studentCollegeName:{ type: String, required: true },
  studentGraduationYear:{ type: Number, required: true },
  studentCurrentArrears:{type:Number , required : true , default : 0},
  studentHistoryOfArrears:{ type: Number, required: true, min: 0 },
  studentPlacementInterest:{ type: String, required: true },
  technicalProfiles: {
    leetcode: { type: String, default: "" },
    github: { type: String, default: "" },
    hackerrank: { type: String, default: "" },
  },
  leetcodeAnalyticsCache: {
    username: { type: String, default: "" },
    fetchedAt: { type: Date, default: null },
    data: { type: mongoose.Schema.Types.Mixed, default: null },
  },
  githubAnalyticsCache: {
    username: { type: String, default: "" },
    fetchedAt: { type: Date, default: null },
    data: { type: mongoose.Schema.Types.Mixed, default: null },
  },
}, { timestamps: true }); 


module.exports = (conn) => conn.model("Student", studentSchema);