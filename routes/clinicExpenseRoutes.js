const createExpenseJournalRouter = require('./expenseJournalRoutes');
const clinicExpenseJournal = require('../config/clinicExpenseJournal');

module.exports = createExpenseJournalRouter(clinicExpenseJournal);
