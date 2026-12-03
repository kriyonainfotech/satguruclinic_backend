const express = require('express');
const router = express.Router();
const ChecklistTemplate = require('../models/ChecklistTemplate');
const ChecklistCompletion = require('../models/ChecklistCompletion');
const User = require('../models/User');
const RolePermission = require('../models/RolePermission');
const { clinicNow, momentOn } = require('../utils/attendanceShifts');
const authMiddleware = require('../middleware/authMiddleware');
const { hasPermission, resolvePermissions, checkPermission } = require('../utils/permissions');

const denied = (res) => res.status(403).json({ message: 'Aapko ye karne ki permission nahi hai' });

const frequencies = ['daily', 'weekly', 'monthly'];
const isValidFrequency = frequency => frequency === undefined || frequency === null || frequencies.includes(frequency);
const weekPeriod = date => 'week:' + date.clone().startOf('isoWeek').format('YYYY-MM-DD');
const periods = now => ({
  daily: now.format('YYYY-MM-DD'),
  weekly: weekPeriod(now),
  monthly: now.format('YYYY-MM'),
});

const monthColumns = now => {
  const firstDay = now.clone().startOf('month');
  const lastDay = now.clone().endOf('month');
  const daily = Array.from({ length: now.daysInMonth() }, (_, index) => {
    const date = firstDay.clone().add(index, 'days');
    return { key: date.format('YYYY-MM-DD'), label: date.format('D') };
  });
  const weekly = [];
  for (let date = firstDay.clone().startOf('isoWeek'); date.isSameOrBefore(lastDay); date.add(1, 'week')) {
    weekly.push({ key: weekPeriod(date), label: date.format('D MMM') });
  }
  return {
    daily,
    weekly,
    monthly: [{ key: now.format('YYYY-MM'), label: now.format('MMM YYYY') }],
  };
};

const teamTemplateFilter = user => ({
  frequency: { $in: frequencies },
  $and: [
    { $or: [{ teamAdminId: null }, ...(user.adminId ? [{ teamAdminId: user.adminId }] : [])] },
    { $or: [{ audience: null }, { audience: user.userId }] },
  ],
});

const canUseTeamChecklists = async user =>
  user.role === 'team' && await hasPermission(user, 'my-checklists');

const teamUsersFilter = user => ({ role: 'team', ...(user.role === 'admin' ? { adminId: user.userId } : {}) });
const validAudience = async (user, audience) => {
  if (audience === undefined || audience === null) return true;
  if (!Array.isArray(audience) || !audience.length || !audience.every(id => typeof id === 'string' && /^[a-f0-9]{24}$/i.test(id))) return false;
  const ids = [...new Set(audience.map(id => id.toLowerCase()))];
  return await User.countDocuments({ ...teamUsersFilter(user), _id: { $in: ids } }) === ids.length;
};

router.get('/team-members', authMiddleware, async (req, res) => {
  try {
    if (!['admin', 'superadmin'].includes(req.user.role) ||
        !(await hasPermission(req.user, 'checklist-templates:create') || await hasPermission(req.user, 'checklist-templates:edit'))) return denied(res);
    res.json(await User.find(teamUsersFilter(req.user)).select('name category').sort({ name: 1 }).lean());
  } catch (error) {
    res.status(500).json({ message: 'Could not load team members.' });
  }
});

const reportPeriodLabel = (date, frequency) => frequency === 'weekly'
  ? 'Week of ' + date.clone().startOf('isoWeek').format('D MMM YYYY')
  : date.format(frequency === 'monthly' ? 'MMMM YYYY' : 'D MMM YYYY');

const readProgress = async (req, res) => {
  try {
    if (!['admin', 'superadmin'].includes(req.user.role) || !await hasPermission(req.user, 'checklist-templates')) return denied(res);

    const { id } = req.params;
    const memberId = req.query.memberId;
    if (memberId !== undefined && (typeof memberId !== 'string' || !/^[a-f0-9]{24}$/i.test(memberId))) {
      return res.status(400).json({ message: 'Invalid team member.' });
    }
    const fullMonth = !id && req.query.range === 'month';
    const reportFrequency = frequencies.includes(req.query.frequency) ? req.query.frequency : 'daily';
    const today = clinicNow();
    const dateKey = req.query.date || today.format('YYYY-MM-DD');
    const date = typeof dateKey === 'string' ? momentOn(dateKey, '00:00') : null;
    if (!date?.isValid() || date.format('YYYY-MM-DD') !== dateKey || date.isAfter(today)) {
      return res.status(400).json({ message: 'Choose a valid report date up to today.' });
    }

    const templateFilter = {
      frequency: fullMonth ? reportFrequency : { $in: frequencies },
      ...(req.user.role === 'admin' ? { teamAdminId: { $in: [null, req.user.userId] } } : {}),
    };
    if (id) {
      if (!/^[a-f0-9]{24}$/i.test(id)) return res.status(400).json({ message: 'Invalid checklist.' });
      templateFilter._id = id;
    }

    const [templates, members, permissions] = await Promise.all([
      ChecklistTemplate.find(templateFilter).sort({ title: 1 }).lean(),
      User.find(teamUsersFilter(req.user)).select('name category adminId').sort({ name: 1 }).lean(),
      RolePermission.find({ role: 'team' }),
    ]);
    if (id && !templates.length) return res.status(404).json({ message: 'Team checklist not found.' });

    const dates = [date];
    if (fullMonth) {
      dates.length = 0;
      const end = date.clone().endOf('month');
      const lastDay = end.isBefore(today) ? end : today;
      const seen = new Set();
      for (const day = date.clone().startOf('month'); day.isSameOrBefore(lastDay, 'day'); day.add(1, 'day')) {
        const key = periods(day)[reportFrequency];
        if (!seen.has(key)) dates.push(day.clone());
        seen.add(key);
      }
    }
    const reportPeriods = fullMonth ? dates.map(day => periods(day)[reportFrequency]) : Object.values(periods(date));
    const availableMembers = members.filter(member => templates.some(template =>
      (!template.teamAdminId || String(member.adminId) === String(template.teamAdminId)) &&
      (!Array.isArray(template.audience) || template.audience.some(id => String(id) === String(member._id)))
    ));
    const scopedMembers = availableMembers
      .filter(member => !memberId || String(member._id) === memberId.toLowerCase())
      .map(member => {
        const access = resolvePermissions('team', String(member._id), permissions);
        return { ...member, canSee: checkPermission(access, 'tasks') && checkPermission(access, 'my-checklists') };
      });
    const completions = await ChecklistCompletion.find({
      memberId: { $in: scopedMembers.map(member => member._id) },
      templateId: { $in: templates.map(template => template._id) },
      period: { $in: reportPeriods },
      checked: true,
    }).select('memberId templateId period itemId updatedAt').lean();

    const byAssignment = new Map();
    for (const entry of completions) {
      const key = [entry.templateId, entry.period, entry.memberId].join(':');
      if (!byAssignment.has(key)) byAssignment.set(key, []);
      byAssignment.get(key).push({ itemId: entry.itemId, at: entry.updatedAt });
    }
    const reports = dates.flatMap(reportDate => templates
      .filter(template => {
        if (id || !template.createdAt) return true;
        const unit = { daily: 'day', weekly: 'isoWeek', monthly: 'month' }[template.frequency];
        return reportDate.clone().endOf(unit).isSameOrAfter(template.createdAt);
      })
      .map(template => {
        const reportPeriod = periods(reportDate)[template.frequency];
        const allowed = Array.isArray(template.audience) ? new Set(template.audience.map(String)) : null;
        const itemIds = new Set(template.items.map(item => String(item._id)));
        return {
          id: template._id,
          title: template.title,
          frequency: template.frequency,
          periodLabel: reportPeriodLabel(reportDate, template.frequency),
          period: reportPeriod,
          reportDate: reportDate.format('YYYY-MM-DD'),
          items: template.items.map(item => ({ id: item._id, text: item.text })),
          members: scopedMembers.filter(member =>
            (!template.teamAdminId || String(member.adminId) === String(template.teamAdminId)) &&
            (!allowed || allowed.has(String(member._id)))
          ).map(member => {
            const key = [template._id, reportPeriod, member._id].join(':');
            return {
              id: member._id,
              name: member.name,
              category: member.category,
              canSee: member.canSee,
              completed: (byAssignment.get(key) || []).filter(entry => itemIds.has(String(entry.itemId))),
            };
          }),
        };
      }));

    res.set('Cache-Control', 'no-store').json(id ? reports[0] : {
      date: dateKey,
      today: today.format('YYYY-MM-DD'),
      range: fullMonth ? 'month' : 'date',
      members: availableMembers.map(member => ({ id: member._id, name: member.name })),
      reports,
    });
  } catch (error) {
    res.status(500).json({ message: 'Could not load checklist progress.' });
  }
};

router.get('/reports/progress', authMiddleware, readProgress);
router.get('/:id/progress', authMiddleware, readProgress);

router.patch('/:id/task-visibility', authMiddleware, async (req, res) => {
  try {
    if (!await hasPermission(req.user, 'checklist-templates:edit')) return denied(res);
    const { taskVisible } = req.body || {};
    if (typeof taskVisible !== 'boolean' || !/^[a-f0-9]{24}$/i.test(req.params.id)) {
      return res.status(400).json({ message: 'Invalid task checklist visibility.' });
    }
    const result = await ChecklistTemplate.updateOne(
      { _id: req.params.id, frequency: null }, { $set: { taskVisible } }
    );
    if (!result.matchedCount) return res.status(404).json({ message: 'Task checklist not found.' });
    res.json({ taskVisible });
  } catch (error) {
    res.status(500).json({ message: 'Could not update task checklist visibility.' });
  }
});

router.get('/mine', authMiddleware, async (req, res) => {
  try {
    if (!await canUseTeamChecklists(req.user)) return denied(res);
    const now = clinicNow();
    const period = periods(now);
    const columns = monthColumns(now);
    const visiblePeriods = Object.values(columns).flatMap(group => group.map(column => column.key));
    const [templates, completions] = await Promise.all([
      ChecklistTemplate.find(teamTemplateFilter(req.user)).sort({ createdAt: -1 }).lean(),
      ChecklistCompletion.find({ memberId: req.user.userId, period: { $in: visiblePeriods }, checked: true }).lean(),
    ]);
    const completed = new Set(completions.map(entry => entry._id));
    const checklists = templates.map(template => {
      const currentPeriod = period[template.frequency];
      const visibleColumns = columns[template.frequency];
      return {
        ...template,
        period: currentPeriod,
        columns: visibleColumns,
        items: template.items.map(item => {
          const checkedPeriods = visibleColumns.map(column => column.key).filter(key =>
            completed.has([req.user.userId, template._id, key, item._id].join(':'))
          );
          return { ...item, checked: checkedPeriods.includes(currentPeriod), checkedPeriods };
        }),
      };
    });
    res.set('Cache-Control', 'no-store').json(checklists);
  } catch (error) {
    res.status(500).json({ message: 'Could not load your checklists.' });
  }
});

router.put('/mine/:templateId/:itemId', authMiddleware, async (req, res) => {
  try {
    if (!await canUseTeamChecklists(req.user)) return denied(res);
    const { templateId, itemId } = req.params;
    const { period, checked } = req.body || {};
    if (typeof checked !== 'boolean' || ![templateId, itemId].every(id => /^[a-f0-9]{24}$/i.test(id))) {
      return res.status(400).json({ message: 'Invalid checklist item or completion.' });
    }
    const template = await ChecklistTemplate.findOne({
      ...teamTemplateFilter(req.user), _id: templateId, 'items._id': itemId,
    }).lean();
    if (!template) return res.status(404).json({ message: 'Checklist item is no longer available.' });
    if (period !== periods(clinicNow())[template.frequency]) {
      return res.status(409).json({ message: 'A new checklist period has started. Try again after the list refreshes.' });
    }
    const memberId = req.user.userId;
    const _id = [memberId, template._id, period, itemId.toLowerCase()].join(':');
    await ChecklistCompletion.updateOne({ _id }, {
      $set: { checked },
      $setOnInsert: { memberId, templateId, itemId, period },
    }, { upsert: true });
    res.json({ checked });
  } catch (error) {
    res.status(500).json({ message: 'Could not save this checklist item.' });
  }
});

// Get all templates for the logged in user's organization
router.get('/', authMiddleware, async (req, res) => {
  try {
    const filter = req.user.role === 'team'
      ? { frequency: null, taskVisible: { $ne: false } }
      : {};
    const templates = await ChecklistTemplate.find(filter).sort({ createdAt: -1 });
    res.json(templates);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Create new template
router.post('/', authMiddleware, async (req, res) => {
  try {
    if (req.user.role === 'team' || !(await hasPermission(req.user, 'checklist-templates:create'))) return denied(res);
    const { frequency, audience } = req.body;
    if (!isValidFrequency(frequency) || (frequency && req.user.role === 'team')) {
      return res.status(400).json({ message: 'Choose Daily, Weekly, Monthly or Template Only.' });
    }
    if (frequency && !await validAudience(req.user, audience)) {
      return res.status(400).json({ message: 'Select at least one eligible team member or choose all team members.' });
    }
    const adminId = req.user.role === 'team' || req.user.role === 'admin' ? req.user.adminId || req.user.userId : req.user.userId;
    const newTemplate = new ChecklistTemplate({
      title: req.body.title,
      items: req.body.items,
      frequency,
      audience: frequency ? audience ?? null : null,
      teamAdminId: frequency && req.user.role === 'admin' ? req.user.userId : null,
      adminId,
      createdBy: req.user.userId
    });
    const savedTemplate = await newTemplate.save();
    res.status(201).json(savedTemplate);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

// Update template
router.put('/:id', authMiddleware, async (req, res) => {
  try {
    if (req.user.role === 'team' || !(await hasPermission(req.user, 'checklist-templates:edit'))) return denied(res);
    const { title, items, frequency, audience } = req.body;
    if (!isValidFrequency(frequency) || (frequency && req.user.role === 'team')) {
      return res.status(400).json({ message: 'Choose Daily, Weekly, Monthly or Template Only.' });
    }
    const template = await ChecklistTemplate.findById(req.params.id);
    if (!template) return res.status(404).json({ message: 'Template not found.' });
    if (audience !== undefined && (frequency === undefined ? template.frequency : frequency)) {
      if (req.user.role === 'team' ||
          (req.user.role === 'admin' && template.frequency && String(template.teamAdminId) !== String(req.user.userId))) return denied(res);
      if (!await validAudience(req.user, audience)) {
        return res.status(400).json({ message: 'Select at least one eligible team member or choose all team members.' });
      }
      template.audience = audience;
    }
    if (frequency && !template.frequency && req.user.role === 'admin') template.teamAdminId = req.user.userId;
    if (frequency !== undefined && req.user.role !== 'team') template.frequency = frequency;
    if (title !== undefined) template.title = title;
    if (items !== undefined) template.items = items;
    const updatedTemplate = await template.save();
    res.json(updatedTemplate);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

// Delete template
router.delete('/:id', authMiddleware, async (req, res) => {
  try {
    if (req.user.role === 'team' || !(await hasPermission(req.user, 'checklist-templates:delete'))) return denied(res);
    await ChecklistTemplate.findByIdAndDelete(req.params.id);
    res.json({ message: 'Template deleted successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

module.exports = router;


