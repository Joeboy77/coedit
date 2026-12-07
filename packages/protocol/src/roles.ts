import { z } from 'zod';

export const roleSchema = z.enum(['host', 'editor', 'viewer']);
export const guestRoleSchema = z.enum(['editor', 'viewer']);

export type Role = z.infer<typeof roleSchema>;
export type GuestRole = z.infer<typeof guestRoleSchema>;

export function canEdit(role: Role): boolean {
  return role !== 'viewer';
}
