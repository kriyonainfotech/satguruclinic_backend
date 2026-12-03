const createExpenseJournalRouter = require('./expenseJournalRoutes');

module.exports = createExpenseJournalRouter({
    title: 'Home Expense',
    moduleKey: 'home-expense',
    collection: 'homeexpensejournals',
    allowBrowserImport: true,
});
