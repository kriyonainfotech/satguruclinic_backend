const mongoose = require('mongoose');

const treatmentMedicineSchema = new mongoose.Schema({
    medicine: { type: mongoose.Schema.Types.ObjectId, ref: 'Medicine', required: true },
    name: { type: String, required: true }
}, { _id: false });

const treatmentSchema = new mongoose.Schema({
    name: { type: String, required: true, trim: true },
    medicines: [treatmentMedicineSchema]
}, { timestamps: true });

module.exports = mongoose.model('Treatment', treatmentSchema);
