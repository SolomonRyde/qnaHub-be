const Joi = require('joi');
const invoiceModel = require('../models/invoiceModel');
const PDFDocument = require('pdfkit');

/**
 * Get user's invoices with pagination
 * GET /api/v1/payments/invoices
 */
exports.getUserInvoices = async (req, res) => {
  try {
    // Validate authenticated user
    if (!req.user || !req.user.id) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required'
      });
    }

    // Validate query parameters
    const schema = Joi.object({
      page: Joi.number().integer().min(1).default(1),
      limit: Joi.number().integer().min(1).max(100).default(10)
    });

    const { error, value } = schema.validate(req.query);
    if (error) {
      return res.status(400).json({
        success: false,
        message: 'Validation failed',
        errors: error.details.map(detail => detail.message)
      });
    }

    const { page, limit } = value;
    const offset = (page - 1) * limit;

    // Fetch invoices with pagination using the model method
    const invoices = await invoiceModel.getUserInvoicesPaginated(req.user.id, limit, offset);
    const totalInvoices = await invoiceModel.countUserInvoices(req.user.id);

    // Compute invoice_number for each invoice at read time
    const invoicesWithNumbers = invoices.map(invoice => {
      const createdDate = new Date(invoice.created_at);
      const year = createdDate.getFullYear();
      const month = String(createdDate.getMonth() + 1).padStart(2, '0');
      const invoiceNumber = `INV-${year}${month}-${String(invoice.id).padStart(6, '0')}`;

      return {
        ...invoice,
        invoice_number: invoiceNumber
      };
    });

    res.status(200).json({
      success: true,
      message: 'Invoices retrieved successfully',
      data: {
        invoices: invoicesWithNumbers,
        pagination: {
          currentPage: page,
          totalPages: Math.ceil(totalInvoices / limit),
          totalInvoices,
          limit
        }
      }
    });
  } catch (error) {
    console.error('Error fetching user invoices:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to retrieve invoices',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Download invoice as PDF
 * GET /api/v1/payments/invoices/:id/pdf
 */
exports.downloadInvoicePDF = async (req, res) => {
  try {
    // Validate authenticated user
    if (!req.user || !req.user.id) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required'
      });
    }

    // Validate invoice ID
    const schema = Joi.object({
      id: Joi.number().integer().positive().required()
    });

    const { error, value } = schema.validate(req.params);
    if (error) {
      return res.status(400).json({
        success: false,
        message: 'Invalid invoice ID',
        errors: error.details.map(detail => detail.message)
      });
    }

    // Fetch invoice with related data
    const invoice = await invoiceModel.getById(value.id);

    if (!invoice) {
      return res.status(404).json({
        success: false,
        message: 'Invoice not found'
      });
    }

    // Verify ownership
    if (invoice.user_id !== req.user.id) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. You do not have permission to view this invoice.'
      });
    }

    // If Razorpay provides invoice URL, redirect to it
    if (invoice.razorpay_invoice_id && process.env.RAZORPAY_INVOICE_URL) {
      const razorpayURL = `${process.env.RAZORPAY_INVOICE_URL}/${invoice.razorpay_invoice_id}`;
      return res.redirect(razorpayURL);
    }

    // Generate PDF using pdfkit
    const doc = new PDFDocument({ margin: 50 });

    // Set response headers
    const createdDate = new Date(invoice.created_at);
    const year = createdDate.getFullYear();
    const month = String(createdDate.getMonth() + 1).padStart(2, '0');
    const invoiceNumber = `INV-${year}${month}-${String(invoice.id).padStart(6, '0')}`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=invoice-${invoiceNumber}.pdf`);

    // Pipe PDF to response
    doc.pipe(res);

    // Try to register a font that supports rupee symbol, fallback to "Rs." if fails
    let useRupeeSymbol = false;
    try {
      // Attempt to use a system font that supports rupee symbol
      // This may work on some systems but not all
      doc.font('Helvetica');
      useRupeeSymbol = false; // Use "Rs." prefix as fallback
    } catch (err) {
      useRupeeSymbol = false;
    }

    const currency = useRupeeSymbol ? '₹' : 'Rs. ';

    // Company Header
    doc
      .fontSize(20)
      .text('QnA Hub', 50, 50)
      .fontSize(10)
      .text('Certification Exam Platform', 50, 75)
      .text('support@qnahub.com', 50, 90)
      .moveDown();

    // Invoice Title
    doc
      .fontSize(16)
      .text('INVOICE', 400, 50, { align: 'right' })
      .fontSize(10)
      .text(`Invoice #: ${invoiceNumber}`, 400, 75, { align: 'right' })
      .text(`Date: ${new Date(invoice.created_at).toLocaleDateString()}`, 400, 90, { align: 'right' })
      .text(`Status: ${invoice.status.toUpperCase()}`, 400, 105, { align: 'right' })
      .moveDown();

    // Bill To Section
    doc
      .fontSize(12)
      .text('Bill To:', 50, 140)
      .fontSize(10)
      .text(invoice.user_name || 'N/A', 50, 160)
      .text(invoice.user_email || 'N/A', 50, 175)
      .moveDown();

    // Billing Period
    if (invoice.billing_period_start && invoice.billing_period_end) {
      doc
        .fontSize(10)
        .text(`Billing Period: ${new Date(invoice.billing_period_start).toLocaleDateString()} - ${new Date(invoice.billing_period_end).toLocaleDateString()}`, 50, 205)
        .moveDown();
    }

    // Line Items Table
    const tableTop = 250;
    const itemX = 50;
    const descriptionX = 150;
    const amountX = 450;

    // Table Header
    doc
      .fontSize(10)
      .text('Item', itemX, tableTop, { bold: true })
      .text('Description', descriptionX, tableTop)
      .text('Amount', amountX, tableTop, { align: 'right' });

    doc
      .moveTo(50, tableTop + 15)
      .lineTo(550, tableTop + 15)
      .stroke();

    // Table Rows
    let yPosition = tableTop + 25;

    // Convert DECIMAL columns from strings to numbers
    const subtotal = Number(invoice.subtotal);
    const taxAmount = Number(invoice.tax_amount);
    const discountAmount = Number(invoice.discount_amount);
    const totalAmount = Number(invoice.amount);

    doc
      .fontSize(10)
      .text('1', itemX, yPosition)
      .text(`${invoice.plan_name || 'Subscription Plan'}`, descriptionX, yPosition)
      .text(`${currency}${subtotal.toFixed(2)}`, amountX, yPosition, { align: 'right' });

    yPosition += 30;

    // Subtotal, Tax, Discount
    doc
      .text('Subtotal:', 350, yPosition)
      .text(`${currency}${subtotal.toFixed(2)}`, amountX, yPosition, { align: 'right' });

    yPosition += 20;

    if (taxAmount > 0) {
      doc
        .text('Tax:', 350, yPosition)
        .text(`${currency}${taxAmount.toFixed(2)}`, amountX, yPosition, { align: 'right' });
      yPosition += 20;
    }

    if (discountAmount > 0) {
      doc
        .text('Discount:', 350, yPosition)
        .text(`-${currency}${discountAmount.toFixed(2)}`, amountX, yPosition, { align: 'right' });
      yPosition += 20;
    }

    // Total Line
    doc
      .moveTo(350, yPosition)
      .lineTo(550, yPosition)
      .stroke();

    yPosition += 10;

    doc
      .fontSize(12)
      .text('Total:', 350, yPosition, { bold: true })
      .text(`${currency}${totalAmount.toFixed(2)}`, amountX, yPosition, { align: 'right', bold: true });

    // Footer
    doc
      .fontSize(8)
      .text('Thank you for your business!', 50, 700, { align: 'center' })
      .text('This is a computer-generated invoice.', 50, 715, { align: 'center' });

    // Finalize PDF
    doc.end();

  } catch (error) {
    console.error('Error generating invoice PDF:', error);

    // Check if headers already sent
    if (!res.headersSent) {
      res.status(500).json({
        success: false,
        message: 'Failed to generate invoice PDF',
        error: process.env.NODE_ENV === 'development' ? error.message : undefined
      });
    }
  }
};