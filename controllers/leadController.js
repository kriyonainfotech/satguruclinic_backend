const Lead = require('../models/Lead');
const User = require('../models/User');
const LeadReminder = require('../models/LeadReminder');
const { hasPermission, getUserPermissions, checkPermission } = require('../utils/permissions');

const denied = (res) => res.status(403).json({ message: 'Aapko ye karne ki permission nahi hai' });

// Reminders page bhi lead ka status aur follow-up use karta hai, isliye leads ya reminders me se koi ek action on ho to chalega
const canLeadOrReminder = async (user, action) => {
    if (user.role === 'superadmin') return true;
    const permissions = await getUserPermissions(user);
    return checkPermission(permissions, `leads:${action}`) || checkPermission(permissions, `reminders:${action}`);
};

const getNextLeadNumber = async () => {
    const lastLead = await Lead.findOne({ leadNo: { $type: 'number' } }).sort({ leadNo: -1 }).select('leadNo');
    if (lastLead && typeof lastLead.leadNo === 'number') {
        return lastLead.leadNo + 1;
    }
    const count = await Lead.countDocuments();
    return count + 1;
};

const createLead = async (req, res) => {
    try {
        if (!(await hasPermission(req.user, 'leads:create'))) return denied(res);
        const {
            leadNo,
            uniqueCode,
            fullName,
            gender,
            email,
            mobile,
            area,
            status,
            disease,
            initialRemark,
            source,
            date,
            nextFollowUp,
            birthdate
        } = req.body;

        // Assign ki permission nahi hai to assignedTo ignore (team ka lead khud usi ko assign hota hai)
        const assignedTo = (await hasPermission(req.user, 'leads:assign')) ? req.body.assignedTo : null;
        const createdBy = req.user.userId;

        const creator = await User.findById(createdBy);
        if (!creator) {
            return res.status(404).json({ message: 'User not found' });
        }

        let adminId;
        if (creator.role === 'admin') {
            adminId = creator._id;
        } else if (creator.role === 'team' && creator.adminId) {
            adminId = creator.adminId;
        } else {
            adminId = creator._id;
        }

        let finalAssignedTo = assignedTo || (creator.role === 'team' ? createdBy : null);

        // If assignedTo is provided, update adminId based on assignee's hierarchy
        if (finalAssignedTo) {
            const assignee = await User.findById(finalAssignedTo);
            if (assignee) {
                if (assignee.role === 'admin') {
                    adminId = assignee._id;
                } else if (assignee.role === 'team' && assignee.adminId) {
                    adminId = assignee.adminId;
                }
            }
        }

        const parsedLeadNo = (leadNo !== undefined && leadNo !== null && leadNo !== '') ? Number(leadNo) : await getNextLeadNumber();
        const finalLeadNo = Number.isFinite(parsedLeadNo) ? parsedLeadNo : await getNextLeadNumber();
        const finalUniqueCode = (uniqueCode && String(uniqueCode).trim()) ? String(uniqueCode).trim() : `DM${finalLeadNo}`;
        const leadStatus = status || 'New';
        const leadDate = date || new Date();

        const newLead = new Lead({
            leadNo: finalLeadNo,
            uniqueCode: finalUniqueCode,
            fullName: fullName ? String(fullName).trim() : '',
            gender: gender || '',
            email,
            mobile,
            area: area ? String(area).trim() : '',
            status: leadStatus,
            disease: disease ? String(disease).trim() : '',
            initialRemark: initialRemark ? String(initialRemark).trim() : '',
            source: source || undefined,
            assignedTo: finalAssignedTo,
            createdBy,
            adminId,
            date: leadDate,
            nextFollowUp: nextFollowUp || undefined,
            birthdate: birthdate || undefined,
            wonAt: leadStatus === 'Won' ? new Date() : undefined
        });

        const savedLead = await newLead.save();

        // Agar 1st time call remark diya hai to automatically Follow-Up #1 me bhi save kar do
        if (initialRemark && String(initialRemark).trim()) {
            const now = new Date();
            const hh = String(now.getHours()).padStart(2, '0');
            const mm = String(now.getMinutes()).padStart(2, '0');
            await LeadReminder.create({
                lead: savedLead._id,
                type: 'Phone',
                date: leadDate,
                time: `${hh}:${mm}`,
                nextFollowUpDate: nextFollowUp || undefined,
                status: leadStatus,
                callNumber: 1,
                remarks: String(initialRemark).trim(),
                createdBy
            });
        }

        res.status(201).json(savedLead);
    } catch (error) {
        res.status(500).json({ message: 'Server Error', error: error.message });
    }
};

const getLeads = async (req, res) => {
    try {
        let filter = {};
        const userId = req.user.userId;
        const role = req.user.role;

        if (role === 'superadmin') {
            filter = {};
        } else if (role === 'admin') {
            filter = { $or: [{ adminId: userId }, { createdBy: userId }, { assignedTo: userId }] };
        } else {
            // Team member
            const currentUser = await User.findById(userId);
            filter = { adminId: currentUser.adminId };
        }

        const leads = await Lead.find(filter)
            .sort({ createdAt: -1 })
            .populate('assignedTo', 'name email')
            .populate('createdBy', 'name email')
            .populate('adminId', 'name');

        const leadIds = leads.map(l => l._id);
        const allReminders = await LeadReminder.find({ lead: { $in: leadIds } })
            .sort({ createdAt: 1 })
            .populate('createdBy', 'name');

        const reminderMap = new Map();
        allReminders.forEach(r => {
            const key = r.lead.toString();
            if (!reminderMap.has(key)) reminderMap.set(key, []);
            reminderMap.get(key).push(r);
        });

        const enriched = leads.map(lead => {
            const obj = lead.toObject();
            const list = reminderMap.get(lead._id.toString()) || [];
            obj.followUpCount = list.length;
            obj.followUps = list;
            return obj;
        });

        res.status(200).json(enriched);
    } catch (error) {
        res.status(500).json({ message: 'Server Error', error: error.message });
    }
};

const updateLead = async (req, res) => {
    try {
        if (req.body.assignedTo === '') { req.body.assignedTo = null; }

        // Inline status change (Leads table / Reminders) -> 'status', inline assign -> 'assign', baaki poora edit -> 'edit'
        const keys = Object.keys(req.body);
        if (keys.length === 1 && keys[0] === 'status') {
            if (!(await canLeadOrReminder(req.user, 'status'))) return denied(res);
        } else if (keys.length === 1 && keys[0] === 'assignedTo') {
            if (!(await hasPermission(req.user, 'leads:assign'))) return denied(res);
        } else if (!(await hasPermission(req.user, 'leads:edit'))) {
            return denied(res);
        }

        let updateData = { ...req.body };
        // Assign ki permission nahi hai to edit form se assignment change nahi hoga
        if ('assignedTo' in updateData && !(await hasPermission(req.user, 'leads:assign'))) {
            delete updateData.assignedTo;
        }
        if (updateData.assignedTo) {
            const assignee = await User.findById(updateData.assignedTo);
            if (assignee) {
                if (assignee.role === 'admin') {
                    updateData.adminId = assignee._id;
                } else if (assignee.role === 'team' && assignee.adminId) {
                    updateData.adminId = assignee.adminId;
                }
            }
        }
        if ('leadNo' in updateData) {
            updateData.leadNo = (updateData.leadNo !== '' && updateData.leadNo !== null && updateData.leadNo !== undefined)
                ? Number(updateData.leadNo)
                : undefined;
        }
        delete updateData._id; // Ensure _id is not in payload
        delete updateData.followUps;
        delete updateData.followUpCount;
        // Lead bonus is only changed via the payroll lead-bonus endpoint
        delete updateData.bonusAdded;
        delete updateData.bonusAmount;
        delete updateData.bonusAddedAt;
        delete updateData.wonAt;

        // Conversion date track karo (telecaller ka conversion bonus isi se ginta hai)
        if (updateData.status !== undefined) {
            const existingLead = await Lead.findById(req.params.id).select('status');
            if (existingLead) {
                if (updateData.status === 'Won' && existingLead.status !== 'Won') {
                    updateData.wonAt = new Date();
                } else if (updateData.status !== 'Won' && existingLead.status === 'Won') {
                    // Lead ab converted nahi rahi - bonus bhi hata do
                    updateData.wonAt = null;
                    updateData.bonusAdded = false;
                    updateData.bonusAmount = 0;
                    updateData.bonusAddedAt = null;
                }
            }
        }

        const updatedLead = await Lead.findByIdAndUpdate(req.params.id, updateData, { new: true });
        if (!updatedLead) return res.status(404).json({ message: 'Lead not found', id: req.params.id });

        // Agar Edit Lead se 1st Time Call Remark bhara hai aur abhi tak koi follow-up entry nahi hai, to Call #1 automatically bana do
        if (updateData.initialRemark && String(updateData.initialRemark).trim()) {
            const existingCount = await LeadReminder.countDocuments({ lead: updatedLead._id });
            if (existingCount === 0) {
                const now = new Date();
                const hh = String(now.getHours()).padStart(2, '0');
                const mm = String(now.getMinutes()).padStart(2, '0');
                await LeadReminder.create({
                    lead: updatedLead._id,
                    type: 'Phone',
                    date: updatedLead.date || now,
                    time: `${hh}:${mm}`,
                    nextFollowUpDate: updatedLead.nextFollowUp || undefined,
                    status: updatedLead.status || 'New',
                    callNumber: 1,
                    remarks: String(updateData.initialRemark).trim(),
                    createdBy: req.user.userId
                });
            }
        }

        res.status(200).json(updatedLead);
    } catch (error) {
        console.error('Update lead error:', error);
        res.status(500).json({ message: 'Server Error', error: error.message });
    }
};

const deleteLead = async (req, res) => {
    try {
        if (!(await hasPermission(req.user, 'leads:delete'))) return denied(res);
        const deletedLead = await Lead.findByIdAndDelete(req.params.id);
        if (!deletedLead) return res.status(404).json({ message: 'Lead not found' });
        await LeadReminder.deleteMany({ lead: req.params.id });
        res.status(200).json({ message: 'Lead deleted successfully' });
    } catch (error) {
        res.status(500).json({ message: 'Server Error', error: error.message });
    }
};

const addReminder = async (req, res) => {
    try {
        if (!(await canLeadOrReminder(req.user, 'followup'))) return denied(res);
        const leadId = req.params.id;
        const { type, date, time, nextFollowUpDate, remarks, status } = req.body;
        const createdBy = req.user.userId;

        const existingLead = await Lead.findById(leadId);
        if (!existingLead) return res.status(404).json({ message: 'Lead not found' });

        let existingCount = await LeadReminder.countDocuments({ lead: leadId });

        // Agar lead me 1st call initialRemark pehle se hai lekin LeadReminder me entry nahi thi, to pehle usse Call #1 bana do
        if (existingCount === 0 && existingLead.initialRemark && String(existingLead.initialRemark).trim()) {
            const now = new Date();
            const hh = String(now.getHours()).padStart(2, '0');
            const mm = String(now.getMinutes()).padStart(2, '0');
            await LeadReminder.create({
                lead: leadId,
                type: 'Phone',
                date: existingLead.date || existingLead.createdAt || now,
                time: `${hh}:${mm}`,
                status: existingLead.status || '',
                callNumber: 1,
                remarks: String(existingLead.initialRemark).trim(),
                createdBy: existingLead.createdBy || createdBy
            });
            existingCount = 1;
        }

        const callNumber = existingCount + 1;

        const reminder = new LeadReminder({
            lead: leadId,
            type: type || 'Phone',
            date: date || new Date(),
            time: time || '12:00',
            nextFollowUpDate: nextFollowUpDate || undefined,
            status: status || existingLead.status || '',
            callNumber,
            remarks,
            createdBy
        });
        await reminder.save();

        const leadUpdate = {};
        if (nextFollowUpDate) {
            leadUpdate.nextFollowUp = nextFollowUpDate;
        } else if (nextFollowUpDate === null || nextFollowUpDate === '') {
            // Keep existing nextFollowUp unless explicitly cleared
        }

        // First call remark empty ho aur lead me initialRemark na ho to bhar do
        if (!existingLead.initialRemark && callNumber === 1 && remarks) {
            leadUpdate.initialRemark = remarks;
        }

        // Status change follow-up se bhi allow karo (with Won/bonus tracking)
        if (status && status !== existingLead.status) {
            leadUpdate.status = status;
            if (status === 'Won' && existingLead.status !== 'Won') {
                leadUpdate.wonAt = new Date();
            } else if (status !== 'Won' && existingLead.status === 'Won') {
                leadUpdate.wonAt = null;
                leadUpdate.bonusAdded = false;
                leadUpdate.bonusAmount = 0;
                leadUpdate.bonusAddedAt = null;
            }
        }

        if (Object.keys(leadUpdate).length > 0) {
            await Lead.findByIdAndUpdate(leadId, leadUpdate);
        }

        const populated = await LeadReminder.findById(reminder._id).populate('createdBy', 'name');
        res.status(201).json(populated);
    } catch (error) {
        res.status(500).json({ message: 'Server Error', error: error.message });
    }
};

const getLeadReminders = async (req, res) => {
    try {
        const leadId = req.params.id;
        const reminders = await LeadReminder.find({ lead: leadId }).sort({ createdAt: -1 }).populate('createdBy', 'name');
        res.status(200).json(reminders);
    } catch (error) {
        res.status(500).json({ message: 'Server Error', error: error.message });
    }
};

const getTodayReminders = async (req, res) => {
    try {
        const userId = req.user.userId;
        const role = req.user.role;
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const tomorrow = new Date(today);
        tomorrow.setDate(tomorrow.getDate() + 1);

        const filter = { date: { $gte: today, $lt: tomorrow } };

        const remindersData = await LeadReminder.find(filter)
            .sort({ createdAt: -1 })
            .populate({
                path: 'lead',
                populate: { path: 'assignedTo createdBy adminId' }
            });

        let reminders = remindersData.map(r => r.toObject());

        // Fetch leads that have nextFollowUp for today
        const leadFilter = { nextFollowUp: { $gte: today, $lt: tomorrow } };
        const leadsWithFollowup = await Lead.find(leadFilter)
            .populate('assignedTo createdBy adminId');

        const existingLeadIds = reminders.map(r => r.lead && r.lead._id ? r.lead._id.toString() : '');

        leadsWithFollowup.forEach(lead => {
            if (!existingLeadIds.includes(lead._id.toString())) {
                reminders.push({
                    _id: 'auto_' + lead._id.toString(),
                    lead: lead.toObject(),
                    type: 'Phone',
                    date: lead.nextFollowUp,
                    time: '12:00',
                    remarks: lead.initialRemark || 'Scheduled Follow-Up'
                });
            }
        });

        if (role === 'admin') {
            reminders = reminders.filter(r => r.lead && (
                (r.lead.adminId && r.lead.adminId._id.toString() === userId) ||
                (r.lead.createdBy && r.lead.createdBy._id.toString() === userId) ||
                (r.lead.assignedTo && r.lead.assignedTo._id.toString() === userId)
            ));
        } else if (role === 'team') {
            const currentUser = await User.findById(userId);
            reminders = reminders.filter(r => r.lead && r.lead.adminId && r.lead.adminId._id.toString() === currentUser.adminId.toString());
        }

        // Deduplicate by lead ID so each lead shows once in Today's Reminders slide
        const uniqueReminders = [];
        const seenLeadIds = new Set();
        reminders.forEach(r => {
            if (r.lead && r.lead._id && !seenLeadIds.has(r.lead._id.toString())) {
                seenLeadIds.add(r.lead._id.toString());
                uniqueReminders.push(r);
            }
        });

        res.status(200).json(uniqueReminders);
    } catch (error) {
        res.status(500).json({ message: 'Server Error', error: error.message });
    }
};

const getLeadById = async (req, res) => {
    try {
        const lead = await Lead.findById(req.params.id)
            .populate('assignedTo', 'name email')
            .populate('createdBy', 'name email')
            .populate('adminId', 'name');
        if (!lead) return res.status(404).json({ message: 'Lead not found' });
        res.status(200).json(lead);
    } catch (error) {
        res.status(500).json({ message: 'Server Error', error: error.message });
    }
};

const updateReminder = async (req, res) => {
    try {
        if (!(await hasPermission(req.user, 'leads:history-edit'))) return denied(res);
        const { type, date, time, nextFollowUpDate, remarks, status } = req.body;
        const reminder = await LeadReminder.findByIdAndUpdate(
            req.params.reminderId,
            { type, date, time, nextFollowUpDate, remarks, status },
            { new: true }
        );
        if (!reminder) return res.status(404).json({ message: 'Reminder not found' });

        if (nextFollowUpDate) {
            await Lead.findByIdAndUpdate(reminder.lead, { nextFollowUp: nextFollowUpDate });
        }
        res.status(200).json(reminder);
    } catch (error) {
        res.status(500).json({ message: 'Server Error', error: error.message });
    }
};

const deleteReminder = async (req, res) => {
    try {
        if (!(await hasPermission(req.user, 'leads:history-edit'))) return denied(res);
        const deleted = await LeadReminder.findByIdAndDelete(req.params.reminderId);
        if (!deleted) return res.status(404).json({ message: 'Reminder not found' });
        res.status(200).json({ message: 'Reminder deleted' });
    } catch (error) {
        res.status(500).json({ message: 'Server Error', error: error.message });
    }
};

module.exports = {
    createLead,
    getLeads,
    updateLead,
    deleteLead,
    addReminder,
    getLeadReminders,
    getTodayReminders,
    getLeadById,
    updateReminder,
    deleteReminder
};
