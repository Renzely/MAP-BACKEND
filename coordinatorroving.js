const mongoose = require("mongoose");

const coordinatorRovingSchema = new mongoose.Schema(
  {
    crvId: { type: String, required: true, unique: true }, // e.g. "CRV-0001"
    crvSeq: { type: Number, required: true, unique: true }, // sequence counter
    coordinatorId: { type: String, default: "" }, // merch-account _id of coordinator
    coordinatorName: { type: String, required: true },
    accountSupervisor: { type: String, default: "" },
    region: { type: String, default: "" },
    outlets: { type: [String], default: [] }, // outlet names in the package
    payrollAccount: { type: String, default: "" }, // one account for the whole package
    createdBy: { type: String, default: "Unknown" },
    updatedBy: { type: String, default: "" },
  },
  { timestamps: true },
);

module.exports =
  mongoose.models.CoordinatorRoving ||
  mongoose.model("CoordinatorRoving", coordinatorRovingSchema);
