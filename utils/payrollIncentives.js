const mongoose = require('mongoose');

const defaults = { salesPercent: 5, leadAmount: 25 };
const collection = () => mongoose.connection.collection('clinicsettings');
const key = { _id: 'payroll-incentives' };

const getIncentives = async () => {
    const saved = await collection().findOne(key);
    return {
        salesPercent: saved?.salesPercent ?? defaults.salesPercent,
        leadAmount: saved?.leadAmount ?? defaults.leadAmount,
    };
};

const saveIncentives = async ({ salesPercent, leadAmount }) => {
    await collection().updateOne(key, { $set: { salesPercent, leadAmount } }, { upsert: true });
};

module.exports = { getIncentives, saveIncentives };
