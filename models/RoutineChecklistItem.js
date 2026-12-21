const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  ownerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  text: { type: String, required: true, trim: true, maxlength: 200 },
  frequency: { type: String, enum: ['daily', 'weekly', 'monthly'], default: 'daily', required: true },
  startsOn: { type: String, required: true },
  endsOn: { type: String, default: null },
}, { timestamps: true });

schema.index({ ownerId: 1, startsOn: 1 });
module.exports = mongoose.model('RoutineChecklistItem', schema);
