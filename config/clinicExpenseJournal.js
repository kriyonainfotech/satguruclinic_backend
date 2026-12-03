module.exports = {
    title: 'Clinic Expense',
    moduleKey: 'clinic-expense',
    collection: 'clinicexpensejournals',
    accounts: ['Cash', 'Company Bank', 'Personal Bank'],
    groupName: 'category',
    builtInGroups: [
        { id: 'rent', name: 'Rent' },
        { id: 'utilities', name: 'Utilities' },
        { id: 'clinic-supplies', name: 'Clinic Supplies' },
        { id: 'maintenance', name: 'Maintenance' },
        { id: 'cleaning', name: 'Cleaning & Housekeeping' },
        { id: 'other', name: 'Other' },
    ],
};
