const mongoose = require('mongoose');

const ideaSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    text: { type: String, required: true, trim: true, maxlength: 2000 }
}, { timestamps: true });

ideaSchema.index({ userId: 1, createdAt: -1, _id: -1 });

module.exports = mongoose.model('Idea', ideaSchema);
