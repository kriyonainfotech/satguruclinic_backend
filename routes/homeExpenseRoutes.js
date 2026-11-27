const express = require('express');
const mongoose = require('mongoose');
const { createHash, randomUUID } = require('node:crypto');
const authenticate = require('../middleware/authMiddleware');
const { hasPermission } = require('../utils/permissions');

const router = express.Router();
const journal = () => mongoose.connection.collection('homeexpensejournals');
const journalKey = { _id: 'shared' };

const withPermission = (action, handler) => async (req, res) => {
    try {
        const permission = action ? `home-expense:${action}` : 'home-expense';
        if (!await hasPermission(req.user, permission)) {
            return res.status(403).json({ message: 'Home Expense permission required.' });
        }
        await handler(req, res);
    } catch (err) {
        console.error('Home Expense request failed:', err);
        res.status(500).json({ message: 'Could not update or load Home Expense.' });
    }
};

const legacyId = (prefix, value) => prefix + createHash('sha256').update(JSON.stringify(value)).digest('hex');

const cleanText = value => typeof value === 'string' ? value.trim() : '';
const readExpense = ({ memberId, date, amount, purpose }) => {
    const parsedDate = typeof date === 'string' ? new Date(date + 'T00:00:00Z') : new Date(NaN);
    if (!Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date ||
        !Number.isFinite(amount) || amount <= 0 || !cleanText(purpose) || !cleanText(memberId)) return null;
    return { memberId, date, amount, purpose: cleanText(purpose) };
};

router.use(authenticate);

router.get('/', withPermission(null, async (req, res) => {
    const data = await journal().findOne(journalKey);
    res.set('Cache-Control', 'no-store');
    res.json({ members: data?.members || [], expenses: data?.expenses || [] });
}));

router.post('/import', withPermission(null, async (req, res) => {
    if (req.user.role !== 'superadmin') return res.sendStatus(403);
    const { members, expenses } = req.body;
    if (!Array.isArray(members) || !Array.isArray(expenses)) {
        return res.status(400).json({ message: 'Invalid browser journal.' });
    }

    const memberIds = new Map();
    const records = [];
    for (const member of members) {
        const name = cleanText(member?.name);
        if (!name || !cleanText(member?.id)) {
            return res.status(400).json({ message: 'Browser journal contains an invalid member.' });
        }
        const id = legacyId('member-', [member.id, name]);
        memberIds.set(member.id, id);
        records.push({ field: 'members', record: { id, name } });
    }
    for (const expense of expenses) {
        const fields = readExpense(expense || {});
        if (!fields || !cleanText(expense.id)) {
            return res.status(400).json({ message: 'Browser journal contains an invalid expense.' });
        }
        const id = legacyId('expense-', [expense.id, fields]);
        const memberId = memberIds.get(fields.memberId) || legacyId('removed-member-', fields.memberId);
        records.push({ field: 'expenses', record: { ...fields, id, memberId, createdAt: cleanText(expense.createdAt) } });
    }

    await journal().updateOne(journalKey, { $setOnInsert: { members: [], expenses: [] } }, { upsert: true });
    for (const { field, record } of records) {
        await journal().updateOne(
            { ...journalKey, importedIds: { $ne: record.id } },
            { $push: { [field]: record }, $addToSet: { importedIds: record.id } }
        );
    }
    res.sendStatus(204);
}));

router.post('/members', withPermission('members', async (req, res) => {
    const name = cleanText(req.body.name);
    if (!name) return res.status(400).json({ message: 'Member name is required.' });
    const member = { id: randomUUID(), name };
    await journal().updateOne(journalKey, { $push: { members: member } }, { upsert: true });
    res.status(201).json(member);
}));

router.delete('/members/:id', withPermission('members', async (req, res) => {
    await journal().updateOne(journalKey, { $pull: { members: { id: req.params.id } } });
    res.sendStatus(204);
}));

router.post('/expenses', withPermission('expense-add', async (req, res) => {
    const fields = readExpense(req.body);
    if (!fields) return res.status(400).json({ message: 'Enter a valid date, amount, purpose and member.' });
    const expense = {
        ...fields,
        id: randomUUID(),
        createdAt: new Date().toISOString(),
        addedBy: { userId: req.user.userId, name: req.user.name },
    };
    const result = await journal().updateOne(
        { ...journalKey, 'members.id': expense.memberId },
        { $push: { expenses: { $each: [expense], $position: 0 } } }
    );
    if (!result.matchedCount) return res.status(400).json({ message: 'Select an existing member.' });
    res.status(201).json(expense);
}));

router.delete('/expenses/:id', withPermission('expense-delete', async (req, res) => {
    await journal().updateOne(journalKey, { $pull: { expenses: { id: req.params.id } } });
    res.sendStatus(204);
}));

module.exports = router;
