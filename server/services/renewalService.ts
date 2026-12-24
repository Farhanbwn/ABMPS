import mongoose from 'mongoose';
import { MembershipRenewal, IMembershipRenewal } from '../models/MembershipRenewal';
import { Member } from '../models/Member';
import { AppError } from '../middleware/errorHandler';
import { escapeRegex } from '../utils/regex';

export interface RenewalInput {
  memberId: string;
  membershipYear: number;
  billId: string;
  renewalDate?: Date | string;
  status?: 'Active' | 'Inactive';
  notes?: string;
}

export class RenewalService {
  /**
   * Renew a membership safely
   */
  static async createRenewal(data: RenewalInput) {
    if (!mongoose.Types.ObjectId.isValid(data.memberId)) {
      throw new AppError('Invalid Member ID format', 400);
    }
    const member = await Member.findOne({ _id: data.memberId, isDeleted: false });
    if (!member) {
      throw new AppError('Member not found or has been deleted.', 404);
    }

    const year = Number(data.membershipYear);
    if (!year || isNaN(year) || year < 1900 || year > 2100) {
      throw new AppError('Please provide a valid membership renewal year.', 400);
    }

    if (!data.billId || !data.billId.trim()) {
      throw new AppError('Bill ID is required for renewal.', 400);
    }

    // Check duplicate renewal for same member and membership year
    const existingRenewal = await MembershipRenewal.findOne({
      memberId: member._id,
      membershipYear: year,
    });

    if (existingRenewal) {
      throw new AppError(
        `Renewal for Member #${member.serialNo} (${member.nameEnglish}) for year ${year} already exists with Bill ID: ${existingRenewal.billId}. Duplicate renewal is prevented.`,
        409
      );
    }

    const renewalStatus = data.status || 'Active';
    const renewalDate = data.renewalDate ? new Date(data.renewalDate) : new Date();

    // Try transaction if supported by MongoDB deployment
    let session: mongoose.ClientSession | null = null;
    let supportsTransactions = false;

    try {
      session = await mongoose.startSession();
      // Test if replica set is available for transactions
      session.startTransaction();
      supportsTransactions = true;
    } catch (e) {
      supportsTransactions = false;
      if (session) {
        await session.endSession();
        session = null;
      }
    }

    if (supportsTransactions && session) {
      try {
        const [renewal] = await MembershipRenewal.create(
          [
            {
              memberId: member._id,
              serialNo: member.serialNo,
              membershipYear: year,
              billId: data.billId.trim(),
              renewalDate,
              status: renewalStatus,
              notes: data.notes?.trim() || '',
            },
          ],
          { session }
        );

        // Update member active status and active bill ID
        await Member.findByIdAndUpdate(
          member._id,
          {
            membershipStatus: renewalStatus,
            activeBillId: data.billId.trim(),
          },
          { session }
        );

        await session.commitTransaction();
        await session.endSession();
        return renewal;
      } catch (err) {
        await session.abortTransaction();
        await session.endSession();
        throw err;
      }
    } else {
      // Non-transactional fallback for standalone MongoDB instances
      const renewal = await MembershipRenewal.create({
        memberId: member._id,
        serialNo: member.serialNo,
        membershipYear: year,
        billId: data.billId.trim(),
        renewalDate,
        status: renewalStatus,
        notes: data.notes?.trim() || '',
      });

      await Member.findByIdAndUpdate(member._id, {
        membershipStatus: renewalStatus,
        activeBillId: data.billId.trim(),
      });

      return renewal;
    }
  }

  /**
   * Get all renewals for a specific member
   */
  static async getRenewalsByMember(memberId: string) {
    if (!mongoose.Types.ObjectId.isValid(memberId)) {
      throw new AppError('Invalid Member ID format', 400);
    }
    return MembershipRenewal.find({ memberId }).sort({ membershipYear: -1, renewalDate: -1 }).lean();
  }

  /**
   * Get renewals by year
   */
  static async getRenewalsByYear(year: number) {
    return MembershipRenewal.find({ membershipYear: year })
      .populate('memberId', 'nameEnglish nameBengali mobileNo membershipStatus')
      .sort({ serialNo: 1 })
      .lean();
  }

  /**
   * Get all renewals across organization with pagination & filtering
   */
  static async getAllRenewals(params: {
    page?: number;
    limit?: number;
    year?: number;
    status?: string;
    search?: string;
    date?: string;
    startDate?: string;
    endDate?: string;
  }) {
    const page = Math.max(1, Number(params.page) || 1);
    const limit = Math.max(1, Math.min(300, Number(params.limit) || 25));
    const skip = (page - 1) * limit;

    const query: any = {};

    if (params.year) {
      query.membershipYear = Number(params.year);
    }

    if (params.status && params.status !== 'All' && typeof params.status === 'string') {
      query.status = params.status;
    }

    const parseDateBoundary = (raw: string, endOfDay: boolean): Date | null => {
      const parts = raw.trim().split('-').map(Number);
      if (parts.length === 3 && !parts.some((n) => isNaN(n))) {
        return endOfDay
          ? new Date(Date.UTC(parts[0], parts[1] - 1, parts[2], 23, 59, 59, 999))
          : new Date(Date.UTC(parts[0], parts[1] - 1, parts[2], 0, 0, 0, 0));
      }
      const parsed = new Date(raw);
      return isNaN(parsed.getTime()) ? null : parsed;
    };

    if ((params.startDate && params.startDate.trim()) || (params.endDate && params.endDate.trim())) {
      const range: Record<string, Date> = {};
      if (params.startDate && params.startDate.trim()) {
        const start = parseDateBoundary(params.startDate, false);
        if (start) range.$gte = start;
      }
      if (params.endDate && params.endDate.trim()) {
        const end = parseDateBoundary(params.endDate, true);
        if (end) range.$lte = end;
      }
      if (Object.keys(range).length > 0) {
        query.renewalDate = range;
      }
    } else if (params.date && typeof params.date === 'string' && params.date.trim()) {
      const dateStr = params.date.trim();
      let targetDate = new Date();
      if (dateStr !== 'today') {
        const parts = dateStr.split('-').map(Number);
        if (parts.length === 3 && !isNaN(parts[0]) && !isNaN(parts[1]) && !isNaN(parts[2])) {
          targetDate = new Date(parts[0], parts[1] - 1, parts[2]);
        } else {
          const parsed = new Date(dateStr);
          if (!isNaN(parsed.getTime())) targetDate = parsed;
        }
      }

      if (!isNaN(targetDate.getTime())) {
        const localStart = new Date(targetDate.getFullYear(), targetDate.getMonth(), targetDate.getDate(), 0, 0, 0, 0);
        const localEnd = new Date(targetDate.getFullYear(), targetDate.getMonth(), targetDate.getDate(), 23, 59, 59, 999);
        const utcStart = new Date(Date.UTC(targetDate.getFullYear(), targetDate.getMonth(), targetDate.getDate(), 0, 0, 0, 0));
        const utcEnd = new Date(Date.UTC(targetDate.getFullYear(), targetDate.getMonth(), targetDate.getDate(), 23, 59, 59, 999));

        const minStart = new Date(Math.min(localStart.getTime(), utcStart.getTime()));
        const maxEnd = new Date(Math.max(localEnd.getTime(), utcEnd.getTime()));

        const dateCondition = {
          $or: [
            { renewalDate: { $gte: minStart, $lte: maxEnd } },
            { createdAt: { $gte: minStart, $lte: maxEnd } },
          ],
        };

        query.$and = query.$and || [];
        query.$and.push(dateCondition);
      }
    }

    if (params.search && typeof params.search === 'string' && params.search.trim()) {
      const rawTerm = params.search.trim().slice(0, 100);
      const safeTerm = escapeRegex(rawTerm);
      const numTerm = Number(rawTerm);

      // Find members that match the search term to include their renewals
      const matchingMembers = await Member.find({
        $or: [
          { nameEnglish: { $regex: safeTerm, $options: 'i' } },
          { nameBengali: { $regex: safeTerm, $options: 'i' } },
          { mobileNo: { $regex: safeTerm, $options: 'i' } },
        ]
      }).select('_id');
      const matchingMemberIds = matchingMembers.map(m => m._id);

      const orConditions: any[] = [
        { billId: { $regex: safeTerm, $options: 'i' } },
        { memberId: { $in: matchingMemberIds } }
      ];
      if (!isNaN(numTerm) && numTerm > 0) {
        orConditions.push({ serialNo: numTerm });
      }

      if (query.$and) {
        query.$and.push({ $or: orConditions });
      } else {
        query.$or = orConditions;
      }
    }

    const [renewals, total] = await Promise.all([
      MembershipRenewal.find(query)
        .populate('memberId', 'nameEnglish nameBengali mobileNo')
        .sort({ membershipYear: -1, renewalDate: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      MembershipRenewal.countDocuments(query),
    ]);

    return {
      renewals,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
    };
  }

  /**
   * Update renewal record
   */
  static async updateRenewal(id: string, updateData: Partial<IMembershipRenewal>) {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError('Invalid Renewal ID format', 400);
    }
    const renewal = await MembershipRenewal.findById(id);
    if (!renewal) {
      throw new AppError('Renewal record not found', 404);
    }

    if (updateData.membershipYear && updateData.membershipYear !== renewal.membershipYear) {
      const targetYear = Number(updateData.membershipYear);
      const duplicate = await MembershipRenewal.findOne({
        memberId: renewal.memberId,
        membershipYear: targetYear,
        _id: { $ne: renewal._id },
      });
      if (duplicate) {
        throw new AppError(`A renewal record for this member in year ${targetYear} already exists`, 409);
      }
      renewal.membershipYear = targetYear;
    }

    if (updateData.billId) renewal.billId = updateData.billId.trim();
    if (updateData.renewalDate) renewal.renewalDate = new Date(updateData.renewalDate);
    if (updateData.status) renewal.status = updateData.status;
    if (updateData.notes !== undefined) renewal.notes = updateData.notes.trim();

    await renewal.save();

    // Sync member active status and active bill ID if this is the latest renewal
    const latestRenewal = await MembershipRenewal.findOne({ memberId: renewal.memberId })
      .sort({ membershipYear: -1, renewalDate: -1 });

    if (latestRenewal && latestRenewal._id.toString() === renewal._id.toString()) {
      await Member.findByIdAndUpdate(renewal.memberId, {
        activeBillId: renewal.billId,
        membershipStatus: renewal.status,
      });
    }

    return renewal;
  }

  /**
   * Delete renewal record
   */
  static async deleteRenewal(id: string) {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError('Invalid Renewal ID format', 400);
    }
    const renewal = await MembershipRenewal.findByIdAndDelete(id);
    if (!renewal) {
      throw new AppError('Renewal record not found', 404);
    }

    // Sync member with remaining latest renewal (if any)
    const latestRenewal = await MembershipRenewal.findOne({ memberId: renewal.memberId })
      .sort({ membershipYear: -1, renewalDate: -1 });

    if (latestRenewal) {
      await Member.findByIdAndUpdate(renewal.memberId, {
        activeBillId: latestRenewal.billId,
        membershipStatus: latestRenewal.status,
      });
    } else {
      await Member.findByIdAndUpdate(renewal.memberId, {
        activeBillId: null,
      });
    }

    return renewal;
  }
}
