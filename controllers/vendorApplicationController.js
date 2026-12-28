// controllers/vendorApplicationController.js
// =============================================================================
// PHASE V — VENDOR APPLICATION CONTROLLER
//
// Endpoints:
//   POST /api/vendor/apply              — Submit vendor application
//   GET  /api/vendor/application-status — Check current application status
//   GET  /api/vendor/applications       — Admin: list all pending applications
// =============================================================================
const logger = require('../src/config/logger');
const papers = require('../services/privatePapers');

/**
 * POST /api/vendor/apply
 * Submit a new vendor application (non-vendors only)
 */
exports.submitApplication = async (req, res) => {
  const prisma = req.app.get('prisma');
  const userId = req.user.id;

  try {
    // Check if user is already a vendor
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (user.role === 'VENDOR') {
      return res.status(400).json({
        success: false,
        message: 'You are already a vendor.',
      });
    }

    // Check if there's already a pending/under-review application
    const existing = await prisma.vendorApplication.findFirst({
      where: {
        userId,
        status: { in: ['PENDING', 'UNDER_REVIEW'] },
      },
    });

    if (existing) {
      return res.status(400).json({
        success: false,
        message: 'You already have a pending application. Please wait for review.',
        applicationId: existing.id,
        status: existing.status,
      });
    }

    const {
      legalName,
      dateOfBirth,
      country,
      idType,
      addressStreet,
      addressCity,
      addressRegion,
      addressPostal,
      sourceOfFunds,
      sourceOfFundsOther,
      monthlyVolumeEstimate,
      hasPreviousExperience,
      previousPlatforms,
      paymentMethods,
      acceptedTerms,
      collateralAmount,
      idImageFront,
      idImageBack,
      selfieWithId,
      proofOfAddress,
    } = req.body;

    // Validate required fields
    if (!legalName || !dateOfBirth || !country || !idType || !addressStreet || !addressCity || !addressRegion) {
      return res.status(400).json({
        success: false,
        message: 'Missing required fields. All identity and address fields are mandatory.',
      });
    }

    if (!acceptedTerms) {
      return res.status(400).json({
        success: false,
        message: 'You must accept the vendor terms and conditions.',
      });
    }

    if (!paymentMethods || !Array.isArray(paymentMethods) || paymentMethods.length < 2) {
      return res.status(400).json({
        success: false,
        message: 'At least 2 payment methods are required.',
      });
    }

    // Map volume estimate string to enum
    const volumeMap = {
      '$0 – $1,000': 'TIER_1',
      '$1,000 – $5,000': 'TIER_2',
      '$5,000 – $20,000': 'TIER_3',
      '$20,000+': 'TIER_4',
    };

    // Map source of funds to enum
    const sourceMap = {
      'Employment income': 'EMPLOYMENT',
      'Business income': 'BUSINESS',
      'Investments': 'INVESTMENTS',
      'Savings': 'SAVINGS',
      'Other': 'OTHER',
    };

    // Each becomes the name of a paper kept privately, or is refused.
    const sent = [idImageFront, idImageBack, selfieWithId, proofOfAddress];
    const [front, back, selfie, address] = await Promise.all(sent.map((value) => papers.acceptPaper(value, userId)));

    const application = await prisma.vendorApplication.create({
      data: {
        userId,
        legalName,
        dateOfBirth,
        country,
        idType,
        addressStreet,
        addressCity,
        addressRegion,
        addressPostal: addressPostal || null,
        sourceOfFunds: sourceMap[sourceOfFunds] || 'EMPLOYMENT',
        sourceOfFundsOther: sourceOfFundsOther || null,
        monthlyVolumeEstimate: volumeMap[monthlyVolumeEstimate] || 'TIER_1',
        hasPreviousExperience: hasPreviousExperience || false,
        previousPlatforms: previousPlatforms || null,
        paymentMethods: paymentMethods,
        acceptedTerms: true,
        collateralAmount: collateralAmount || 500,
        idImageFront: front,
        idImageBack: back,
        selfieWithId: selfie,
        proofOfAddress: address,
      },
    });
    for (const value of sent) void papers.dropFirstCopy(prisma, value);

    logger.info(`✅ [Vendor] New application submitted: user=${userId}, app=${application.id}`);

    // Notify admin War Room in real-time via socket
    try {
      const io = req.app.get('socketio');
      if (io) {
        io.to('admin_ops_room').emit('vendor_application_new', {
          applicationId: application.id,
          userId,
          username: user.username,
          legalName,
          country,
          createdAt: application.createdAt,
        });
      }
    } catch (_) { /* non-fatal */ }

    return res.status(201).json({
      success: true,
      message: 'Application submitted successfully. Our team will review within 24-48 hours.',
      applicationId: application.id,
      status: application.status,
    });
  } catch (error) {
    if (papers.answerPaperError(res, error)) return undefined;
    logger.error('❌ [Vendor] Application submission error:', error);
    return res.status(500).json({
      success: false,
      message: 'Server error. Please try again.',
    });
  }
};

/**
 * GET /api/vendor/application-status
 * Get the current user's latest vendor application status
 */
exports.getApplicationStatus = async (req, res) => {
  const prisma = req.app.get('prisma');
  const userId = req.user.id;

  try {
    const application = await prisma.vendorApplication.findFirst({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        status: true,
        rejectionReason: true,
        createdAt: true,
        reviewedAt: true,
      },
    });

    if (!application) {
      return res.status(200).json({
        success: true,
        status: 'NONE',
        message: 'No vendor application found.',
      });
    }

    return res.status(200).json({
      success: true,
      applicationId: application.id,
      status: application.status,
      rejectionReason: application.rejectionReason,
      submittedAt: application.createdAt,
      reviewedAt: application.reviewedAt,
    });
  } catch (error) {
    logger.error('❌ [Vendor] Status check error:', error);
    return res.status(500).json({ success: false, message: 'Server error.' });
  }
};

/**
 * GET /api/vendor/applications (ADMIN)
 * List all vendor applications for admin review
 */
exports.listApplications = async (req, res) => {
  const prisma = req.app.get('prisma');
  const { status, page = 1, limit = 20 } = req.query;

  try {
    const where = {};
    if (status) where.status = status;

    const [applications, total] = await Promise.all([
      prisma.vendorApplication.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: parseInt(limit),
        include: {
          user: {
            select: {
              id: true,
              username: true,
              email: true,
              kycStatus: true,
              tradesCompleted: true,
              createdAt: true,
            },
          },
        },
      }),
      prisma.vendorApplication.count({ where }),
    ]);

    return res.status(200).json({
      success: true,
      applications: applications.map((row) => papers.dressApplication(req, row)),
      pagination: {
        total,
        page: parseInt(page),
        limit: parseInt(limit),
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    logger.error('❌ [Vendor] List applications error:', error);
    return res.status(500).json({ success: false, message: 'Server error.' });
  }
};
