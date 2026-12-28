export const releaseRepository = "AnshRoshan/Nodarc";
export const releaseImage = "ghcr.io/" + releaseRepository.toLowerCase();

// GitHub repository names are case-insensitive; only this known owner/repo
// may publish. GHCR requires lowercase image names.
export const isReleaseRepository = repository =>
  typeof repository === "string" &&
  /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) &&
  repository.toLowerCase() === releaseRepository.toLowerCase();
