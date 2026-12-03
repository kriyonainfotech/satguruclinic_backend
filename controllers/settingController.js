const Setting = require('../models/Setting');
const User = require('../models/User');
const { getIncentives, saveIncentives } = require('../utils/payrollIncentives');

exports.getSettings = async (req, res) => {
    try {
        let adminId = req.user.userId;
        if (req.user.role === 'team') {
            const user = await User.findById(req.user.userId);
            adminId = user?.adminId;
        }

        let settings = adminId ? await Setting.findOne({ adminId }) : null;
        if (!settings) {
            // Check if any existing setting exists in DB (e.g. created by Superadmin/Admin)
            settings = await Setting.findOne();
        }

        if (!settings) {
            if (adminId) {
                settings = new Setting({ adminId });
                await settings.save();
            } else {
                return res.status(200).json({
                    clinicContactNumber: '',
                    birthdayMessageTemplate: 'Dear {Name}, wishing you a very Happy Birthday from Satguru Clinic! Have a wonderful and healthy year ahead. For appointments, call us at {ClinicNumber}.',
                    adminCategories: ['Receptionist', 'Manager'],
                    teamCategories: ['Doctor', 'Nurse', 'Staff'], consultationFee: 500
                });
            }
        }
        res.status(200).json(settings);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

exports.updateSettings = async (req, res) => {
    try {
        if (req.user.role !== 'superadmin' && req.user.role !== 'admin') {
            return res.status(403).json({ message: 'Not authorized to update settings' });
        }

        const { clinicContactNumber, birthdayMessageTemplate, adminCategories, teamCategories, consultationFee } = req.body;
        
        let settings = await Setting.findOne({ adminId: req.user.userId });
        if (!settings) {
            settings = new Setting({ adminId: req.user.userId });
        }

        if (clinicContactNumber !== undefined) settings.clinicContactNumber = clinicContactNumber;
        if (birthdayMessageTemplate !== undefined) settings.birthdayMessageTemplate = birthdayMessageTemplate;
        if (adminCategories !== undefined) settings.adminCategories = adminCategories;
        if (teamCategories !== undefined) settings.teamCategories = teamCategories;
        if (consultationFee !== undefined) settings.consultationFee = consultationFee;
        
        await settings.save();
        res.status(200).json(settings);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

exports.getPayrollIncentives = async (req, res) => {
    if (req.user.role !== 'superadmin') return res.sendStatus(403);
    try {
        res.set('Cache-Control', 'no-store').json(await getIncentives());
    } catch (error) {
        res.status(500).json({ message: 'Could not load payroll incentives.' });
    }
};

exports.updatePayrollIncentives = async (req, res) => {
    if (req.user.role !== 'superadmin') return res.sendStatus(403);
    const { salesPercent, leadAmount } = req.body || {};
    if (!Number.isFinite(salesPercent) || salesPercent < 0 || salesPercent > 100 ||
        !Number.isSafeInteger(leadAmount) || leadAmount < 0) {
        return res.status(400).json({ message: 'Enter a sales rate from 0 to 100% and a non-negative whole rupee amount per lead.' });
    }
    try {
        await saveIncentives({ salesPercent, leadAmount });
        res.json({ salesPercent, leadAmount });
    } catch (error) {
        res.status(500).json({ message: 'Could not save payroll incentives.' });
    }
};
