const db = require('../db');

/**
 * Shared Zero-Trust Room Access Check.
 * Validates that reqUser is either the project owner or an explicit member of a non-deleted room.
 */
async function getRoomAccess(projectId, reqUser) {
  if (!reqUser || !reqUser.id) {
    return { hasAccess: false, notMember: true, isOwner: false };
  }
  const parsedId = parseInt(projectId, 10);
  if (!Number.isInteger(parsedId) || parsedId <= 0) {
    return { hasAccess: false, notFound: true, isOwner: false };
  }

  const projRes = await db.query(
    "SELECT id, name, owner_id, status FROM projects WHERE id = $1 AND (status IS NULL OR status != 'DELETED')",
    [parsedId]
  );
  if (projRes.rows.length === 0) {
    return { hasAccess: false, notFound: true, isOwner: false };
  }

  const project = projRes.rows[0];
  if (Number(project.owner_id) === Number(reqUser.id)) {
    return { hasAccess: true, isOwner: true, role: 'OWNER', project };
  }

  const memberRes = await db.query(
    'SELECT role FROM project_members WHERE project_id = $1 AND user_id = $2',
    [parsedId, reqUser.id]
  );
  if (memberRes.rows.length > 0) {
    return { hasAccess: true, isOwner: false, role: memberRes.rows[0].role, project };
  }

  return { hasAccess: false, notMember: true, isOwner: false, project };
}

module.exports = { getRoomAccess };
