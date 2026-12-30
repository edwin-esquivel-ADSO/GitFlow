const POINTS_PER_COMMIT = 10;
const POINTS_PER_DONE_TASK = 25;

/**
 * Unified Impact Score formula used across Profile, Room Dashboard, and Teammate Profile.
 */
function calculateImpactScore({ verifiedCommits = 0, completedTasks = 0 } = {}) {
  const commits = Math.max(0, Number(verifiedCommits) || 0);
  const tasks = Math.max(0, Number(completedTasks) || 0);
  return (commits * POINTS_PER_COMMIT) + (tasks * POINTS_PER_DONE_TASK);
}

module.exports = {
  POINTS_PER_COMMIT,
  POINTS_PER_DONE_TASK,
  calculateImpactScore
};
