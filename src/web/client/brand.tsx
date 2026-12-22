import { usePalette } from "./use-theme.js";

export function BrandMark({ className = "brand-mark" }: { className?: string }) {
  const { logo } = usePalette();
  return <img className={className} src={logo} alt="" width={32} height={32} />;
}
