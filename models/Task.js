const mongoose = require('mongoose');

const taskSchema = new mongoose.Schema({
    title: {
        type: String,
        required: [true, 'Task title is required'],
        trim: true
    },
    description: {
        type: String,
        default: '',
        trim: true
    },
    // Task pe note / update (View popup se bhi add-edit hota hai)
    remark: {
        type: String,
        default: '',
        trim: true
    },
    category: {
        type: String,
        default: 'General',
        trim: true
    },
    assignedTo: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: [true, 'Assigned user is required']
    },
    assignedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: [true, 'Assigner user is required']
    },
    dueDate: { type: Date, required: [true, 'Due date is required'] },
    isBulkTask: { type: Boolean, default: false },
    bulkGroupId: { type: String },
    bulkStartDate: { type: Date },
    bulkEndDate: { type: Date },
    checklistTemplate: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'ChecklistTemplate'
    },
    checklistItems: [{
        text: String,
        isCompleted: { type: Boolean, default: false }
    }],
    status: {
        type: String,
        enum: ['Pending', 'In Progress', 'Completed', 'Overdue', 'Done'],
        default: 'Pending'
    },
    priority: {
        type: String,
        enum: ['Low', 'Medium', 'High', 'Urgent'],
        default: 'Medium'
    }
}, { timestamps: true });

module.exports = mongoose.model('Task', taskSchema);


