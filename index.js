require("node:dns/promises").setServers(["1.1.1.1", "8.8.8.8"]);
const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const AWS = require("aws-sdk");
const app = express();
app.use(cors());
app.use(express.json());
const auth = require("./auth");
const RecentActivity = require("./recentActivity");
const MerchAccount = require("./MerchAccount");
const ClientProfile = require("./clientProfile");
const bcrypt = require("bcryptjs");
const User = require("./users");
const AdminUser = require("./adminUsers");
const RovingGroup = require("./rovinggroup");
const CoordinatorRoving = require("./coordinatorroving");
const OutletSlot = require("./OutletSlot");
const authMiddleware = require("./auth");
const jwt = require("jsonwebtoken");
require("dotenv").config();

const http = require("http");
const { Server } = require("socket.io");
const Notification = require("./notification");
const { notifyActivity } = require("./notifyActivity");

const nodemailer = require("nodemailer");
const Otp = require("./otp");

const dayjs = require("dayjs");
const utc = require("dayjs/plugin/utc");
const timezone = require("dayjs/plugin/timezone");

dayjs.extend(utc);
dayjs.extend(timezone);

const TZ = "Asia/Manila";

function parsePhilippineDateTimeAlternative(dateStr, timeStr) {
  const dateTimeStr = `${dateStr} ${timeStr}`;

  // Parse using dayjs in Asia/Manila timezone
  const phTime = dayjs.tz(dateTimeStr, "YYYY-MM-DD h:mm A", "Asia/Manila");

  if (!phTime.isValid()) {
    console.error("❌ Invalid PH datetime parse:", dateStr, timeStr);
    return new Date("Invalid");
  }

  // Convert to Date object while keeping the correct local time (Asia/Manila)
  return new Date(phTime.toISOString()); // ← Safe for MongoDB, stores UTC with PH meaning
}

// MongoDB Atlas connection
const uri = process.env.uri;

mongoose
  .connect(uri)
  .then(() => console.log("✅ Connected to MongoDB Atlas"))
  .catch((err) => console.error("❌ MongoDB connection error:", err));

// Returns the native DB handle, waiting for the connection if it isn't ready
// yet. Prevents "Cannot read properties of undefined (reading 'collection')"
// when a request lands before Mongo has finished connecting.
async function getDb() {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connection.asPromise();
  }
  return mongoose.connection.db;
}

// Submission on employes requirements

const s3 = new AWS.S3({
  accessKeyId: process.env.AWS_ACCESS_KEY_ID,
  secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
  region: process.env.AWS_REGION,
});

app.post("/save-requirements-images", (req, res) => {
  const { fileName, fileType } = req.body; // get file type from frontend

  const params = {
    Bucket: "mmp-portal-docs",
    Key: fileName,
    Expires: 60,
    ContentType: fileType, // use the file's actual MIME type
  };

  s3.getSignedUrl("putObject", params, (err, url) => {
    if (err) {
      console.error("S3 Error:", err);
      return res
        .status(500)
        .json({ error: "Failed to generate pre-signed URL" });
    }

    res.json({ url });
  });
});

app.post("/save-requirements-images-client", (req, res) => {
  const { fileName, fileType } = req.body; // get file type from frontend

  const params = {
    Bucket: "mmp-portal-docs-client",
    Key: fileName,
    Expires: 60,
    ContentType: fileType, // use the file's actual MIME type
  };

  s3.getSignedUrl("putObject", params, (err, url) => {
    if (err) {
      console.error("S3 Error:", err);
      return res
        .status(500)
        .json({ error: "Failed to generate pre-signed URL" });
    }

    res.json({ url });
  });
});

// For your date field, also fix it to be in Philippine timezone
function createPhilippineAttendanceDate(input) {
  const base = typeof input === "string" ? new Date(input) : input;
  const phTime = dayjs(base).tz("Asia/Manila");
  return phTime.format("YYYY-MM-DD");
}

app.get("/user/outlets", auth, async (req, res) => {
  try {
    const userEmail = req.user?.email; // Make sure this comes from decoded token

    if (!userEmail)
      return res.status(400).json({ error: "Missing user email" });

    const user = await User.findOne({ email: userEmail });

    if (!user) return res.status(404).json({ error: "User not found" });

    res.json(user.outlet || []);
  } catch (error) {
    console.error("Error in /user/outlets:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

// TEST OUTLETS

// ── GET /outlet-slots → all added slots (shaped like outlets for the frontend) ──
app.get("/outlet-slots", async (req, res) => {
  try {
    const coll = (await getDb()).collection("outletslots");
    const slots = await coll.find({}).toArray();
    const data = slots.map((s) => ({
      id: s.slotId,
      region: s.region || "",
      outlet: s.outlet,
      accountSupervisor: s.accountSupervisor || "",
      adp: s.adp || "",
      payrollAccount: s.payrollAccount || "",
      parentOutlet: s.parentOutlet,
      isSlot: true,
    }));
    return res.status(200).json({ success: true, data });
  } catch (error) {
    console.error("Error in GET /outlet-slots:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to fetch outlet slots." });
  }
});

// ── POST /outlet-slots → create the next slot ("- 2", then "- 3") for a base ──
app.post("/outlet-slots", async (req, res) => {
  try {
    const coll = (await getDb()).collection("outletslots");

    const {
      parentOutlet,
      outlet,
      region,
      accountSupervisor,
      adp,
      payrollAccount,
      createdBy,
    } = req.body;

    if (!parentOutlet || !outlet) {
      return res.status(400).json({
        success: false,
        message: "parentOutlet and outlet are required.",
      });
    }

    // Cap at "- 3": a base may have at most 2 slots (- 2 and - 3).
    const existingCount = await coll.countDocuments({ parentOutlet });
    if (existingCount >= 2) {
      return res.status(400).json({
        success: false,
        message: `"${parentOutlet}" already has - 2 and - 3.`,
      });
    }

    // Reject duplicate slot name.
    const dupe = await coll.findOne({ outlet });
    if (dupe) {
      return res
        .status(400)
        .json({ success: false, message: `"${outlet}" already exists.` });
    }

    // Next numeric slotId (base outlet ids are 1..1243; keep slots well clear).
    const lastArr = await coll.find({}).sort({ slotId: -1 }).limit(1).toArray();
    const nextSlotId = (lastArr[0]?.slotId || 900000) + 1;

    const doc = {
      slotId: nextSlotId,
      parentOutlet,
      outlet,
      region: region || "",
      accountSupervisor: accountSupervisor || "",
      adp: adp || "",
      payrollAccount: payrollAccount || "",
      createdBy: createdBy || "Unknown",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await coll.insertOne(doc);

    return res.status(201).json({
      success: true,
      message: "Outlet slot created.",
      data: {
        id: doc.slotId,
        region: doc.region,
        outlet: doc.outlet,
        accountSupervisor: doc.accountSupervisor,
        adp: doc.adp,
        payrollAccount: doc.payrollAccount,
        parentOutlet: doc.parentOutlet,
        isSlot: true,
      },
    });
  } catch (error) {
    console.error("Error in POST /outlet-slots:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to create outlet slot." });
  }
});

// ── DELETE /outlet-slots/:id → remove one slot by its numeric slotId ──
app.delete("/outlet-slots/:id", async (req, res) => {
  try {
    const coll = (await getDb()).collection("outletslots");

    const slotId = Number(req.params.id);
    if (!slotId || Number.isNaN(slotId)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid slot id." });
    }

    const result = await coll.deleteOne({ slotId });
    if (result.deletedCount === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Slot not found." });
    }

    return res
      .status(200)
      .json({ success: true, message: "Outlet slot removed." });
  } catch (error) {
    console.error("Error in DELETE /outlet-slots/:id:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to remove outlet slot." });
  }
});

// ADMIN USERS

app.post("/get-admin-user", async (req, res) => {
  try {
    const users = await AdminUser.find(); // Returns all documents and fields
    return res.send({ status: 200, data: users });
  } catch (error) {
    return res.status(500).send({ error: error.message });
  }
});

app.post("/get-coordinators", async (req, res) => {
  try {
    const users = await AdminUser.find({
      roleAccount: "COORDINATOR",
    });
    return res.send({ status: 200, data: users });
  } catch (error) {
    return res.status(500).send({ error: error.message });
  }
});

app.get("/notifications", async (req, res) => {
  const { role } = req.query;
  const items = await Notification.find({ targetRoles: role })
    .sort({ date: -1 })
    .limit(30);
  res.json({ data: items });
});

app.post("/notifications/mark-read", async (req, res) => {
  const { user, role } = req.body;
  await Notification.updateMany(
    { targetRoles: role },
    { $addToSet: { readBy: user } },
  );
  res.json({ ok: true });
});

app.get("/test-notif", (req, res) => {
  const io = req.app.get("io");
  io.emit("notification", { message: "TEST popup", date: new Date() });
  res.send("sent");
});

app.put("/assign-coordinator-outlet", async (req, res) => {
  try {
    const { adminUserId, outletName, updatedBy, updatedByRole } = req.body;

    if (!adminUserId || !outletName) {
      return res.status(400).json({
        success: false,
        message: "adminUserId and outletName are required.",
      });
    }

    // ── Get current coordinator BEFORE update ─────────────────────────────
    const currentCoord = await MerchAccount.findById(adminUserId);
    if (!currentCoord) {
      return res
        .status(404)
        .json({ success: false, message: "Coordinator not found." });
    }

    // ── Update coordinator's outlet ───────────────────────────────────────
    const updated = await MerchAccount.findByIdAndUpdate(
      adminUserId,
      {
        $addToSet: { outlet: outletName },
        $push: {
          outletAssignmentHistory: {
            outletName,
            deployStatus: "Active",
            updatedBy: updatedBy || "Unknown",
            updatedAt: new Date(),
          },
        },
      },
      { new: true, runValidators: false },
    );

    if (!updated) {
      return res
        .status(404)
        .json({ success: false, message: "Coordinator not found." });
    }

    // ── Log ───────────────────────────────────────────────────────────────
    const coordName = `${currentCoord.firstName} ${currentCoord.lastName}`;
    const wasAssigned = Array.isArray(currentCoord.outlet)
      ? currentCoord.outlet.includes(outletName)
      : currentCoord.outlet === outletName;

    const activityChanges = [];

    if (!wasAssigned) {
      activityChanges.push({
        field: "Coordinator Assigned to Hub",
        oldValue: "None",
        newValue: outletName,
      });
    }

    activityChanges.push({
      field: "Hub",
      oldValue: outletName,
      newValue: outletName,
    });

    if (activityChanges.filter((c) => c.field !== "Hub").length > 0) {
      await logOutletActivity({
        employeeName: coordName,
        changes: activityChanges,
        updatedBy,
        updatedByRole,
      });
    }

    return res.status(200).json({
      success: true,
      message: "Coordinator outlet assigned.",
      data: updated,
    });
  } catch (error) {
    console.error("Error in /assign-coordinator-outlet:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error.",
      error: error.message,
    });
  }
});

// ADMIN REGISTRATION

app.post("/register-user-admin", async (req, res) => {
  const {
    firstName,
    middleName,
    lastName,
    emailAddress,
    contactNum,
    password,
    roleAccount,
    outlet,
    remarks,
  } = req.body;

  try {
    // Check if user already exists
    const existingUser = await AdminUser.findOne({ emailAddress });
    if (existingUser) {
      return res.send({ status: "error", message: "User already exists!" });
    }

    // Encrypt password
    const encryptedPassword = await bcrypt.hash(password, 8);

    // Determine type based on role (you can adjust logic if needed)
    // let type = 3; // Default type
    // if (roleAccount === "Admin") {
    //   type = 1;
    // }

    // Create new user
    const newUser = await AdminUser.create({
      firstName,
      middleName,
      lastName,
      emailAddress,
      contactNum,
      password: encryptedPassword,
      roleAccount,
      remarks: remarks || "",
      isVerified: false,
      outlet: outlet || [],
      // type,
    });

    res.send({ status: 200, message: "Admin user registered", user: newUser });
  } catch (error) {
    console.error("Registration error:", error);
    res.status(500).send({ status: "error", message: error.message });
  }
});

// ADMIN USER OTP

app.post("/send-otp", async (req, res) => {
  const { email } = req.body;

  try {
    var code = Math.floor(100000 + Math.random() * 900000);
    code = String(code);
    code = code.substring(0, 4);

    const info = await transporter.sendMail({
      from: {
        name: "BMPower",
        address: process.env.EMAIL_USER,
      },
      to: email,
      subject: "OTP code",
      html:
        "<b>Your OTP code is</b> " +
        code +
        "<b>. Do not share this code with others.</b>",
    });

    return res.send({ status: 200, code: code });
  } catch (error) {
    return res.send({ error: error.message });
  }
});

// ADMIN USER UPDATE STATUS

app.put("/update-admin-status", async (req, res) => {
  const { isVerified, emailAddress } = req.body;

  try {
    const updatedUser = await AdminUser.findOneAndUpdate(
      { emailAddress },
      { $set: { isVerified: isVerified } },
      { new: true },
    );

    if (!updatedUser) {
      return res
        .status(404)
        .send({ status: "error", message: "User not found" });
    }

    res.send({ status: 200, message: "Status updated", user: updatedUser });
  } catch (error) {
    res.status(500).send({ status: "error", message: error.message });
  }
});

// ADMIN USER UPDATE OUTLET

app.put("/update-admin-outlet", async (req, res) => {
  const { emailAddress, outlet } = req.body;

  try {
    const updatedUser = await AdminUser.findOneAndUpdate(
      { emailAddress },
      { $set: { outlet } },
      { new: true },
    );

    if (!updatedUser) {
      return res
        .status(404)
        .send({ status: "error", message: "User not found" });
    }

    res.send({
      status: 200,
      message: "User branches updated",
      user: updatedUser,
    });
  } catch (error) {
    res.status(500).send({ status: "error", message: error.message });
  }
});

// EDIT ADMIN

app.put("/update-admin-info", async (req, res) => {
  try {
    const {
      emailAddress,
      firstName,
      middleName,
      lastName,
      contactNum,
      roleAccount,
    } = req.body;

    if (!emailAddress) {
      return res
        .status(400)
        .json({ success: false, message: "emailAddress is required." });
    }
    if (!firstName || !lastName) {
      return res.status(400).json({
        success: false,
        message: "firstName and lastName are required.",
      });
    }
    if (!roleAccount) {
      return res
        .status(400)
        .json({ success: false, message: "roleAccount is required." });
    }

    const updated = await AdminUser.findOneAndUpdate(
      { emailAddress: emailAddress },
      {
        $set: {
          firstName,
          middleName: middleName || "Null",
          lastName,
          contactNum: contactNum || "",
          roleAccount,
          updatedAt: new Date(),
        },
      },
      { new: true },
    );

    if (!updated) {
      return res
        .status(404)
        .json({ success: false, message: "Admin user not found." });
    }

    return res.status(200).json({
      success: true,
      message: "Admin info updated successfully.",
      data: updated,
    });
  } catch (error) {
    console.error("Error in /update-admin-info:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error.",
      error: error.message,
    });
  }
});

// USERS

app.post("/get-all-user", async (req, res) => {
  try {
    const users = await User.find(); // No projection — returns all fields
    return res.send({ status: 200, data: users });
  } catch (error) {
    return res.status(500).send({ error: error.message });
  }
});

app.post("/export-merch-accounts", async (req, res) => {
  try {
    const { remarks, clientAssigned, dateHiredFrom, dateHiredTo } = req.body; // ← add the two date fields

    const filter = {};

    if (remarks && remarks !== "UNFILTERED") {
      filter.remarks = remarks;
    }

    if (clientAssigned && clientAssigned !== "ALL") {
      filter.clientAssigned = {
        $regex: new RegExp(`^${clientAssigned.trim()}$`, "i"),
      };
    }

    // ← use `filter` (not `query`), and only apply when values are present
    if (dateHiredFrom || dateHiredTo) {
      filter.dateHired = {};
      if (dateHiredFrom) filter.dateHired.$gte = new Date(dateHiredFrom);
      if (dateHiredTo)
        filter.dateHired.$lte = new Date(dateHiredTo + "T23:59:59");
    }

    const data = await MerchAccount.find(filter).lean();

    const formatted = data.map((emp, index) => ({
      Company: emp.company,
      Client: emp.clientAssigned,
      EmployeeNo: emp.employeeNo,
      Fullname: `${emp.lastName || ""}, ${[
        emp.firstName,
        emp.middleName,
        emp.suffix,
      ]
        .filter(Boolean)
        .join(" ")}`.trim(),
      Status: emp.status,
      Remarks: emp.remarks,
      Position: emp.position,
      Region: emp.region || "",
      Outlet: emp.outlet || "",
      Contact: emp.contact,
      Email: emp.email || "",
      Birthday: emp.birthday
        ? dayjs(emp.birthday).tz(TZ).format("MM/DD/YYYY")
        : "",
      Age: emp.age,
      DateHired: emp.dateHired
        ? dayjs(emp.dateHired).tz(TZ).format("MM/DD/YYYY")
        : "",
      DateResigned: emp.dateResigned
        ? dayjs(emp.dateResigned).tz(TZ).format("MM/DD/YYYY")
        : "",
      HomeAddress: emp.homeAddress,
      ModeOfDisbursement: emp.modeOfDisbursement,
      AccountNumber: emp.accountNumber || "",
      SSS: emp.sss || "",
      PhilHealth: emp.philhealth || "",
      HDMF: emp.hdmf || "",
      Tin: emp.tin || "",
    }));

    return res.send({ status: 200, data: formatted });
  } catch (error) {
    console.error("Export Error:", error);
    return res.status(500).send({ error: error.message });
  }
});

app.put("/update-employee/:id", async (req, res) => {
  try {
    const employeeId = req.params.id;
    const updatedData = req.body;

    // ✅ Validate employee ID
    if (!mongoose.Types.ObjectId.isValid(employeeId)) {
      return res.status(400).json({ message: "Invalid employee ID" });
    }

    // ✅ Fetch original employee data
    const original = await MerchAccount.findById(employeeId);
    if (!original) {
      return res.status(404).json({ message: "Employee not found" });
    }

    // ✅ Update employee
    const result = await MerchAccount.findByIdAndUpdate(
      employeeId,
      { $set: updatedData },
      { new: true },
    );

    // ✅ Readable field names for tracking
    const fieldLabels = {
      company: "Company",
      status: "Status",
      remarks: "Remarks",
      employeeNo: "Employee Number",
      firstName: "First Name",
      middleName: "Middle Name",
      lastName: "Last Name",
      modeOfDisbursement: "Mode of Disbursement",
      accountNumber: "Account Number",
      contact: "Contact Number",
      email: "Email Address",
      birthday: "Birthday",
      age: "Age",
      sss: "SSS",
      philhealth: "PhilHealth",
      hdmf: "HDMF",
      tin: "TIN",
      position: "Position",
      dateHired: "Date Hired",
      dateResigned: "Date Resigned",
      reasonForLeaving: "Reason for Leaving",
      homeAddress: "Home Address",
      silBalance: "SIL Balance",
      clientAssigned: "Client Assigned",
      dateClearance: "Date Clearance Started",
      clearanceStatus: "Clearance Status",
      dateCleared: "Date Cleared",
      dateLastPay: "Date Last Pay",
      verdictCalled: "Verdict",
    };

    // ✅ Detect changes
    const changes = [];
    for (const key in updatedData) {
      const newValue = updatedData[key];
      const oldValue = original[key];

      if (
        (newValue === undefined && oldValue === undefined) ||
        (newValue === "" && oldValue === "") ||
        JSON.stringify(newValue) === JSON.stringify(oldValue)
      ) {
        continue; // Skip unchanged values
      }

      const label = fieldLabels[key] || key;
      changes.push({
        field: label,
        oldValue: oldValue ?? "N/A",
        newValue: newValue ?? "N/A",
      });
    }

    // ✅ Identify admin who made the update
    let adminName = "Unknown Admin";
    let admin = null;

    if (updatedData.updatedBy) {
      if (mongoose.Types.ObjectId.isValid(updatedData.updatedBy)) {
        admin = await AdminUser.findById(updatedData.updatedBy);
      } else {
        admin = await AdminUser.findOne({
          emailAddress: updatedData.updatedBy,
        });
      }
    }

    if (admin) {
      adminName =
        `${admin.firstName || ""} ${admin.lastName || ""}`.trim() ||
        admin.emailAddress ||
        admin.roleAccount ||
        "Unknown Admin";
    } else if (updatedData.updatedBy) {
      adminName = updatedData.updatedBy; // fallback if not found
    }

    // ✅ Save recent activity log
    // ✅ Save recent activity log
    if (changes.length > 0) {
      const isSPX = (original.clientAssigned || "")
        .toUpperCase()
        .includes("SPX");

      const employeeName =
        `${original.firstName || ""} ${original.lastName || ""}`.trim();

      // capture the created activity
      const savedActivity = await RecentActivity.create({
        employeeName,
        updatedBy: adminName,
        changes,
        date: new Date(),
      });

      // notify — wrapped so a notification failure NEVER fails the update
      try {
        const io = req.app.get("io");
        await notifyActivity(
          io,
          {
            employeeName,
            updatedBy: adminName,
            updatedByRole: updatedData.updatedByRole || "",
            activityType: "UPDATE",
            changes,
            date: new Date(),
            activityId: savedActivity?._id,
          },
          isSPX ? "SPX" : "CORE",
        );
      } catch (notifyErr) {
        console.error(
          "Notification failed (update still saved):",
          notifyErr.message,
        );
      }
    }

    // ✅ Send success response
    res.status(200).json({
      message: "Employee details updated successfully!",
      updatedEmployee: result,
    });
  } catch (error) {
    console.error("❌ Error updating employee:", error);
    res.status(500).json({ message: "Server error", error });
  }
});

app.get("/recent-activities", async (req, res) => {
  try {
    const activities = await RecentActivity.find().sort({ date: -1 });

    res.status(200).json({ data: activities });
  } catch (error) {
    console.error("❌ Error fetching recent activities:", error);
    res.status(500).json({ message: "Server error", error });
  }
});

app.post("/log-export", async (req, res) => {
  try {
    const { exportName, rowCount, clientAssigned, updatedBy, updatedByRole } =
      req.body;

    if (!updatedBy) {
      return res.status(400).json({ message: "Missing user info" });
    }

    const savedActivity = await RecentActivity.create({
      employeeName: exportName || "Export",
      date: new Date(),
      updatedBy: updatedBy || "Unknown",
      updatedByRole: updatedByRole || "",
      activityType: "EXPORT",
      changes: [
        { field: "Export", oldValue: "—", newValue: exportName || "Export" },
        { field: "Client", oldValue: "—", newValue: clientAssigned || "—" },
        { field: "Records", oldValue: "—", newValue: String(rowCount ?? 0) },
      ],
    });

    try {
      const io = req.app.get("io");
      const isSPX = (clientAssigned || "").toUpperCase().includes("SPX");
      await notifyActivity(io, savedActivity, isSPX ? "SPX" : "CORE");
    } catch (notifyErr) {
      console.error("Failed to notify export activity:", notifyErr);
    }

    return res
      .status(200)
      .json({ message: "Export logged", data: savedActivity });
  } catch (error) {
    console.error("Error logging export:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
});

app.post("/check-duplicate-ids", async (req, res) => {
  try {
    const { sss, philhealth, hdmf, tin } = req.body;

    // Normalize once. Blank/placeholder inputs are ignored entirely.
    const norm = (v) => (v === null || v === undefined ? "" : String(v).trim());
    const inSss = norm(sss);
    const inPhil = norm(philhealth);
    const inHdmf = norm(hdmf);
    const inTin = norm(tin);

    const conditions = [];
    if (inSss) conditions.push({ sss: inSss });
    if (inPhil) conditions.push({ philhealth: inPhil });
    if (inHdmf) conditions.push({ hdmf: inHdmf });
    if (inTin) conditions.push({ tin: inTin });

    if (conditions.length === 0) {
      return res.status(200).json({ message: "No duplicates found." });
    }

    const existing = await MerchAccount.find({ $or: conditions }).lean();

    const duplicates = {};
    const conflicts = {}; // which record each duplicate matched

    existing.forEach((record) => {
      const who =
        `${record.lastName || ""}, ${record.firstName || ""}`.trim() +
        (record.employeeNo ? ` (Emp #${record.employeeNo})` : "");

      // Only a duplicate when BOTH sides are non-empty AND equal after trim.
      if (inSss && norm(record.sss) === inSss) {
        duplicates.sss = `SSS number already used by ${who}.`;
        conflicts.sss = who;
      }
      if (inPhil && norm(record.philhealth) === inPhil) {
        duplicates.philhealth = `PhilHealth number already used by ${who}.`;
        conflicts.philhealth = who;
      }
      if (inHdmf && norm(record.hdmf) === inHdmf) {
        duplicates.hdmf = `HDMF number already used by ${who}.`;
        conflicts.hdmf = who;
      }
      if (inTin && norm(record.tin) === inTin) {
        duplicates.tin = `TIN number already used by ${who}.`;
        conflicts.tin = who;
      }
    });

    if (Object.keys(duplicates).length > 0) {
      return res.status(409).json({
        message: "Duplicate detected.",
        duplicates,
        conflicts,
      });
    }

    return res.status(200).json({ message: "No duplicates found." });
  } catch (error) {
    console.error("Error checking duplicates:", error);
    return res.status(500).json({ message: "Server error." });
  }
});

app.put("/update-client-profile/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const updateData = req.body;

    // Optional: prevent updating system fields
    delete updateData._id;
    delete updateData.createdAt;
    delete updateData.createdBy;

    const updatedClient = await ClientProfile.findByIdAndUpdate(
      id,
      {
        ...updateData,
        updatedAt: new Date(),
      },
      {
        new: true, // return updated document
        runValidators: true,
      },
    );

    if (!updatedClient) {
      return res.status(404).json({
        message: "Client profile not found",
      });
    }

    res.status(200).json({
      message: "Client profile updated successfully",
      data: updatedClient,
    });
  } catch (error) {
    console.error("Update client profile error:", error);

    res.status(500).json({
      message: "Failed to update client profile",
      error: error.message,
    });
  }
});

// fetch client profile

app.get("/get-client-profiles", async (req, res) => {
  try {
    const clients = await ClientProfile.find().sort({ createdAt: -1 });
    res.status(200).json(clients);
  } catch (error) {
    console.error("Error fetching client profiles:", error);
    res.status(500).json({ message: "Failed to fetch client profiles" });
  }
});

// ClientProfile

app.post("/create-client-profile", async (req, res) => {
  try {
    const {
      company,
      businessType,
      clientProfile,
      clientAddress,
      billingAddress,
      firstName,
      middleName,
      lastName,
      jobTitle,
      primaryContact,
      clientDepartment,
      contact,
      email,
      tin,
      paymentTerm,
      contractSD,
      contractED,
      clientWebsite,
      createdBy,
      requirementsImages,
    } = req.body;

    // ✅ FIX 1: Proper required-field check
    if (
      !company ||
      !businessType ||
      !clientProfile ||
      !clientAddress ||
      !firstName ||
      !middleName ||
      !lastName ||
      !jobTitle ||
      typeof primaryContact === "undefined" || // ✅ boolean-safe
      !clientDepartment ||
      !contact ||
      // !email ||
      !tin ||
      !contractSD ||
      !contractED ||
      !createdBy
    ) {
      return res.status(400).json({ message: "Missing required fields" });
    }

    // ✅ FIX 2: Convert primaryContact safely
    const isPrimaryContact =
      primaryContact === true ||
      primaryContact === "true" ||
      primaryContact === "Primary";

    // ✅ CONTACT FORMAT
    if (!/^[0-9]{11}$/.test(contact)) {
      return res.status(400).json({
        message: "Contact number must be exactly 11 digits",
      });
    }

    // ✅ TIN FORMAT
    if (!/^[0-9]{12}$/.test(tin)) {
      return res.status(400).json({
        message: "TIN must be exactly 12 digits",
      });
    }

    // ✅ CONTRACT DATE VALIDATION
    if (new Date(contractED) < new Date(contractSD)) {
      return res.status(400).json({
        message: "Contract end date must be after start date",
      });
    }

    // ✅ DUPLICATE CHECKS
    const duplicateFields = [];
    const fieldsToCheck = { tin, email, contact };

    for (const [key, value] of Object.entries(fieldsToCheck)) {
      if (value?.trim()) {
        const exists = await ClientProfile.findOne({ [key]: value });
        if (exists) duplicateFields.push(key.toUpperCase());
      }
    }

    if (duplicateFields.length > 0) {
      return res.status(409).json({
        message: `Duplicate found in: ${duplicateFields.join(", ")}`,
      });
    }

    // ✅ CREATE CLIENT PROFILE
    const newClientProfile = new ClientProfile({
      company,
      businessType,
      clientProfile,
      clientAddress,
      billingAddress: billingAddress || "",
      firstName,
      middleName,
      lastName,
      jobTitle,
      primaryContact: isPrimaryContact, // ✅ FIXED
      clientDepartment,
      contact,
      email: email.trim(),
      tin: tin.trim(),
      paymentTerm,
      contractSD,
      contractED,
      clientWebsite: clientWebsite || "",
      requirementsImages: requirementsImages || [],
      createdBy,
      status: "Active",
    });

    await newClientProfile.save();

    return res.status(200).json({
      message: "Client profile created successfully",
      data: newClientProfile,
    });
  } catch (error) {
    console.error("Error creating client profile:", error);

    if (error.code === 11000) {
      const dupField = Object.keys(error.keyPattern)[0].toUpperCase();
      return res.status(409).json({
        message: `Duplicate found in: ${dupField}`,
      });
    }

    return res.status(500).json({ message: "Internal server error" });
  }
});

app.get("/get-employee-counts-by-client", async (req, res) => {
  try {
    const counts = await MerchAccount.aggregate([
      {
        $match: {
          status: "Active",
        },
      },
      {
        $group: {
          _id: {
            company: "$company",
            clientAssigned: "$clientAssigned",
          },
          employeeCount: { $sum: 1 },
        },
      },
      {
        $project: {
          _id: 0,
          company: "$_id.company",
          clientAssigned: "$_id.clientAssigned",
          employeeCount: 1,
        },
      },
    ]);

    res.status(200).json(counts);
  } catch (error) {
    console.error("Error fetching employee counts:", error);
    res.status(500).json({ message: "Failed to fetch employee counts" });
  }
});

app.post("/create-merch-account", async (req, res) => {
  try {
    const {
      company,
      status,
      remarks,
      riderid,
      riderstatus,
      department,
      employeeNo,
      firstName,
      suffix,
      middleName,
      lastName,
      modeOfDisbursement,
      accountNumber,
      contact,
      email,
      birthday,
      age,
      sss,
      philhealth,
      hdmf,
      tin,
      position,
      proviDate,
      dateHired,
      dateResigned,
      homeAddress,
      silBalance,
      clientAssigned,
      outlet,
      region,
      requirementsImages,
      createdBy,
    } = req.body;

    const isApplicant = status === "Applicant";

    /* ---------------- REQUIRED FIELD VALIDATION ---------------- */

    if (!company || !status || !remarks || !firstName || !lastName) {
      return res.status(400).json({ message: "Missing required fields" });
    }

    if (isApplicant) {
      // Applicant-specific required fields
      if (
        !contact ||
        !birthday ||
        !position ||
        !homeAddress ||
        !clientAssigned ||
        !modeOfDisbursement
      ) {
        return res
          .status(400)
          .json({ message: "Missing required Applicant fields" });
      }
    } else {
      // Employee required fields
      if (
        // !employeeNo ||
        !modeOfDisbursement ||
        !contact ||
        !birthday ||
        !position ||
        !dateHired ||
        !homeAddress ||
        !clientAssigned ||
        silBalance === undefined
      ) {
        return res
          .status(400)
          .json({ message: "Missing required Employee fields" });
      }
    }

    if (!createdBy) {
      return res.status(400).json({ message: "Missing admin creator info" });
    }

    /* ---------------- DUPLICATE CHECKS ---------------- */

    const duplicateFields = [];
    const optionalFields = { email, sss, philhealth, hdmf, tin };

    for (const [key, value] of Object.entries(optionalFields)) {
      if (value?.trim()) {
        const exists = await MerchAccount.findOne({ [key]: value });
        if (exists) duplicateFields.push(key.toUpperCase());
      }
    }

    if (duplicateFields.length > 0) {
      return res.status(409).json({
        message: `Duplicate found in: ${duplicateFields.join(", ")}`,
      });
    }

    /* ---------------- CREATE ACCOUNT ---------------- */

    const newAccount = new MerchAccount({
      company,
      status,
      remarks,
      employeeNo: isApplicant ? null : employeeNo,
      riderid,
      riderstatus,
      department,
      firstName,
      suffix,
      middleName,
      lastName,
      modeOfDisbursement: modeOfDisbursement || null,
      accountNumber:
        modeOfDisbursement === "TBA" || !accountNumber ? null : accountNumber,
      contact,
      email: email?.trim() || undefined,
      birthday,
      age: age || null,
      sss: sss?.trim() || undefined,
      philhealth: philhealth?.trim() || undefined,
      hdmf: hdmf?.trim() || undefined,
      tin: tin?.trim() || undefined,
      position,
      proviDate: isApplicant ? null : proviDate,
      dateHired: isApplicant ? null : dateHired,
      dateResigned,
      homeAddress,
      silBalance: isApplicant ? null : silBalance,
      clientAssigned,
      outlet: outlet?.trim() || undefined,
      region: region?.trim() || undefined,
      requirementsImages: requirementsImages || [],
      createdBy,
    });

    await newAccount.save();

    try {
      const isSPX =
        (clientAssigned || "").toUpperCase().includes("SPX") ||
        (company || "").toUpperCase().includes("SPX");

      const savedActivity = await RecentActivity.create({
        employeeName: `${firstName} ${lastName}`,
        date: new Date(),
        updatedBy: createdBy || "Unknown",
        updatedByRole: req.body.createdByRole || "",
        activityType: "NEW_EMPLOYEE",
        changes: [
          { field: "Company", oldValue: "—", newValue: company },
          { field: "Client Assigned", oldValue: "—", newValue: clientAssigned },
          { field: "Position", oldValue: "—", newValue: position },
          { field: "Status", oldValue: "—", newValue: status },
          { field: "Remarks", oldValue: "—", newValue: remarks },
        ],
      });
      const io = req.app.get("io");
      await notifyActivity(io, savedActivity, isSPX ? "SPX" : "CORE");
    } catch (logErr) {
      console.error("Failed to log new employee activity:", logErr);
    }

    return res.status(200).json({
      message: "Account created successfully",
      data: newAccount,
    });
  } catch (error) {
    console.error("Error creating merch account:", error);

    if (error.code === 11000) {
      const dupField = Object.keys(error.keyPattern)[0].toUpperCase();
      return res.status(409).json({
        message: `Duplicate found in: ${dupField}`,
      });
    }

    return res.status(500).json({ message: "Internal server error" });
  }
});

app.put("/assign-outlet-spx", async (req, res) => {
  try {
    const mongoose = require("mongoose");
    const {
      outletName,
      region,
      employeeId,
      deployStatus,
      deployDate,
      undeployDate,
      updatedBy,
      updatedByRole,
    } = req.body;

    if (!outletName || !deployStatus || !employeeId) {
      return res.status(400).json({
        success: false,
        message: "outletName, deployStatus, and employeeId are required.",
      });
    }

    let empObjectId;
    try {
      empObjectId = new mongoose.Types.ObjectId(employeeId);
    } catch (e) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid employeeId format." });
    }

    const currentDoc = await MerchAccount.collection.findOne({
      _id: empObjectId,
    });
    if (!currentDoc) {
      return res
        .status(404)
        .json({ success: false, message: "Employee not found." });
    }

    const setFields = {
      outlet: outletName,
      region: region || "",
      deployStatus,
      deployDate: deployDate ? new Date(deployDate) : null,
      undeployDate: undeployDate ? new Date(undeployDate) : null,
      updatedAt: new Date(),
    };

    const existingOutlets = Array.isArray(currentDoc.outletsAssigned)
      ? currentDoc.outletsAssigned.filter(Boolean)
      : [];
    setFields.outletsAssigned = existingOutlets.includes(outletName)
      ? existingOutlets
      : [...existingOutlets, outletName];

    const historyEntry = {
      _id: new mongoose.Types.ObjectId(),
      outletName,
      deployStatus,
      deployDate: deployDate ? new Date(deployDate) : null,
      undeployDate: undeployDate ? new Date(undeployDate) : null,
      applicantStatus: "",
      updatedBy: updatedBy || "Unknown",
      updatedAt: new Date(),
    };

    await MerchAccount.collection.updateOne(
      { _id: empObjectId },
      {
        $set: setFields,
        $push: { outletAssignmentHistory: historyEntry },
      },
    );

    // ── Log to Recent Activity ────────────────────────────────────────────
    const employeeName = `${currentDoc.firstName} ${currentDoc.lastName}`;
    const activityChanges = [];

    if ((currentDoc.deployStatus || "") !== deployStatus) {
      activityChanges.push({
        field: "Deploy Status",
        oldValue: currentDoc.deployStatus || "—",
        newValue: deployStatus,
      });
    }

    if ((currentDoc.outlet || "") !== outletName) {
      activityChanges.push({
        field: "Hub Assigned",
        oldValue: currentDoc.outlet || "—",
        newValue: outletName,
      });
    }

    const oldDeployDate = currentDoc.deployDate
      ? new Date(currentDoc.deployDate).toISOString().split("T")[0]
      : null;
    const newDeployDate = deployDate || null;
    if (oldDeployDate !== newDeployDate) {
      activityChanges.push({
        field: "Deploy Date",
        oldValue: oldDeployDate || "—",
        newValue: newDeployDate || "—",
      });
    }

    const oldUndeployDate = currentDoc.undeployDate
      ? new Date(currentDoc.undeployDate).toISOString().split("T")[0]
      : null;
    const newUndeployDate = undeployDate || null;
    if (oldUndeployDate !== newUndeployDate) {
      activityChanges.push({
        field: "Undeploy Date",
        oldValue: oldUndeployDate || "—",
        newValue: newUndeployDate || "—",
      });
    }

    if (activityChanges.filter((c) => c.field !== "Outlet").length > 0) {
      await logOutletActivity({
        employeeName,
        changes: activityChanges,
        updatedBy,
        updatedByRole,
      });

      const io = req.app.get("io");
      await notifyActivity(
        io,
        {
          employeeName,
          updatedBy: updatedBy || "Unknown",
          updatedByRole: updatedByRole || "",
          activityType: "UPDATE",
          changes: activityChanges, // <-- add
          outletName, // <-- add
          date: new Date(),
        },
        "SPX",
      );
    }

    // ─────────────────────────────────────────────────────────────────────

    const verified = await MerchAccount.collection.findOne({
      _id: empObjectId,
    });
    return res.status(200).json({
      success: true,
      message: "SPX outlet assignment saved.",
      data: verified,
    });
  } catch (error) {
    console.error("Error in /assign-outlet-spx:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error.",
      error: error.message,
    });
  }
});

async function logOutletActivity({
  employeeName,
  changes,
  updatedBy,
  updatedByRole,
}) {
  try {
    await RecentActivity.create({
      employeeName,
      date: new Date(),
      updatedBy: updatedBy || "Unknown",
      updatedByRole: updatedByRole || "",
      changes,
    });
  } catch (err) {
    console.error("Failed to log recent activity:", err);
  }
}

app.put("/transfer-outlet", async (req, res) => {
  const mongoose = require("mongoose");
  try {
    const {
      incomingEmployeeId,
      targetOutletName,
      sourceOutletName,
      sittingEmployeeId,
      deployDate,
      updatedBy,
      updatedByRole,
    } = req.body;

    if (!incomingEmployeeId || !targetOutletName || !sourceOutletName) {
      return res.status(400).json({
        success: false,
        message:
          "incomingEmployeeId, targetOutletName, and sourceOutletName are required.",
      });
    }

    const isSwap =
      !!sittingEmployeeId && sittingEmployeeId !== incomingEmployeeId;
    const today = deployDate ? new Date(deployDate) : new Date();

    let incomingId, sittingId;
    try {
      incomingId = new mongoose.Types.ObjectId(incomingEmployeeId);
      if (isSwap) sittingId = new mongoose.Types.ObjectId(sittingEmployeeId);
    } catch (e) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid employee id format." });
    }

    const incomingDoc = await MerchAccount.collection.findOne({
      _id: incomingId,
    });
    if (!incomingDoc) {
      return res
        .status(404)
        .json({ success: false, message: "Incoming merchandiser not found." });
    }
    let sittingDoc = null;
    if (isSwap) {
      sittingDoc = await MerchAccount.collection.findOne({ _id: sittingId });
      if (!sittingDoc) {
        return res.status(404).json({
          success: false,
          message: "Sitting merchandiser not found.",
        });
      }
    }

    const nameOf = (d) => `${d.firstName} ${d.lastName}`;

    const deployedSet = (outletName) => ({
      deployStatus: "Deployed",
      deploymentType: "Stationary",
      employmentStatus: "Regular",
      outletsAssigned: [outletName],
      applicantStatus: "",
      backOutReason: "",
      targetOnboardDate: null,
      temporaryDeployEndDate: null,
      undeployDate: null,
      deployDate: today,
      updatedAt: new Date(),
    });

    const historyFor = (outletName, note) => ({
      _id: new mongoose.Types.ObjectId(),
      outletName,
      deployStatus: "Deployed",
      deploymentType: "Stationary",
      employmentStatus: "Regular",
      deployDate: today,
      undeployDate: null,
      applicantStatus: "",
      note,
      updatedBy: updatedBy || "Unknown",
      updatedAt: new Date(),
    });

    const doWork = async (opts = {}) => {
      await MerchAccount.collection.updateOne(
        { _id: incomingId },
        {
          $set: deployedSet(targetOutletName),
          $push: {
            outletAssignmentHistory: historyFor(
              targetOutletName,
              isSwap
                ? `Transferred from ${sourceOutletName} (swap with ${nameOf(sittingDoc)})`
                : `Transferred from ${sourceOutletName}`,
            ),
          },
        },
        opts,
      );

      if (isSwap) {
        await MerchAccount.collection.updateOne(
          { _id: sittingId },
          {
            $set: deployedSet(sourceOutletName),
            $push: {
              outletAssignmentHistory: historyFor(
                sourceOutletName,
                `Transferred from ${targetOutletName} (swap with ${nameOf(incomingDoc)})`,
              ),
            },
          },
          opts,
        );
      }
    };

    const session = MerchAccount.collection.client
      ? await MerchAccount.collection.client.startSession()
      : null;

    if (session) {
      try {
        await session.withTransaction(async () => {
          await doWork({ session });
        });
      } finally {
        await session.endSession();
      }
    } else {
      await doWork();
    }

    // Activity log + notification (best-effort)
    const changesFor = (person, fromOutlet, toOutlet) => [
      {
        field: "Deploy Status",
        oldValue: person.deployStatus || "—",
        newValue: "Deployed",
      },
      { field: "Outlet Assigned", oldValue: fromOutlet, newValue: toOutlet },
      { field: "Outlet", oldValue: toOutlet, newValue: toOutlet },
    ];

    try {
      const io = req.app.get("io");

      await logOutletActivity({
        employeeName: nameOf(incomingDoc),
        changes: changesFor(incomingDoc, sourceOutletName, targetOutletName),
        updatedBy,
        updatedByRole,
      });
      await notifyActivity(
        io,
        {
          employeeName: nameOf(incomingDoc),
          updatedBy: updatedBy || "Unknown",
          updatedByRole: updatedByRole || "",
          activityType: "UPDATE",
          changes: changesFor(incomingDoc, sourceOutletName, targetOutletName),
          outletName: targetOutletName,
          date: new Date(),
        },
        "CORE",
      );

      if (isSwap) {
        await logOutletActivity({
          employeeName: nameOf(sittingDoc),
          changes: changesFor(sittingDoc, targetOutletName, sourceOutletName),
          updatedBy,
          updatedByRole,
        });
        await notifyActivity(
          io,
          {
            employeeName: nameOf(sittingDoc),
            updatedBy: updatedBy || "Unknown",
            updatedByRole: updatedByRole || "",
            activityType: "UPDATE",
            changes: changesFor(sittingDoc, targetOutletName, sourceOutletName),
            outletName: sourceOutletName,
            date: new Date(),
          },
          "CORE",
        );
      }
    } catch (logErr) {
      console.error("transfer-outlet: logging failed (non-fatal):", logErr);
    }

    return res.status(200).json({
      success: true,
      mode: isSwap ? "swap" : "move",
      message: isSwap
        ? `Swap complete: ${nameOf(incomingDoc)} to ${targetOutletName}, ${nameOf(sittingDoc)} to ${sourceOutletName}.`
        : `Transfer complete: ${nameOf(incomingDoc)} to ${targetOutletName}.`,
    });
  } catch (error) {
    console.error("Error in /transfer-outlet:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error during transfer.",
      error: error.message,
    });
  }
});

app.put("/assign-outlet", async (req, res) => {
  try {
    const mongoose = require("mongoose");
    const {
      outletName,
      employeeId,
      deployStatus,
      deploymentType,
      employmentStatus,
      rateCardId,
      deployDate,
      undeployDate,
      applicantStatus,
      backOutReason,
      targetOnboardDate,
      temporaryDeployEndDate,
      updatedBy,
      updatedByRole,
    } = req.body;
    if (!outletName || !deployStatus) {
      return res.status(400).json({
        success: false,
        message: "outletName and deployStatus are required.",
      });
    }

    let empObjectId;
    if (employeeId) {
      try {
        empObjectId = new mongoose.Types.ObjectId(employeeId);
      } catch (e) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid employeeId format." });
      }
    }

    if (!employeeId) {
      await MerchAccount.collection.updateMany(
        {
          clientAssigned: { $regex: /ECOSSENTIAL FOODS CORP/i },
          outletsAssigned: outletName,
        },
        { $pull: { outletsAssigned: outletName } },
      );
      return res
        .status(200)
        .json({ success: true, message: "Outlet assignment cleared." });
    }

    // ── Step 1: Remove outlet from any OTHER employee ─────────────────────────
    await MerchAccount.collection.updateMany(
      {
        clientAssigned: { $regex: /ECOSSENTIAL FOODS CORP/i },
        outletsAssigned: outletName,
        _id: { $ne: empObjectId },
      },
      { $pull: { outletsAssigned: outletName } },
    );

    // ── Step 2: Get current doc BEFORE update (for old values) ────────────────
    const currentDoc = await MerchAccount.collection.findOne({
      _id: empObjectId,
    });
    if (!currentDoc) {
      return res
        .status(404)
        .json({ success: false, message: "Employee not found." });
    }

    const employeeName = `${currentDoc.firstName} ${currentDoc.lastName}`;

    // ── Step 3: Build the new outletsAssigned array ──────────────────────────
    const existingOutlets = Array.isArray(currentDoc.outletsAssigned)
      ? currentDoc.outletsAssigned.filter(Boolean)
      : [];

    const newOutletsAssigned =
      deploymentType === "Roving"
        ? existingOutlets.includes(outletName)
          ? existingOutlets
          : [...existingOutlets, outletName]
        : [outletName];

    // ── Step 4: Build $set fields ─────────────────────────────────────────────
    const setFields = {
      deployStatus,
      deploymentType: deploymentType || "Stationary",
      employmentStatus: employmentStatus || "Regular",
      rateCardId: rateCardId ?? null,
      outletsAssigned: newOutletsAssigned,
      updatedAt: new Date(),
    };

    if (deployStatus === "Deployed") {
      setFields.applicantStatus = "";
      setFields.backOutReason = "";
      setFields.targetOnboardDate = null;
      setFields.temporaryDeployEndDate = null;
      setFields.undeployDate = null;
      if (deployDate) setFields.deployDate = new Date(deployDate);
    } else if (deployStatus === "Reliever Deployed") {
      setFields.applicantStatus = "";
      setFields.backOutReason = "";
      setFields.targetOnboardDate = null;
      setFields.undeployDate = null;
      if (deployDate) setFields.deployDate = new Date(deployDate);
      setFields.temporaryDeployEndDate = temporaryDeployEndDate
        ? new Date(temporaryDeployEndDate)
        : null;
    } else {
      // Undeployed
      setFields.applicantStatus = applicantStatus || "";
      setFields.backOutReason = backOutReason || "";
      setFields.temporaryDeployEndDate = null;
      if (targetOnboardDate) {
        setFields.targetOnboardDate = new Date(targetOnboardDate);
      } else if (targetOnboardDate === "") {
        setFields.targetOnboardDate = null;
      }
      setFields.deployDate = null;
      if (undeployDate) setFields.undeployDate = new Date(undeployDate);
    }

    const historyEntry = {
      _id: new mongoose.Types.ObjectId(),
      outletName,
      deployStatus,
      deploymentType: deploymentType || "Stationary",
      employmentStatus: employmentStatus || "Regular",
      rateCardId: rateCardId ?? null,
      deployDate: deployDate ? new Date(deployDate) : null,
      undeployDate: undeployDate ? new Date(undeployDate) : null,
      applicantStatus: applicantStatus || "",
      backOutReason: backOutReason || "",
      targetOnboardDate: targetOnboardDate ? new Date(targetOnboardDate) : null,
      temporaryDeployEndDate: temporaryDeployEndDate
        ? new Date(temporaryDeployEndDate)
        : null,
      updatedBy: updatedBy || "Unknown",
      updatedAt: new Date(),
    };

    // ── Step 5: Update ────────────────────────────────────────────────────────
    await MerchAccount.collection.updateOne(
      { _id: empObjectId },
      {
        $set: setFields,
        $push: { outletAssignmentHistory: historyEntry },
      },
    );

    // ── Step 6: Build activity log changes (old → new) ────────────────────────
    const activityChanges = [];

    if (
      (currentDoc.deploymentType || "Stationary") !==
      (deploymentType || "Stationary")
    ) {
      activityChanges.push({
        field: "Type of Deployment",
        oldValue: currentDoc.deploymentType || "Stationary",
        newValue: deploymentType || "Stationary",
      });
    }

    // Employment Status change
    if (
      (currentDoc.employmentStatus || "Regular") !==
      (employmentStatus || "Regular")
    ) {
      activityChanges.push({
        field: "Employment Status",
        oldValue: currentDoc.employmentStatus || "Regular",
        newValue: employmentStatus || "Regular",
      });
    }

    // Outlet assignment (first time)
    if (!existingOutlets.includes(outletName)) {
      activityChanges.push({
        field: "Outlet Assigned",
        oldValue: "None",
        newValue: outletName,
      });
    }

    // Deploy Status change
    if ((currentDoc.deployStatus || "Undeployed") !== deployStatus) {
      activityChanges.push({
        field: "Deploy Status",
        oldValue: currentDoc.deployStatus || "Undeployed",
        newValue: deployStatus,
      });
    }

    // Deploy Date change
    const oldDeployDate = currentDoc.deployDate
      ? new Date(currentDoc.deployDate).toISOString().split("T")[0]
      : null;
    const newDeployDate = deployDate || null;
    if (deployStatus === "Deployed" || deployStatus === "Reliever Deployed") {
      if (oldDeployDate !== newDeployDate) {
        activityChanges.push({
          field: "Deploy Date",
          oldValue: oldDeployDate || "—",
          newValue: newDeployDate || "—",
        });
      }
    }

    // Undeploy Date change
    const oldUndeployDate = currentDoc.undeployDate
      ? new Date(currentDoc.undeployDate).toISOString().split("T")[0]
      : null;
    const newUndeployDate = undeployDate || null;
    if (deployStatus === "Undeployed" && oldUndeployDate !== newUndeployDate) {
      activityChanges.push({
        field: "Undeploy Date",
        oldValue: oldUndeployDate || "—",
        newValue: newUndeployDate || "—",
      });
    }

    // Reliever End Date change
    if (deployStatus === "Reliever Deployed") {
      const oldEnd = currentDoc.temporaryDeployEndDate
        ? new Date(currentDoc.temporaryDeployEndDate)
            .toISOString()
            .split("T")[0]
        : null;
      const newEnd = temporaryDeployEndDate || null;
      if (oldEnd !== newEnd) {
        activityChanges.push({
          field: "Reliever Deploy Until",
          oldValue: oldEnd || "—",
          newValue: newEnd || "—",
        });
      }
    }

    // Applicant Status change
    const oldAppStatus = currentDoc.applicantStatus || "";
    const newAppStatus = applicantStatus || "";
    if (deployStatus === "Undeployed" && oldAppStatus !== newAppStatus) {
      activityChanges.push({
        field: "Applicant Status",
        oldValue: oldAppStatus || "—",
        newValue: newAppStatus || "—",
      });
    }

    // Back Out Reason
    if (applicantStatus === "Back Out" && backOutReason) {
      activityChanges.push({
        field: "Back Out Reason",
        oldValue: currentDoc.backOutReason || "—",
        newValue: backOutReason,
      });
    }

    // Target Onboard Date
    if (applicantStatus === "For Onboarding") {
      const oldTarget = currentDoc.targetOnboardDate
        ? new Date(currentDoc.targetOnboardDate).toISOString().split("T")[0]
        : null;
      const newTarget = targetOnboardDate || null;
      if (oldTarget !== newTarget) {
        activityChanges.push({
          field: "Target Onboard Date",
          oldValue: oldTarget || "—",
          newValue: newTarget || "—",
        });
      }
    }

    // Always note the outlet context
    activityChanges.push({
      field: "Outlet",
      oldValue: outletName,
      newValue: outletName,
    });

    if (activityChanges.filter((c) => c.field !== "Outlet").length > 0) {
      await logOutletActivity({
        employeeName,
        changes: activityChanges,
        updatedBy,
        updatedByRole,
      });

      const io = req.app.get("io");
      await notifyActivity(
        io,
        {
          employeeName,
          updatedBy: updatedBy || "Unknown",
          updatedByRole: updatedByRole || "",
          activityType: "UPDATE",
          changes: activityChanges,
          outletName,
          date: new Date(),
        },
        "CORE",
      );
    }

    // ── Step 7: Verify ────────────────────────────────────────────────────────
    const verified = await MerchAccount.collection.findOne({
      _id: empObjectId,
    });
    return res.status(200).json({
      success: true,
      message: "Outlet assignment saved.",
      data: verified,
    });
  } catch (error) {
    console.error("Error in /assign-outlet:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error.",
      error: error.message,
    });
  }
});

// ════════════════════════════════════════════════════════════════════════════
// /promote-applicant
// ════════════════════════════════════════════════════════════════════════════
app.put("/promote-applicant", async (req, res) => {
  try {
    const mongoose = require("mongoose");
    const { employeeId, updatedBy, updatedByRole } = req.body;

    if (!employeeId) {
      return res
        .status(400)
        .json({ success: false, message: "employeeId is required." });
    }

    let empObjectId;
    try {
      empObjectId = new mongoose.Types.ObjectId(employeeId);
    } catch (e) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid employeeId format." });
    }

    const doc = await MerchAccount.collection.findOne({ _id: empObjectId });
    if (!doc) {
      return res
        .status(404)
        .json({ success: false, message: "Employee not found." });
    }

    await MerchAccount.collection.updateOne(
      { _id: empObjectId },
      {
        $set: {
          status: "Active",
          remarks: "Employed",
          applicantStatus: "",
          updatedAt: new Date(),
        },
        $push: {
          outletAssignmentHistory: {
            _id: new mongoose.Types.ObjectId(),
            outletName: doc.outletsAssigned?.[0] || "",
            deployStatus: doc.deployStatus || "Deployed",
            applicantStatus: "Onboarded",
            note: "Promoted from Applicant to Employed",
            updatedBy: updatedBy || "Unknown",
            updatedAt: new Date(),
          },
        },
      },
    );

    const employeeName = `${doc.firstName} ${doc.lastName}`;
    const outletName = doc.outletsAssigned?.[0] || "Unknown Outlet";

    await logOutletActivity({
      employeeName,
      updatedBy,
      updatedByRole,
      changes: [
        {
          field: "Status",
          oldValue: "Applicant",
          newValue: "Active / Employed",
        },
        {
          field: "Remarks",
          oldValue: doc.remarks || "—",
          newValue: "Employed",
        },
        {
          field: "Applicant Status",
          oldValue: doc.applicantStatus || "Onboarded",
          newValue: "Promoted — pipeline cleared",
        },
        {
          field: "Outlet",
          oldValue: outletName,
          newValue: outletName,
        },
      ],
    });

    const updated = await MerchAccount.collection.findOne({ _id: empObjectId });
    return res.status(200).json({
      success: true,
      message: `${doc.firstName} ${doc.lastName} has been promoted to Active / Employed.`,
      data: updated,
    });
  } catch (error) {
    console.error("Error in /promote-applicant:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error.",
      error: error.message,
    });
  }
});

// ════════════════════════════════════════════════════════════════════════════
// /remove-outlet-assignment
// ════════════════════════════════════════════════════════════════════════════
app.put("/remove-outlet-assignment", async (req, res) => {
  try {
    const mongoose = require("mongoose");
    const {
      outletName,
      employeeId,
      remarks,
      terminateReason,
      dateResigned,
      updatedBy,
      updatedByRole,
    } = req.body;

    if (!outletName || !employeeId) {
      return res.status(400).json({
        success: false,
        message: "outletName and employeeId are required.",
      });
    }

    let empObjectId;
    try {
      empObjectId = new mongoose.Types.ObjectId(employeeId);
    } catch (e) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid employeeId format." });
    }

    const doc = await MerchAccount.collection.findOne({ _id: empObjectId });
    if (!doc) {
      return res
        .status(404)
        .json({ success: false, message: "Employee not found." });
    }

    const updatedOutlets = (doc.outletsAssigned || []).filter(
      (n) => n !== outletName,
    );

    await MerchAccount.collection.updateOne(
      { _id: empObjectId },
      {
        $set: {
          outletsAssigned: updatedOutlets,
          deployStatus: "Undeployed",
          undeployDate: new Date(),
          status: "Inactive",
          remarks: remarks || "Resign",
          dateResigned: dateResigned ? new Date(dateResigned) : new Date(),
          updatedAt: new Date(),
        },
        $push: {
          outletAssignmentHistory: {
            _id: new mongoose.Types.ObjectId(),
            outletName,
            deployStatus: "Undeployed",
            deployDate: doc.deployDate || null,
            undeployDate: new Date(),
            applicantStatus: "",
            jsnote: `Removed — replaced by incoming applicant. Remarks: ${remarks || "Resign"}${
              remarks === "Terminated" && terminateReason
                ? `. Reason: ${terminateReason}`
                : ""
            }`,
            updatedBy: updatedBy || "Unknown",
            updatedAt: new Date(),
          },
        },
      },
    );

    const employeeName = `${doc.firstName} ${doc.lastName}`;

    const changes = [
      {
        field: "Deploy Status",
        oldValue: doc.deployStatus || "Deployed",
        newValue: "Undeployed",
      },
      {
        field: "Employee Status",
        oldValue: doc.status || "Active",
        newValue: "Inactive",
      },
      {
        field: "Remarks",
        oldValue: doc.remarks || "—",
        newValue: remarks || "Resign",
      },
      {
        field: "Outlet Removed",
        oldValue: outletName,
        newValue: "Unassigned",
      },
    ];

    if (remarks === "Terminated" && terminateReason) {
      changes.push({
        field: "Termination Reason",
        oldValue: "—",
        newValue: terminateReason,
      });
    }

    changes.push({
      field: "Outlet",
      oldValue: outletName,
      newValue: outletName,
    });

    await logOutletActivity({
      employeeName,
      changes,
      updatedBy,
      updatedByRole,
    });

    return res.status(200).json({
      success: true,
      message: `${doc.firstName} ${doc.lastName} removed from "${outletName}" and set to Inactive / ${remarks || "Resign"}.`,
    });
  } catch (error) {
    console.error("Error in /remove-outlet-assignment:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error.",
      error: error.message,
    });
  }
});

// ════════════════════════════════════════════════════════════════════════════
// /assign-coordinator
// ════════════════════════════════════════════════════════════════════════════
app.put("/assign-coordinator", async (req, res) => {
  try {
    const { outletName, employeeId, deployStatus, updatedBy, updatedByRole } =
      req.body;

    if (!outletName || !deployStatus) {
      return res.status(400).json({
        success: false,
        message: "outletName and deployStatus are required.",
      });
    }

    if (!employeeId) {
      await MerchAccount.updateMany(
        {
          clientAssigned: { $regex: /ECOSSENTIAL FOODS CORP/i },
          outletsAssigned: outletName,
          position: { $in: ["Tactical Coordinator", "Account Coordinator"] }, // ← ADDED: only touch coordinators
        },
        {
          $pull: { outletsAssigned: outletName },
          $unset: { [`outletStatusMap.${outletName.replace(/\./g, "_")}`]: "" },
        },
      );
      return res
        .status(200)
        .json({ success: true, message: "Coordinator assignment cleared." });
    }

    // ── Get current coordinator doc BEFORE update ─────────────────────────────
    const currentCoord = await MerchAccount.findById(employeeId);

    // ── Remove outlet from any OTHER coordinator ───────────────────────────────
    await MerchAccount.updateMany(
      {
        clientAssigned: { $regex: /ECOSSENTIAL FOODS CORP/i },
        outletsAssigned: outletName,
        _id: { $ne: employeeId },
        position: { $in: ["Tactical Coordinator", "Account Coordinator"] }, // ← ADDED: only touch coordinators
      },
      { $pull: { outletsAssigned: outletName } },
    );

    const safeKey = outletName.replace(/\./g, "_");

    const updated = await MerchAccount.findByIdAndUpdate(
      employeeId,
      {
        $addToSet: { outletsAssigned: outletName },
        $set: { [`outletStatusMap.${safeKey}`]: deployStatus },
        $push: {
          outletAssignmentHistory: {
            outletName,
            deployStatus,
            updatedBy: updatedBy || "Unknown",
            updatedAt: new Date(),
          },
        },
      },
      { new: true, runValidators: false },
    );

    if (!updated)
      return res
        .status(404)
        .json({ success: false, message: "Coordinator not found." });

    // ── Log coordinator activity ───────────────────────────────────────────────
    if (currentCoord) {
      const coordName = `${currentCoord.firstName} ${currentCoord.lastName}`;
      const oldStatus =
        currentCoord.outletStatusMap?.get?.(safeKey) ||
        currentCoord.outletStatusMap?.[safeKey] ||
        "Inactive";
      const wasAssigned = (currentCoord.outletsAssigned || []).includes(
        outletName,
      );
      const actChanges = [];

      if (!wasAssigned) {
        actChanges.push({
          field: "Coordinator Assigned",
          oldValue: "None",
          newValue: outletName,
        });
      }

      if (oldStatus !== deployStatus) {
        actChanges.push({
          field: "Coordinator Status",
          oldValue: oldStatus,
          newValue: deployStatus,
        });
      }

      actChanges.push({
        field: "Outlet",
        oldValue: outletName,
        newValue: outletName,
      });

      if (actChanges.filter((c) => c.field !== "Outlet").length > 0) {
        await logOutletActivity({
          employeeName: coordName,
          changes: actChanges,
          updatedBy,
          updatedByRole,
        });
      }
    }

    return res.status(200).json({
      success: true,
      message: "Coordinator assignment saved.",
      data: updated,
    });
  } catch (error) {
    console.error("Error in /assign-coordinator:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error.",
      error: error.message,
    });
  }
});

app.get("/get-merch-accounts-dashboard", async (req, res) => {
  try {
    const { company, clientAssigned, year } = req.query;

    const baseFilter = {};

    if (company && company !== "All") {
      baseFilter.company = { $regex: new RegExp(`^${company.trim()}$`, "i") };
    }

    if (clientAssigned && clientAssigned !== "ALL") {
      // EXACT match (not a case-insensitive regex) so the { clientAssigned: 1 }
      // index is actually used. A /.../i regex forces a full collection scan.
      baseFilter.clientAssigned = clientAssigned.trim();
    }

    const projection = {
      company: 1,
      clientAssigned: 1,
      remarks: 1,
      status: 1,
      employeeNo: 1,
      firstName: 1,
      lastName: 1,
      middleName: 1,
      position: 1,
      dateHired: 1,
      dateResigned: 1,
      createdBy: 1,
      createdAt: 1,
      outletsAssigned: 1,
      outlet: 1, // read by the dashboard's outlet-coverage count
    };

    const mapStatus = (remarks) => {
      if (!remarks) return "unknown";
      switch (remarks.toLowerCase()) {
        case "active":
        case "employed":
          return "employed";
        case "resign":
        case "resigned": // ← add this
          return "resigned"; // ← return "resigned" (lowercase, consistent)
        case "applicant":
          return "applicant";
        case "terminate":
        case "terminated": // ← add this
          return "terminate";
        case "end of contract":
          return "end of contract";
        default:
          return "unknown";
      }
    };

    let accounts;

    if (year && year !== "All") {
      const sevenDaysAgo = new Date();
      sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

      const yearStart = new Date(`${year}-01-01T00:00:00.000+08:00`); // PH time
      const yearEnd = new Date(`${year}-12-31T23:59:59.999+08:00`); // PH time

      const [yearAccounts, recentAccounts] = await Promise.all([
        MerchAccount.find(
          {
            ...baseFilter,
            $or: [
              { dateHired: { $gte: yearStart, $lte: yearEnd } },
              { dateResigned: { $gte: yearStart, $lte: yearEnd } },
              { createdAt: { $gte: yearStart, $lte: yearEnd } },
            ],
          },
          projection,
        ).lean(),
        MerchAccount.find(
          {
            ...baseFilter,
            createdAt: { $gte: sevenDaysAgo },
          },
          projection,
        ).lean(),
      ]);

      const map = new Map();
      [...yearAccounts, ...recentAccounts].forEach((a) =>
        map.set(a._id.toString(), a),
      );
      accounts = Array.from(map.values());
    } else {
      accounts = await MerchAccount.find(baseFilter, projection).lean();
    }

    const normalizedAccounts = accounts.map((a) => ({
      ...a,
      remarks: mapStatus(a.remarks),
      dateHired: a.dateHired ? new Date(a.dateHired) : null,
      dateResigned: a.dateResigned ? new Date(a.dateResigned) : null,
    }));

    res.status(200).json(normalizedAccounts);
  } catch (error) {
    console.error("Error fetching accounts:", error);
    res.status(500).json({ message: "Failed to fetch accounts" });
  }
});

app.get("/get-merch-accounts", async (req, res) => {
  try {
    // Optional filters — backward compatible. No query params => every account
    // (old behavior). Pass ?clientAssigned=... to fetch only that client's rows.
    const { clientAssigned, status, lite } = req.query;

    const filter = {};
    if (clientAssigned && clientAssigned !== "ALL") {
      // EXACT match (not a case-insensitive regex) so the { clientAssigned: 1 }
      // index is actually used. A /.../i regex forces a full collection scan.
      filter.clientAssigned = clientAssigned.trim();
    }
    if (status && status !== "ALL") {
      // Case-insensitive so it matches however status was stored
      // ("Inactive"/"INACTIVE"/…). No status index, but the collection is
      // tiny so this scan is instant.
      filter.status = { $regex: new RegExp(`^${status.trim()}$`, "i") };
    }

    // ?lite=1 returns ONLY the fields the deployment list + export actually use.
    // Everything else (gov IDs, home address, email, birthday, contact, clearance
    // dates, document images, full history) is dropped — this is what cuts the
    // payload from multiple MB down to a few hundred KB. outletAssignmentHistory
    // is sliced to just the latest entry (the only one the frontend reads).
    const liteProjection = {
      firstName: 1,
      lastName: 1,
      suffix: 1,
      employeeNo: 1,
      position: 1,
      status: 1,
      clientAssigned: 1,
      outlet: 1,
      riderstatus: 1,
      outletsAssigned: 1,
      outletStatusMap: 1,
      outletAssignmentHistory: { $slice: -1 },
      deployStatus: 1,
      deploymentType: 1,
      employmentStatus: 1,
      rateCardId: 1,
      deployDate: 1,
      undeployDate: 1,
      applicantStatus: 1,
      backOutReason: 1,
      targetOnboardDate: 1,
      temporaryDeployEndDate: 1,
      modeOfDisbursement: 1,
      accountNumber: 1,
    };

    const fullProjection = {
      company: 1,
      status: 1,
      remarks: 1,
      riderid: 1,
      riderstatus: 1,
      department: 1,
      employeeNo: 1,
      firstName: 1,
      suffix: 1,
      middleName: 1,
      lastName: 1,
      modeOfDisbursement: 1,
      accountNumber: 1,
      contact: 1,
      email: 1,
      birthday: 1,
      age: 1,
      sss: 1,
      philhealth: 1,
      hdmf: 1,
      tin: 1,
      position: 1,
      dateHired: 1,
      dateResigned: 1,
      homeAddress: 1,
      silBalance: 1,

      reasonForLeaving: 1,
      dateClearance: 1,
      clearanceStatus: 1,
      dateCleared: 1,
      dateLastPay: 1,
      verdictCalled: 1,

      clientAssigned: 1,
      region: 1,
      outlet: 1,
      outletAssigned: 1,
      outletsAssigned: 1,
      outletStatusMap: 1,
      deployStatus: 1,
      deploymentType: 1,
      employmentStatus: 1,
      rateCardId: 1,
      deployDate: 1,
      undeployDate: 1,
      applicantStatus: 1,
      backOutReason: 1,
      targetOnboardDate: 1,
      outletAssignmentHistory: 1,
      requirementsImages: 1,
      temporaryDeployEndDate: 1,
    };

    const projection =
      lite === "1" || lite === "true" ? liteProjection : fullProjection;

    // .lean() returns plain JS objects instead of hydrated Mongoose docs —
    // much faster and lighter for a large read-only result set.
    const accounts = await MerchAccount.find(filter, projection).lean();

    res.status(200).json(accounts);
  } catch (error) {
    console.error("Error fetching accounts:", error);
    res.status(500).json({ message: "Failed to fetch accounts" });
  }
});

app.put("/update-employee-remarks", async (req, res) => {
  try {
    const mongoose = require("mongoose");
    const { employeeId, status, remarks, updatedBy, updatedByRole } = req.body;

    if (!employeeId) {
      return res
        .status(400)
        .json({ success: false, message: "employeeId is required." });
    }

    let empObjectId;
    try {
      empObjectId = new mongoose.Types.ObjectId(employeeId);
    } catch (e) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid employeeId format." });
    }

    const currentDoc = await MerchAccount.collection.findOne({
      _id: empObjectId,
    });
    if (!currentDoc) {
      return res
        .status(404)
        .json({ success: false, message: "Employee not found." });
    }

    await MerchAccount.collection.updateOne(
      { _id: empObjectId },
      {
        $set: {
          status: status || currentDoc.status,
          remarks: remarks || currentDoc.remarks,
          updatedAt: new Date(),
        },
      },
    );

    // ── Log only if something actually changed ────────────────────────────
    const employeeName = `${currentDoc.firstName} ${currentDoc.lastName}`;
    const activityChanges = [];

    if ((currentDoc.status || "") !== (status || "")) {
      activityChanges.push({
        field: "Employee Status",
        oldValue: currentDoc.status || "—",
        newValue: status || "—",
      });
    }

    if ((currentDoc.remarks || "") !== (remarks || "")) {
      activityChanges.push({
        field: "Remarks",
        oldValue: currentDoc.remarks || "—",
        newValue: remarks || "—",
      });
    }

    // Hub context
    activityChanges.push({
      field: "Hub",
      oldValue: currentDoc.outlet || "—",
      newValue: currentDoc.outlet || "—",
    });

    if (activityChanges.filter((c) => c.field !== "Hub").length > 0) {
      await logOutletActivity({
        employeeName,
        changes: activityChanges,
        updatedBy,
        updatedByRole,
      });
    }

    const verified = await MerchAccount.collection.findOne({
      _id: empObjectId,
    });
    return res.status(200).json({
      success: true,
      message: "Employee remarks updated.",
      data: verified,
    });
  } catch (error) {
    console.error("Error in /update-employee-remarks:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error.",
      error: error.message,
    });
  }
});

app.put("/update-employee-status", async (req, res) => {
  try {
    const mongoose = require("mongoose");
    const { employeeId, status, updatedBy, updatedByRole } = req.body;

    if (!employeeId) {
      return res
        .status(400)
        .json({ success: false, message: "employeeId is required." });
    }

    let empObjectId;
    try {
      empObjectId = new mongoose.Types.ObjectId(employeeId);
    } catch (e) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid employeeId format." });
    }

    const currentDoc = await MerchAccount.collection.findOne({
      _id: empObjectId,
    });
    if (!currentDoc) {
      return res
        .status(404)
        .json({ success: false, message: "Employee not found." });
    }

    await MerchAccount.collection.updateOne(
      { _id: empObjectId },
      { $set: { status: status || "Active", updatedAt: new Date() } },
    );

    // ── Log only if status actually changed ───────────────────────────────
    if ((currentDoc.status || "") !== (status || "")) {
      const employeeName = `${currentDoc.firstName} ${currentDoc.lastName}`;
      await logOutletActivity({
        employeeName,
        changes: [
          {
            field: "Employee Status",
            oldValue: currentDoc.status || "—",
            newValue: status || "—",
          },
          {
            field: "Hub",
            oldValue: currentDoc.outlet || "—",
            newValue: currentDoc.outlet || "—",
          },
        ],
        updatedBy,
        updatedByRole,
      });
    }

    const verified = await MerchAccount.collection.findOne({
      _id: empObjectId,
    });
    return res.status(200).json({
      success: true,
      message: "Employee status updated.",
      data: verified,
    });
  } catch (error) {
    console.error("Error in /update-employee-status:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error.",
      error: error.message,
    });
  }
});

// Build the next Roving ID from the highest sequence currently stored.
async function nextRovingId() {
  const top = await RovingGroup.findOne({})
    .sort({ rovingSeq: -1 })
    .select("rovingSeq")
    .lean();
  const nextSeq = (top?.rovingSeq || 0) + 1;
  return {
    rovingSeq: nextSeq,
    rovingId: `ROV-${String(nextSeq).padStart(4, "0")}`,
  };
}

// ── List all roving packages ───────────────────────────────────────────────
app.get("/roving-groups", async (req, res) => {
  try {
    const data = await RovingGroup.find({}).sort({ createdAt: -1 }).lean();
    return res.status(200).json({ data });
  } catch (err) {
    console.error("GET /roving-groups error:", err);
    return res.status(500).json({ message: "Server error" });
  }
});

// ── Create a roving package (Roving ID assigned automatically) ──────────────
app.post("/roving-groups", async (req, res) => {
  try {
    const { accountSupervisor, region, outlets, updatedBy } = req.body;

    if (!accountSupervisor) {
      return res
        .status(400)
        .json({ message: "Account Supervisor is required." });
    }
    if (!Array.isArray(outlets) || outlets.length < 2) {
      return res
        .status(400)
        .json({ message: "A roving package needs at least 2 outlets." });
    }

    const cleanOutlets = [...new Set(outlets.filter(Boolean))];

    // Auto-generate the Roving ID. Retry once on a rare sequence collision.
    let doc;
    for (let attempt = 0; attempt < 2; attempt++) {
      const { rovingSeq, rovingId } = await nextRovingId();
      try {
        doc = await RovingGroup.create({
          rovingId,
          rovingSeq,
          accountSupervisor,
          region: region || "",
          outlets: cleanOutlets,
          createdBy: updatedBy || "Unknown",
        });
        break;
      } catch (e) {
        // Duplicate rovingId/rovingSeq from a concurrent create → try again.
        if (
          e.code === 11000 &&
          attempt === 0 &&
          (e.keyPattern?.rovingId || e.keyPattern?.rovingSeq)
        ) {
          continue;
        }
        throw e;
      }
    }

    return res
      .status(200)
      .json({ message: "Roving package created", data: doc });
  } catch (err) {
    if (err.code === 11000) {
      return res
        .status(409)
        .json({ message: "Could not assign a Roving ID, please try again." });
    }
    if (err.name === "ValidationError") {
      return res.status(400).json({ message: err.message });
    }
    console.error("POST /roving-groups error:", err);
    return res.status(500).json({ message: "Server error" });
  }
});

// ── Update a roving package (Roving ID is never changed) ────────────────────
app.put("/roving-groups/:id", async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: "Invalid package id." });
    }

    const { accountSupervisor, region, outlets, updatedBy } = req.body;

    if (!accountSupervisor) {
      return res
        .status(400)
        .json({ message: "Account Supervisor is required." });
    }
    if (!Array.isArray(outlets) || outlets.length < 2) {
      return res
        .status(400)
        .json({ message: "A roving package needs at least 2 outlets." });
    }

    const cleanOutlets = [...new Set(outlets.filter(Boolean))];

    // Note: rovingId / rovingSeq are intentionally NOT in the $set — the id
    // stays fixed for the life of the package.
    const updated = await RovingGroup.findByIdAndUpdate(
      id,
      {
        $set: {
          accountSupervisor,
          region: region || "",
          outlets: cleanOutlets,
          updatedBy: updatedBy || "Unknown",
        },
      },
      { new: true, runValidators: true },
    );

    if (!updated) {
      return res.status(404).json({ message: "Roving package not found." });
    }
    return res
      .status(200)
      .json({ message: "Roving package updated", data: updated });
  } catch (err) {
    if (err.name === "ValidationError") {
      return res.status(400).json({ message: err.message });
    }
    console.error("PUT /roving-groups/:id error:", err);
    return res.status(500).json({ message: "Server error" });
  }
});

// ── Delete a roving package ─────────────────────────────────────────────────
app.delete("/roving-groups/:id", async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: "Invalid package id." });
    }
    const deleted = await RovingGroup.findByIdAndDelete(id);
    if (!deleted) {
      return res.status(404).json({ message: "Roving package not found." });
    }
    return res.status(200).json({ message: "Roving package deleted" });
  } catch (err) {
    console.error("DELETE /roving-groups/:id error:", err);
    return res.status(500).json({ message: "Server error" });
  }
});

// ════════════════════════════════════════════════════════════════════════════
//  COORDINATOR ROVING  (new — separate schema from EFC Outlet roving)
//  ID prefix "CRV-0001"; one payroll account per package.
// ════════════════════════════════════════════════════════════════════════════

// Build the next Coordinator Roving ID from the highest sequence stored.
async function nextCoordinatorRovingId() {
  const top = await CoordinatorRoving.findOne({})
    .sort({ crvSeq: -1 })
    .select("crvSeq")
    .lean();
  const nextSeq = (top?.crvSeq || 0) + 1;
  return {
    crvSeq: nextSeq,
    crvId: `CRV-${String(nextSeq).padStart(4, "0")}`,
  };
}

// ── List all coordinator roving packages ────────────────────────────────────
app.get("/coordinator-roving", async (req, res) => {
  try {
    const data = await CoordinatorRoving.find({})
      .sort({ createdAt: -1 })
      .lean();
    return res.status(200).json({ data });
  } catch (err) {
    console.error("GET /coordinator-roving error:", err);
    return res.status(500).json({ message: "Server error" });
  }
});

// ── Create a coordinator roving package (CRV ID assigned automatically) ──────
app.post("/coordinator-roving", async (req, res) => {
  try {
    const {
      coordinatorId,
      coordinatorName,
      accountSupervisor,
      region,
      outlets,
      payrollAccount,
      updatedBy,
    } = req.body;

    if (!coordinatorName) {
      return res.status(400).json({ message: "Coordinator is required." });
    }
    if (!Array.isArray(outlets) || outlets.length < 2) {
      return res.status(400).json({
        message: "A coordinator roving package needs at least 2 outlets.",
      });
    }
    if (!payrollAccount) {
      return res.status(400).json({ message: "Payroll account is required." });
    }

    const cleanOutlets = [...new Set(outlets.filter(Boolean))];

    // Auto-generate the CRV ID. Retry once on a rare sequence collision.
    let doc;
    for (let attempt = 0; attempt < 2; attempt++) {
      const { crvSeq, crvId } = await nextCoordinatorRovingId();
      try {
        doc = await CoordinatorRoving.create({
          crvId,
          crvSeq,
          coordinatorId: coordinatorId || "",
          coordinatorName,
          accountSupervisor: accountSupervisor || "",
          region: region || "",
          outlets: cleanOutlets,
          payrollAccount,
          createdBy: updatedBy || "Unknown",
        });
        break;
      } catch (e) {
        if (
          e.code === 11000 &&
          attempt === 0 &&
          (e.keyPattern?.crvId || e.keyPattern?.crvSeq)
        ) {
          continue;
        }
        throw e;
      }
    }

    return res
      .status(200)
      .json({ message: "Coordinator roving package created", data: doc });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({
        message: "Could not assign a Coordinator Roving ID, please try again.",
      });
    }
    if (err.name === "ValidationError") {
      return res.status(400).json({ message: err.message });
    }
    console.error("POST /coordinator-roving error:", err);
    return res.status(500).json({ message: "Server error" });
  }
});

// ── Update a coordinator roving package (CRV ID is never changed) ────────────
app.put("/coordinator-roving/:id", async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: "Invalid package id." });
    }

    const {
      coordinatorId,
      coordinatorName,
      accountSupervisor,
      region,
      outlets,
      payrollAccount,
      updatedBy,
    } = req.body;

    if (!coordinatorName) {
      return res.status(400).json({ message: "Coordinator is required." });
    }
    if (!Array.isArray(outlets) || outlets.length < 2) {
      return res.status(400).json({
        message: "A coordinator roving package needs at least 2 outlets.",
      });
    }
    if (!payrollAccount) {
      return res.status(400).json({ message: "Payroll account is required." });
    }

    const cleanOutlets = [...new Set(outlets.filter(Boolean))];

    // crvId / crvSeq are intentionally NOT in the $set — the id stays fixed.
    const updated = await CoordinatorRoving.findByIdAndUpdate(
      id,
      {
        $set: {
          coordinatorId: coordinatorId || "",
          coordinatorName,
          accountSupervisor: accountSupervisor || "",
          region: region || "",
          outlets: cleanOutlets,
          payrollAccount,
          updatedBy: updatedBy || "Unknown",
        },
      },
      { new: true, runValidators: true },
    );

    if (!updated) {
      return res
        .status(404)
        .json({ message: "Coordinator roving package not found." });
    }
    return res
      .status(200)
      .json({ message: "Coordinator roving package updated", data: updated });
  } catch (err) {
    if (err.name === "ValidationError") {
      return res.status(400).json({ message: err.message });
    }
    console.error("PUT /coordinator-roving/:id error:", err);
    return res.status(500).json({ message: "Server error" });
  }
});

// ── Delete a coordinator roving package ──────────────────────────────────────
app.delete("/coordinator-roving/:id", async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: "Invalid package id." });
    }
    const deleted = await CoordinatorRoving.findByIdAndDelete(id);
    if (!deleted) {
      return res
        .status(404)
        .json({ message: "Coordinator roving package not found." });
    }
    return res
      .status(200)
      .json({ message: "Coordinator roving package deleted" });
  } catch (err) {
    console.error("DELETE /coordinator-roving/:id error:", err);
    return res.status(500).json({ message: "Server error" });
  }
});

// UPDATE USER STATUS

app.put("/update-user-status", async (req, res) => {
  const { email, isVerified } = req.body;

  if (!email || typeof isVerified !== "boolean") {
    return res.status(400).send({
      status: "error",
      data: "Missing or invalid email / isVerified",
    });
  }

  try {
    const result = await User.findOneAndUpdate(
      { email: email },
      { $set: { isVerified: isVerified } },
      { new: true },
    );

    if (!result) {
      return res.status(404).send({
        status: "error",
        data: "User not found",
      });
    }

    console.log("Updated user:", result);
    res.send({
      status: 200,
      data: "Status updated",
    });
  } catch (error) {
    console.error(error);
    res.status(500).send({
      status: "error",
      data: error.message,
    });
  }
});

// UPDATE USERS OUTLET
app.put("/update-user-branch", async (req, res) => {
  const { email, outlet } = req.body;

  try {
    const updatedUser = await User.findOneAndUpdate(
      { email },
      { $set: { outlet } }, // No need to join, just save the array
      { new: true },
    );

    if (!updatedUser) {
      return res
        .status(404)
        .send({ status: "error", message: "User not found" });
    }

    res.send({ status: 200, data: "User branches updated", user: updatedUser });
  } catch (error) {
    res.status(500).send({ status: "error", message: error.message });
  }
});

// ADMIN LOGIN

app.post("/login-admin", async (req, res) => {
  const { emailAddress, password } = req.body;

  try {
    // 🔹 1. Validate required fields
    if (!emailAddress && !password) {
      return res.status(400).json({
        status: 400,
        message: "Email address and password are required",
      });
    }

    if (!emailAddress) {
      return res.status(400).json({
        status: 400,
        message: "Email address is required",
      });
    }

    if (!password) {
      return res.status(400).json({
        status: 400,
        message: "Password is required",
      });
    }

    // 🔹 2. Check if email exists
    const user = await AdminUser.findOne({ emailAddress });

    if (!user) {
      return res.status(404).json({
        status: 404,
        message: "Email address does not exist",
      });
    }

    // 🔹 3. Validate password
    const isPasswordValid = await bcrypt.compare(password, user.password);

    if (!isPasswordValid) {
      return res.status(401).json({
        status: 401,
        message: "Incorrect password",
      });
    }

    // 🔹 4. Login success
    return res.status(200).json({
      status: 200,
      message: "Login successful",
      data: {
        firstName: user.firstName,
        lastName: user.lastName,
        roleAccount: user.roleAccount,
        outlet: user.outlet,
        emailAddress: user.emailAddress,
      },
    });
  } catch (error) {
    console.error("Login error:", error);
    return res.status(500).json({
      status: 500,
      message: "Internal server error",
    });
  }
});

//SIGN UP

app.post("/signup", async (req, res) => {
  const {
    role,
    outlet,
    firstName,
    middleName,
    lastName,
    email,
    contactNumber,
    password,
  } = req.body;

  // Check if user already exists
  const existingUser = await User.findOne({ email });
  if (existingUser) {
    return res.status(400).json({ message: "Email already registered" });
  }

  // Hash password
  const hashedPassword = await bcrypt.hash(password, 10);

  // Create new user with isVerified set to false
  const newUser = new User({
    role, // Include role
    outlet,
    firstName,
    middleName,
    lastName,
    email,
    contactNumber,
    password: hashedPassword,
    isVerified: false,
  });

  await newUser.save();

  // Generate and send OTP (6 digits only)
  const otp = Math.floor(100000 + Math.random() * 900000).toString(); // Generates a 6-digit number
  const newOtp = new Otp({ email, otp });
  await newOtp.save();
  await sendEmail(
    email,
    "Your OTP Code",
    `Your OTP is ${otp}. It will expire in 5 minutes.`,
  );

  res.status(201).json({ message: "User registered. OTP sent to email." });
});

// FORGOT PASSWORD ADMIN

app.post("/send-otp-forgotpassword", async (req, res) => {
  const { emailAddress } = req.body;

  const oldUser = await AdminUser.findOne({ emailAddress: emailAddress });

  if (!oldUser) {
    return res.status(404).json({ error: "Email does not exist" });
  }

  try {
    var code = Math.floor(100000 + Math.random() * 900000);
    code = String(code);
    code = code.substring(0, 4);

    const info = await transporter.sendMail({
      from: {
        name: "BMPower",
        address: process.env.EMAIL_USER,
      },
      to: emailAddress,
      subject: "OTP code",
      html:
        "<b>Your OTP code is</b> " +
        code +
        "<b>. Do not share this code with others.</b>",
    });

    return res.status(200).json({
      status: 200,
      data: info,
      emailAddress: emailAddress,
      code: code,
    });
  } catch (error) {
    console.error(error);
    return res
      .status(500)
      .json({ error: "Failed to send OTP. Please try again." });
  }
});

app.put("/forgot-password-reset", async (req, res) => {
  const { password, emailAddress } = req.body;

  const encryptedPassword = await bcrypt.hash(password, 8);

  console.log(emailAddress);
  try {
    await AdminUser.findOneAndUpdate(
      { emailAddress: emailAddress },
      { $set: { password: encryptedPassword } },
    );
    res.send({ status: 200, data: "Password updated" });
  } catch (error) {
    res.send({ status: "error", data: error });
  }
});

// FORGOT PASSWORD

app.post("/forgot-password", async (req, res) => {
  const { email } = req.body;

  try {
    const user = await User.findOne({ email });

    if (!user) return res.status(404).json({ message: "User not found" });

    // Generate OTP
    const otp = Math.floor(100000 + Math.random() * 900000).toString();

    // Save OTP in the Otp collection with purpose "reset-password"
    await Otp.create({
      email,
      otp,
      purpose: "reset-password",
      createdAt: new Date(),
    });

    // Send OTP via email
    await transporter.sendMail({
      from: process.env.EMAIL_USER,
      to: email,
      subject: "Password Reset OTP",
      text: `Your OTP is: ${otp}`,
    });

    res.status(200).json({ message: "OTP sent to email" });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Failed to send OTP" });
  }
});

// VERIFY OTP

app.post("/verify-otp", async (req, res) => {
  const { email, otp, purpose } = req.body;

  const otpEntry = await Otp.findOne({ email, otp, purpose });
  if (!otpEntry) {
    return res.status(400).json({ message: "Invalid or expired OTP" });
  }

  if (purpose === "verify-email") {
    await User.updateOne({ email }, { isVerified: true });
  }

  // For reset-password, don’t delete OTP yet. Just return success.
  if (purpose === "verify-email") {
    await Otp.deleteOne({ _id: otpEntry._id });
  }

  return res.status(200).json({ message: "OTP verified successfully" });
});

const transporter = nodemailer.createTransport({
  service: "Gmail",
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS,
  },
});

const sendEmail = async (to, subject, text) => {
  const mailOptions = {
    from: process.env.EMAIL_USER,
    to,
    subject,
    text,
  };
  await transporter.sendMail(mailOptions);
};

// RESET PASSWORD

app.post("/reset-password", async (req, res) => {
  const { email, newPassword } = req.body;

  try {
    const user = await User.findOne({ email });
    if (!user) return res.status(404).json({ message: "User not found" });

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    user.password = hashedPassword;
    await user.save();

    res.status(200).json({ message: "Password has been reset successfully" });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Reset failed" });
  }
});

//PROFILE

app.get("/profile", authMiddleware, async (req, res) => {
  try {
    // req.user is set by authMiddleware after verifying token
    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }
    res.json(user);
  } catch (err) {
    console.error("Profile error:", err);
    res.status(500).json({ message: "Server error" });
  }
});

//LOGIN

app.post("/login", async (req, res) => {
  const { email, password } = req.body;

  try {
    const user = await User.findOne({ email });

    if (!user) {
      return res.status(400).json({ message: "Invalid credentials" });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(400).json({ message: "Invalid credentials" });
    }

    const payload = {
      user: {
        id: user.id,
        email: user.email, // ✅ added for middleware
      },
    };

    jwt.sign(
      payload,
      process.env.JWT_SECRET,
      { expiresIn: "180d" }, // 6-month token
      (err, token) => {
        if (err) throw err;
        res.json({
          token,
          user: {
            id: user._id,
            firstName: user.firstName,
            lastName: user.lastName,
            email: user.email,
            outlet: user.outlet,
            role: user.role,
          },
        });
      },
    );
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ message: "Server error" });
  }
});

// Auth

app.get("/auth", authMiddleware, async (req, res) => {
  try {
    // req.user is set by authMiddleware after verifying token
    const user = await User.findById(req.user.id).select("-password");
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }
    res.json(user);
  } catch (err) {
    console.error("Profile error:", err);
    res.status(500).json({ message: "Server error" });
  }
});

const PORT = process.env.PORT || 3001;
// app.listen(PORT, () => {
//   console.log(`🚀 Server is running on port ${PORT}`);
// });

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: [
      "https://api-map.bmphrc.com", // production
      "http://localhost:3000", // local dev
      "http://192.168.68.50:3000", // local dev over LAN — match YOUR frontend URL/port
    ],
    methods: ["GET", "POST"],
    credentials: true,
  },
});

io.on("connection", (socket) => {
  const { role, fullName } = socket.handshake.auth || {};
  if (role) socket.join(role);
  if (fullName) socket.join(`user:${fullName}`);
});

app.set("io", io);

const startServer = () =>
  server.listen(PORT, () => console.log("✅ server + socket.io running"));

if (mongoose.connection.readyState === 1) {
  startServer(); // already connected
} else {
  mongoose.connection.once("open", startServer); // wait for connection
  mongoose.connection.on("error", (err) =>
    console.error("❌ MongoDB connection error:", err),
  );
}
