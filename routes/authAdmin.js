const express = require('express');
const fs = require('fs');
const path = require('path');

const router = express.Router();

const DB_FILE = path.join(__dirname, '..', 'database.json');

// Admin Credentials & Token Configuration
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin@tradexora.com';
const ADMIN_PASS = process.env.ADMIN_PASS || 'admin123';
const ADMIN_TOKEN = process.env.ADMIN_ID || 'TRADEXORA_ADMIN_KEY_99';

function createEmptyDB() {
    return {
        users: [],
        chats: {},
        transactions: []
    };
}

// Initialize JSON database if it doesn't exist
function readDB() {
    if (!fs.existsSync(DB_FILE)) {
        const initial = createEmptyDB();
        fs.writeFileSync(DB_FILE, JSON.stringify(initial, null, 2));
        return initial;
    }
    try {
        const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
        return {
            users: Array.isArray(parsed.users) ? parsed.users : [],
            chats: parsed.chats && typeof parsed.chats === 'object' ? parsed.chats : {},
            transactions: Array.isArray(parsed.transactions) ? parsed.transactions : []
        };
    } catch (e) {
        return createEmptyDB();
    }
}

function writeDB(data) {
    fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

function sanitizeUser(user) {
    if (!user) return null;
    const { password, ...safeUser } = user;
    if (!safeUser.wallet) {
        safeUser.wallet = { realBalance: 0, demoBalance: 10000 };
    }
    return safeUser;
}

// Convert 2547XXXXXXXX / 2541XXXXXXXX -> 07XXXXXXXX / 01XXXXXXXX
function toLocalPhone(phone) {
    const digits = String(phone || '').replace(/\D/g, '');
    if (/^254(7|1)\d{8}$/.test(digits)) {
        return '0' + digits.slice(3);
    }
    return digits;
}

// Convert 07XXXXXXXX / 01XXXXXXXX -> 2547XXXXXXXX / 2541XXXXXXXX
function toDarajaPhone(phone) {
    const digits = String(phone || '').replace(/\D/g, '');
    if (/^0(7|1)\d{8}$/.test(digits)) {
        return '254' + digits.slice(1);
    }
    return digits;
}

function ensureUserWallet(user) {
    if (!user.wallet || typeof user.wallet !== 'object') {
        user.wallet = { realBalance: 0, demoBalance: 10000 };
    }
    user.wallet.realBalance = Number(user.wallet.realBalance || 0);
    user.wallet.demoBalance = Number(user.wallet.demoBalance || 0);
    return user.wallet;
}

// Middleware to verify Admin header
function requireAdmin(req, res, next) {
    const adminId = req.headers['x-admin-id'];
    if (adminId !== ADMIN_TOKEN) {
        return res.status(401).json({ success: false, message: 'Unauthorized Admin Session' });
    }
    next();
}

// ================= DARAJA / DEPOSIT HELPERS (USED BY routes/payhero.js) =================

function createDepositTransaction({
    externalReference,
    merchantRequestId = null,
    checkoutRequestId = null,
    phoneNumber,
    amount,
    userId = null
}) {
    const db = readDB();
    const localPhone = toLocalPhone(phoneNumber);
    const matchedUser =
        (userId && db.users.find(u => u._id === userId)) ||
        db.users.find(u => toDarajaPhone(u.phoneNumber) === toDarajaPhone(phoneNumber) || u.phoneNumber === localPhone);

    const record = {
        id: 'TX_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6).toUpperCase(),
        type: 'MPESA_DEPOSIT',
        provider: 'DARAJA',
        status: 'PENDING',
        externalReference,
        merchantRequestId,
        checkoutRequestId,
        userId: matchedUser ? matchedUser._id : null,
        phoneNumber: toDarajaPhone(phoneNumber),
        amount: Number(amount),
        mpesaReceiptNumber: null,
        resultCode: null,
        resultDesc: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
    };

    db.transactions.push(record);
    writeDB(db);
    return record;
}

function completeDepositTransaction({
    checkoutRequestId,
    merchantRequestId,
    phoneNumber,
    amount,
    mpesaReceiptNumber,
    resultCode = 0,
    resultDesc = 'The service request is processed successfully.'
}) {
    const db = readDB();

    let tx = db.transactions.find(
        t =>
            (checkoutRequestId && t.checkoutRequestId === checkoutRequestId) ||
            (merchantRequestId && t.merchantRequestId === merchantRequestId)
    );

    if (!tx) {
        const localPhone = toLocalPhone(phoneNumber);
        const matchedUser = db.users.find(
            u => toDarajaPhone(u.phoneNumber) === toDarajaPhone(phoneNumber) || u.phoneNumber === localPhone
        );

        tx = {
            id: 'TX_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6).toUpperCase(),
            type: 'MPESA_DEPOSIT',
            provider: 'DARAJA',
            status: 'PENDING',
            externalReference: null,
            merchantRequestId: merchantRequestId || null,
            checkoutRequestId: checkoutRequestId || null,
            userId: matchedUser ? matchedUser._id : null,
            phoneNumber: toDarajaPhone(phoneNumber),
            amount: Number(amount || 0),
            mpesaReceiptNumber: mpesaReceiptNumber || null,
            resultCode,
            resultDesc,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
        };
        db.transactions.push(tx);
    }

    // Idempotency guard: never credit the same transaction twice
    if (tx.status === 'COMPLETED') {
        return { alreadyCompleted: true, transaction: tx, user: null };
    }

    const creditAmount = Number(amount || tx.amount || 0);
    const targetPhone = phoneNumber || tx.phoneNumber;
    const localPhone = toLocalPhone(targetPhone);

    const user =
        (tx.userId && db.users.find(u => u._id === tx.userId)) ||
        db.users.find(
            u => toDarajaPhone(u.phoneNumber) === toDarajaPhone(targetPhone) || u.phoneNumber === localPhone
        );

    if (user && creditAmount > 0) {
        const wallet = ensureUserWallet(user);
        wallet.realBalance = Number((wallet.realBalance + creditAmount).toFixed(2));
        tx.userId = user._id;
    }

    tx.status = 'COMPLETED';
    tx.amount = creditAmount || tx.amount;
    tx.mpesaReceiptNumber = mpesaReceiptNumber || tx.mpesaReceiptNumber;
    tx.resultCode = resultCode;
    tx.resultDesc = resultDesc;
    tx.updatedAt = new Date().toISOString();

    writeDB(db);

    return {
        alreadyCompleted: false,
        transaction: tx,
        user: sanitizeUser(user)
    };
}

function failDepositTransaction({
    checkoutRequestId,
    merchantRequestId,
    resultCode,
    resultDesc
}) {
    const db = readDB();
    const tx = db.transactions.find(
        t =>
            (checkoutRequestId && t.checkoutRequestId === checkoutRequestId) ||
            (merchantRequestId && t.merchantRequestId === merchantRequestId)
    );

    if (tx && tx.status !== 'COMPLETED') {
        tx.status = 'FAILED';
        tx.resultCode = resultCode;
        tx.resultDesc = resultDesc;
        tx.updatedAt = new Date().toISOString();
        writeDB(db);
    }

    return tx || null;
}

// ================= AUTH ROUTES (USER) =================

// Register User (Full Name + Phone starting with 0 + Password)
router.post('/api/auth/register', (req, res) => {
    const { fullName, phoneNumber, password } = req.body;
    const cleanPhone = String(phoneNumber || '').replace(/\D/g, '');

    if (!fullName || !cleanPhone || !password) {
        return res.status(400).json({
            success: false,
            message: 'Full name, phone number, and password are required.'
        });
    }
    if (!/^0(7|1)\d{8}$/.test(cleanPhone)) {
        return res.status(400).json({
            success: false,
            message: 'Phone number must be a valid 10-digit Kenyan number starting with 0 (e.g. 0712345678).'
        });
    }

    const db = readDB();
    if (db.users.some(u => u.phoneNumber === cleanPhone)) {
        return res.status(400).json({
            success: false,
            message: 'Phone number already registered.'
        });
    }

    const newUser = {
        _id: 'USR_' + Date.now(),
        fullName: String(fullName).trim(),
        phoneNumber: cleanPhone,
        password: String(password),
        role: 'user',
        kycStatus: 'PENDING',
        wallet: {
            realBalance: 0,
            demoBalance: 10000
        },
        createdAt: new Date().toISOString()
    };

    db.users.push(newUser);
    writeDB(db);

    return res.json({
        success: true,
        message: 'Account created successfully!',
        user: sanitizeUser(newUser)
    });
});

// User Login (Phone Number + Password)
router.post('/api/auth/login', (req, res) => {
    const { phoneNumber, password } = req.body;
    const cleanPhone = String(phoneNumber || '').replace(/\D/g, '');

    const db = readDB();
    const user = db.users.find(u => u.phoneNumber === cleanPhone && u.password === password);

    if (!user) {
        return res.status(401).json({
            success: false,
            message: 'Incorrect phone number or password.'
        });
    }

    return res.json({
        success: true,
        isAdmin: false,
        user: sanitizeUser(user)
    });
});

// Get Live User Profile & Wallet State (For User Dashboard Synchronization)
router.get('/api/auth/user/:userId', (req, res) => {
    const db = readDB();
    const user = db.users.find(u => u._id === req.params.userId);

    if (!user) {
        return res.status(404).json({ success: false, message: 'User not found' });
    }

    return res.json({ success: true, user: sanitizeUser(user) });
});

// ================= ADMIN PORTAL LOGIN =================

router.post('/api/admin/login', (req, res) => {
    const { email, password } = req.body;
    const cleanEmail = String(email || '').trim().toLowerCase();

    if (cleanEmail === ADMIN_EMAIL.toLowerCase() && password === ADMIN_PASS) {
        return res.json({
            success: true,
            adminId: ADMIN_TOKEN,
            message: 'Admin authentication successful'
        });
    }

    return res.status(401).json({
        success: false,
        message: 'Invalid administrator email or password.'
    });
});

// ================= ADMIN MANAGEMENT ROUTES =================

// Get All Users
router.get('/api/admin/users', requireAdmin, (req, res) => {
    const db = readDB();
    return res.json({ success: true, users: db.users.map(sanitizeUser) });
});

// Get All Transactions
router.get('/api/admin/transactions', requireAdmin, (req, res) => {
    const db = readDB();
    return res.json({ success: true, transactions: db.transactions });
});

// Fund / Deduct User Wallet
router.post('/api/admin/fund-wallet', requireAdmin, (req, res) => {
    const { userId, action, walletType, amount } = req.body;
    const db = readDB();
    const user = db.users.find(u => u._id === userId);

    if (!user) {
        return res.status(404).json({ success: false, message: 'User not found' });
    }

    if (!['realBalance', 'demoBalance'].includes(walletType)) {
        return res.status(400).json({ success: false, message: 'Invalid wallet type' });
    }

    const numAmount = Number(amount);
    if (Number.isNaN(numAmount) || numAmount <= 0) {
        return res.status(400).json({ success: false, message: 'Amount must be greater than 0' });
    }

    const wallet = ensureUserWallet(user);
    const current = Number(wallet[walletType] || 0);

    if (action === 'add') {
        wallet[walletType] = Number((current + numAmount).toFixed(2));
    } else if (action === 'subtract') {
        wallet[walletType] = Number(Math.max(0, current - numAmount).toFixed(2));
    } else {
        return res.status(400).json({ success: false, message: 'Invalid action' });
    }

    writeDB(db);
    return res.json({
        success: true,
        message: `Successfully updated ${user.fullName}'s ${walletType}.`,
        user: sanitizeUser(user)
    });
});

// Pending KYC Queue
router.get('/api/admin/kyc-pending', requireAdmin, (req, res) => {
    const db = readDB();
    const pending = db.users
        .filter(u => (u.kycStatus || 'PENDING') === 'PENDING')
        .map(sanitizeUser);
    return res.json({ success: true, users: pending });
});

// Approve / Reject KYC
router.post('/api/admin/kyc-action', requireAdmin, (req, res) => {
    const { userId, action } = req.body;
    const db = readDB();
    const user = db.users.find(u => u._id === userId);

    if (!user) {
        return res.status(404).json({ success: false, message: 'User not found' });
    }

    user.kycStatus = action;
    writeDB(db);
    return res.json({
        success: true,
        message: `User ${user.fullName} marked as ${action}.`,
        user: sanitizeUser(user)
    });
});

// ================= SUPPORT CHAT ROUTES =================

router.get('/api/admin/chats/threads', requireAdmin, (req, res) => {
    const db = readDB();
    const threads = Object.keys(db.chats).map(userId => {
        const msgs = db.chats[userId];
        const last = msgs[msgs.length - 1];
        const user = db.users.find(u => u._id === userId || u.phoneNumber === userId);
        return {
            userId,
            displayName: user ? `${user.fullName} (${user.phoneNumber})` : userId,
            lastMessage: last ? last.message : ''
        };
    });
    return res.json({ success: true, threads });
});

router.get('/api/auth/chat/:userId', (req, res) => {
    const db = readDB();
    return res.json({ success: true, messages: db.chats[req.params.userId] || [] });
});

router.post('/api/auth/chat/send', (req, res) => {
    const { userId, sender, message } = req.body;
    if (!userId || !message) {
        return res.status(400).json({ success: false, message: 'userId and message are required' });
    }
    const db = readDB();
    if (!db.chats[userId]) db.chats[userId] = [];
    db.chats[userId].push({
        sender: sender || 'user',
        message: String(message),
        timestamp: new Date().toISOString()
    });
    writeDB(db);
    return res.json({ success: true });
});

// ================= USER GAME WALLET ROUTES =================

// Generic wallet mutation for the logged-in user (bets, wins, losses)
router.post('/api/auth/wallet-update', (req, res) => {
    const { userId, walletType, amount, mode } = req.body; // mode: 'set' | 'add' | 'subtract'
    const db = readDB();
    const user = db.users.find(u => u._id === userId);

    if (!user) {
        return res.status(404).json({ success: false, message: 'User not found' });
    }
    if (!['realBalance', 'demoBalance'].includes(walletType)) {
        return res.status(400).json({ success: false, message: 'Invalid wallet type' });
    }

    const wallet = ensureUserWallet(user);
    const current = Number(wallet[walletType] || 0);
    const amt = Number(amount);

    if (Number.isNaN(amt)) {
        return res.status(400).json({ success: false, message: 'Invalid amount' });
    }

    if (mode === 'set') {
        wallet[walletType] = Number(Math.max(0, amt).toFixed(2));
    } else if (mode === 'add') {
        wallet[walletType] = Number((current + amt).toFixed(2));
    } else if (mode === 'subtract') {
        if (current < amt) {
            return res.status(400).json({ success: false, message: 'Insufficient server balance' });
        }
        wallet[walletType] = Number((current - amt).toFixed(2));
    } else {
        return res.status(400).json({ success: false, message: 'Invalid mode' });
    }

    writeDB(db);
    return res.json({ success: true, user: sanitizeUser(user) });
});

router.createDepositTransaction = createDepositTransaction;
router.completeDepositTransaction = completeDepositTransaction;
router.failDepositTransaction = failDepositTransaction;

module.exports = router;