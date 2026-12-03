const express = require('express');
const router = express.Router();
const payrollController = require('../controllers/payrollController');
const auth = require('../middleware/authMiddleware');

router.get('/', auth, payrollController.getPayroll);
router.get('/my-wallet', auth, payrollController.getMyWallet);
router.post('/disburse', auth, payrollController.disburseSalary);
router.post('/manual-leads', auth, payrollController.createManualLead);
router.patch('/manual-leads/:id', auth, payrollController.editManualLead);
router.delete('/manual-leads/:id', auth, payrollController.deleteManualLead);
router.post('/manual-sales', auth, payrollController.createManualSale);
router.patch('/manual-sales/:id', auth, payrollController.editManualSale);
router.delete('/manual-sales/:id', auth, payrollController.deleteManualSale);
router.post('/commission/:invoiceId', auth, payrollController.toggleSaleCommission);
router.post('/lead-bonus/:leadId', auth, payrollController.toggleLeadBonus);

module.exports = router;
