const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();
const Expense = require('../models/Expense');
const clinicExpenseJournal = require('../config/clinicExpenseJournal');
const auth = require('../middleware/authMiddleware');
const { hasPermission } = require('../utils/permissions');

const clinicExpensePrefix = 'clinic-expense:';

const readClinicExpenses = async () => {
    const { collection, builtInGroups } = clinicExpenseJournal;
    const journal = await mongoose.connection.collection(collection).findOne({ _id: 'shared' });
    const categoryNames = new Map([...builtInGroups, ...(journal?.members || [])].map(({ id, name }) => [id, name]));
    return (journal?.expenses || []).map(expense => ({
        _id: clinicExpensePrefix + expense.id,
        date: expense.date,
        party: expense.purpose,
        amount: expense.amount,
        category: categoryNames.get(expense.memberId) || 'Uncategorized',
        account: expense.account || 'Unspecified',
        createdAt: expense.createdAt,
        source: 'clinic-expense',
    }));
};

const denied = (res) => res.status(403).json({ message: 'Aapko ye karne ki permission nahi hai' });
// Pharmacy bill ke payment wala expense yahan se nahi badalta, warna bill aur Finance alag ho jayenge
const linkedExpenseLocked = async (id, res) => {
    if (id.startsWith(clinicExpensePrefix)) {
        res.status(400).json({ message: 'Manage this entry from Clinic Expense.' });
        return true;
    }
    const exp = await Expense.findById(id).select('pharmacyBill');
    if (exp && exp.pharmacyBill) {
        res.status(400).json({ message: 'This expense is a Pharmacy Bill payment. Please edit or remove it from Pharmacy Bills.' });
        return true;
    }
    return false;
};

router.get('/', auth, async (req, res) => {
    try {
        const expenses = await Expense.find().sort({ createdAt: -1 }).lean();
        if (!await hasPermission(req.user, 'payments')) return res.json(expenses);

        const clinicExpenses = await readClinicExpenses();
        res.set('X-Clinic-Expenses-Included', 'true');
        res.append('Access-Control-Expose-Headers', 'X-Clinic-Expenses-Included');
        res.json([...expenses, ...clinicExpenses].sort((a, b) =>
            new Date(b.createdAt || b.date) - new Date(a.createdAt || a.date)
        ));
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.post('/', auth, async (req, res) => {
    try {
        if (!(await hasPermission(req.user, 'payments:expense-add'))) return denied(res);
        const { pharmacyBill, ...body } = req.body;
        const newExpense = new Expense(body);
        const savedExpense = await newExpense.save();
        res.status(201).json(savedExpense);
    } catch (err) {
        res.status(400).json({ message: err.message });
    }
});

router.put('/:id', auth, async (req, res) => {
    try {
        if (!(await hasPermission(req.user, 'payments:expense-edit'))) return denied(res);
        if (await linkedExpenseLocked(req.params.id, res)) return;
        const { pharmacyBill, ...body } = req.body;
        const updatedExpense = await Expense.findByIdAndUpdate(req.params.id, body, { new: true });
        res.json(updatedExpense);
    } catch (err) {
        res.status(400).json({ message: err.message });
    }
});

router.delete('/:id', auth, async (req, res) => {
    try {
        if (!(await hasPermission(req.user, 'payments:expense-edit'))) return denied(res);
        if (await linkedExpenseLocked(req.params.id, res)) return;
        await Expense.findByIdAndDelete(req.params.id);
        res.json({ message: 'Expense deleted' });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

module.exports = router;
