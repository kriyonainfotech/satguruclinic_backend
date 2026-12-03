const mongoose = require('mongoose');

const schema = new mongoose.Schema({
    _id: String,
    assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    date: { type: String, required: true },
    leadCount: { type: Number, min: 1, required: true },
    bonusAdded: { type: Boolean, default: false },
    bonusAmount: { type: Number, default: 0 },
    bonusAddedAt: Date,
}, { timestamps: true });

schema.index({ assignedTo: 1, date: 1 });
module.exports = mongoose.model('ManualPayrollLead', schema);
