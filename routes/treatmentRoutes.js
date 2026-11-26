const express = require('express');
const mongoose = require('mongoose');
const Treatment = require('../models/Treatment');
const Medicine = require('../models/Medicine');
const authMiddleware = require('../middleware/authMiddleware');
const { hasPermission } = require('../utils/permissions');

const router = express.Router();
router.use(authMiddleware);

const authorize = (permission, handler) => async (req, res, next) => {
    try {
        if (!(await hasPermission(req.user, permission))) {
            return res.status(403).json({ message: 'You do not have permission to do this' });
        }
        await handler(req, res, next);
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Unable to complete the treatment request' });
    }
};

const saveTreatment = async (req, res) => {
    const { name, medicineIds = [] } = req.body || {};
    if (typeof name !== 'string' || !name.trim()) {
        return res.status(400).json({ message: 'Enter a treatment name' });
    }
    if (!Array.isArray(medicineIds) || !medicineIds.every(id =>
        typeof id === 'string' && /^[a-f0-9]{24}$/i.test(id)
    )) {
        return res.status(400).json({ message: 'Select valid medicines' });
    }

    const { id } = req.params;
    if (id && !mongoose.isValidObjectId(id)) {
        return res.status(404).json({ message: 'Treatment not found' });
    }
    const treatment = id ? await Treatment.findById(id) : new Treatment();
    if (!treatment) return res.status(404).json({ message: 'Treatment not found' });

    const ids = [...new Set(medicineIds.map(id => id.toLowerCase()))];
    const catalog = await Medicine.find({ _id: { $in: ids } }).select('name');
    const names = new Map(treatment.medicines.map(item => [String(item.medicine), item.name]));
    catalog.forEach(medicine => names.set(String(medicine._id), medicine.name));
    if (ids.some(id => !names.has(id))) {
        return res.status(400).json({ message: 'A selected medicine is no longer available' });
    }

    treatment.name = name.trim();
    treatment.medicines = ids.map(id => ({ medicine: id, name: names.get(id) }));
    await treatment.save();
    res.status(id ? 200 : 201).json(treatment);
};

router.use(authorize('pharmacy-bills:treatment-view', (_req, _res, next) => next()));

router.get('/', async (req, res) => {
    res.json(await Treatment.find().sort({ createdAt: -1 }));
});
router.post('/', authorize('pharmacy-bills:treatment-add', saveTreatment));
router.put('/:id', authorize('pharmacy-bills:edit', saveTreatment));
router.delete('/:id', authorize('pharmacy-bills:delete', async (req, res) => {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id) || !(await Treatment.findByIdAndDelete(id))) {
        return res.status(404).json({ message: 'Treatment not found' });
    }
    res.sendStatus(204);
}));

module.exports = router;
