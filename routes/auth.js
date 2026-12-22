const express = require('express');
const router = express.Router();
const Datastore = require('@seald-io/nedb');
const fs = require('fs');
const path = require('path');
const userDb = require('../models/user');

// Ensure NeDB storage directory exists before creating datastores
const dbDir = path.join(__dirname, '..', 'database');
fs.mkdirSync(dbDir, { recursive: true });

// Dedicated NeDB collections for transactions and support chats
const txDb = new Datastore({
    filename: path.join(dbDir, 'transactions.db'),
    autoload: true
});

const chatDb = new Datastore({
    filename: path.join(dbDir, 'chats.db'),
    autoload: true
});

const ADMIN_PHONE = process.env.ADMIN_PHONE || '0700000000';
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin@tradexora.com';
const ADMIN_PASS = process.env.ADMIN_PASS || 'admin123';
const ADMIN_TOKEN = process.env.ADMIN_ID || 'TRADEXORA_ADMIN_KEY_99';

function normalizePhone(raw) {
    let digits = String(raw || '').replace(/\D/g, '');
    digits = digits.replace(/^0+/, '');
    return digits;
}

function toLocalPhone(phone) {
    const digits = String(phone || '').replace(/\D/g, '');
    if (/^254(7|1)\d{8}$/.test(digits)) {
        return '0' + digits.slice(3);
    }
    return digits;
}

function toDarajaPhone(phone) {
    const digits = String(phone || '').replace(/\D/g, '');
    if (/^0(7|1)\d{8}$/.test(digits)) {
        return '254' + digits.slice(1);
    }
    return digits;
}

function sanitizeUser(user) {
    if (!user) return null;
    const { password, ...safeUser } = user;
    if (!safeUser.wallet) {
        safeUser.wallet = { realBalance: 0, demoBalance: 10000 };
    }
    return safeUser;
}

function ensureUserWallet(user) {
    if (!user.wallet || typeof user.wallet !== 'object') {
        user.wallet = { realBalance: 0, demoBalance: 10000 };
    }
    user.wallet.realBalance = Number(user.wallet.realBalance || 0);
    user.wallet.demoBalance = Number(user.wallet.demoBalance || 0);
    return user.wallet;
}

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
}, callback) {
    const localPhone = toLocalPhone(phoneNumber);
    const darajaPhone = toDarajaPhone(phoneNumber);

    const query = userId
        ? { _id: userId }
        : { phoneNumber: { $in: [localPhone, normalizePhone(localPhone), '0' + normalizePhone(localPhone), '+' + normalizePhone(localPhone)] } };

    userDb.findOne(query, (err, matchedUser) => {
        const record = {
            id: 'TX_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6).toUpperCase(),
            type: 'MPESA_DEPOSIT',
            provider: 'DARAJA',
            status: 'PENDING',
            externalReference,
            merchantRequestId,
            checkoutRequestId,
            userId: matchedUser ? matchedUser._id : null,
            phoneNumber: darajaPhone,
            amount: Number(amount),
            mpesaReceiptNumber: null,
            resultCode: null,
            resultDesc: null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
        };

        txDb.insert(record, (insertErr, doc) => {
            if (typeof callback === 'function') callback(insertErr, doc || record);
        });
    });
}

function completeDepositTransaction({
    checkoutRequestId,
    merchantRequestId,
    phoneNumber,
    amount,
    mpesaReceiptNumber,
    resultCode = 0,
    resultDesc = 'The service request is processed successfully.'
}, callback) {
    const lookup = [];
    if (checkoutRequestId) lookup.push({ checkoutRequestId });
    if (merchantRequestId) lookup.push({ merchantRequestId });

    const findTx = (done) => {
        if (lookup.length === 0) return done(null, null);
        txDb.findOne({ $or: lookup }, done);
    };

    findTx((err, existingTx) => {
        if (err) return typeof callback === 'function' && callback(err);

        if (existingTx && existingTx.status === 'COMPLETED') {
            return typeof callback === 'function' && callback(null, {
                alreadyCompleted: true,
                transaction: existingTx,
                user: null
            });
        }

        const creditAmount = Number(amount || (existingTx && existingTx.amount) || 0);
        const targetPhone = phoneNumber || (existingTx && existingTx.phoneNumber) || '';
        const cleanDigits = normalizePhone(targetPhone);
        const variants = cleanDigits ? [cleanDigits, '0' + cleanDigits, '+' + cleanDigits] : [];

        const userQuery = existingTx && existingTx.userId
            ? { _id: existingTx.userId }
            : (variants.length ? { phoneNumber: { $in: variants } } : null);

        const creditUserAndFinish = (user) => {
            const finishTx = (txDoc) => {
                if (typeof callback === 'function') {
                    callback(null, {
                        alreadyCompleted: false,
                        transaction: txDoc,
                        user: sanitizeUser(user)
                    });
                }
            };

            const applyCredit = (doneCredit) => {
                if (!user || creditAmount <= 0) return doneCredit(null, user);
                const wallet = ensureUserWallet(user);
                wallet.realBalance = Number((wallet.realBalance + creditAmount).toFixed(2));
                userDb.update({ _id: user._id }, { $set: { wallet } }, {}, (uErr) => doneCredit(uErr, user));
            };

            applyCredit((uErr, updatedUser) => {
                if (uErr) return typeof callback === 'function' && callback(uErr);

                if (existingTx) {
                    const updatedFields = {
                        status: 'COMPLETED',
                        amount: creditAmount || existingTx.amount,
                        mpesaReceiptNumber: mpesaReceiptNumber || existingTx.mpesaReceiptNumber,
                        resultCode,
                        resultDesc,
                        userId: updatedUser ? updatedUser._id : existingTx.userId,
                        updatedAt: new Date().toISOString()
                    };
                    txDb.update({ _id: existingTx._id }, { $set: updatedFields }, {}, () => {
                        finishTx({ ...existingTx, ...updatedFields });
                    });
                } else {
                    const newTx = {
                        id: 'TX_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6).toUpperCase(),
                        type: 'MPESA_DEPOSIT',
                        provider: 'DARAJA',
                        status: 'COMPLETED',
                        externalReference: null,
                        merchantRequestId: merchantRequestId || null,
                        checkoutRequestId: checkoutRequestId || null,
                        userId: updatedUser ? updatedUser._id : null,
                        phoneNumber: toDarajaPhone(targetPhone),
                        amount: creditAmount,
                        mpesaReceiptNumber: mpesaReceiptNumber || null,
                        resultCode,
                        resultDesc,
                        createdAt: new Date().toISOString(),
                        updatedAt: new Date().toISOString()
                    };
                    txDb.insert(newTx, (iErr, inserted) => finishTx(inserted || newTx));
                }
            });
        };

        if (userQuery) {
            userDb.findOne(userQuery, (uErr, user) => creditUserAndFinish(user || null));
        } else {
            creditUserAndFinish(null);
        }
    });
}

function failDepositTransaction({
    checkoutRequestId,
    merchantRequestId,
    resultCode,
    resultDesc
}, callback) {
    const lookup = [];
    if (checkoutRequestId) lookup.push({ checkoutRequestId });
    if (merchantRequestId) lookup.push({ merchantRequestId });
    if (lookup.length === 0) return typeof callback === 'function' && callback(null, null);

    txDb.findOne({ $or: lookup }, (err, tx) => {
        if (err || !tx) return typeof callback === 'function' && callback(err, null);
        if (tx.status === 'COMPLETED') return typeof callback === 'function' && callback(null, tx);

        const updated = {
            status: 'FAILED',
            resultCode,
            resultDesc,
            updatedAt: new Date().toISOString()
        };
        txDb.update({ _id: tx._id }, { $set: updated }, {}, () => {
            if (typeof callback === 'function') callback(null, { ...tx, ...updated });
        });
    });
}

// ================= AUTH ROUTES (USER) =================

// Register User (captures fullName, country, dialCode, phoneNumber, password)
router.post('/api/auth/register', (req, res) => {
    const { fullName, phoneNumber, country, dialCode, password } = req.body;
    const cleanPhone = normalizePhone(phoneNumber);

    if (!fullName || !cleanPhone || !password) {
        return res.status(400).json({ success: false, message: 'All fields are required.' });
    }

    if (cleanPhone.length < 7 || cleanPhone.length > 10) {
        return res.status(400).json({ success: false, message: 'Phone number must be between 7 and 10 digits.' });
    }

    const checkVariants = [cleanPhone, '0' + cleanPhone, '+' + cleanPhone];

    userDb.findOne({ phoneNumber: { $in: checkVariants } }, (err, existing) => {
        if (existing) {
            return res.status(400).json({ success: false, message: 'Phone number already registered.' });
        }

        const cleanCountry = (country && typeof country === 'string' && country.trim())
            ? country.trim()
            : 'Unknown';
        const cleanDialCode = (dialCode && typeof dialCode === 'string' && dialCode.trim() && dialCode.trim() !== '+--')
            ? dialCode.trim()
            : '';

        const newUser = {
            fullName: fullName.trim(),
            phoneNumber: cleanPhone,
            country: cleanCountry,
            dialCode: cleanDialCode,
            password,
            role: 'user',
            kycStatus: 'PENDING',
            wallet: {
                realBalance: 0,
                demoBalance: 10000
            },
            createdAt: new Date()
        };

        userDb.insert(newUser, (insertErr, doc) => {
            if (insertErr) {
                return res.status(400).json({ success: false, message: 'Phone number already registered.' });
            }
            res.json({ success: true, message: 'Account created successfully!', user: sanitizeUser(doc) });
        });
    });
});

// Login (supports both phone+password and email+password for admin)
router.post('/api/auth/login', (req, res) => {
    const { phoneNumber, email, password } = req.body;
    const cleanPhone = normalizePhone(phoneNumber);
    const cleanEmail = String(email || '').trim().toLowerCase();

    if (
        (cleanPhone && cleanPhone === normalizePhone(ADMIN_PHONE) && password === ADMIN_PASS) ||
        (cleanEmail && cleanEmail === ADMIN_EMAIL.toLowerCase() && password === ADMIN_PASS)
    ) {
        return res.json({
            success: true,
            isAdmin: true,
            adminId: ADMIN_TOKEN,
            message: 'Admin login successful'
        });
    }

    const variants = [cleanPhone, '0' + cleanPhone, '+' + cleanPhone];

    userDb.findOne({ phoneNumber: { $in: variants }, password }, (err, user) => {
        if (err || !user) {
            return res.status(401).json({ success: false, message: 'Incorrect phone number or password.' });
        }
        res.json({ success: true, isAdmin: false, user: sanitizeUser(user) });
    });
});

// Get Live User Profile & Wallet State
router.get('/api/auth/user/:userId', (req, res) => {
    userDb.findOne({ _id: req.params.userId }, (err, user) => {
        if (err || !user) {
            return res.status(404).json({ success: false, message: 'User not found' });
        }
        res.json({ success: true, user: sanitizeUser(user) });
    });
});

// ================= ADMIN PORTAL LOGIN =================

router.post('/api/admin/login', (req, res) => {
    const { phoneNumber, email, password } = req.body;
    const cleanPhone = normalizePhone(phoneNumber);
    const cleanEmail = String(email || '').trim().toLowerCase();

    if (
        (cleanPhone && cleanPhone === normalizePhone(ADMIN_PHONE) && password === ADMIN_PASS) ||
        (cleanEmail && cleanEmail === ADMIN_EMAIL.toLowerCase() && password === ADMIN_PASS)
    ) {
        return res.json({
            success: true,
            isAdmin: true,
            adminId: ADMIN_TOKEN,
            message: 'Admin authentication successful'
        });
    }

    return res.status(401).json({
        success: false,
        message: 'Invalid administrator credentials.'
    });
});

// ================= ADMIN MANAGEMENT ROUTES =================

router.get('/api/admin/users', requireAdmin, (req, res) => {
    userDb.find({}, (err, users) => {
        if (err) return res.status(500).json({ success: false, message: 'Database error' });
        res.json({ success: true, users: users.map(sanitizeUser) });
    });
});

router.get('/api/admin/transactions', requireAdmin, (req, res) => {
    txDb.find({}, (err, transactions) => {
        if (err) return res.status(500).json({ success: false, message: 'Database error' });
        res.json({ success: true, transactions });
    });
});

router.get('/api/admin/kyc-pending', requireAdmin, (req, res) => {
    userDb.find({ kycStatus: 'PENDING' }, (err, users) => {
        if (err) return res.status(500).json({ success: false, message: 'Database error' });
        res.json({ success: true, users: users.map(sanitizeUser) });
    });
});

router.post('/api/admin/kyc-action', requireAdmin, (req, res) => {
    const { userId, action } = req.body;
    if (!['VERIFIED', 'REJECTED'].includes(action)) {
        return res.status(400).json({ success: false, message: 'Invalid KYC action.' });
    }

    userDb.update({ _id: userId }, { $set: { kycStatus: action } }, {}, (err, numReplaced) => {
        if (err || numReplaced === 0) {
            return res.status(404).json({ success: false, message: 'User not found or update failed.' });
        }
        res.json({ success: true, message: `User KYC status updated to ${action}.` });
    });
});

router.post('/api/admin/fund-wallet', requireAdmin, (req, res) => {
    const { userId, action, walletType, amount } = req.body;
    if (!['realBalance', 'demoBalance'].includes(walletType)) {
        return res.status(400).json({ success: false, message: 'Invalid wallet type' });
    }

    const numAmount = Number(amount);
    if (Number.isNaN(numAmount) || numAmount <= 0) {
        return res.status(400).json({ success: false, message: 'Amount must be greater than 0' });
    }

    userDb.findOne({ _id: userId }, (err, user) => {
        if (err || !user) return res.status(404).json({ success: false, message: 'User not found' });

        const wallet = ensureUserWallet(user);
        const current = Number(wallet[walletType] || 0);
        const updatedBalance = action === 'add'
            ? Number((current + numAmount).toFixed(2))
            : Number(Math.max(0, current - numAmount).toFixed(2));

        const updatedWallet = {
            realBalance: wallet.realBalance,
            demoBalance: wallet.demoBalance,
            [walletType]: updatedBalance
        };

        userDb.update({ _id: userId }, { $set: { wallet: updatedWallet } }, {}, (uErr) => {
            if (uErr) return res.status(500).json({ success: false, message: 'Update failed' });
            res.json({ success: true, message: 'Wallet updated successfully!', user: sanitizeUser({ ...user, wallet: updatedWallet }) });
        });
    });
});

// ================= SUPPORT CHAT ROUTES =================

router.get('/api/admin/chats/threads', requireAdmin, (req, res) => {
    chatDb.find({}, (cErr, docs) => {
        if (cErr) return res.status(500).json({ success: false, message: 'Database error' });
        userDb.find({}, (uErr, users) => {
            const threads = (docs || []).map(thread => {
                const msgs = Array.isArray(thread.messages) ? thread.messages : [];
                const last = msgs[msgs.length - 1];
                const matched = (users || []).find(u => u._id === thread.userId || u.phoneNumber === thread.userId);
                return {
                    userId: thread.userId,
                    displayName: matched ? `${matched.fullName} (${matched.phoneNumber})` : thread.userId,
                    lastMessage: last ? last.message : ''
                };
            });
            res.json({ success: true, threads });
        });
    });
});

router.get('/api/auth/chat/:userId', (req, res) => {
    chatDb.findOne({ userId: req.params.userId }, (err, doc) => {
        if (err) return res.status(500).json({ success: false, message: 'Database error' });
        res.json({ success: true, messages: (doc && Array.isArray(doc.messages)) ? doc.messages : [] });
    });
});

router.post('/api/auth/chat/send', (req, res) => {
    const { userId, sender, message } = req.body;
    if (!userId || !message) {
        return res.status(400).json({ success: false, message: 'userId and message are required' });
    }

    const newMsg = {
        sender: sender || 'user',
        message: String(message),
        timestamp: new Date().toISOString()
    };

    chatDb.findOne({ userId }, (err, doc) => {
        if (err) return res.status(500).json({ success: false, message: 'Database error' });
        if (!doc) {
            chatDb.insert({ userId, messages: [newMsg] }, () => res.json({ success: true }));
        } else {
            const updatedMsgs = [...(doc.messages || []), newMsg];
            chatDb.update({ _id: doc._id }, { $set: { messages: updatedMsgs } }, {}, () => res.json({ success: true }));
        }
    });
});

// ================= USER GAME WALLET ROUTES =================

router.post('/api/auth/wallet-update', (req, res) => {
    const { userId, walletType, amount, mode } = req.body;
    if (!['realBalance', 'demoBalance'].includes(walletType)) {
        return res.status(400).json({ success: false, message: 'Invalid wallet type' });
    }

    const amt = Number(amount);
    if (Number.isNaN(amt)) {
        return res.status(400).json({ success: false, message: 'Invalid amount' });
    }

    userDb.findOne({ _id: userId }, (err, user) => {
        if (err || !user) return res.status(404).json({ success: false, message: 'User not found' });

        const wallet = ensureUserWallet(user);
        const current = Number(wallet[walletType] || 0);
        let nextVal;

        if (mode === 'set') {
            nextVal = Number(Math.max(0, amt).toFixed(2));
        } else if (mode === 'add') {
            nextVal = Number((current + amt).toFixed(2));
        } else if (mode === 'subtract') {
            if (current < amt) {
                return res.status(400).json({ success: false, message: 'Insufficient server balance' });
            }
            nextVal = Number((current - amt).toFixed(2));
        } else {
            return res.status(400).json({ success: false, message: 'Invalid mode' });
        }

        const updatedWallet = { ...wallet, [walletType]: nextVal };
        userDb.update({ _id: userId }, { $set: { wallet: updatedWallet } }, {}, (uErr) => {
            if (uErr) return res.status(500).json({ success: false, message: 'Update failed' });
            res.json({ success: true, user: sanitizeUser({ ...user, wallet: updatedWallet }) });
        });
    });
});

router.createDepositTransaction = createDepositTransaction;
router.completeDepositTransaction = completeDepositTransaction;
router.failDepositTransaction = failDepositTransaction;

module.exports = router;
