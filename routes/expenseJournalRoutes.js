const express = require('express');
const mongoose = require('mongoose');
const { createHash, randomUUID } = require('node:crypto');
const authenticate = require('../middleware/authMiddleware');
const { hasPermission } = require('../utils/permissions');

const legacyId = (prefix, value) => prefix + createHash('sha256').update(JSON.stringify(value)).digest('hex');

const cleanText = value => typeof value === 'string' ? value.trim() : '';
const readExpense = ({ memberId, date, amount, purpose }) => {
    const parsedDate = typeof date === 'string' ? new Date(date + 'T00:00:00Z') : new Date(NaN);
    if (!Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date ||
        !Number.isFinite(amount) || amount <= 0 || !cleanText(purpose) || !cleanText(memberId)) return null;
    return { memberId, date, amount, purpose: cleanText(purpose) };
};

module.exports = function createExpenseJournalRouter({ title, moduleKey, collection, allowBrowserImport = false, groupName = 'member', builtInGroups = [], accounts = [] }) {
    const router = express.Router();
    const journal = () => mongoose.connection.collection(collection);
    const builtIns = builtInGroups.map(group => ({ ...group, builtIn: true }));
    const journalKey = { _id: 'shared' };

    const withPermission = (action, handler) => async (req, res) => {
        try {
            const permission = action ? `${moduleKey}:${action}` : moduleKey;
            if (!await hasPermission(req.user, permission)) {
                return res.status(403).json({ message: `${title} permission required.` });
            }
            await handler(req, res);
        } catch (err) {
            console.error(`${title} request failed:`, err);
            res.status(500).json({ message: `Could not update or load ${title}.` });
        }
    };

    router.use(authenticate);

    router.get('/', withPermission(null, async (req, res) => {
        const data = await journal().findOne(journalKey);
        res.set('Cache-Control', 'no-store');
        res.json({ members: [...builtIns, ...(data?.members || [])], expenses: data?.expenses || [], ...(accounts.length ? { accounts } : {}) });
    }));

    if (allowBrowserImport) {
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
    }

    router.post('/members', withPermission('members', async (req, res) => {
        const name = cleanText(req.body.name);
        if (!name) return res.status(400).json({ message: `${groupName[0].toUpperCase() + groupName.slice(1)} name is required.` });
        const member = { id: randomUUID(), name };
        await journal().updateOne(journalKey, { $push: { members: member } }, { upsert: true });
        res.status(201).json(member);
    }));

    router.delete('/members/:id', withPermission('members', async (req, res) => {
        const { id } = req.params;
        if (builtIns.some(group => group.id === id)) {
            return res.status(400).json({ message: 'Default categories cannot be deleted.' });
        }
        const filter = builtIns.length ? { ...journalKey, 'expenses.memberId': { $ne: id } } : journalKey;
        const result = await journal().updateOne(filter, { $pull: { members: { id } } });
        if (builtIns.length && !result.matchedCount) {
            return res.status(409).json({ message: 'A category with recorded expenses cannot be deleted.' });
        }
        res.sendStatus(204);
    }));

    router.post('/expenses', withPermission('expense-add', async (req, res) => {
        const fields = readExpense(req.body);
        if (!fields) return res.status(400).json({ message: `Enter a valid date, amount, purpose and ${groupName}.` });
        const { account } = req.body;
        if (accounts.length && !accounts.includes(account)) {
            return res.status(400).json({ message: 'Select a payment account.' });
        }
        const expense = {
            ...fields,
            ...(accounts.length ? { account } : {}),
            id: randomUUID(),
            createdAt: new Date().toISOString(),
            addedBy: { userId: req.user.userId, name: req.user.name },
        };
        const isBuiltIn = builtIns.some(group => group.id === expense.memberId);
        const result = await journal().updateOne(
            isBuiltIn ? journalKey : { ...journalKey, 'members.id': expense.memberId },
            { $push: { expenses: { $each: [expense], $position: 0 } } },
            { upsert: isBuiltIn }
        );
        if (!result.matchedCount && !result.upsertedCount) {
            return res.status(400).json({ message: `Select an existing ${groupName}.` });
        }
        res.status(201).json(expense);
    }));

    if (accounts.length) {
        router.patch('/expenses/:id', withPermission('expense-account', async (req, res) => {
            const fields = readExpense(req.body);
            const { account } = req.body;
            if (!fields || !accounts.includes(account)) {
                return res.status(400).json({ message: 'Enter a valid date, category, purpose, amount and account.' });
            }
            const filter = { ...journalKey, 'expenses.id': req.params.id };
            if (!builtIns.some(group => group.id === fields.memberId)) {
                filter['members.id'] = fields.memberId;
            }
            const updates = Object.fromEntries(Object.entries({ ...fields, account }).map(
                ([key, value]) => ['expenses.$[expense].' + key, value]
            ));
            const result = await journal().updateOne(filter, { $set: updates }, { arrayFilters: [{ 'expense.id': req.params.id }] });
            if (!result.matchedCount) {
                return res.status(404).json({ message: 'Expense or category no longer exists.' });
            }
            res.sendStatus(204);
        }));

        router.patch('/expenses/:id/account', withPermission('expense-account', async (req, res) => {
            const { account } = req.body;
            if (!accounts.includes(account)) {
                return res.status(400).json({ message: 'Select a payment account.' });
            }
            const result = await journal().updateOne(
                { ...journalKey, 'expenses.id': req.params.id },
                { $set: { 'expenses.$.account': account } }
            );
            if (!result.matchedCount) return res.status(404).json({ message: 'Expense not found.' });
            res.sendStatus(204);
        }));
    }

    router.delete('/expenses/:id', withPermission('expense-delete', async (req, res) => {
        await journal().updateOne(journalKey, { $pull: { expenses: { id: req.params.id } } });
        res.sendStatus(204);
    }));

    return router;
};
