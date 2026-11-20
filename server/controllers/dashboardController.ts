import { Request, Response, NextFunction } from 'express';
import { Member } from '../models/Member';
import { MembershipRenewal } from '../models/MembershipRenewal';

export const getDashboardStats = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const currentYear = new Date().getFullYear();

    // Determine today's date range covering both local and UTC boundaries
    const clientDateStr = typeof req.query.date === 'string' ? req.query.date : undefined;
    let targetDate = new Date();
    if (clientDateStr && clientDateStr !== 'today') {
      const parts = clientDateStr.split('-').map(Number);
      if (parts.length === 3 && !isNaN(parts[0]) && !isNaN(parts[1]) && !isNaN(parts[2])) {
        targetDate = new Date(parts[0], parts[1] - 1, parts[2]);
      } else {
        const parsed = new Date(clientDateStr);
        if (!isNaN(parsed.getTime())) targetDate = parsed;
      }
    }

    const localStart = new Date(targetDate.getFullYear(), targetDate.getMonth(), targetDate.getDate(), 0, 0, 0, 0);
    const localEnd = new Date(targetDate.getFullYear(), targetDate.getMonth(), targetDate.getDate(), 23, 59, 59, 999);
    const utcStart = new Date(Date.UTC(targetDate.getFullYear(), targetDate.getMonth(), targetDate.getDate(), 0, 0, 0, 0));
    const utcEnd = new Date(Date.UTC(targetDate.getFullYear(), targetDate.getMonth(), targetDate.getDate(), 23, 59, 59, 999));

    const minStart = new Date(Math.min(localStart.getTime(), utcStart.getTime()));
    const maxEnd = new Date(Math.max(localEnd.getTime(), utcEnd.getTime()));

    const todayDateQuery = {
      $or: [
        { renewalDate: { $gte: minStart, $lte: maxEnd } },
        { createdAt: { $gte: minStart, $lte: maxEnd } },
      ],
    };

    // Aggregations and counts
    const [
      totalMembers,
      activeMembers,
      inactiveMembers,
      renewedThisYearCount,
      recentMembers,
      todayRenewals,
      todayRenewalsCount,
    ] = await Promise.all([
      Member.countDocuments({ isDeleted: false }),
      Member.countDocuments({ isDeleted: false, membershipStatus: 'Active' }),
      Member.countDocuments({ isDeleted: false, membershipStatus: 'Inactive' }),
      MembershipRenewal.countDocuments({
        membershipYear: currentYear,
        status: 'Active',
      }),
      Member.find({ isDeleted: false })
        .sort({ createdAt: -1 })
        .limit(5)
        .select('serialNo nameBengali nameEnglish membershipStatus joinYear createdAt')
        .lean(),
      MembershipRenewal.find(todayDateQuery)
        .sort({ createdAt: -1, renewalDate: -1 })
        .populate('memberId', 'nameEnglish nameBengali serialNo mobileNo')
        .lean(),
      MembershipRenewal.countDocuments(todayDateQuery),
    ]);

    // Pending renewal: active members count minus those who have already renewed this year
    const pendingRenewal = Math.max(0, activeMembers - renewedThisYearCount);

    res.status(200).json({
      success: true,
      message: 'Dashboard statistics retrieved successfully',
      data: {
        currentYear,
        totalMembers,
        activeMembers,
        inactiveMembers,
        renewedThisYear: renewedThisYearCount,
        pendingRenewal,
        recentMembers,
        recentRenewals: todayRenewals, // Alias for backward compatibility
        todayRenewals,
        todayRenewalsCount,
      },
    });
  } catch (error) {
    next(error);
  }
};
