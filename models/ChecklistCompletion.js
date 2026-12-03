const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  _id: String,
  memberId: { type: mongoose.Schema.Types.ObjectId, required: true },
  templateId: { type: mongoose.Schema.Types.ObjectId, required: true },
  itemId: { type: mongoose.Schema.Types.ObjectId, required: true },
  period: { type: String, required: true },
  checked: { type: Boolean, required: true },
}, { timestamps: true });

schema.index({ memberId: 1, period: 1 });
module.exports = mongoose.model('ChecklistCompletion', schema);
