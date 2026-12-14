const DailyReport = require('../models/DailyReport');
const User = require('../models/User');
const { hasPermission, getUserPermissions, checkPermission } = require('../utils/permissions');

const denied = (res) => res.status(403).json({ message: 'Aapko ye karne ki permission nahi hai' });
const reportFields = {
    'attendanceTiming': 'section-attendanceTiming',
    'targetSales': 'section-targetSales',
    'callingLeads.totalCallingTarget': 'section-callingLeads',
    'callingLeads.totalCallingDone': 'section-callingLeads',
    'callingLeads.todayCalling': 'section-callingLeads',
    'callingLeads.totalLeads': 'section-callingLeads',
    'callingLeads.todayLeads': 'section-callingLeads',
    'callingLeads.convertedLeadsTotal': 'section-callingLeads',
    'callingLeads.convertedLeadsToday': 'section-callingLeads',
    'callingLeads.phoneLeads': 'section-callingLeads',
    'callingLeads.metaLeads': 'section-callingLeads',
    'callingLeads.mediumCalls': 'section-callingLeads',
    'callingLeads.followupCalls': 'calling-followup',
    'callingLeads.gpFollowupCallsDone': 'calling-gp-followup',
    'callingLeads.gpFollowupCallsTotal': 'calling-gp-followup',
    'callingLeads.sSeriesCalls': 'calling-s-series',
    'callingLeads.googleReviewsTarget': 'calling-google-review',
    'callingLeads.googleReviewsDone': 'calling-google-review',
    'patientDetails': 'section-patientDetails',
    'taskManagement.totalTasks': ['section-taskManagement', 'task-progress-own'],
    'taskManagement.completedTasks': ['section-taskManagement', 'task-progress-own'],
    'taskManagement.staffTasksCompleted': 'task-progress-staff',
    'taskManagement.staffTasksTotal': 'task-progress-staff',
    'taskManagement.taskSheetSubmitted': 'section-taskManagement',
    'taskManagement.softwareMessagesTotal': 'section-taskManagement',
    'taskManagement.softwareMessagesDone': 'section-taskManagement',
    'taskManagement.reviewTargetTotal': 'section-taskManagement',
    'taskManagement.reviewTargetDone': 'section-taskManagement',
    'taskManagement.billPaymentTotal': 'section-taskManagement',
    'taskManagement.billPaymentDone': 'section-taskManagement',
    'compliance': 'section-compliance',
    'followupPending': 'section-followupPending',
    'operations.pcCamera': 'point-pcCamera',
    'operations.stockCheck': 'point-stockCheck',
    'operations.medicineAgency': 'point-medicineAgency',
    'operations.medicineOrder': 'point-medicineOrder',
    'operations.ptBill': 'point-ptBill',
};
const canAccessField = (permissions, action) => checkPermission(permissions, 'daily-reports:' + action);
const canAccessReportField = (permissions, actions) => [].concat(actions).some(action => canAccessField(permissions, action));
const reportProjection = permissions => Object.fromEntries(
    Object.entries(reportFields)
        .filter(([, actions]) => !canAccessReportField(permissions, actions))
        .map(([path]) => [path, 0])
);

// Create or Update daily report for a user on a specific date
exports.saveReport = async (req, res) => {
    try {
        const { userId: targetUserId, date } = req.body;

        if (!date) {
            return res.status(400).json({ message: 'Date is required' });
        }

        // Determine user to save report for:
        let userId = req.user.userId;
        if (req.user.role === 'superadmin' && targetUserId) {
            userId = targetUserId;
        } else if (req.user.role === 'admin' && targetUserId) {
            const targetEmployee = await User.findById(targetUserId);
            if (targetEmployee && (targetEmployee.adminId?.toString() === req.user.userId.toString() || targetEmployee._id.toString() === req.user.userId.toString())) {
                userId = targetUserId;
            } else {
                return res.status(403).json({ message: 'Not authorized to edit report for this user' });
            }
        }

        const isOwnReport = userId.toString() === req.user.userId.toString();
        const permissions = await getUserPermissions(req.user);
        if (!canAccessField(permissions, isOwnReport ? 'submit' : 'edit')) return denied(res);

        const employee = await User.findById(userId);
        if (!employee) {
            return res.status(404).json({ message: 'User not found' });
        }

        const payload = {
            userId,
            employeeName: employee.name,
            category: employee.category || '',
            date,
            adminId: employee.adminId || null
        };
        for (const [path, actions] of Object.entries(reportFields)) {
            if (!canAccessReportField(permissions, actions)) continue;
            const [section, field] = path.split('.');
            const value = field ? req.body[section]?.[field] : req.body[section];
            if (section === 'operations' && value !== undefined && (typeof value !== 'string' || value.length > 1000)) {
                return res.status(400).json({ message: 'Operations entries must be text up to 1,000 characters' });
            }
            if (value !== undefined) payload[path] = value;
        }

        const report = await DailyReport.findOneAndUpdate(
            { userId, date },
            { $set: payload },
            { new: true, upsert: true, runValidators: true, projection: reportProjection(permissions) }
        ).lean();

        res.status(200).json({ message: 'Daily report saved successfully', report });
    } catch (error) {
        console.error('Error saving daily report:', error);
        res.status(500).json({ message: 'Failed to save daily report', error: error.message });
    }
};

// Get report for a specific user and date
exports.getUserReport = async (req, res) => {
    try {
        const { date, userId: paramUserId } = req.query;
        const permissions = await getUserPermissions(req.user);
        if (!checkPermission(permissions, 'daily-reports')) return denied(res);
        let userId = req.user.userId;

        if (req.user.role === 'superadmin' && paramUserId) {
            userId = paramUserId;
        } else if (req.user.role === 'admin' && paramUserId) {
            // Verify if target user belongs to this admin or is self
            const targetUser = await User.findById(paramUserId);
            if (targetUser && (targetUser.adminId?.toString() === req.user.userId.toString() || targetUser._id.toString() === req.user.userId.toString())) {
                userId = paramUserId;
            } else {
                return res.status(403).json({ message: 'Not authorized to view this user report' });
            }
        }

        if (userId.toString() !== req.user.userId.toString()
            && !canAccessField(permissions, 'view-team')
            && !canAccessField(permissions, 'edit')) return denied(res);

        const report = await DailyReport.findOne({ userId, date }, reportProjection(permissions)).lean();
        res.status(200).json(report || null);
    } catch (error) {
        res.status(500).json({ message: 'Error fetching report', error: error.message });
    }
};

// Get all reports for a specific date (or date range) for Superadmin / Admin
exports.getAllReports = async (req, res) => {
    try {
        const { date, month, startDate, endDate, userId } = req.query;
        const permissions = await getUserPermissions(req.user);
        if (!checkPermission(permissions, 'daily-reports')) return denied(res);
        let query = {};

        // Role-based scoping (view-team off ho to sirf apni reports)
        if (req.user.role === 'team' || !canAccessField(permissions, 'view-team')) {
            query.userId = req.user.userId;
        } else if (req.user.role === 'admin') {
            // Find team members assigned to this admin + self
            const teamMembers = await User.find({ adminId: req.user.userId }).select('_id');
            const allowedIds = [req.user.userId.toString(), ...teamMembers.map(t => t._id.toString())];
            
            if (userId) {
                // If specific user requested, verify they belong to this admin
                if (allowedIds.includes(userId.toString())) {
                    query.userId = userId;
                } else {
                    return res.status(200).json([]); // Not in this admin's team
                }
            } else {
                query.userId = { $in: allowedIds };
            }
        } else if (userId && req.user.role === 'superadmin') {
            query.userId = userId;
        }

        if (date) {
            query.date = date;
        } else if (month) {
            query.date = { $regex: `^${month}` };
        } else if (startDate && endDate) {
            query.date = { $gte: startDate, $lte: endDate };
        }

        const reports = await DailyReport.find(query, reportProjection(permissions)).sort({ date: -1, employeeName: 1 }).lean();
        res.status(200).json(reports);
    } catch (error) {
        res.status(500).json({ message: 'Error fetching daily reports', error: error.message });
    }
};

const summarizeTasks = async (query) => {
    const [summary] = await DailyReport.aggregate([
        { $match: query },
        {
            $group: {
                _id: null,
                completed: { $sum: '$taskManagement.completedTasks' },
                total: { $sum: '$taskManagement.totalTasks' }
            }
        },
        { $project: { _id: 0 } }
    ]);
    return summary || { completed: 0, total: 0 };
};

exports.getTaskProgress = async (req, res) => {
    try {
        const permissions = await getUserPermissions(req.user);
        const canSeeOwn = canAccessField(permissions, 'task-progress-own');
        const canSeeStaff = canAccessField(permissions, 'task-progress-staff');
        if (!canSeeOwn && !canSeeStaff) return denied(res);

        const { date, month } = req.query;
        const period = {};
        if (date !== undefined) {
            if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
                return res.status(400).json({ message: 'Select a valid report date' });
            }
            period.date = date;
        } else if (month !== undefined) {
            if (typeof month !== 'string' || !/^\d{4}(?:-(?:0[1-9]|1[0-2]))?$/.test(month)) {
                return res.status(400).json({ message: 'Select a valid report month or year' });
            }
            period.date = { $regex: '^' + month };
        }

        const [own, staff] = await Promise.all([
            canSeeOwn ? summarizeTasks({ ...period, userId: req.user._id }) : undefined,
            canSeeStaff ? User.distinct('_id', { role: { $in: ['admin', 'team'] } })
                .then(staffIds => summarizeTasks({ ...period, userId: { $in: staffIds } })) : undefined
        ]);
        res.json({ own, staff });
    } catch (error) {
        console.error('Error fetching task progress:', error);
        res.status(500).json({ message: 'Failed to load task progress' });
    }
};

// Delete a report
exports.deleteReport = async (req, res) => {
    try {
        if (!(await hasPermission(req.user, 'daily-reports:delete'))) return denied(res);

        const { id } = req.params;
        const report = await DailyReport.findById(id);
        if (!report) {
            return res.status(404).json({ message: 'Report not found' });
        }

        // Authorization check
        if (req.user.role === 'team' && report.userId.toString() !== req.user.userId) {
            return res.status(403).json({ message: 'Not authorized to delete this report' });
        }

        await DailyReport.findByIdAndDelete(id);
        res.status(200).json({ message: 'Daily report deleted successfully' });
    } catch (error) {
        res.status(500).json({ message: 'Error deleting daily report', error: error.message });
    }
};
