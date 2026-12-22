const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
require("dotenv").config();

const app = express();

// Ensure DB directory exists before routes/models load datastores
const dbDir = process.env.DB_DIR || "/tmp/crashgamesx-db";
fs.mkdirSync(dbDir, { recursive: true });

// Core middleware
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Static assets
app.use(express.static(path.join(__dirname, "public")));

// Payment / Daraja STK Push & callback routes
const darajaRoutes = require("./routes/payhero");
app.use("/api/payhero", darajaRoutes);

// Auth and Admin routes
const authRoutes = require("./routes/auth");
app.use("/", authRoutes);

// Page routes
app.get("/", (req, res) => {
    res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.get("/admin-login", (req, res) => {
    res.sendFile(path.join(__dirname, "public", "admin-login.html"));
});

app.get("/admin", (req, res) => {
    res.sendFile(path.join(__dirname, "public", "admin", "index.html"));
});

app.get("/mpesa", (req, res) => {
    res.sendFile(path.join(__dirname, "public", "mpesa.html"));
});

// JSON error fallback (prevents HTML responses on malformed JSON/body-parser 400s)
app.use((err, req, res, next) => {
    if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
        return res.status(400).json({
            success: false,
            message: "Invalid JSON payload"
        });
    }
    return next(err);
});

const PORT = process.env.PORT || 3000;
const DARAJA_ENV = process.env.DARAJA_ENV || "production";

const requiredDarajaVars = [
    "DARAJA_CONSUMER_KEY",
    "DARAJA_CONSUMER_SECRET",
    "DARAJA_SHORTCODE",
    "DARAJA_PASSKEY",
    "DARAJA_CALLBACK_URL"
];

const missingVars = requiredDarajaVars.filter((key) => !process.env[key]);
if (missingVars.length > 0) {
    console.warn(`Missing .env variables: ${missingVars.join(", ")}`);
}

app.listen(PORT, () => {
    console.log(`Server running on port ${PORT} (Daraja env: ${DARAJA_ENV})`);
});
