const fs = require('fs');
const path = require('path');
const Datastore = require('@seald-io/nedb');

const dbDir = process.env.DB_DIR || '/tmp/crashgamesx-db';
fs.mkdirSync(dbDir, { recursive: true });

const dbPath = path.join(dbDir, 'users.db');

const db = new Datastore({ filename: dbPath, autoload: true });

// Ensure unique index on phone number
db.ensureIndex({ fieldName: 'phoneNumber', unique: true }, (err) => {
    if (err) console.error('Error setting unique phone index:', err);
});

module.exports = db;
