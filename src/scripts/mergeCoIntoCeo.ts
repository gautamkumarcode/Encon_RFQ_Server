/**
 * Merge the retired CO role into CEO.
 *
 *   npm run role:merge-co-ceo           dry run (nothing is written)
 *   npm run role:merge-co-ceo -- --apply merge grants, reassign users, remove CO
 *
 * Existing CO users keep every permission the CO role held. The operation is
 * idempotent: after CO is removed, later runs report that there is nothing to do.
 */
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { connectDB } from '../config/db';
import { Role } from '../models/Role';
import { Permission, RolePermission } from '../models/Permission';
import { User } from '../models/User';

dotenv.config();

const APPLY = process.argv.includes('--apply');

async function logCeoSummary() {
  const ceoRole: any = await Role.findOne({ name: 'CEO' }).select('_id').lean();
  const users = ceoRole ? await User.countDocuments({ roleId: ceoRole._id }) : 0;
  const grants = ceoRole ? await RolePermission.countDocuments({ roleId: ceoRole._id }) : 0;
  console.log(`CEO accounts: ${users}; CEO permission grants: ${grants}`);
}

export async function mergeCoIntoCeo() {
  await connectDB();
  const connection = mongoose.connection;
  console.log(`🔌 Target database: ${connection.name} @ ${connection.host}:${connection.port}`);
  console.log(`Mode: ${APPLY ? 'APPLY' : 'DRY RUN (nothing will be written)'}`);

  const coRole: any = await Role.findOne({ name: 'CO' });
  if (!coRole) {
    console.log('✅ No CO role exists. CEO is already the sole executive role.');
    await logCeoSummary();
    return { users: 0, permissionsAdded: 0, roleDeleted: false };
  }

  let ceoRole: any = await Role.findOne({ name: 'CEO' });
  if (!ceoRole) {
    if (!APPLY) {
      throw new Error('CEO role is missing. Run the RBAC seed before applying this migration.');
    }
    ceoRole = await Role.create({
      name: 'CEO',
      description: 'Chief Executive Officer (Full RFQ & Leadership Access)',
      isSystem: true,
    });
    console.log('✅ Created the missing CEO role.');
  }

  const userCount = await User.countDocuments({ roleId: coRole._id });
  const coPermissionIds = await RolePermission.distinct('permissionId', { roleId: coRole._id });
  const ceoPermissionIds = new Set(
    (await RolePermission.distinct('permissionId', { roleId: ceoRole._id })).map((id: any) => String(id)),
  );
  const permissionsToAdd = coPermissionIds.filter((id: any) => !ceoPermissionIds.has(String(id)));

  console.log(`Users to reassign from CO to CEO: ${userCount}`);
  console.log(`CO permissions to merge into CEO: ${permissionsToAdd.length}`);
  console.log(`CO permission rows to remove: ${coPermissionIds.length}`);

  if (!APPLY) {
    console.log('Re-run with --apply to perform the migration.');
    return { users: userCount, permissionsAdded: permissionsToAdd.length, roleDeleted: false };
  }

  let permissionsAdded = 0;
  for (const permissionId of permissionsToAdd) {
    const permission: any = await Permission.findById(permissionId).select('_id').lean();
    if (!permission) continue;
    await RolePermission.findOneAndUpdate(
      { roleId: ceoRole._id, permissionId: permission._id },
      { $setOnInsert: { roleId: ceoRole._id, permissionId: permission._id } },
      { upsert: true, new: true },
    );
    permissionsAdded++;
  }

  const userUpdate = await User.updateMany({ roleId: coRole._id }, { $set: { roleId: ceoRole._id } });
  await RolePermission.deleteMany({ roleId: coRole._id });
  await Role.deleteOne({ _id: coRole._id });

  const remainingUsers = await User.countDocuments({ roleId: coRole._id });
  const remainingGrants = await RolePermission.countDocuments({ roleId: coRole._id });
  const remainingRoles = await Role.countDocuments({ name: 'CO' });
  if (remainingUsers || remainingGrants || remainingRoles) {
    throw new Error('CO migration verification failed; some CO references remain.');
  }

  console.log(`✅ Reassigned ${userUpdate.modifiedCount || 0} user(s) from CO to CEO.`);
  console.log(`✅ Merged ${permissionsAdded} permission grant(s) into CEO.`);
  console.log('✅ Removed the CO role and its permission rows.');
  await logCeoSummary();
  return { users: userUpdate.modifiedCount || 0, permissionsAdded, roleDeleted: true };
}

if (require.main === module) {
  mergeCoIntoCeo()
    .then(() => process.exit(0))
    .catch((error: any) => {
      console.error('❌ CO to CEO migration failed:', error.message || error);
      process.exitCode = 1;
    })
    .finally(async () => {
      await mongoose.disconnect();
    });
}

