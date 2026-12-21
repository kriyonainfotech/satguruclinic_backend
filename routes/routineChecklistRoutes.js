const express = require('express');
const authMiddleware = require('../middleware/authMiddleware');
const User = require('../models/User');
const RoutineChecklistItem = require('../models/RoutineChecklistItem');
const RoutineChecklistMark = require('../models/RoutineChecklistMark');
const { clinicNow, momentOn } = require('../utils/attendanceShifts');
const { checkPermission, getUserPermissions } = require('../utils/permissions');

const router = express.Router();
const permission = 'routine-checklist';
const reportsPermission = permission + ':view-reports';
const supervisorsPermission = permission + ':view-supervisors';
const isId = value => typeof value === 'string' && /^[a-f0-9]{24}$/i.test(value);
const isDay = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  momentOn(value, '00:00').format('YYYY-MM-DD') === value;
const readText = value => typeof value === 'string' && value.trim().length <= 200 ? value.trim() : '';
const frequencies = ['daily', 'weekly', 'monthly'];
const periodFor = (frequency, date) => {
  if (frequency === 'weekly') return 'week:' + momentOn(date, '00:00').startOf('isoWeek').format('YYYY-MM-DD');
  if (frequency === 'monthly') return 'month:' + date.slice(0, 7);
  return date;
};
const denied = res => res.status(403).json({ message: 'You do not have access to this routine checklist.' });
const missingItem = res => res.status(404).json({ message: 'Routine item is no longer available for this action.' });
const todayKey = () => clinicNow().format('YYYY-MM-DD');

const reportingScope = (user, permissions) => {
  const scopes = [];
  if (checkPermission(permissions, reportsPermission)) {
    if (user.role === 'superadmin') return { _id: { $ne: user.userId } };
    if (user.role === 'admin') scopes.push({ role: 'team', adminId: user.userId });
    if (user.role === 'team' && user.teamLevel === 'senior') {
      scopes.push({ role: 'team', teamLevel: 'junior', seniorId: user.userId, adminId: user.adminId || null });
    }
  }
  if (user.role === 'team' && checkPermission(permissions, supervisorsPermission)) {
    if (user.adminId) scopes.push({ role: 'admin', _id: user.adminId });
    if (user.teamLevel === 'junior' && user.seniorId) {
      scopes.push({ role: 'team', teamLevel: 'senior', _id: user.seniorId, adminId: user.adminId || null });
    }
  }
  return scopes.length ? { $or: scopes } : null;
};

router.use(authMiddleware, async (req, res, next) => {
  req.routinePermissions = await getUserPermissions(req.user);
  if (!checkPermission(req.routinePermissions, permission)) return denied(res);
  res.set('Cache-Control', 'no-store');
  next();
});

router.get('/people', async (req, res) => {
  const scope = reportingScope(req.user, req.routinePermissions);
  if (!scope) return res.json([]);
  const people = await User.find(scope).select('name role teamLevel category').sort({ role: 1, teamLevel: -1, name: 1 }).lean();
  res.json(people);
});

router.get('/', async (req, res) => {
  const { ownerId = req.user.userId, date, month } = req.query;
  if (!isId(ownerId)) return res.status(400).json({ message: 'Choose a valid checklist owner.' });
  const own = ownerId.toLowerCase() === req.user.userId;
  if (!own) {
    const scope = reportingScope(req.user, req.routinePermissions);
    if (!scope || !await User.exists({ $and: [scope, { _id: ownerId }] })) return denied(res);
  }

  const today = todayKey();
  const monthly = month !== undefined;
  const first = monthly && typeof month === 'string' ? month + '-01' : date ?? today;
  if ((monthly && (date !== undefined || typeof month !== 'string')) || !isDay(first) || first > today) {
    return res.status(400).json({ message: 'Choose a valid date or month up to today.' });
  }
  const lastOfPeriod = monthly ? momentOn(first, '00:00').endOf('month').format('YYYY-MM-DD') : first;
  const last = lastOfPeriod > today ? today : lastOfPeriod;
  const firstDay = momentOn(first, '00:00');
  const weekStart = firstDay.clone().startOf('isoWeek').format('YYYY-MM-DD');
  const monthStart = firstDay.clone().startOf('month').format('YYYY-MM-DD');
  const markStart = weekStart < monthStart ? weekStart : monthStart;
  const lastDay = momentOn(last, '00:00');
  const weekEnd = lastDay.clone().endOf('isoWeek').format('YYYY-MM-DD');
  const monthEnd = lastDay.clone().endOf('month').format('YYYY-MM-DD');
  const markEnd = [weekEnd > monthEnd ? weekEnd : monthEnd, today].sort()[0];
  const [items, marks] = await Promise.all([
    RoutineChecklistItem.find({ ownerId, startsOn: { $lte: last }, $or: [{ endsOn: null }, { endsOn: { $gte: first } }] })
      .select('text frequency startsOn endsOn').sort({ startsOn: 1, _id: 1 }).lean(),
    RoutineChecklistMark.find({ ownerId, date: { $gte: markStart, $lte: markEnd }, checked: true }).select('itemId date -_id').lean(),
  ]);
  const datesByItem = new Map();
  for (const mark of marks) {
    const id = String(mark.itemId);
    if (!datesByItem.has(id)) datesByItem.set(id, []);
    datesByItem.get(id).push(mark.date);
  }
  res.json({
    today,
    items: items.filter(item => !item.endsOn || item.endsOn >= item.startsOn).map(item => {
      const frequency = item.frequency || 'daily';
      const firstPeriod = periodFor(frequency, item.startsOn > first ? item.startsOn : first);
      const lastPeriod = periodFor(frequency, item.endsOn && item.endsOn < last ? item.endsOn : last);
      const checkedDates = (datesByItem.get(String(item._id)) || []).filter(date => {
        const period = periodFor(frequency, date);
        return (!item.endsOn || date <= item.endsOn) && period >= firstPeriod && period <= lastPeriod;
      });
      return { ...item, frequency, checkedDates };
    }),
  });
});

router.post('/items', async (req, res) => {
  const text = readText(req.body?.text);
  const frequency = req.body?.frequency ?? 'daily';
  if (!text || !frequencies.includes(frequency)) return res.status(400).json({ message: 'Enter an item up to 200 characters and choose a frequency.' });
  const item = await RoutineChecklistItem.create({ ownerId: req.user.userId, text, frequency, startsOn: todayKey() });
  res.status(201).json(item);
});

router.post('/items/bulk', async (req, res) => {
  const { items } = req.body || {};
  if (!Array.isArray(items) || !items.length || items.length > 250) {
    return res.status(400).json({ message: 'Enter between 1 and 250 routine items.' });
  }
  const startsOn = todayKey();
  const ownerId = req.user.userId;
  const rows = items.map(item => ({ text: readText(item?.text), frequency: item?.frequency, ownerId, startsOn }));
  if (rows.some(({ text, frequency }) => !text || !frequencies.includes(frequency))) {
    return res.status(400).json({ message: 'Each item needs a frequency and up to 200 characters.' });
  }
  const saved = await RoutineChecklistItem.insertMany(rows);
  res.status(201).json(saved);
});

router.patch('/items/:itemId', async (req, res) => {
  const { itemId } = req.params;
  const archive = req.body?.archive === true;
  const text = readText(req.body?.text);
  if (!isId(itemId) || (!archive && !text)) return res.status(400).json({ message: 'Enter a valid routine item.' });
  const item = await RoutineChecklistItem.findOneAndUpdate(
    { _id: itemId, ownerId: req.user.userId, endsOn: null },
    { $set: archive ? { endsOn: todayKey() } : { text } },
    { returnDocument: 'after', runValidators: true }
  );
  if (!item) return missingItem(res);
  res.json(item);
});

router.delete('/items/:itemId', async (req, res) => {
  const { itemId } = req.params;
  if (!isId(itemId)) return res.status(400).json({ message: 'Choose a valid routine item.' });
  const now = clinicNow();
  const today = now.format('YYYY-MM-DD');
  const yesterday = now.subtract(1, 'day').format('YYYY-MM-DD');
  const result = await RoutineChecklistItem.updateOne(
    { _id: itemId, ownerId: req.user.userId, $or: [{ endsOn: null }, { endsOn: { $gte: today } }] },
    { $set: { endsOn: yesterday } }
  );
  if (!result.matchedCount) return missingItem(res);
  res.sendStatus(204);
});

router.put('/items/:itemId/mark', async (req, res) => {
  const { itemId } = req.params;
  const { date, checked } = req.body || {};
  if (!isId(itemId) || typeof checked !== 'boolean' || !isDay(date) || date > todayKey()) {
    return res.status(400).json({ message: 'Choose a valid checklist item and date up to today.' });
  }
  const ownerId = req.user.userId;
  const item = await RoutineChecklistItem.findOne({
    _id: itemId, ownerId, startsOn: { $lte: date }, $or: [{ endsOn: null }, { endsOn: { $gte: date } }],
  }).select('frequency').lean();
  if (!item) return missingItem(res);

  const _id = [ownerId, item._id, periodFor(item.frequency, date)].join(':');
  if (checked) {
    await RoutineChecklistMark.updateOne({ _id }, {
      $set: { checked, date },
      $setOnInsert: { ownerId, itemId: item._id },
    }, { upsert: true });
  } else {
    await RoutineChecklistMark.updateOne({ _id, date }, { $set: { checked } });
  }
  res.json({ checked });
});

router.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  console.error('Routine checklist error:', error);
  res.status(500).json({ message: 'Could not complete your routine checklist request. Please try again.' });
});

module.exports = router;
