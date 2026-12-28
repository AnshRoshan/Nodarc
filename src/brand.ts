// Public-facing words only. Protocol identifiers and persistent storage keys
// are compatibility contracts, not branding.
const name = "Nodarc";
const headline = ["Your people.", "Your space.", "Your server."] as const;
export const BRAND = {
  name,
  headline,
  tagline: headline.join(" "),
  description: `${name} is a self-hosted workspace for team chat, shared files and documents.`,
  accent: "purple",
} as const;
