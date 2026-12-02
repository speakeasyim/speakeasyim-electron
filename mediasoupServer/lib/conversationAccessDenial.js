const ACCESS_DENIAL_MESSAGES = Object.freeze({
    room_member_removed: 'You were removed from this room. Ask a room admin to add you back.',
    room_removal_target_not_lower: 'You can only remove someone whose role is below yours.',
    required_room_role_missing: 'You need the role required by this room. Ask an administrator for access.',
    rbac_permission_denied: 'Your role does not allow this action. Ask an administrator for permission.',
    owner_required: 'Only the conversation owner can do this.',
    private_room_generic_deletion_forbidden: 'Members manage private conversations in the app.',
    private_room_admin_rename_forbidden: 'Only the group owner can rename it in the app.',
    private_room_required: 'Use room management to rename a public room.',
    private_room_direct_rename_forbidden: 'Direct messages use the other person’s name.',
    global_role_assignment_permission_required: 'You need permission to assign roles.',
    global_room_delete_permission_required: 'You need permission to delete rooms.'
});

export function conversationAccessDenial(error) {
    const reason = typeof error.reason === 'string' && Object.hasOwn(ACCESS_DENIAL_MESSAGES, error.reason) ? error.reason : 'access_denied';
    return { reason, message: reason === 'access_denied' ? 'You do not have access to this conversation.' : ACCESS_DENIAL_MESSAGES[reason] };
}
