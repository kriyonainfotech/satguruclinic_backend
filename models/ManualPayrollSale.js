const mongoose = require('mongoose');

const schema = new mongoose.Schema({
    _id: String,
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    date: { type: String, required: true },
    saleCount: { type: Number, default: 1, min: 1 },
    total: { type: Number, required: true },
    commissionAdded: { type: Boolean, default: false },
    commissionAmount: { type: Number, default: 0 },
    commissionAddedAt: Date,
}, { timestamps: true });

schema.index({ createdBy: 1, date: 1 });
module.exports = mongoose.model('ManualPayrollSale', schema);
