const mongoose = require('mongoose');

const checklistTemplateSchema = new mongoose.Schema({
  title: {
    type: String,
    required: true,
  },
  frequency: { type: String, enum: ['daily', 'weekly', 'monthly'], default: null },
  taskVisible: { type: Boolean, default: true },
  audience: { type: [mongoose.Schema.Types.ObjectId], default: null },
  teamAdminId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  items: [{
    text: String
  }],
  adminId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
  },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
  }
}, { timestamps: true });

module.exports = mongoose.model('ChecklistTemplate', checklistTemplateSchema);
