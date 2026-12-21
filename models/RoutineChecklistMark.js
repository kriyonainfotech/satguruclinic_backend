const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  _id: String,
  ownerId: { type: mongoose.Schema.Types.ObjectId, required: true },
  itemId: { type: mongoose.Schema.Types.ObjectId, required: true },
  date: { type: String, required: true },
  checked: { type: Boolean, required: true },
});

schema.index({ ownerId: 1, date: 1 });
module.exports = mongoose.model('RoutineChecklistMark', schema);
