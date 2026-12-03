const CompanyHoliday = require('../models/CompanyHoliday');
const User = require('../models/User');
const Attendance = require('../models/Attendance');
const Task = require('../models/Task');
const Expense = require('../models/Expense');
const Invoice = require('../models/Invoice');
const ManualPayrollSale = require('../models/ManualPayrollSale');
const Lead = require('../models/Lead');
const ManualPayrollLead = require('../models/ManualPayrollLead');
const moment = require('moment');
const { calculatePerformance } = require('../utils/performanceHelper');
const { hasPermission } = require('../utils/permissions');
const { autoCloseForgottenShifts, calculateScheduledMinutes, clinicNow, getWorkedMinutes, momentOn } = require('../utils/attendanceShifts');

const denied = (res) => res.status(403).json({ message: 'Aapko ye karne ki permission nahi hai' });

const { getIncentives } = require('../utils/payrollIncentives');

// Lead conversion bonus sirf telecaller category ke team members ko milta hai
const isTelecaller = (user) => (user?.category || '').trim().toLowerCase() === 'telecaller';

// Converted lead ka credit: jisko lead assigned hai, warna jisne banayi
const getLeadOwnerId = (lead) => (lead.assignedTo || lead.createdBy)?.toString();

// Mahine me convert hui leads (purani Won leads jinka wonAt nahi hai unke liye updatedAt)
const wonLeadsQuery = (start, end) => ({
    status: 'Won',
    $or: [
        { wonAt: { $gte: start, $lte: end } },
        { wonAt: { $exists: false }, updatedAt: { $gte: start, $lte: end } },
        { wonAt: null, updatedAt: { $gte: start, $lte: end } }
    ]
});

const getCommissionAmount = (invoice, salesPercent) => Math.round((invoice.total || 0) * salesPercent / 100);

// Sales made by a user in the given month, with commission status
const buildSalesSummary = (invoices, salesPercent) => {
    const sales = invoices.map(inv => ({
        _id: inv._id,
        date: inv instanceof ManualPayrollSale ? moment(inv.date, 'YYYY-MM-DD').format('D MMM YYYY') : inv.date || moment(inv.createdAt).format('D MMM YYYY'),
        client: inv instanceof ManualPayrollSale ? 'Manual Sale' : inv.client,
        work: inv.work,
        total: inv.total || 0,
        saleAmount: inv.total || 0,
        saleCount: inv.saleCount ?? 1,
        manualDate: inv instanceof ManualPayrollSale ? inv.date : undefined,
        commission: inv.commissionAdded ? (inv.commissionAmount || 0) : getCommissionAmount(inv, salesPercent),
        commissionAdded: !!inv.commissionAdded
    }));
    const saleCount = sales.reduce((sum, sale) => sum + sale.saleCount, 0);
    const totalSales = sales.reduce((sum, s) => sum + s.saleAmount, 0);
    const commissionAdded = sales.filter(s => s.commissionAdded).reduce((sum, s) => sum + s.commission, 0);
    const commissionPending = sales.filter(s => !s.commissionAdded).reduce((sum, s) => sum + s.commission, 0);
    return { sales, saleCount, totalSales, commissionAdded, commissionPending };
};

// Leads converted by a telecaller in the given month, with bonus status
const buildLeadsSummary = (leadDocs, leadAmount) => {
    const leads = leadDocs.map(lead => ({
        _id: lead._id,
        date: (lead instanceof ManualPayrollLead ? moment(lead.date, 'YYYY-MM-DD') : moment(lead.wonAt || lead.updatedAt)).format('D MMM YYYY'),
        fullName: lead instanceof ManualPayrollLead ? 'Manual Converted Leads' : lead.fullName,
        leadCount: lead.leadCount ?? 1,
        manualDate: lead instanceof ManualPayrollLead ? lead.date : undefined,
        mobile: lead.mobile,
        source: lead.source,
        status: lead.status,
        bonus: lead.bonusAdded ? (lead.bonusAmount || 0) : leadAmount * (lead.leadCount ?? 1),
        bonusAdded: !!lead.bonusAdded
    }));
    const bonusAdded = leads.filter(l => l.bonusAdded).reduce((sum, l) => sum + l.bonus, 0);
    const bonusPending = leads.filter(l => !l.bonusAdded).reduce((sum, l) => sum + l.bonus, 0);
    return { leads, totalLeads: leads.reduce((sum, lead) => sum + lead.leadCount, 0), bonusAdded, bonusPending };
};

const summarizeWorkday = (attendance, scheduledMinutes, now) => {
    const hasClockIn = attendance.clockIn || attendance.shifts?.some(shift => shift.clockIn);
    if (!hasClockIn) {
        const hours = scheduledMinutes / 60;
        if (attendance.status === 'present') return { hours, status: 'present' };
        if (attendance.status === 'half-day') return { hours: hours / 2, status: 'half-day' };
        return { hours: 0 };
    }

    const minutes = getWorkedMinutes(attendance, scheduledMinutes, now);
    const hours = Math.floor(minutes / 15) * 0.25;
    if (attendance.isManualOverride) return { hours, status: attendance.status };
    if (minutes >= scheduledMinutes * 0.75) return { hours, status: 'present' };
    if (minutes >= scheduledMinutes * 0.3) return { hours, status: 'half-day' };
    return { hours, status: 'short-time' };
};

const summarizePayrollDay = (attendance, user, scheduledMinutes, now) => {
    const day = summarizeWorkday(attendance, scheduledMinutes, now);
    if (user.role !== 'team' || momentOn(attendance.date, '00:00').day() !== 0 ||
        attendance.date > now.format('YYYY-MM-DD')) {
        return { ...day, paidHours: day.hours, sundayExtraHours: 0 };
    }

    const eveningStart = momentOn(attendance.date, user.timings?.[1]?.startTime || '16:30');
    const shifts = attendance.shifts?.filter(shift => shift.clockIn) || [];
    if (!shifts.length && attendance.clockIn) shifts.push(attendance);

    const eveningShifts = shifts.filter(shift =>
        moment(shift.clockIn).isSameOrAfter(eveningStart) || (user.timings?.length > 1 && shift.shiftIndex === 1)
    );
    const daytimeShifts = shifts.filter(shift => !eveningShifts.includes(shift));
    const daytimeMinutes = getWorkedMinutes({
        shifts: daytimeShifts.map(shift => ({
            clockIn: shift.clockIn,
            clockOut: moment.min(moment(shift.clockOut || now), eveningStart),
        })),
    }, scheduledMinutes, now);
    const hasManualDay = !shifts.length && ['present', 'half-day'].includes(day.status);
    const hasFullDayCredit = hasManualDay || daytimeMinutes >= scheduledMinutes * 0.3;
    const sundayExtraHours = Math.floor(getWorkedMinutes({
        shifts: eveningShifts.map(shift => ({
            clockIn: moment.max(moment(shift.clockIn), eveningStart),
            clockOut: shift.clockOut,
        })),
    }, scheduledMinutes, now) / 15) * 0.25;

    return {
        ...day,
        status: hasFullDayCredit ? 'present' : day.status,
        paidHours: hasFullDayCredit ? scheduledMinutes / 60 + sundayExtraHours : day.hours,
        sundayExtraHours: hasFullDayCredit ? sundayExtraHours : Math.min(sundayExtraHours, day.hours),
        sundayFullDay: hasFullDayCredit,
    };
};

exports.getPayroll = async (req, res) => {
    try {
        const { month, year } = req.query; // format: MM, YYYY
        if (!month || !year) {
            return res.status(400).json({ message: 'Month and year are required' });
        }

        const startDate = momentOn(`${year}-${month}-01`, '00:00');
        const endDate = startDate.clone().endOf('month');
        const daysInMonth = startDate.daysInMonth();
        
        let daysElapsed = daysInMonth;
        const today = clinicNow();
        if (today.isSame(startDate, 'month')) {
            daysElapsed = today.date();
        } else if (today.isBefore(startDate)) {
            daysElapsed = 0;
        }

        const officialHolidays = await CompanyHoliday.find({
            isOfficial: true,
            date: {
                $gte: startDate.format('YYYY-MM-DD'),
                $lte: endDate.format('YYYY-MM-DD')
            }
        });
        
        let query = {};
        const userRole = (req.user?.role || '').toLowerCase();
        
        if (userRole === 'admin') {
            query = { adminId: req.user.userId };
        } else if (userRole === 'superadmin') {
            query = { role: { $in: ['admin', 'team'] } };
        } else {
            return res.status(403).json({ message: 'Unauthorized access to payroll' });
        }
        
        const users = await User.find(query).select('-password');
        const attendanceRecords = await Attendance.find({
            date: {
                $gte: startDate.format('YYYY-MM-DD'),
                $lte: endDate.format('YYYY-MM-DD')
            }
        });

        // Close past or superseded shifts at the scheduled end time (salary sahi bane)
        const timingsByUser = {};
        users.forEach(u => { timingsByUser[u._id.toString()] = u.timings; });
        await Promise.all(attendanceRecords.map(a =>
            autoCloseForgottenShifts(a, timingsByUser[a.userId.toString()]) ? a.save() : null
        ));

        // Sales (invoices with services/packages) made by team members this month
        const monthInvoices = await Invoice.find({
            createdBy: { $exists: true, $ne: null },
            total: { $gt: 0 },
            createdAt: { $gte: startDate.toDate(), $lte: endDate.toDate() }
        }).sort({ createdAt: -1 });

        const manualSales = await ManualPayrollSale.find({
            date: { $gte: startDate.format('YYYY-MM-DD'), $lte: endDate.format('YYYY-MM-DD') },
            createdBy: { $in: users.map(user => user._id) },
        }).sort({ date: -1 });

        // Leads converted (Won) this month - telecaller conversion bonus
        const monthLeads = await Lead.find(wonLeadsQuery(startDate.toDate(), endDate.toDate())).sort({ wonAt: -1 });

        const manualLeads = await ManualPayrollLead.find({
            assignedTo: { $in: users.filter(isTelecaller).map(user => user._id) },
            date: { $gte: startDate.format('YYYY-MM-DD'), $lte: endDate.format('YYYY-MM-DD') },
        }).sort({ date: -1 });

        // Find all salary expenses for this month/year
        const salaryExpenses = await Expense.find({
            category: 'Salary',
            month: month,
            year: year
        });

        const incentives = await getIncentives();
        let totalPayroll = 0;
        let accruedTillDate = 0;
        let totalPaid = 0;
        const payrollDetails = [];

        await Promise.all(users.map(async user => {
            const userAttendance = attendanceRecords.filter(a => a.userId.toString() === user._id.toString());
            let present = 0;
            let halfDay = 0;
            let leave = 0;

            let totalHoursWorked = 0;
            let attendancePaidHours = 0;
            let sundayExtraHours = 0;
            const fullDays = new Set();
            const sundayEveningHoursByDate = new Map();
            const scheduledMinutes = calculateScheduledMinutes(user.timings);
            const standardDailyHours = scheduledMinutes / 60;

            userAttendance.forEach(a => {
                const day = summarizePayrollDay(a, user, scheduledMinutes, today);
                totalHoursWorked += day.hours;
                attendancePaidHours += day.paidHours;
                sundayExtraHours += day.sundayExtraHours;
                if (day.sundayExtraHours > 0) sundayEveningHoursByDate.set(a.date, day.sundayExtraHours);
                if (day.sundayFullDay) fullDays.add(a.date);
                if (day.status === 'present') present++;
                else if (day.status === 'half-day') halfDay++;
            });
            
            let officialHolidaysPassed = 0;
            officialHolidays.forEach(h => {
                if (h.date <= today.format('YYYY-MM-DD')) {
                    officialHolidaysPassed += 1; // Din ginne me holiday poora 1 din (salary ghanton se banti hai)
                }
            });

            // Any day not marked as present or half-day is a leave
            leave = Math.max(0, daysElapsed - present - halfDay - officialHolidaysPassed);

            const salary = user.salary || 0;
            const oneDaySalary = salary / daysInMonth;
            const oneHourSalary = oneDaySalary / standardDailyHours; // Using user's standard working hours
            
            let holidayHours = 0;
            let paidHolidayDays = 0;
            officialHolidays.forEach(h => {
                const hasAttendanceForHoliday = fullDays.has(h.date) || userAttendance.some(a => a.date === h.date && (a.status==='present' || a.status==='half-day'));
                if (h.isPaid && !hasAttendanceForHoliday) {
                    if (h.date <= today.format('YYYY-MM-DD')) {
                        holidayHours += (h.isHalfDay ? standardDailyHours / 2 : standardDailyHours);
                        paidHolidayDays += 1;
                    }
                }
            });
            
            const paidHours = attendancePaidHours + holidayHours;
            const salesSummary = buildSalesSummary(
                [...monthInvoices, ...manualSales].filter(inv => inv.createdBy.toString() === user._id.toString()),
                incentives.salesPercent
            );
            const userIsTelecaller = isTelecaller(user);
            const leadsSummary = buildLeadsSummary(
                userIsTelecaller ? [...monthLeads, ...manualLeads].filter(lead => getLeadOwnerId(lead) === user._id.toString()) : [],
                incentives.leadAmount
            );
            const attendanceEarned = paidHours * oneHourSalary;
            const earned = attendanceEarned + salesSummary.commissionAdded + leadsSummary.bonusAdded;

            totalPayroll += salary;
            accruedTillDate += earned;

            
            const userTasks = await Task.find({ assignedTo: user._id });
            const completedTasks = userTasks.filter(t => t.status === 'Completed' || t.status === 'Done').length;
            const tasksPercent = userTasks.length ? Math.round((completedTasks / userTasks.length) * 100) : 100;
            const { performanceScore } = calculatePerformance(user, userAttendance, userTasks);

            // Calculate how much has already been paid to this user for this month
            const userSalaryExpenses = salaryExpenses.filter(e => e.employeeId && e.employeeId.toString() === user._id.toString());
            const userPaid = userSalaryExpenses.reduce((sum, e) => sum + (e.amount || 0), 0);
            totalPaid += userPaid;

            payrollDetails.push({
                user: {
                    performanceScore,
                    _id: user._id,
                    name: user.name,
                    email: user.email,
                    role: user.role,
                    category: user.category,
                    timings: user.timings,
                    timingType: user.timingType
                },
                isTelecaller: userIsTelecaller,
                stats: {
                    present,
                    halfDay,
                    leave,
                    totalHoursWorked: Math.round(totalHoursWorked * 100) / 100,
                    sundayExtraHours,
                    paidHolidays: paidHolidayDays
                },
                // Poore din (decimal nahi): Full Day + Half Day + Paid Holiday
                totalDays: present + halfDay + paidHolidayDays,
                daysInMonth,
                earned: Math.round(earned),
                attendanceEarned: Math.round(attendanceEarned),
                sundayExtraPay: Math.round(sundayExtraHours * oneHourSalary),
                salesSummary,
                leadsSummary,
                salary,
                paid: userPaid,
                pendingAmount: Math.max(0, Math.round(earned) - userPaid),
                records: userAttendance.map(record => {
                    const eveningHours = sundayEveningHoursByDate.get(record.date) || 0;
                    if (!fullDays.has(record.date) && !eveningHours) return record;
                    return {
                        ...record.toObject(),
                        sundayFullDay: fullDays.has(record.date),
                        sundayEveningHours: eveningHours,
                        sundayEveningPay: Math.round(eveningHours * oneHourSalary),
                    };
                })
            });
        }));

        res.json({
            summary: {
                totalPayroll,
                workingDays: daysInMonth,
                accruedTillDate: Math.round(accruedTillDate),
                totalPaid: Math.round(totalPaid)
            },
            incentives,
            supportsManualIncentives: true,
            supportsManualSales: true,
            supportsManualSaleCount: true,
            supportsManualSaleChanges: true,
            supportsManualLeadCount: true,
            supportsManualLeadChanges: true,
            details: payrollDetails,
            officialHolidays
        });

    } catch (error) {
        console.error('Payroll Error:', error);
        res.status(500).json({ message: 'Error fetching payroll data', error: error.message });
    }
};

exports.disburseSalary = async (req, res) => {
    try {
        if (!(await hasPermission(req.user, 'payroll:pay'))) return denied(res);
        const { employeeId, amount, month, year, account, notes } = req.body;
        if (!employeeId || !amount || !month || !year) {
            return res.status(400).json({ message: 'Employee, amount, month and year are required' });
        }

        const employee = await User.findById(employeeId);
        if (!employee) {
            return res.status(404).json({ message: 'Employee not found' });
        }

        const monthName = moment(`${year}-${month}-01`).format('MMMM');
        const formattedDate = moment().format('D MMM YYYY'); // Matches expense format e.g. "12 Oct 2026"

        const newExpense = new Expense({
            date: formattedDate,
            party: `Salary - ${employee.name} (${monthName} ${year})`,
            amount: Number(amount),
            category: 'Salary',
            account: account || 'Company Bank',
            employeeId: employee._id,
            month: String(month).padStart(2, '0'),
            year: String(year),
            notes: notes || `Salary payment for ${monthName} ${year}`
        });

        const savedExpense = await newExpense.save();
        res.status(201).json({
            message: 'Salary payment recorded in expenses successfully',
            expense: savedExpense
        });
    } catch (error) {
        console.error('Error disbursing salary:', error);
        res.status(500).json({ message: 'Error disbursing salary', error: error.message });
    }
};

exports.getMyWallet = async (req, res) => {
    try {
        const userId = req.user.userId;
        const today = clinicNow();
        const startDate = today.clone().startOf('month');
        const endDate = today.clone().endOf('month');
        const daysInMonth = today.daysInMonth();
        const daysElapsed = today.date();

        const officialHolidays = await CompanyHoliday.find({
            isOfficial: true,
            date: {
                $gte: startDate.format('YYYY-MM-DD'),
                $lte: endDate.format('YYYY-MM-DD')
            }
        });
        const user = await User.findById(userId);
        if (!user) return res.status(404).json({ message: 'User not found' });

        const attendanceRecords = await Attendance.find({
            userId,
            date: {
                $gte: startDate.format('YYYY-MM-DD'),
                $lte: endDate.format('YYYY-MM-DD')
            }
        });

        // Close past or superseded shifts at the scheduled end time
        await Promise.all(attendanceRecords.map(a =>
            autoCloseForgottenShifts(a, user.timings) ? a.save() : null
        ));

        let present = 0;
        let halfDay = 0;
        let leave = 0;

        let attendancePaidHours = 0;
        let sundayExtraHours = 0;
        const fullDays = new Set();
        const scheduledMinutes = calculateScheduledMinutes(user.timings);
        const standardDailyHours = scheduledMinutes / 60;

        attendanceRecords.forEach(a => {
            const day = summarizePayrollDay(a, user, scheduledMinutes, today);
            attendancePaidHours += day.paidHours;
            sundayExtraHours += day.sundayExtraHours;
            if (day.sundayFullDay) fullDays.add(a.date);
            if (day.status === 'present') present++;
            else if (day.status === 'half-day') halfDay++;
        });

        let officialHolidaysPassed = 0;
        officialHolidays.forEach(h => {
            if (h.date <= today.format('YYYY-MM-DD')) {
                officialHolidaysPassed += 1; // Din ginne me holiday poora 1 din (salary ghanton se banti hai)
            }
        });

        leave = Math.max(0, daysElapsed - present - halfDay - officialHolidaysPassed);

        const salary = user.salary || 0;
        const oneDaySalary = salary / daysInMonth;
        const oneHourSalary = oneDaySalary / standardDailyHours;
        
        let holidayHours = 0;
        let extraPaidDaysFromHolidays = 0;
        officialHolidays.forEach(h => {
            const hasAttendanceForHoliday = fullDays.has(h.date) || attendanceRecords.some(a => a.date === h.date && (a.status==='present' || a.status==='half-day'));
            if (h.isPaid && !hasAttendanceForHoliday) {
                if (h.date <= today.format('YYYY-MM-DD')) {
                    holidayHours += (h.isHalfDay ? standardDailyHours / 2 : standardDailyHours);
                    extraPaidDaysFromHolidays += 1;
                }
            }
        });
        
        const paidHours = attendancePaidHours + holidayHours;
        const myInvoices = await Invoice.find({
            createdBy: userId,
            total: { $gt: 0 },
            createdAt: { $gte: startDate.toDate(), $lte: endDate.toDate() }
        });
        const incentives = await getIncentives();
        const manualSales = await ManualPayrollSale.find({
            createdBy: userId,
            date: { $gte: startDate.format('YYYY-MM-DD'), $lte: endDate.format('YYYY-MM-DD') },
        });
        const salesSummary = buildSalesSummary([...myInvoices, ...manualSales], incentives.salesPercent);
        const userIsTelecaller = isTelecaller(user);
        const myLeads = userIsTelecaller
            ? (await Lead.find(wonLeadsQuery(startDate.toDate(), endDate.toDate()))).filter(lead => getLeadOwnerId(lead) === userId.toString())
            : [];
        const manualLeads = userIsTelecaller ? await ManualPayrollLead.find({
            assignedTo: userId,
            date: { $gte: startDate.format('YYYY-MM-DD'), $lte: endDate.format('YYYY-MM-DD') },
        }) : [];
        const leadsSummary = buildLeadsSummary([...myLeads, ...manualLeads], incentives.leadAmount);
        const earned = paidHours * oneHourSalary + salesSummary.commissionAdded + leadsSummary.bonusAdded;

        res.json({
            earned: Math.round(earned),
            salesCommission: salesSummary.commissionAdded,
            totalSales: salesSummary.totalSales,
            leadBonus: leadsSummary.bonusAdded,
            totalLeads: leadsSummary.totalLeads,
            isTelecaller: userIsTelecaller,
            target: salary,
            sundayExtraPay: Math.round(sundayExtraHours * oneHourSalary),
            stats: { present, halfDay, leave, sundayExtraHours, paidHolidays: extraPaidDaysFromHolidays, officialHolidaysPassed },
            progress: salary > 0 ? Math.round((earned / salary) * 100) : 0
        });

    } catch (error) {
        res.status(500).json({ message: 'Error fetching wallet data', error: error.message });
    }
};

exports.createManualLead = async (req, res) => {
    try {
        const { role, userId } = req.user;
        if (!['admin', 'superadmin'].includes(role) || !await hasPermission(req.user, 'payroll:incentives')) return denied(res);
        const { employeeId, date, leadCount, requestId } = req.body || {};
        if (!/^[a-f0-9]{24}$/i.test(employeeId || '') || !moment(date, 'YYYY-MM-DD', true).isValid() ||
            !Number.isSafeInteger(leadCount) || leadCount < 1 || !/^[a-f0-9-]{36}$/i.test(requestId || '')) {
            return res.status(400).json({ message: 'Enter a valid date and a positive whole number of converted leads.' });
        }
        const employee = await User.findById(employeeId).select('role adminId category');
        if (!isTelecaller(employee) ||
            (role === 'admin' ? String(employee.adminId) !== String(userId) : !['admin', 'team'].includes(employee.role))) {
            return denied(res);
        }
        const filter = { _id: 'manual-' + requestId, assignedTo: employeeId, recordedBy: userId };
        const lead = await ManualPayrollLead.findOneAndUpdate(filter, {
            $setOnInsert: { date, leadCount },
        }, { upsert: true, new: true });
        res.status(201).json(lead);
    } catch (error) {
        res.status(500).json({ message: 'Could not add manual converted leads.' });
    }
};

const changeManualEntry = async (req, res, { remove, isLead }) => {
    try {
        const { role, userId } = req.user;
        if (!['admin', 'superadmin'].includes(role) || !await hasPermission(req.user, 'payroll:incentives')) return denied(res);
        const Model = isLead ? ManualPayrollLead : ManualPayrollSale;
        const entry = await Model.findById(req.params.id);
        if (!entry) return res.status(404).json({ message: 'Manual entry not found.' });
        if (role === 'admin') {
            const employee = await User.findById(isLead ? entry.assignedTo : entry.createdBy).select('adminId');
            if (!employee || String(employee.adminId) !== String(userId)) return denied(res);
        }

        const { date, leadCount, saleCount, amount } = req.body || {};
        const count = isLead ? leadCount : saleCount;
        const validAmount = isLead || (Number.isFinite(amount) && amount >= 0 && Number.isSafeInteger(Math.round(amount * 100)));
        if (!remove && (!moment(date, 'YYYY-MM-DD', true).isValid() || !Number.isSafeInteger(count) || count < 1 || !validAmount)) {
            return res.status(400).json({ message: 'Enter a valid date, a positive whole count and a valid amount where applicable.' });
        }

        const creditedField = isLead ? 'bonusAdded' : 'commissionAdded';
        const filter = { _id: entry.id, [creditedField]: { $ne: true } };
        const fields = isLead ? { date, leadCount } : { date, saleCount, total: Math.round(amount * 100) / 100 };
        const result = remove ? await Model.deleteOne(filter) : await Model.updateOne(filter, { $set: fields });
        if (!(remove ? result.deletedCount : result.matchedCount)) {
            return res.status(409).json({ message: 'Refresh payroll. If the incentive was credited, undo it before changing the entry.' });
        }
        res.sendStatus(204);
    } catch (error) {
        res.status(500).json({ message: 'Could not change the manual entry.' });
    }
};

exports.editManualLead = (req, res) => changeManualEntry(req, res, { isLead: true });
exports.deleteManualLead = (req, res) => changeManualEntry(req, res, { isLead: true, remove: true });
exports.editManualSale = (req, res) => changeManualEntry(req, res, { isLead: false });
exports.deleteManualSale = (req, res) => changeManualEntry(req, res, { isLead: false, remove: true });

exports.createManualSale = async (req, res) => {
    try {
        const { role, userId } = req.user;
        if (!['admin', 'superadmin'].includes(role) || !await hasPermission(req.user, 'payroll:incentives')) return denied(res);
        const { employeeId, date, amount, saleCount = 1, requestId } = req.body || {};
        if (!/^[a-f0-9]{24}$/i.test(employeeId || '') ||
            !moment(date, 'YYYY-MM-DD', true).isValid() ||
            !Number.isSafeInteger(saleCount) || saleCount < 1 ||
            !Number.isFinite(amount) || amount < 0 || !Number.isSafeInteger(Math.round(amount * 100)) ||
            !/^[a-f0-9-]{36}$/i.test(requestId || '')) {
            return res.status(400).json({ message: 'Enter a valid sale date, a positive whole number of sales and a non-negative amount.' });
        }
        const employee = await User.findById(employeeId).select('role adminId');
        if (!employee || (role === 'admin' ? String(employee.adminId) !== String(userId) : !['admin', 'team'].includes(employee.role))) {
            return denied(res);
        }
        const filter = { _id: 'manual-' + requestId, createdBy: employeeId, recordedBy: userId };
        const sale = await ManualPayrollSale.findOneAndUpdate(filter, {
            $setOnInsert: { date, saleCount, total: Math.round(amount * 100) / 100 },
        }, { upsert: true, new: true });
        res.status(201).json(sale);
    } catch (error) {
        res.status(500).json({ message: 'Could not add the manual sale.' });
    }
};

// Add (or remove) the sales commission of an invoice to the seller's salary
exports.toggleSaleCommission = async (req, res) => {
    try {
        const userRole = (req.user?.role || '').toLowerCase();
        if (!['admin', 'superadmin'].includes(userRole)) {
            return res.status(403).json({ message: 'Only admin can add sales commission' });
        }
        if (!(await hasPermission(req.user, 'payroll:incentives'))) return denied(res);

        const isManual = req.params.invoiceId.startsWith('manual-');
        const Sale = isManual ? ManualPayrollSale : Invoice;
        const invoice = await Sale.findById(req.params.invoiceId);
        if (isManual && invoice && userRole === 'admin') {
            const employee = await User.findById(invoice.createdBy).select('adminId');
            if (!employee || String(employee.adminId) !== String(req.user.userId)) return denied(res);
        }
        if (!invoice) return res.status(404).json({ message: 'Sale not found' });
        if (!invoice.createdBy) return res.status(400).json({ message: 'This sale is not linked to any team member' });

        const add = req.body.add !== false;
        const { amount } = req.body;
        if (add && amount !== undefined && (!Number.isSafeInteger(amount) || amount < 0)) {
            return res.status(400).json({ message: 'Enter a non-negative whole rupee amount.' });
        }
        if (add && invoice.commissionAdded) return res.json({ invoice });
        if (isManual) {
            const { salesPercent } = add ? await getIncentives() : {};
            const updated = await ManualPayrollSale.findOneAndUpdate(
                { _id: invoice.id, total: invoice.total, commissionAdded: invoice.commissionAdded },
                add ? { $set: { commissionAdded: true, commissionAmount: amount ?? getCommissionAmount(invoice, salesPercent), commissionAddedAt: new Date() } }
                    : { $set: { commissionAdded: false, commissionAmount: 0 }, $unset: { commissionAddedAt: 1 } },
                { new: true }
            );
            if (!updated) return res.status(409).json({ message: 'The entry changed. Refresh payroll and try again.' });
            return res.json({ invoice: updated });
        }
        if (add) {
            const { salesPercent } = await getIncentives();
            invoice.commissionAdded = true;
            invoice.commissionAmount = amount ?? getCommissionAmount(invoice, salesPercent);
            invoice.commissionAddedAt = new Date();
        } else {
            invoice.commissionAdded = false;
            invoice.commissionAmount = 0;
            invoice.commissionAddedAt = undefined;
        }
        await invoice.save();

        res.json({
            message: add ? 'Commission added to salary' : 'Commission removed from salary',
            invoice
        });
    } catch (error) {
        console.error('Error updating sale commission:', error);
        res.status(500).json({ message: 'Error updating sale commission', error: error.message });
    }
};

// Add (or remove) the lead bonus of a lead to the creator's salary
exports.toggleLeadBonus = async (req, res) => {
    try {
        const userRole = (req.user?.role || '').toLowerCase();
        if (!['admin', 'superadmin'].includes(userRole)) {
            return res.status(403).json({ message: 'Only admin can add lead bonus' });
        }
        if (!(await hasPermission(req.user, 'payroll:incentives'))) return denied(res);

        const isManual = req.params.leadId.startsWith('manual-');
        const LeadRecord = isManual ? ManualPayrollLead : Lead;
        const lead = await LeadRecord.findById(req.params.leadId);
        if (!lead) return res.status(404).json({ message: 'Lead not found' });
        const ownerId = getLeadOwnerId(lead);
        if (!ownerId) return res.status(400).json({ message: 'This lead is not linked to any team member' });
        if (isManual && userRole === 'admin') {
            const employee = await User.findById(ownerId).select('adminId');
            if (!employee || String(employee.adminId) !== String(req.user.userId)) return denied(res);
        }

        const add = req.body.add !== false;
        const { amount } = req.body;
        if (add && amount !== undefined && (!Number.isSafeInteger(amount) || amount < 0)) {
            return res.status(400).json({ message: 'Enter a non-negative whole rupee amount.' });
        }
        if (add) {
            if (!isManual && lead.status !== 'Won') {
                return res.status(400).json({ message: 'Bonus is only given for converted (Won) leads' });
            }
            const owner = await User.findById(ownerId).select('category');
            if (!isTelecaller(owner)) {
                return res.status(400).json({ message: 'Lead conversion bonus is only for telecallers' });
            }
        }
        if (add && lead.bonusAdded) return res.json({ lead });
        if (isManual) {
            const { leadAmount } = add ? await getIncentives() : {};
            const updated = await ManualPayrollLead.findOneAndUpdate(
                { _id: lead.id, leadCount: lead.leadCount, bonusAdded: lead.bonusAdded },
                add ? { $set: { bonusAdded: true, bonusAmount: amount ?? leadAmount * lead.leadCount, bonusAddedAt: new Date() } }
                    : { $set: { bonusAdded: false, bonusAmount: 0 }, $unset: { bonusAddedAt: 1 } },
                { new: true }
            );
            if (!updated) return res.status(409).json({ message: 'The entry changed. Refresh payroll and try again.' });
            return res.json({ lead: updated });
        }
        if (add) {
            const { leadAmount } = await getIncentives();
            lead.bonusAdded = true;
            lead.bonusAmount = amount ?? leadAmount * (lead.leadCount ?? 1);
            lead.bonusAddedAt = new Date();
        } else {
            lead.bonusAdded = false;
            lead.bonusAmount = 0;
            lead.bonusAddedAt = undefined;
        }
        await lead.save();

        res.json({
            message: add ? 'Lead bonus added to salary' : 'Lead bonus removed from salary',
            lead
        });
    } catch (error) {
        console.error('Error updating lead bonus:', error);
        res.status(500).json({ message: 'Error updating lead bonus', error: error.message });
    }
};
