import { BRAND } from "./brand";

// The favicon, in-app mark and installed icons all use the same source SVG.
export default function Logo({ size = 24, glow = true }: { size?: number; glow?: boolean }) {
  return (
    <img
      src={`${import.meta.env.BASE_URL}favicon.svg`}
      width={size}
      height={size}
      alt={BRAND.name}
      style={glow ? { filter: "drop-shadow(0 2px 8px rgba(83,70,182,.32))" } : undefined}
    />
  );
}
