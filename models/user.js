const fs = require('fs');
const path = require('path');
const Datastore = require('@seald-io/nedb');

const dbDir = path.join(__dirname, '..', 'database');
fs.mkdirSync(dbDir, { recursive: true });

console.log('DB dir check:', {
    dbDir,
    exists: fs.existsSync(dbDir),
    files: fs.readdirSync(dbDir)
});

const dbPath = path.join(dbDir, 'users.db');
const db = new Datastore({ filename: dbPath, autoload: true });

db.ensureIndex({ fieldName: 'phoneNumber', unique: true }, (err) => {
    if (err) console.error('Error setting unique phone index:', err);
});

module.exports = db;
